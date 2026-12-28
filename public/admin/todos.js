/* Trello-ähnliches Todo-Board für den Adminbereich. */
import { computeTodoKeyboardMove } from "./todo-keyboard.js";

const PRIORITY_LABELS = { low: "Niedrig", medium: "Mittel", high: "Hoch", urgent: "Dringend" };
const LABEL_DEFS = {
  important: { name: "Wichtig" },
  logistics: { name: "Logistik" },
  food: { name: "Essen" },
  music: { name: "Musik" },
  helpers: { name: "Helfer" },
  budget: { name: "Budget" },
};
const TOUCH_HOLD_MS = 280;
const TOUCH_SLOP_PX = 8;
const AUTO_SCROLL_EDGE = 72;

function createTodoBoard({ api, el, setMessage, getActorSuggestions, onChange }) {
  const state = {
    lists: [],
    archivedLists: [],
    todos: [],
    query: "",
    assignee: "",
    editingId: null,
    dialogChecklist: [],
    loaded: false,
    loading: true,
    loadError: "",
    drag: null,
    suppressNextClick: false,
    openQuickAdds: new Set(),
    focusQuickAddListId: null,
    focusTodoId: null,
    focusSelector: null,
    openListMenuId: null,
    openCardMenuId: null,
    showArchive: false,
    keyboardMoveBusy: false,
  };

  const board = document.querySelector("#todo-board");
  const boardWrap = document.querySelector("#todo-board-wrap");
  if (!board || !boardWrap) return { refresh: async () => {} };
  const toolbar = document.querySelector("#todo-toolbar");
  const activeFilters = document.querySelector("#todo-active-filters");
  const clearFiltersButton = document.querySelector("#todo-clear-filters");
  const archiveToggleButton = document.querySelector("#todo-archive-toggle");
  const listNav = document.querySelector("#todo-list-nav");
  const announcer = document.querySelector("#todo-announcer");
  const archivePanel = document.querySelector("#todo-archive-panel");
  const prefersReducedMotion = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

  function errorMessage(error, fallback) {
    return error?.message || fallback;
  }

  function notify(message, type = "ok") {
    setMessage("#todo-message", message, type);
  }

  function shortTitle(text, max = 48) {
    const value = String(text || "");
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }

  function announce(message) {
    if (!announcer) return;
    announcer.textContent = "";
    window.setTimeout(() => {
      announcer.textContent = message;
    }, 30);
  }

  function initials(name) {
    const parts = String(name || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return "";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  function todayIso() {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }

  function dateLabel(iso) {
    const [year, month, day] = String(iso).split("-").map(Number);
    if (!year || !month || !day) return iso;
    return new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit" }).format(
      new Date(year, month - 1, day),
    );
  }

  function dueMeta(todo) {
    if (!todo.due_date) return null;
    const today = todayIso();
    let tone = "neutral";
    if (todo.status === "done") tone = "done";
    else if (todo.due_date < today) tone = "overdue";
    else {
      const due = new Date(`${todo.due_date}T00:00:00`);
      const now = new Date(`${today}T00:00:00`);
      const days = Math.round((due - now) / 86400000);
      if (days <= 3) tone = "soon";
    }
    const prefix = tone === "overdue" ? "Überfällig" : "Fällig";
    return { text: `${prefix} ${dateLabel(todo.due_date)}`, tone };
  }

  function matchesFilters(todo) {
    const query = state.query.trim().toLowerCase();
    if (query) {
      const haystack = `${todo.title} ${todo.details || ""} ${todo.assignee || ""}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (state.assignee) {
      if (state.assignee === "__none__") {
        if (todo.assignee) return false;
      } else if ((todo.assignee || "").toLowerCase() !== state.assignee) {
        return false;
      }
    }
    return true;
  }

  function filteredTodos() {
    return state.todos.filter(
      (todo) => matchesFilters(todo) || (state.editingId && todo.id === state.editingId),
    );
  }

  function findTodo(id) {
    return state.todos.find((todo) => todo.id === id) || null;
  }

  function replaceTodo(updated) {
    const index = state.todos.findIndex((todo) => todo.id === updated.id);
    if (index === -1) state.todos.push(updated);
    else state.todos[index] = updated;
    if (state.editingId === updated.id) state.dialogChecklist = updated.checklist.map((item) => ({ ...item }));
  }

  function applyOrder(listId, orderedIds) {
    const positions = new Map(orderedIds.map((id, index) => [id, index]));
    for (const todo of state.todos) {
      if (todo.status === listId && positions.has(todo.id)) {
        todo.position = positions.get(todo.id);
      }
    }
  }

  function iconButton(symbol, label, action, extraClass = "") {
    const button = el("button", `todo-icon-btn ${extraClass}`.trim(), symbol);
    button.type = "button";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.dataset.todoAction = action;
    return button;
  }

  function menuItem(label, action, { danger = false, disabled = false, listId, todoId } = {}) {
    const button = el("button", `todo-menu-item${danger ? " is-danger" : ""}`, label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.dataset.todoAction = action;
    if (listId) button.dataset.listId = listId;
    if (todoId) button.dataset.todoId = todoId;
    button.disabled = Boolean(disabled);
    return button;
  }

  function buildCard(todo) {
    const card = el("article", `todo-card priority-${todo.priority || "medium"}`);
    card.dataset.todoId = todo.id;
    card.dataset.todoStatus = todo.status;
    card.tabIndex = 0;
    card.setAttribute("role", "group");
    card.setAttribute("aria-roledescription", "Karte");
    card.setAttribute("aria-label", `${todo.title} – Enter öffnet Details, Pfeiltasten verschieben, M öffnet das Kartenmenü.`);

    card.append(el("span", "todo-card-title", todo.title));

    if (Array.isArray(todo.labels) && todo.labels.length) {
      const labels = el("div", "todo-card-labels");
      for (const key of todo.labels) {
        const def = LABEL_DEFS[key];
        if (!def) continue;
        labels.append(el("span", `todo-label-chip todo-label-${key}`, def.name));
      }
      if (labels.childElementCount) card.append(labels);
    }

    const meta = el("div", "todo-card-meta");
    const due = dueMeta(todo);
    if (due) meta.append(el("span", `todo-badge todo-badge-due-${due.tone}`, due.text));
    const items = Array.isArray(todo.checklist) ? todo.checklist : [];
    if (items.length) {
      const done = items.filter((item) => item.done).length;
      meta.append(el("span", "todo-badge", `✓ ${done}/${items.length}`));
    }
    if (todo.details && todo.details.trim()) {
      const indicator = el("span", "todo-card-desc-indicator", "≡");
      indicator.title = "Hat eine Beschreibung";
      indicator.setAttribute("aria-label", "Hat eine Beschreibung");
      meta.append(indicator);
    }
    if (todo.assignee && todo.assignee.trim()) {
      const avatar = el("span", "todo-avatar", initials(todo.assignee));
      avatar.title = todo.assignee;
      avatar.setAttribute("aria-label", `Zuständig: ${todo.assignee}`);
      meta.append(avatar);
    }
    if (meta.childElementCount) card.append(meta);

    const menuOpen = state.openCardMenuId === todo.id;
    const menuButton = el("button", "todo-card-menu-btn", "⋯");
    menuButton.type = "button";
    menuButton.dataset.todoAction = "card-menu";
    menuButton.dataset.todoId = todo.id;
    menuButton.setAttribute("aria-haspopup", "menu");
    menuButton.setAttribute("aria-expanded", String(menuOpen));
    menuButton.setAttribute("aria-label", `Aktionen für Karte „${todo.title}“`);
    card.append(menuButton);

    const menu = el("div", "todo-card-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Aktionen für Karte „${todo.title}“`);
    menu.hidden = !menuOpen;
    menu.append(
      menuItem("Details öffnen", "card-edit", { todoId: todo.id }),
      menuItem("Karte löschen", "card-delete", { danger: true, todoId: todo.id }),
    );
    card.append(menu);
    return card;
  }

  function buildQuickAdd(list) {
    const wrapper = el("div", "todo-quick-add");
    const openButton = el("button", "todo-add-card-btn", "+ Karte hinzufügen");
    openButton.type = "button";
    openButton.dataset.todoAction = "quick-open";
    openButton.dataset.listId = list.id;

    const form = el("form", "todo-quick-add-form");
    const isOpen = state.openQuickAdds.has(list.id);
    form.hidden = !isOpen;
    openButton.hidden = isOpen;
    form.noValidate = true;
    let quickAddPending = false;
    const row = el("div", "todo-quick-add-row");
    const input = document.createElement("input");
    input.type = "text";
    input.name = "title";
    input.maxLength = 160;
    input.required = true;
    input.placeholder = "Kartentitel …";
    input.autocomplete = "off";
    input.setAttribute("aria-label", `Neue Karte in ${list.title}`);
    const submit = el("button", "btn btn-ink btn-small", "Hinzufügen");
    submit.type = "submit";
    row.append(input, submit);
    form.append(row, el("span", "todo-quick-add-hint", "Enter speichert · Esc schließt"));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (quickAddPending) return;
      const title = input.value.trim();
      if (!title) {
        input.focus();
        return;
      }
      quickAddPending = true;
      submit.disabled = true;
      try {
        const result = await api("/admin/api/todos", {
          method: "POST",
          body: JSON.stringify({ title, status: list.id }),
        });
        if (result?.todo) state.todos.push(result.todo);
        input.value = "";
        state.openQuickAdds.add(list.id);
        renderBoard();
        notify(`Karte „${shortTitle(result?.todo?.title || title)}“ angelegt.`);
        announce(`Karte „${shortTitle(result?.todo?.title || title)}“ in „${list.title}“ angelegt.`);
        const nextInput = board.querySelector(
          `.todo-quick-add-form:not([hidden]) input[data-list-id="${CSS.escape(list.id)}"]`,
        );
        nextInput?.focus();
      } catch (error) {
        notify(errorMessage(error, "Karte konnte nicht angelegt werden."), "error");
        input.focus();
      } finally {
        quickAddPending = false;
        submit.disabled = false;
      }
    });
    input.dataset.listId = list.id;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        state.openQuickAdds.delete(list.id);
        renderBoard();
        board.querySelector(
          `.todo-add-card-btn[data-list-id="${CSS.escape(list.id)}"]`,
        )?.focus();
      }
    });
    wrapper.append(openButton, form);
    return wrapper;
  }

  function notifyChange() {
    if (typeof onChange === "function") onChange(getSnapshot());
  }

  function renderBoardState() {
    board.replaceChildren();
    if (state.loading) {
      board.classList.add("is-loading");
      const wrap = el("div", "todo-loading");
      wrap.setAttribute("role", "status");
      wrap.setAttribute("aria-label", "Board wird geladen");
      for (let i = 0; i < 3; i += 1) {
        const column = el("div", "todo-skeleton-list");
        column.append(el("span", "todo-skeleton todo-skeleton-title"), el("span", "todo-skeleton todo-skeleton-card"), el("span", "todo-skeleton todo-skeleton-card"));
        wrap.append(column);
      }
      board.append(wrap);
      return;
    }
    board.classList.remove("is-loading");
    if (state.loadError) {
      const panel = el("div", "todo-state todo-state-error");
      panel.setAttribute("role", "alert");
      panel.append(el("p", "", state.loadError));
      const retry = el("button", "btn btn-ink btn-small", "Erneut laden");
      retry.type = "button";
      retry.dataset.todoAction = "retry-load";
      panel.append(retry);
      board.append(panel);
      return;
    }
    const empty = el("div", "todo-state");
    empty.append(el("p", "", "Noch keine Listen vorhanden. Lege links die erste Liste an."));
    board.append(empty);
  }

  function syncToolbar() {
    if (activeFilters) {
      activeFilters.replaceChildren();
      const chips = [];
      const query = state.query.trim();
      if (query) chips.push({ type: "query", label: `Suche: „${query}“` });
      if (state.assignee) {
        const selected = [...(assigneeSelect?.options || [])].find((option) => option.value === state.assignee);
        chips.push({ type: "assignee", label: `Zuständig: ${selected?.textContent || state.assignee}` });
      }
      activeFilters.hidden = chips.length === 0;
      for (const chip of chips) {
        const node = el("span", "todo-filter-chip");
        node.append(document.createTextNode(chip.label));
        const remove = el("button", "todo-filter-chip-remove", "×");
        remove.type = "button";
        remove.dataset.filterClear = chip.type;
        remove.setAttribute("aria-label", `${chip.label} entfernen`);
        node.append(remove);
        activeFilters.append(node);
      }
    }
    if (clearFiltersButton) {
      clearFiltersButton.hidden = !(state.query.trim() || state.assignee);
    }
    if (archiveToggleButton) {
      archiveToggleButton.hidden = state.archivedLists.length === 0;
      archiveToggleButton.textContent = `Archiv (${state.archivedLists.length})`;
      archiveToggleButton.setAttribute("aria-expanded", String(state.showArchive));
    }
    if (listNav) {
      listNav.replaceChildren();
      listNav.hidden = state.lists.length <= 1 || !state.loaded;
      for (const list of state.lists) {
        const button = el("button", "todo-list-nav-btn", list.title);
        button.type = "button";
        button.dataset.listNav = list.id;
        listNav.append(button);
      }
    }
    renderArchivePanel();
  }

  function renderArchivePanel() {
    if (!archivePanel) return;
    const hasArchived = state.archivedLists.length > 0;
    archivePanel.hidden = !(state.showArchive && hasArchived);
    archivePanel.replaceChildren();
    if (archivePanel.hidden) return;
    const head = el("div", "todo-archive-head");
    head.append(el("h3", "", "Archivierte Listen"));
    const close = el("button", "btn btn-quiet btn-small", "Schließen");
    close.type = "button";
    close.dataset.todoAction = "archive-toggle";
    head.append(close);
    archivePanel.append(head);
    const allTodos = state.todos;
    for (const list of state.archivedLists) {
      const row = el("div", "todo-archive-row");
      const count = Number(list.cardCount ?? allTodos.filter((todo) => todo.status === list.id).length);
      row.append(el("span", "todo-archive-title", `${list.title} · ${count} Karte${count === 1 ? "" : "n"}`));
      const actions = el("div", "todo-archive-actions");
      const restore = el("button", "btn btn-outline btn-small", "Wiederherstellen");
      restore.type = "button";
      restore.dataset.todoAction = "restore-list";
      restore.dataset.listId = list.id;
      const remove = el("button", "btn btn-quiet btn-small todo-danger-text", "Endgültig löschen");
      remove.type = "button";
      remove.dataset.todoAction = "delete-list";
      remove.dataset.listId = list.id;
      actions.append(restore, remove);
      row.append(actions);
      archivePanel.append(row);
    }
  }

  function renderBoard() {
    if (!state.loaded) {
      renderBoardState();
      syncToolbar();
      return;
    }
    board.classList.remove("is-loading");
    notifyChange();
    syncToolbar();
    const visible = filteredTodos();
    const isFiltering = Boolean(state.query.trim() || state.assignee);
    board.classList.toggle("is-filtering", isFiltering);

    if (isFiltering && visible.length === 0) {
      board.replaceChildren();
      const empty = el("div", "todo-state todo-filter-empty");
      empty.append(el("p", "", "Keine Karten passen zu den aktiven Filtern."));
      const clear = el("button", "btn btn-outline btn-small", "Filter zurücksetzen");
      clear.type = "button";
      clear.dataset.todoAction = "clear-filters";
      empty.append(clear);
      board.append(empty);
      if (state.focusSelector) {
        const selector = state.focusSelector;
        state.focusSelector = null;
        document.querySelector(selector)?.focus();
      }
      return;
    }

    board.replaceChildren();
    if (!state.lists.length) {
      renderBoardState();
      return;
    }

    for (const list of state.lists) {
      const column = el("section", "todo-list");
      column.dataset.listId = list.id;
      column.setAttribute("aria-label", `Liste ${list.title}`);

      const head = el("div", "todo-list-head");
      const heading = el("h3", "todo-list-title");
      heading.append(document.createTextNode(list.title));
      const count = el("span", "todo-list-count", String(visible.filter((todo) => todo.status === list.id).length));
      heading.append(count);
      head.append(heading);

      const listIndex = state.lists.findIndex((item) => item.id === list.id);
      const menuOpen = state.openListMenuId === list.id;
      const menuButton = el("button", "todo-icon-btn todo-list-menu-btn", "⋯");
      menuButton.type = "button";
      menuButton.dataset.todoAction = "list-menu";
      menuButton.dataset.listId = list.id;
      menuButton.setAttribute("aria-haspopup", "menu");
      menuButton.setAttribute("aria-expanded", String(menuOpen));
      menuButton.setAttribute("aria-label", `Listenmenü „${list.title}“`);
      head.append(menuButton);
      column.append(head);

      const menu = el("div", "todo-list-menu");
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", `Aktionen für Liste „${list.title}“`);
      menu.hidden = !menuOpen;
      menu.append(
        menuItem("Umbenennen", "rename-list", { listId: list.id }),
        menuItem("Nach links", "move-list-left", { listId: list.id, disabled: listIndex <= 0 }),
        menuItem("Nach rechts", "move-list-right", { listId: list.id, disabled: listIndex >= state.lists.length - 1 }),
        menuItem("Archivieren", "archive-list", { listId: list.id }),
        menuItem("Endgültig löschen", "delete-list", { danger: true, listId: list.id, disabled: state.lists.length <= 1 }),
      );
      column.append(menu);

      const cards = el("div", "todo-cards");
      cards.dataset.listId = list.id;
      const items = visible
        .filter((todo) => todo.status === list.id)
        .sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
      if (!items.length && !isFiltering) cards.append(el("p", "todo-empty-hint", "Karten hierher ziehen"));
      for (const todo of items) cards.append(buildCard(todo));
      column.append(cards);
      if (!isFiltering) column.append(buildQuickAdd(list));
      board.append(column);
    }

    if (state.lists.length < 20) {
      const addColumn = el("form", "todo-list-add-form");
      addColumn.noValidate = true;
      addColumn.dataset.todoAction = "add-list-form";
      const input = document.createElement("input");
      input.type = "text";
      input.name = "title";
      input.maxLength = 60;
      input.required = true;
      input.placeholder = "Neue Liste …";
      input.autocomplete = "off";
      input.setAttribute("aria-label", "Name der neuen Liste");
      const button = el("button", "btn btn-outline btn-small todo-add-list-btn", "+ Liste hinzufügen");
      button.type = "submit";
      addColumn.append(input, button);
      let addListPending = false;
      addColumn.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (addListPending) return;
        const title = input.value.trim();
        if (!title) {
          input.focus();
          return;
        }
        addListPending = true;
        button.disabled = true;
        try {
          const result = await api("/admin/api/todo-lists", { method: "POST", body: JSON.stringify({ title }) });
          state.lists.push(result.list);
          renderBoard();
          notify(`Liste „${result.list.title}“ angelegt.`);
          announce(`Liste „${result.list.title}“ angelegt.`);
          const newColumn = board.querySelector(
            `.todo-list[data-list-id="${CSS.escape(result.list.id)}"]`,
          );
          newColumn?.scrollIntoView({ inline: "nearest", block: "nearest" });
          newColumn?.querySelector(".todo-add-card-btn")?.focus({ preventScroll: true });
        } catch (error) {
          notify(errorMessage(error, "Liste konnte nicht angelegt werden."), "error");
        } finally {
          addListPending = false;
          button.disabled = false;
        }
      });
      board.append(addColumn);
    }
    renderAssigneeFilter();
    if (state.drag) restoreDropPlaceholder();
    if (state.focusQuickAddListId) {
      const listId = state.focusQuickAddListId;
      state.focusQuickAddListId = null;
      board.querySelector(
        `.todo-quick-add-form:not([hidden]) input[data-list-id="${CSS.escape(listId)}"]`,
      )?.focus();
    }
    if (state.focusTodoId) {
      const todoId = state.focusTodoId;
      state.focusTodoId = null;
      board.querySelector(`.todo-card[data-todo-id="${CSS.escape(todoId)}"]`)?.focus();
    }
    if (state.focusSelector) {
      const selector = state.focusSelector;
      state.focusSelector = null;
      document.querySelector(selector)?.focus();
    }
  }

  let dragPlaceholder = null;
  let dragTarget = null;
  let autoScrollRaf = null;
  let autoScrollSpeed = 0;

  function stopAutoScroll() {
    if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = null;
    autoScrollSpeed = 0;
  }

  function updateAutoScroll(clientX) {
    const rect = boardWrap.getBoundingClientRect();
    let speed = 0;
    if (clientX < rect.left + AUTO_SCROLL_EDGE && boardWrap.scrollLeft > 0) {
      speed = -Math.ceil(((rect.left + AUTO_SCROLL_EDGE - clientX) / AUTO_SCROLL_EDGE) * 18);
    } else if (
      clientX > rect.right - AUTO_SCROLL_EDGE &&
      boardWrap.scrollLeft + boardWrap.clientWidth < boardWrap.scrollWidth - 1
    ) {
      speed = Math.ceil(((clientX - (rect.right - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE) * 18);
    }
    autoScrollSpeed = speed;
    if (!speed || autoScrollRaf) return;
    const step = () => {
      if (!state.drag?.lifted || !autoScrollSpeed) {
        autoScrollRaf = null;
        return;
      }
      const before = boardWrap.scrollLeft;
      boardWrap.scrollLeft = Math.max(0, before + autoScrollSpeed);
      if (boardWrap.scrollLeft !== before) placeholderFromCurrentDrag();
      autoScrollRaf = requestAnimationFrame(step);
    };
    autoScrollRaf = requestAnimationFrame(step);
  }

  function clearDropPlaceholder() {
    if (dragPlaceholder && dragPlaceholder.parentElement) dragPlaceholder.remove();
    dragPlaceholder = null;
    dragTarget = null;
  }

  function restoreDropPlaceholder() {
    if (!state.drag || !state.drag.lifted) return;
    if (dragTarget && board.contains(dragTarget)) {
      const target = insertionTarget(dragTarget, state.drag.lastY);
      placeDropPlaceholder(target);
    } else {
      const source = board.querySelector(
        `.todo-list[data-list-id="${CSS.escape(state.drag.oldListId)}"] .todo-cards`,
      );
      if (source) placeDropPlaceholder({ cards: source, before: null });
    }
  }

  function placeDropPlaceholder(target) {
    if (!target) return;
    if (!dragPlaceholder) {
      dragPlaceholder = el("div", "todo-drop-placeholder");
      dragPlaceholder.setAttribute("aria-hidden", "true");
    }
    const height = Math.max(44, Math.min(95, state.drag?.rect?.height || 56));
    dragPlaceholder.style.height = `${height}px`;
    if (target.before) target.cards.insertBefore(dragPlaceholder, target.before);
    else target.cards.append(dragPlaceholder);
    dragTarget = target.cards;
  }

  function insertionTarget(cards, pointerY) {
    const cardNodes = [...cards.querySelectorAll(".todo-card:not(.is-drag-source)")];
    for (const node of cardNodes) {
      const rect = node.getBoundingClientRect();
      if (pointerY < rect.top + rect.height / 2) return { cards, before: node };
    }
    return { cards, before: null };
  }

  function cardForPointer(x, y) {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    return element.closest(".todo-cards");
  }

  function beginDrag(event, drag) {
    const card = drag.card;
    const rect = card.getBoundingClientRect();
    const ghost = card.cloneNode(true);
    ghost.classList.add("todo-drag-ghost");
    ghost.classList.remove("is-drag-source");
    ghost.removeAttribute("tabindex");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${rect.width}px`;
    ghost.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    document.body.append(ghost);
    card.classList.add("is-drag-source");
    document.body.classList.add("todo-dragging");
    drag.pending = false;
    drag.lifted = true;
    drag.ghost = ghost;
    drag.rect = rect;
    drag.offsetX = event.clientX - rect.left;
    drag.offsetY = event.clientY - rect.top;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    moveGhost(event.clientX, event.clientY);
  }

  function placeholderFromCurrentDrag() {
    if (!state.drag) return;
    const cards = cardForPointer(state.drag.lastX, state.drag.lastY);
    if (!cards) {
      clearDropPlaceholder();
      return;
    }
    const target = insertionTarget(cards, state.drag.lastY);
    placeDropPlaceholder(target);
  }

  function moveGhost(clientX, clientY) {
    const drag = state.drag;
    drag.lastX = clientX;
    drag.lastY = clientY;
    drag.ghost.style.transform = `translate3d(${clientX - drag.offsetX}px, ${clientY - drag.offsetY}px, 0)`;
    placeholderFromCurrentDrag();
    updateAutoScroll(clientX);
  }

  function finishDrag(commit) {
    const drag = state.drag;
    if (!drag) return;
    stopAutoScroll();
    let target = null;
    if (commit && dragPlaceholder && dragPlaceholder.parentElement) {
      const cards = dragPlaceholder.parentElement;
      const listId = cards.dataset.listId;
      const beforeNode = dragPlaceholder.nextElementSibling;
      const cardsInList = [...cards.querySelectorAll(".todo-card:not(.is-drag-source)")];
      let index = 0;
      if (beforeNode) {
        const beforeCard = beforeNode.closest(".todo-card");
        const found = cardsInList.findIndex((node) => node === beforeCard);
        index = found >= 0 ? found : cardsInList.length;
      } else {
        index = cardsInList.length;
      }
      if (listId) target = { listId, index };
    }
    clearDropPlaceholder();
    drag.ghost.remove();
    drag.card.classList.remove("is-drag-source");
    document.body.classList.remove("todo-dragging");
    state.suppressNextClick = true;
    window.setTimeout(() => {
      state.suppressNextClick = false;
    }, 0);
    state.drag = null;
    if (!target) return;
    const fallback = state.todos.map((todo) => ({ ...todo }));
    const oldListId = drag.oldListId;
    const changedList = target.listId !== oldListId;
    if (changedList) {
      const oldRemaining = visibleIdsForList(oldListId).filter((id) => id !== drag.todo.id);
      applyOrder(oldListId, oldRemaining);
    }
    const targetVisible = visibleIdsForList(target.listId).filter((id) => id !== drag.todo.id);
    const insertAt = Math.min(target.index, targetVisible.length);
    targetVisible.splice(insertAt, 0, drag.todo.id);
    applyOrder(target.listId, targetVisible);
    drag.todo.status = target.listId;
    drag.todo.position = insertAt;
    state.focusTodoId = drag.todo.id;
    renderBoard();
    const title = drag.todo.title;
    const listTitle = state.lists.find((list) => list.id === target.listId)?.title || target.listId;
    queueMove(drag.todo.id, target.listId, insertAt, fallback).then(async (result) => {
      if (result.ok) {
        announce(`„${shortTitle(title)}“ verschoben nach „${listTitle}“, Position ${insertAt + 1}.`);
      } else {
        notify(errorMessage(result.error, "Verschieben fehlgeschlagen."), "error");
        announce("Verschieben fehlgeschlagen. Vorheriger Stand wiederhergestellt.");
        state.focusTodoId = drag.todo.id;
        renderBoard();
      }
    });
  }

  function visibleIdsForList(listId) {
    return filteredTodos()
      .filter((todo) => todo.status === listId)
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map((todo) => todo.id);
  }

  const moveQueues = new Map();

  // Koalesziert schnelle Mehrfach-Moves derselben Karte: der laufende Request
  // nutzt die frische Server-Revision, der letzte Zielwunsch wird danach gesendet.
  function queueMove(todoId, listId, position, fallbackTodos = null) {
    const existing = moveQueues.get(todoId);
    if (existing) {
      existing.queued = { listId, position };
      if (fallbackTodos && !existing.fallback) existing.fallback = fallbackTodos;
      return existing.promise;
    }
    const entry = { queued: null, promise: null, fallback: fallbackTodos };
    moveQueues.set(todoId, entry);
    entry.promise = (async () => {
      let target = { listId, position };
      let ok = true;
      let error = null;
      while (target) {
        const todo = findTodo(todoId);
        if (!todo) {
          ok = false;
          error = new Error("Karte nicht gefunden.");
          break;
        }
        try {
          const result = await api(`/admin/api/todos/${todoId}`, {
            method: "PATCH",
            body: JSON.stringify({ expectedRevision: todo.revision, status: target.listId, position: target.position }),
          });
          if (result?.todo) replaceTodo(result.todo);
        } catch (caught) {
          ok = false;
          error = caught;
          entry.queued = null;
          let refreshed = true;
          try {
            await refresh({ silent: true });
          } catch {
            refreshed = false;
          }
          if (!refreshed && entry.fallback) {
            state.todos = entry.fallback;
            renderBoard();
          }
          break;
        }
        target = entry.queued;
        entry.queued = null;
      }
      if (ok) {
        try {
          await refresh({ silent: true });
        } catch {
          // Optimistischer Stand bleibt; nächster Refresh gleicht ab.
        }
      }
      moveQueues.delete(todoId);
      return { ok, error };
    })();
    return entry.promise;
  }

  // Barrierefreie Alternative zu Drag/Drop: fokussierte Karte mit Pfeiltasten
  // zwischen Listen (links/rechts) und innerhalb einer Liste (hoch/runter) bewegen.
  async function moveTodoByKeyboard(todo, key) {
    const move = computeTodoKeyboardMove({ lists: state.lists, todos: state.todos, todo, key });
    if (!move.ok) {
      notify(move.message, "error");
      announce(move.message);
      return;
    }
    const { targetListId, targetPosition } = move;
    const fallback = state.todos.map((item) => ({ ...item }));
    const previous = { status: todo.status, position: todo.position };
    const oldListId = todo.status;
    if (oldListId !== targetListId) {
      applyOrder(oldListId, visibleIdsForList(oldListId).filter((id) => id !== todo.id));
    }
    const targetVisible = visibleIdsForList(targetListId).filter((id) => id !== todo.id);
    const insertAt = Math.min(targetPosition, targetVisible.length);
    targetVisible.splice(insertAt, 0, todo.id);
    applyOrder(targetListId, targetVisible);
    todo.status = targetListId;
    todo.position = insertAt;
    state.focusTodoId = todo.id;
    renderBoard();
    const listTitle = state.lists.find((list) => list.id === targetListId)?.title || targetListId;
    const result = await queueMove(todo.id, targetListId, insertAt, fallback);
    state.focusTodoId = todo.id;
    renderBoard();
    if (result.ok) {
      notify(`„${shortTitle(todo.title)}“ verschoben nach „${listTitle}“ (Position ${insertAt + 1}).`);
      announce(`„${shortTitle(todo.title)}“ verschoben nach „${listTitle}“, Position ${insertAt + 1}.`);
    } else {
      notify(errorMessage(result.error, "Verschieben fehlgeschlagen."), "error");
      announce("Verschieben fehlgeschlagen. Vorheriger Stand wiederhergestellt.");
      void previous;
    }
  }

  function startPointerDrag(event, todo, card) {
    if (state.query.trim() || state.assignee) return;
    if (!todo) return;
    const isTouch = event.pointerType === "touch";
    if (event.button !== undefined && event.button !== 0 && !isTouch) return;
    state.drag = {
      pending: true,
      lifted: false,
      pointerId: event.pointerId,
      todo,
      card,
      oldListId: todo.status,
      startX: event.clientX,
      startY: event.clientY,
      timer: null,
      isTouch,
    };
    if (isTouch) {
      state.drag.timer = window.setTimeout(() => {
        if (!state.drag || !state.drag.pending) return;
        const drag = state.drag;
        drag.timer = null;
        beginDrag(
          { clientX: drag.lastX ?? drag.startX, clientY: drag.lastY ?? drag.startY },
          drag,
        );
        navigator.vibrate?.(8);
      }, TOUCH_HOLD_MS);
    }
  }

  board.addEventListener("pointerdown", (event) => {
    state.suppressNextClick = false;
    if (state.drag) return;
    if (event.target.closest(".todo-card-menu-btn, .todo-card-menu, .todo-quick-add, .todo-list-menu, input, button, textarea, select")) return;
    const card = event.target.closest(".todo-card");
    if (!card) return;
    startPointerDrag(event, findTodo(card.dataset.todoId), card);
  });

  window.addEventListener("pointermove", (event) => {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (drag.pending) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > TOUCH_SLOP_PX) {
        if (drag.isTouch) {
          clearTimeout(drag.timer);
          state.drag = null;
          return;
        }
        clearTimeout(drag.timer);
        drag.timer = null;
        beginDrag(event, drag);
        return;
      }
      return;
    }
    if (drag.lifted) {
      event.preventDefault();
      moveGhost(event.clientX, event.clientY);
    }
  }, { passive: false });

  window.addEventListener("pointerup", (event) => {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.pending) {
      clearTimeout(drag.timer);
      state.drag = null;
      return;
    }
    if (!drag.lifted) {
      clearTimeout(drag.timer);
      state.drag = null;
      return;
    }
    finishDrag(true);
  });

  window.addEventListener("pointercancel", (event) => {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    clearTimeout(drag.timer);
    stopAutoScroll();
    if (drag.pending || !drag.lifted) {
      state.drag = null;
      return;
    }
    finishDrag(false);
  });

  board.addEventListener("keydown", (event) => {
    const card = event.target.closest(".todo-card");
    if (!card) return;
    if (event.target.closest(".todo-card-menu")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const todo = findTodo(card.dataset.todoId);
      if (todo) openDialog(todo);
      return;
    }
    if (event.key === "m" || event.key === "M") {
      const todo = findTodo(card.dataset.todoId);
      if (todo) {
        event.preventDefault();
        state.openCardMenuId = state.openCardMenuId === todo.id ? null : todo.id;
        state.openListMenuId = null;
        state.focusSelector = `[data-todo-action="card-edit"][data-todo-id="${CSS.escape(todo.id)}"]`;
        renderBoard();
      }
      return;
    }
    if (
      ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key) &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      const todo = findTodo(card.dataset.todoId);
      if (todo) moveTodoByKeyboard(todo, event.key);
    }
  });

  board.addEventListener("contextmenu", (event) => {
    if (state.drag?.lifted || state.drag?.isTouch) event.preventDefault();
  });

  document.addEventListener(
    "touchmove",
    (event) => {
      if (state.drag?.lifted) event.preventDefault();
    },
    { passive: false },
  );

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (dialog?.open) return;
    if (!state.openListMenuId && !state.openCardMenuId) return;
    const listId = state.openListMenuId;
    const todoId = state.openCardMenuId;
    state.openListMenuId = null;
    state.openCardMenuId = null;
    state.focusSelector = listId
      ? `[data-todo-action="list-menu"][data-list-id="${CSS.escape(listId)}"]`
      : `[data-todo-action="card-menu"][data-todo-id="${CSS.escape(todoId)}"]`;
    renderBoard();
  });

  async function toggleListOrder(listId, direction) {
    const index = state.lists.findIndex((list) => list.id === listId);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= state.lists.length) return;
    const item = state.lists[index];
    const previous = state.lists.map((list) => ({ ...list }));
    state.lists.splice(index, 1);
    state.lists.splice(nextIndex, 0, item);
    state.openListMenuId = null;
    renderBoard();
    try {
      await api(`/admin/api/todo-lists/${encodeURIComponent(listId)}`, {
        method: "PATCH",
        body: JSON.stringify({ position: nextIndex, expectedRevision: item.revision }),
      });
      await refresh({ silent: true });
      announce(`Liste „${item.title}“ verschoben.`);
    } catch (error) {
      state.lists = previous;
      await refresh({ silent: true }).catch(() => renderBoard());
      notify(errorMessage(error, "Liste konnte nicht verschoben werden."), "error");
      announce("Liste konnte nicht verschoben werden.");
    }
  }

  function startListRename(list, column) {
    const head = column?.querySelector(".todo-list-head");
    if (!head || head.querySelector(".todo-list-rename-form")) return;
    head.replaceChildren();
    const form = el("form", "todo-list-rename-form");
    form.noValidate = true;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 60;
    input.value = list.title;
    input.required = true;
    input.setAttribute("aria-label", "Neuer Listenname");
    const save = el("button", "btn btn-ink btn-small", "OK");
    save.type = "submit";
    form.append(input, save);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) {
        input.focus();
        return;
      }
      save.disabled = true;
      try {
        const result = await api(`/admin/api/todo-lists/${encodeURIComponent(list.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ title, expectedRevision: list.revision }),
        });
        const index = state.lists.findIndex((item) => item.id === list.id);
        if (index >= 0) state.lists[index] = result.list;
        renderBoard();
        notify("Liste umbenannt.");
        announce(`Liste umbenannt in „${result.list.title}“.`);
      } catch (error) {
        notify(errorMessage(error, "Liste konnte nicht umbenannt werden."), "error");
        input.focus();
      } finally {
        save.disabled = false;
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        state.focusSelector = `[data-todo-action="list-menu"][data-list-id="${CSS.escape(list.id)}"]`;
        renderBoard();
      }
    });
    head.append(form);
    input.focus();
    input.select();
  }

  async function archiveList(list) {
    if (!confirm(`Liste „${list.title}“ archivieren? Die Karten bleiben erhalten und können wiederhergestellt werden.`)) return;
    try {
      await api(`/admin/api/todo-lists/${encodeURIComponent(list.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: true, expectedRevision: list.revision }),
      });
      state.openListMenuId = null;
      state.openQuickAdds.delete(list.id);
      await refresh({ silent: true });
      notify(`Liste „${list.title}“ archiviert.`);
      announce(`Liste „${list.title}“ archiviert. Wiederherstellen über das Archiv möglich.`);
    } catch (error) {
      notify(errorMessage(error, "Liste konnte nicht archiviert werden."), "error");
      await refresh({ silent: true }).catch(() => {});
    }
  }

  async function restoreList(list) {
    try {
      await api(`/admin/api/todo-lists/${encodeURIComponent(list.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: false, expectedRevision: list.revision }),
      });
      await refresh({ silent: true });
      notify(`Liste „${list.title}“ wiederhergestellt.`);
      announce(`Liste „${list.title}“ wiederhergestellt.`);
      state.focusSelector = `[data-todo-action="list-menu"][data-list-id="${CSS.escape(list.id)}"]`;
      renderBoard();
    } catch (error) {
      notify(errorMessage(error, "Liste konnte nicht wiederhergestellt werden."), "error");
      await refresh({ silent: true }).catch(() => {});
    }
  }

  async function deleteList(list) {
    const first = state.lists.find((item) => item.id !== list.id && !item.archived_at) || state.lists.find((item) => item.id !== list.id);
    if (!first) {
      notify("Mindestens eine Liste muss bestehen bleiben.", "error");
      return;
    }
    const count = state.todos.filter((todo) => todo.status === list.id).length;
    const message =
      `Liste „${list.title}“ endgültig löschen?` +
      (count
        ? ` ${count} Karte${count === 1 ? "" : "n"} ${count === 1 ? "wird" : "werden"} nach „${first.title}“ verschoben.`
        : "") +
      " Das kann nicht rückgängig gemacht werden.";
    if (!confirm(message)) return;
    try {
      await api(`/admin/api/todo-lists/${encodeURIComponent(list.id)}`, { method: "DELETE" });
      state.openListMenuId = null;
      await refresh({ silent: true });
      notify(count ? `Liste gelöscht, ${count} Karte${count === 1 ? "" : "n"} nach „${first.title}“ verschoben.` : "Liste gelöscht.");
      announce(`Liste „${list.title}“ gelöscht.`);
    } catch (error) {
      notify(errorMessage(error, "Liste konnte nicht gelöscht werden."), "error");
      await refresh({ silent: true }).catch(() => {});
    }
  }

  async function deleteCard(todo) {
    if (!confirm(`Karte „${todo.title}“ wirklich löschen?`)) return;
    try {
      await api(`/admin/api/todos/${todo.id}`, { method: "DELETE" });
      state.todos = state.todos.filter((item) => item.id !== todo.id);
      state.openCardMenuId = null;
      state.focusTodoId = null;
      if (state.editingId === todo.id) {
        state.editingId = null;
        dialog?.close();
      }
      renderBoard();
      notify("Karte gelöscht.");
      announce(`Karte „${shortTitle(todo.title)}“ gelöscht.`);
    } catch (error) {
      notify(errorMessage(error, "Löschen fehlgeschlagen."), "error");
    }
  }

  function clearFilters() {
    state.query = "";
    state.assignee = "";
    if (searchInput) searchInput.value = "";
    if (assigneeSelect) assigneeSelect.value = "";
    renderBoard();
    announce("Filter zurückgesetzt.");
  }

  async function handleAction(button, event) {
    const action = button.dataset.todoAction;
    if (!action) return false;
    const listId = button.dataset.listId || button.closest(".todo-list")?.dataset.listId;
    const list =
      state.lists.find((item) => item.id === listId) || state.archivedLists.find((item) => item.id === listId);
    const todoId = button.dataset.todoId || button.closest(".todo-card")?.dataset.todoId;
    const todo = todoId ? findTodo(todoId) : null;
    if (action === "quick-open" && listId) {
      state.openQuickAdds.add(listId);
      state.focusQuickAddListId = listId;
      const wrapper = button.closest(".todo-quick-add");
      const form = wrapper?.querySelector(".todo-quick-add-form");
      if (form) {
        button.hidden = true;
        form.hidden = false;
        form.querySelector("input")?.focus();
      }
      return true;
    }
    if (action === "list-menu" && list) {
      event?.stopPropagation();
      const opening = state.openListMenuId !== list.id;
      state.openListMenuId = opening ? list.id : null;
      state.openCardMenuId = null;
      if (opening) state.focusSelector = `[data-todo-action="rename-list"][data-list-id="${CSS.escape(list.id)}"]`;
      else state.focusSelector = `[data-todo-action="list-menu"][data-list-id="${CSS.escape(list.id)}"]`;
      renderBoard();
      return true;
    }
    if (action === "card-menu" && todo) {
      event?.stopPropagation();
      const opening = state.openCardMenuId !== todo.id;
      state.openCardMenuId = opening ? todo.id : null;
      state.openListMenuId = null;
      if (opening) state.focusSelector = `[data-todo-action="card-edit"][data-todo-id="${CSS.escape(todo.id)}"]`;
      else state.focusSelector = `[data-todo-action="card-menu"][data-todo-id="${CSS.escape(todo.id)}"]`;
      renderBoard();
      return true;
    }
    if (action === "card-edit" && todo) {
      state.openCardMenuId = null;
      openDialog(todo);
      return true;
    }
    if (action === "card-delete" && todo) {
      state.openCardMenuId = null;
      await deleteCard(todo);
      return true;
    }
    if (action === "rename-list" && list) {
      state.openListMenuId = null;
      renderBoard();
      const column = board.querySelector(`.todo-list[data-list-id="${CSS.escape(list.id)}"]`);
      if (column) startListRename(list, column);
      return true;
    }
    if (action === "move-list-left" && list) {
      await toggleListOrder(list.id, -1);
      return true;
    }
    if (action === "move-list-right" && list) {
      await toggleListOrder(list.id, 1);
      return true;
    }
    if (action === "archive-list" && list) {
      await archiveList(list);
      return true;
    }
    if (action === "restore-list" && list) {
      await restoreList(list);
      return true;
    }
    if (action === "delete-list" && list) {
      await deleteList(list);
      return true;
    }
    if (action === "clear-filters") {
      clearFilters();
      return true;
    }
    if (action === "archive-toggle") {
      state.showArchive = !state.showArchive;
      syncToolbar();
      return true;
    }
    if (action === "retry-load") {
      try {
        await refresh();
        announce("Board neu geladen.");
      } catch {
        // Fehleranzeige bleibt stehen.
      }
      return true;
    }
    return false;
  }

  board.addEventListener("click", async (event) => {
    const actionButton = event.target.closest("[data-todo-action]");
    if (actionButton) {
      if (await handleAction(actionButton, event)) return;
      return;
    }
    const card = event.target.closest(".todo-card");
    if (!card || state.drag) return;
    if (state.suppressNextClick) {
      state.suppressNextClick = false;
      return;
    }
    const todo = findTodo(card.dataset.todoId);
    if (todo) openDialog(todo);
  });

  toolbar?.addEventListener("click", async (event) => {
    const clearChip = event.target.closest("[data-filter-clear]");
    if (clearChip) {
      if (clearChip.dataset.filterClear === "query") {
        state.query = "";
        if (searchInput) searchInput.value = "";
      } else {
        state.assignee = "";
        if (assigneeSelect) assigneeSelect.value = "";
      }
      renderBoard();
      return;
    }
    const navButton = event.target.closest("[data-list-nav]");
    if (navButton) {
      const column = board.querySelector(`.todo-list[data-list-id="${CSS.escape(navButton.dataset.listNav)}"]`);
      column?.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        inline: "start",
        block: "nearest",
      });
      column?.querySelector(".todo-card, .todo-add-card-btn")?.focus({ preventScroll: true });
      return;
    }
    const actionButton = event.target.closest("[data-todo-action]");
    if (actionButton) await handleAction(actionButton, event);
  });

  archivePanel?.addEventListener("click", async (event) => {
    const actionButton = event.target.closest("[data-todo-action]");
    if (actionButton) await handleAction(actionButton, event);
  });

  document.addEventListener("click", (event) => {
    if (!state.openListMenuId && !state.openCardMenuId) return;
    if (event.target.closest(".todo-list-menu, .todo-card-menu, [data-todo-action='list-menu'], [data-todo-action='card-menu']")) return;
    const listId = state.openListMenuId;
    const todoId = state.openCardMenuId;
    state.openListMenuId = null;
    state.openCardMenuId = null;
    void listId;
    void todoId;
    renderBoard();
  });

  // ---------------------------------------------------------------------
  // Filter
  // ---------------------------------------------------------------------
  const searchInput = document.querySelector("#todo-search");
  const assigneeSelect = document.querySelector("#todo-filter-assignee");
  searchInput?.addEventListener("input", () => {
    state.query = searchInput.value;
    renderBoard();
  });
  assigneeSelect?.addEventListener("change", () => {
    state.assignee = assigneeSelect.value;
    renderBoard();
  });

  function renderAssigneeFilter() {
    if (!assigneeSelect) return;
    const names = new Map();
    for (const todo of state.todos) {
      const name = (todo.assignee || "").trim();
      if (name) names.set(name.toLowerCase(), name);
    }
    const current = state.assignee;
    assigneeSelect.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "Alle Zuständigen";
    assigneeSelect.append(all);
    for (const name of [...names.values()].sort((a, b) => a.localeCompare(b, "de"))) {
      const option = document.createElement("option");
      option.value = name.toLowerCase();
      option.textContent = name;
      assigneeSelect.append(option);
    }
    if (state.todos.some((todo) => !(todo.assignee || "").trim())) {
      const none = document.createElement("option");
      none.value = "__none__";
      none.textContent = "Ohne Zuständigkeit";
      assigneeSelect.append(none);
    }
    assigneeSelect.value = current || "";
    if (assigneeSelect.value !== current) state.assignee = assigneeSelect.value;
  }

  // ---------------------------------------------------------------------
  // Detail-Dialog
  // ---------------------------------------------------------------------
  const dialog = document.querySelector("#todo-dialog");
  const form = document.querySelector("#todo-edit-form");
  const dialogProgress = document.querySelector("#todo-dialog-progress");

  function dialogInput(name) {
    return form?.elements?.[name];
  }

  function openDialog(todo) {
    if (!dialog || !form) return;
    state.editingId = todo.id;
    state.dialogChecklist = (todo.checklist || []).map((item) => ({ ...item }));
    const dialogTitle = document.querySelector("#todo-dialog-title");
    if (dialogTitle) dialogTitle.textContent = todo.title;
    renderBoard();

    dialogInput("title").value = todo.title || "";
    dialogInput("details").value = todo.details || "";
    dialogInput("assignee").value = todo.assignee || "";
    dialogInput("due_date").value = todo.due_date || "";
    dialogInput("priority").value = todo.priority || "medium";

    const listSelect = dialogInput("status");
    listSelect.replaceChildren();
    for (const list of state.lists) {
      const option = document.createElement("option");
      option.value = list.id;
      option.textContent = list.title;
      listSelect.append(option);
    }
    if (!state.lists.some((list) => list.id === todo.status) && state.lists[0]) {
      const option = document.createElement("option");
      option.value = state.lists[0].id;
      option.textContent = state.lists[0].title;
      listSelect.append(option);
      listSelect.value = state.lists[0].id;
    } else {
      listSelect.value = todo.status;
    }

    const datalist = document.querySelector("#todo-assignee-suggestions");
    if (datalist) {
      datalist.replaceChildren();
      const suggestions = new Set();
      for (const value of getActorSuggestions() || []) {
        if (value) suggestions.add(value);
      }
      for (const item of state.todos) {
        if (item.assignee) suggestions.add(item.assignee);
      }
      for (const value of [...suggestions].sort((a, b) => a.localeCompare(b, "de"))) {
        const option = document.createElement("option");
        option.value = value;
        datalist.append(option);
      }
    }

    for (const checkbox of form.querySelectorAll('input[name="labels"]')) {
      checkbox.checked = (todo.labels || []).includes(checkbox.value);
    }
    renderDialogChecklist();
    setMessage("#todo-dialog-message", "");
    if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
    dialogInput("title")?.focus();
  }

  function renderDialogProgress() {
    if (!dialogProgress) return;
    const total = state.dialogChecklist.length;
    const done = state.dialogChecklist.filter((item) => item.done).length;
    dialogProgress.textContent = total ? `${done}/${total} erledigt` : "Noch keine Punkte";
  }

  function renderDialogChecklist() {
    const list = document.querySelector("#todo-checklist-list");
    if (!list) return;
    list.replaceChildren();
    for (const item of state.dialogChecklist) {
      const li = el("li", `todo-checklist-item${item.done ? " is-done" : ""}`);
      li.dataset.checklistId = item.id;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(item.done);
      checkbox.setAttribute("aria-label", `${item.text} erledigt`);
      checkbox.addEventListener("change", () => {
        item.done = checkbox.checked;
        li.classList.toggle("is-done", item.done);
        const todo = findTodo(state.editingId);
        if (todo) {
          todo.checklist = state.dialogChecklist.map((entry) => ({ ...entry, done: Boolean(entry.done) }));
          renderBoard();
        }
        renderDialogProgress();
        saveDialog({ quiet: true }).then(() => renderDialogChecklist());
      });
      const text = el("span", "todo-checklist-text", item.text);
      const remove = el("button", "todo-checklist-remove", "✕");
      remove.type = "button";
      remove.setAttribute("aria-label", `„${item.text}“ löschen`);
      remove.addEventListener("click", () => {
        state.dialogChecklist = state.dialogChecklist.filter((entry) => entry.id !== item.id);
        const todo = findTodo(state.editingId);
        if (todo) {
          todo.checklist = state.dialogChecklist.map((entry) => ({ ...entry, done: Boolean(entry.done) }));
          renderBoard();
        }
        renderDialogChecklist();
        saveDialog({ quiet: true }).then(() => renderDialogChecklist());
      });
      li.append(checkbox, text, remove);
      list.append(li);
    }
    renderDialogProgress();
  }

  let dialogSaveChain = Promise.resolve();
  async function saveDialog({ quiet = false } = {}) {
    const payload = collectDialogPayload();
    if (!payload.title.trim()) {
      setMessage("#todo-dialog-message", "Titel fehlt.", "error");
      if (!quiet) dialogInput("title").focus();
      return false;
    }
    const todo = findTodo(state.editingId);
    if (!todo) return false;
    const runSave = async () => {
      try {
        const result = await api(`/admin/api/todos/${todo.id}`, {
          method: "PATCH",
          body: JSON.stringify({ ...payload, expectedRevision: todo.revision }),
        });
        if (result?.todo) replaceTodo(result.todo);
        if (!quiet) {
          notify("Karte gespeichert.");
          announce(`Karte „${payload.title.trim()}“ gespeichert.`);
          dialog?.close();
          state.editingId = null;
          renderBoard();
        } else {
          setMessage("#todo-dialog-message", "");
        }
        renderBoard();
        return true;
      } catch (error) {
        if (error?.status === 409) {
          await refresh({ silent: true });
          const fresh = findTodo(todo.id);
          if (fresh && dialog?.open) openDialog(fresh);
          setMessage(
            "#todo-dialog-message",
            "Diese Karte wurde zwischenzeitlich geändert. Aktueller Stand wurde geladen – bitte prüfen und erneut speichern.",
            "error",
          );
          notify("Konflikt: Karte wurde zwischenzeitlich geändert, Stand neu geladen.", "error");
          announce("Konflikt: Karte wurde zwischenzeitlich geändert. Aktueller Stand geladen.");
          return false;
        }
        setMessage("#todo-dialog-message", errorMessage(error, "Speichern fehlgeschlagen."), "error");
        return false;
      }
    };
    const result = dialogSaveChain.then(runSave, runSave);
    dialogSaveChain = result.catch(() => false);
    return result;
  }

  function collectDialogPayload() {
    const payload = {
      title: dialogInput("title").value,
      details: dialogInput("details").value,
      assignee: dialogInput("assignee").value,
      due_date: dialogInput("due_date").value || null,
      priority: dialogInput("priority").value,
      status: dialogInput("status").value,
      labels: [...form.querySelectorAll('input[name="labels"]:checked')].map((input) => input.value),
      checklist: state.dialogChecklist.map((item) => ({ id: item.id, text: item.text, done: Boolean(item.done) })),
    };
    return payload;
  }

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      await saveDialog();
    } finally {
      if (button) button.disabled = false;
    }
  });

  const checklistAddInput = document.querySelector('#todo-checklist-add-form input[name="checklist_text"]');
  function addChecklistItem() {
    if (!checklistAddInput) return;
    const input = checklistAddInput;
    const text = input.value.trim();
    if (!text) {
      input.focus();
      return;
    }
    state.dialogChecklist.push({ id: "", text, done: false });
    input.value = "";
    renderDialogChecklist();
    saveDialog({ quiet: true }).then(() => {
      renderDialogChecklist();
      input.focus();
    });
  }
  document.querySelector("#todo-checklist-add-button")?.addEventListener("click", addChecklistItem);
  checklistAddInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addChecklistItem();
    }
  });

  document.querySelector("#todo-dialog-close")?.addEventListener("click", () => dialog?.close());
  dialog?.addEventListener("close", () => {
    if (state.editingId) {
      state.focusTodoId = state.editingId;
      state.editingId = null;
      renderBoard();
    }
  });
  document.querySelector("#todo-delete")?.addEventListener("click", async () => {
    const todo = findTodo(state.editingId);
    if (!todo) return;
    await deleteCard(todo);
  });

  // ---------------------------------------------------------------------
  // Daten laden
  // ---------------------------------------------------------------------
  async function refresh({ silent = false } = {}) {
    if (!state.loaded) {
      state.loading = true;
      state.loadError = "";
      renderBoard();
    }
    try {
      const data = await api("/admin/api/todos");
      state.lists = data.lists || [];
      state.archivedLists = data.archivedLists || [];
      state.todos = data.todos || [];
      state.loaded = true;
      state.loading = false;
      state.loadError = "";
      renderBoard();
      if (!silent) notify("");
    } catch (error) {
      state.loading = false;
      if (!state.loaded) state.loadError = errorMessage(error, "Todos konnten nicht geladen werden.");
      renderBoard();
      if (!silent) notify(errorMessage(error, "Todos konnten nicht geladen werden."), "error");
      throw error;
    }
  }

  function openCard(id) {
    const todo = findTodo(id);
    if (todo) openDialog(todo);
  }

  function getSnapshot() {
    return {
      lists: state.lists,
      todos: state.todos,
    };
  }

  renderBoard();
  return { refresh, openCard, getSnapshot };
}

export { createTodoBoard };
