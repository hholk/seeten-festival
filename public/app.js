import { festival, program } from "./program.js";

export const STORAGE_KEYS = {
  saved: "seeten-festival:saved:v1",
  personal: "seeten-festival:personal:v1",
};

export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("de")
    .trim();
}

export function sanitizeId(value) {
  const umlauts = { ä: "ae", ö: "oe", ü: "ue", ß: "ss" };
  return String(value ?? "")
    .toLocaleLowerCase("de")
    .replace(/[äöüß]/g, (letter) => umlauts[letter])
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function createPersonalId(title, existingIds = []) {
  const base = sanitizeId(title) || "mein-punkt";
  let id = `eigenes-${base}`;
  let suffix = 2;
  while (existingIds.includes(id)) {
    id = `eigenes-${base}-${suffix}`;
    suffix += 1;
  }
  return id;
}

export function validateDraft(draft, existingIds = []) {
  const title = String(draft.title ?? "").trim();
  const category = String(draft.category ?? "").trim();
  if (title.length < 2) return { ok: false, error: "Bitte gib einen Titel mit mindestens zwei Zeichen ein." };
  if (!category) return { ok: false, error: "Bitte gib eine Kategorie ein." };
  return {
    ok: true,
    item: {
      id: createPersonalId(title, existingIds),
      title: title.slice(0, 80),
      day: String(draft.day ?? "").trim().slice(0, 40),
      time: String(draft.time ?? "").trim().slice(0, 40),
      category: category.slice(0, 40),
      place: String(draft.place ?? "").trim().slice(0, 80),
      description: String(draft.description ?? "").trim().slice(0, 240),
      status: "persönlich",
      personal: true,
    },
  };
}

export function getCategories(items) {
  return [...new Set(items.map((item) => item.category).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "de"),
  );
}

export function getDays(items) {
  return [...new Set(items.map((item) => item.day).filter(Boolean))];
}

export function filterProgram(items, filters = {}) {
  const query = normalizeText(filters.query);
  const category = filters.category ?? "all";
  const day = filters.day ?? "all";
  return items.filter((item) => {
    if (category !== "all" && item.category !== category) return false;
    if (day !== "all" && item.day !== day) return false;
    if (!query) return true;
    return [item.title, item.description, item.place, item.category, item.day, item.time]
      .map(normalizeText)
      .some((value) => value.includes(query));
  });
}

export function parseStoredList(raw) {
  try {
    const value = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export function parsePersonalItems(raw) {
  try {
    const value = JSON.parse(raw ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.title === "string" &&
        typeof item.category === "string",
    );
  } catch {
    return [];
  }
}

export function parseImport(raw, allowedIds) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Die Datei enthält kein gültiges JSON." };
  }
  const values = Array.isArray(payload) ? payload : payload?.saved;
  if (!Array.isArray(values)) return { ok: false, error: "Erwartet wird eine Liste gespeicherter Programmpunkte." };
  const allowed = new Set(allowedIds);
  const ids = values.map((entry) => (typeof entry === "string" ? entry : entry?.id));
  const valid = [...new Set(ids.filter((id) => typeof id === "string" && allowed.has(id)))];
  if (values.length > 0 && valid.length === 0) {
    return { ok: false, error: "Die Datei enthält keine bekannten Programmpunkte." };
  }
  return { ok: true, ids: valid };
}

class Store {
  constructor(storage) {
    this.storage = storage;
    this.available = Boolean(storage);
  }

  read(key, fallback = []) {
    if (!this.available) return fallback;
    try {
      return this.storage.getItem(key);
    } catch {
      this.available = false;
      return null;
    }
  }

  write(key, value) {
    if (!this.available) return false;
    try {
      this.storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
}

function mount() {
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];

  const storage = new Store(window.localStorage);
  let saved = new Set(parseStoredList(storage.read(STORAGE_KEYS.saved, "[]")));
  let personal = parsePersonalItems(storage.read(STORAGE_KEYS.personal, "[]"));
  let editingId = null;
  const filters = { query: "", category: "all", day: "all" };
  const allItems = () => [...program, ...personal];
  const currentItem = (id) => allItems().find((item) => item.id === id);

  const programList = $("#program-list");
  const dayChips = $("#day-chips");
  const categoryChips = $(".filter-group");
  const programSearch = $("#program-search");
  const savedList = $("#saved-list");
  const savedCount = $("#saved-count");
  const resultCount = $("#result-count");
  const emptyState = $("#empty-state");
  const demoNote = $("#demo-note");
  const importMessage = $("#import-message");
  const dialog = $("#editor-dialog");
  const form = $("#editor-form");
  const formError = $("#form-error");
  const editorTitle = $("#editor-title");
  const saveEditor = $("#save-editor");

  function persist() {
    storage.write(STORAGE_KEYS.saved, JSON.stringify([...saved]));
    storage.write(STORAGE_KEYS.personal, JSON.stringify(personal));
  }

  function setText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
  }

  function populateFestival() {
    document.title = festival.name;
    setText("festival-name", festival.name);
    setText("festival-claim", festival.claim);
    setText("festival-dates", festival.dates || "Termin offen");
    setText("festival-location", festival.location || "Ort offen");
    setText("festival-status", festival.status || "In Vorbereitung");
    setText("festival-intro", festival.intro);
    demoNote.hidden = !program.every((item) => item.example === true);
  }

  function createChip(label, value, active, onClick, kind = "") {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip${active ? " is-active" : ""}`;
    chip.dataset.value = value;
    if (kind) chip.dataset.kind = kind;
    chip.textContent = label;
    chip.addEventListener("click", onClick);
    return chip;
  }

  function renderFilters() {
    const categories = getCategories(allItems());
    categoryChips.replaceChildren(
      createChip("Alle", "all", filters.category === "all", () => {
        filters.category = "all";
        render();
      }, "category"),
      ...categories.map((category) =>
        createChip(category, category, filters.category === category, () => {
          filters.category = category;
          render();
        }, "category"),
      ),
    );

    const days = getDays(allItems());
    dayChips.replaceChildren(
      ...(days.length > 1
        ? [
            createChip("Alle Tage", "all", filters.day === "all", () => {
              filters.day = "all";
              render();
            }, "day"),
            ...days.map((day) =>
              createChip(day, day, filters.day === day, () => {
                filters.day = day;
                render();
              }, "day"),
            ),
          ]
        : []),
    );
  }

  function createMeta(label, value) {
    const span = document.createElement("span");
    span.textContent = value ? `${label}: ${value}` : `${label} offen`;
    return span;
  }

  function createCard(item) {
    const article = document.createElement("article");
    article.className = `program-card${item.personal ? " is-personal" : ""}`;
    article.dataset.id = item.id;

    const top = document.createElement("div");
    top.className = "card-top";
    const category = document.createElement("span");
    category.className = "card-category";
    category.textContent = item.category;
    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "card-save";
    saveButton.setAttribute("aria-label", `${item.title} zum Merkzettel hinzufügen`);
    saveButton.setAttribute("aria-pressed", String(saved.has(item.id)));
    saveButton.textContent = saved.has(item.id) ? "★" : "☆";
    saveButton.addEventListener("click", () => toggleSaved(item.id));
    top.append(category, saveButton);

    const title = document.createElement("h3");
    title.textContent = item.title;

    const description = document.createElement("p");
    description.className = "card-description";
    description.textContent = item.description || "Beschreibung folgt.";

    const meta = document.createElement("div");
    meta.className = "card-meta";
    meta.append(
      createMeta("Tag", item.day || "offen"),
      createMeta("Zeit", item.time || "offen"),
      createMeta("Ort", item.place || "offen"),
    );

    article.append(top, title, description, meta);

    if (item.personal) {
      const actions = document.createElement("div");
      actions.className = "card-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "text-button";
      edit.textContent = "Bearbeiten";
      edit.addEventListener("click", () => openEditor(item));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "text-button danger";
      remove.textContent = "Entfernen";
      remove.addEventListener("click", () => removePersonal(item.id));
      actions.append(edit, remove);
      article.append(actions);
    }
    return article;
  }

  function renderProgram() {
    const visible = filterProgram(allItems(), filters);
    programList.replaceChildren(...visible.map(createCard));
    resultCount.textContent =
      visible.length === 1
        ? "1 Programmpunkt sichtbar"
        : `${visible.length} Programmpunkte sichtbar`;
    emptyState.hidden = visible.length > 0;
    programList.hidden = visible.length === 0;
  }

  function renderSaved() {
    const items = allItems().filter((item) => saved.has(item.id));
    savedCount.hidden = items.length === 0;
    if (items.length === 0) savedCount.textContent = "0";
    else if (items.length === 1) savedCount.textContent = "1";
    else savedCount.textContent = `${items.length} gespeichert`;
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "saved-empty";
      empty.textContent =
        "Noch nichts gespeichert. Tippe im Programm auf den Stern, um einen Punkt hier zu sammeln.";
      savedList.replaceChildren(empty);
      return;
    }
    savedList.replaceChildren(
      ...items.map((item) => {
        const row = document.createElement("div");
        row.className = "saved-item";
        const info = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = item.title;
        const detail = document.createElement("span");
        detail.textContent = [item.day, item.time].filter((part) => part && part !== "Offen").join(" · ") || "Zeit offen";
        info.append(title, detail);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "saved-remove";
        remove.textContent = "Entfernen";
        remove.addEventListener("click", () => toggleSaved(item.id));
        row.append(info, remove);
        return row;
      }),
    );
  }

  function render() {
    renderFilters();
    renderProgram();
    renderSaved();
  }

  function toggleSaved(id) {
    if (saved.has(id)) saved.delete(id);
    else saved.add(id);
    persist();
    render();
  }

  function removePersonal(id) {
    if (!confirm("Diesen eigenen Programmpunkt wirklich entfernen?")) return;
    const removedCategory = currentItem(id)?.category;
    personal = personal.filter((item) => item.id !== id);
    saved.delete(id);
    if (filters.category === removedCategory) filters.category = "all";
    persist();
    render();
  }

  function openEditor(item = null) {
    editingId = item?.id ?? null;
    form.reset();
    formError.hidden = true;
    editorTitle.textContent = item ? "Programmpunkt bearbeiten" : "Eigenen Programmpunkt hinzufügen";
    saveEditor.textContent = item ? "Speichern" : "Hinzufügen";
    if (item) {
      for (const key of ["title", "day", "time", "category", "place", "description"]) {
        form.elements[key].value = item[key] ?? "";
      }
    }
    if (!dialog.open) dialog.showModal();
    form.elements.title.focus();
  }

  function closeEditor() {
    if (dialog.open) dialog.close();
    editingId = null;
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    const existingIds = personal.map((item) => item.id);
    const result = validateDraft(data, existingIds);
    if (!result.ok) {
      formError.textContent = result.error;
      formError.hidden = false;
      return;
    }
    if (editingId) {
      personal = personal.map((item) => (item.id === editingId ? { ...result.item, id: editingId } : item));
    } else {
      personal.push(result.item);
      saved.add(result.item.id);
    }
    persist();
    closeEditor();
    render();
  });

  $("#open-editor").addEventListener("click", () => openEditor());
  $("#close-editor").addEventListener("click", closeEditor);
  $("#cancel-editor").addEventListener("click", closeEditor);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeEditor();
  });

  programSearch.addEventListener("input", (event) => {
    filters.query = event.target.value;
    renderProgram();
  });

  $("#reset-filters").addEventListener("click", () => {
    filters.query = "";
    filters.category = "all";
    filters.day = "all";
    programSearch.value = "";
    render();
  });

  $("#export-saved").addEventListener("click", () => {
    const payload = JSON.stringify(
      {
        festival: festival.name,
        exportedAt: new Date().toISOString(),
        saved: [...saved].map((id) => currentItem(id)).filter(Boolean),
      },
      null,
      2,
    );
    if (!saved.size) {
      importMessage.textContent = "Dein Merkzettel ist noch leer.";
      importMessage.hidden = false;
      return;
    }
    importMessage.hidden = true;
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "seeten-festival-merkzettel.json";
    link.click();
    URL.revokeObjectURL(url);
  });

  $("#import-saved").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    importMessage.hidden = true;
    if (file.size > 200_000) {
      importMessage.textContent = "Die Datei ist zu groß (maximal 200 KB).";
      importMessage.hidden = false;
      event.target.value = "";
      return;
    }
    const allowedIds = allItems().map((item) => item.id);
    const parsed = parseImport(await file.text(), allowedIds);
    if (!parsed.ok) {
      importMessage.textContent = parsed.error;
    } else {
      saved = new Set(parsed.ids);
      persist();
      render();
      importMessage.textContent = `${parsed.ids.length} gespeicherte Programmpunkte importiert.`;
    }
    importMessage.hidden = false;
    event.target.value = "";
  });

  populateFestival();
  render();
}

if (typeof document !== "undefined" && document.querySelector("#program-list")) {
  mount();
}
