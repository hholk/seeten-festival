const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let state = {
  me: null,
  overview: null,
  invitations: [],
  answers: [],
  todos: [],
  content: {},
  photoAlbum: null,
  newsletter: null,
};

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function fmtDate(value) {
  if (!value) return "–";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    // Keep status error.
  }
  if (!response.ok) {
    const error = new Error(payload.error || `Anfrage fehlgeschlagen (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showError(message) {
  const box = $("#admin-error");
  box.textContent = message;
  box.hidden = !message;
  if (message) {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function showPane(name) {
  $$(".tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    if (active) {
      tab.setAttribute("aria-current", "page");
      $("#pane-title").textContent = tab.textContent;
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else tab.removeAttribute("aria-current");
  });
  $$(".admin-pane").forEach((pane) => {
    pane.hidden = pane.id !== `pane-${name}`;
  });
}

function setMessage(selector, message, type = "ok") {
  const element = $(selector);
  element.textContent = message;
  element.className = `alert${type === "error" ? " alert-error" : type === "ok" ? " alert-ok" : ""}`;
  element.hidden = !message;
}

const campingLabels = {
  zelt: "Zelt",
  camper: "Camper / Van",
  wohnwagen: "Wohnwagen",
  halle: "In der Halle",
  ohne: "Heimschläfer",
  noch_offen: "Noch offen",
};

const foodLabels = {
  alles: "Alles",
  vegetarisch: "Vegetarisch",
  vegan: "Vegan",
  sonstiges: "Sonstiges",
  noch_offen: "Noch offen",
};

function renderBars(containerSelector, counts, labels) {
  const values = Object.keys(labels).map((key) => Number(counts?.[key] || 0));
  const max = Math.max(1, ...values);
  $(containerSelector).replaceChildren(
    ...Object.values(labels).map((label, index) => {
      const li = el("li");
      const bar = el("progress");
      bar.max = max;
      bar.value = values[index];
      bar.setAttribute("aria-label", label);
      li.append(el("span", "", label), bar, el("strong", "", String(values[index])));
      return li;
    }),
  );
}

function renderStats(stats, mailProvider) {
  const cards = [
    ["Personen zugesagt", stats.acceptedPeople, `${stats.acceptedAdults} Erwachsene, ${stats.acceptedChildren} Kinder`],
    ["Zusagen", stats.accepted, `${stats.declined} Absagen`],
    ["Noch offen", stats.undecided, `${stats.invitations} Adressen insgesamt`],
    ["Schlafen vor Ort", stats.camping, "Zusagen mit Schlafplatz"],
  ];
  $("#stats-grid").replaceChildren(
    ...cards.map(([label, value, detail]) => {
      const card = el("div", "kpi");
      card.append(el("small", "", label), el("strong", "", String(value)), el("span", "", detail));
      return card;
    }),
  );

  renderBars("#sleeping-breakdown", stats.campingTypes, campingLabels);
  renderBars("#food-breakdown", stats.foodTypes, foodLabels);
  $("#dietary-notes-summary").textContent = stats.dietaryNotesCount
    ? `${stats.dietaryNotesCount} mit Allergien oder Essenswünschen`
    : "";

  const mailBanner = $("#mail-status-banner");
  mailBanner.textContent = "Der E-Mail-Versand ist nicht eingerichtet. Codes aus den Einladungen funktionieren trotzdem.";
  mailBanner.hidden = mailProvider !== "none";
}

const actionLabels = {
  otp_sent: "Anmeldecode verschickt",
  otp_send_failed: "Versand des Codes fehlgeschlagen",
  guest_login_otp: "Angemeldet",
  guest_login_code: "Mit Einladungscode angemeldet",
  registration_updated: "Anmeldung gespeichert",
  registration_admin_updated: "Anmeldung von der Orga geändert",
  invitation_created: "Einladung erstellt",
  invitation_revoked: "Einladung widerrufen",
  event_updated: "Festivaldaten geändert",
  content_updated: "Inhalte geändert",
  newsletter_sent: "Newsletter verschickt",
  newsletter_unsubscribed: "Newsletter abbestellt",
};

function renderAudit(entries) {
  const list = $("#audit-list");
  if (!entries.length) {
    list.replaceChildren(el("li", "hint", "Noch keine Aktivitäten."));
    return;
  }
  list.replaceChildren(
    ...entries.map((entry) => {
      const li = el("li");
      li.append(
        el("strong", "", actionLabels[entry.action] || entry.action),
        el("span", "", entry.actor),
        el("time", "", fmtDate(entry.created_at)),
      );
      return li;
    }),
  );
}

function partyLabel(item) {
  const adults = Number(item.adults || 1);
  const children = Number(item.children || 0);
  return `${adults} Erw.${children ? `, ${children} Ki.` : ""}`;
}

function statusBadge(attendance) {
  if (attendance === "zugesagt") return el("span", "badge badge-yes", "zugesagt");
  if (attendance === "abgesagt") return el("span", "badge badge-no", "abgesagt");
  return el("span", "badge badge-warn", "noch offen");
}

function renderGuests(invitations) {
  const body = $("#guests-body");
  body.replaceChildren();
  const query = ($("#guest-search")?.value || "").trim().toLowerCase();
  const statusFilter = state.guestFilter || "all";
  $$("#guest-filter button").forEach((button) => {
    const status = button.dataset.status;
    const count = invitations.filter((i) => status === "all" || (!i.revoked_at && (i.attendance || "noch_offen") === status));
    button.querySelector("span").textContent = String(count.length);
    button.setAttribute("aria-pressed", String(status === statusFilter));
  });

  const filtered = invitations.filter((item) => {
    const revoked = Boolean(item.revoked_at || item.revokedAt || item.status === "revoked");
    if (statusFilter !== "all" && (revoked || (item.attendance || "noch_offen") !== statusFilter)) return false;
    if (!query) return true;
    const hay = [
      item.display_name,
      item.name,
      item.email,
      campingLabels[item.camping],
      foodLabels[item.food_preference],
      item.food_notes,
      item.notes,
      item.arrival,
      item.departure,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(query);
  });

  if (!filtered.length) {
    const tr = el("tr");
    const td = el("td", "hint", invitations.length ? "Keine Einträge für diesen Filter." : "Noch keine Anmeldungen vorhanden.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const item of filtered) {
    const tr = el("tr");

    const personTd = el("td");
    const nameText = item.display_name || item.name || "Noch kein Name";
    const countSuffix = ` (${partyLabel(item)})`;
    personTd.append(el("strong", "", `${nameText}${countSuffix}`), document.createElement("br"), el("span", "mono hint", item.email));

    const statusTd = el("td");
    statusTd.append(item.revoked_at ? el("span", "badge badge-no", "widerrufen") : statusBadge(item.attendance));

    const sleepTd = el("td", "", campingLabels[item.camping] || "Noch offen");

    const foodTd = el("td");
    foodTd.append(el("span", "", foodLabels[item.food_preference] || "Noch offen"));
    if (item.food_notes) {
      foodTd.append(document.createElement("br"), el("span", "hint", item.food_notes));
    }

    const travelTd = el("td", "", [item.arrival, item.departure].filter(Boolean).join(" → ") || "–");
    const notesTd = el("td", "", item.notes || "–");

    const actionsTd = el("td");
    const button = el("button", "btn btn-quiet btn-small", "Bearbeiten");
    button.type = "button";
    button.dataset.editRegistration = item.id;
    actionsTd.append(button);
    if (state.me?.isOwner) {
      const promote = el("button", "btn btn-quiet btn-small", "Zum Admin machen");
      promote.type = "button";
      promote.dataset.promoteAdmin = item.email;
      actionsTd.append(promote);
    }

    tr.append(personTd, statusTd, sleepTd, foodTd, travelTd, notesTd, actionsTd);
    body.append(tr);
  }
}

// ---------------------------------------------------------------------------
// Rich-Text-Editor (contenteditable, script/style-frei wegen CSP)
// ---------------------------------------------------------------------------

const richToolbarButtons = [
  { command: "bold", label: "F", title: "Fett" },
  { command: "italic", label: "K", title: "Kursiv" },
  { command: "formatBlock", value: "h2", label: "H2", title: "Überschrift" },
  { command: "insertUnorderedList", label: "• Liste", title: "Aufzählung" },
  { command: "insertOrderedList", label: "1. Liste", title: "Nummerierte Liste" },
  { command: "createLink", label: "Link", title: "Link einfügen" },
  { command: "removeFormat", label: "Klar", title: "Formatierung entfernen" },
];

function buildRichToolbars() {
  $$(".rte-toolbar").forEach((toolbar) => {
    const editor = document.getElementById(toolbar.dataset.for);
    if (!editor) return;
    toolbar.replaceChildren();
    for (const spec of richToolbarButtons) {
      const button = el("button", "rte-button", spec.label);
      button.type = "button";
      button.title = spec.title;
      button.setAttribute("aria-label", spec.title);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        editor.focus();
        if (spec.command === "createLink") {
          const url = prompt("Link-URL (https://…)", "https://");
          if (!url) return;
          const trimmed = url.trim();
          let safe = false;
          try {
            const parsed = new URL(trimmed);
            safe = parsed.protocol === "https:" || parsed.protocol === "mailto:";
          } catch {
            safe = false;
          }
          if (!safe) {
            setMessage("#content-message", "Ungültige Link-URL. Erlaubt sind nur https://- oder mailto:-Links.", "error");
            return;
          }
          document.execCommand("createLink", false, trimmed);
        } else if (spec.value) {
          document.execCommand(spec.command, false, spec.value);
        } else {
          document.execCommand(spec.command, false, null);
        }
      });
      toolbar.append(button);
    }
  });
}

function fillContentForm(content) {
  state.content = content || {};
  for (const key of ["landing_hero", "landing_camp", "landing_disclaimer", "guests_welcome", "guests_info"]) {
    const editor = document.getElementById(`content-${key}`);
    if (editor) editor.innerHTML = state.content[key] || "";
  }
  const imageForm = $("#content-image-form");
  const targetSelect = imageForm?.querySelector('[name="target"]');
  if (targetSelect) targetSelect.value = "landing_camp";
}

function insertImageInEditor(targetKey, url, alt) {
  const editor = document.getElementById(`content-${targetKey}`);
  if (!editor) return;
  const image = document.createElement("img");
  image.className = "content-image";
  image.src = url;
  image.alt = alt || "";
  image.loading = "lazy";
  editor.append(image);
}

function renderPhotoAlbum(album) {
  state.photoAlbum = album || null;
  const preview = $("#photo-album-preview");
  const link = $("#photo-album-preview-link");
  if (!preview || !link) return;
  if (album?.url) {
    link.href = album.url;
    const title = album.title || "Google-Fotos-Album öffnen";
    link.replaceChildren();
    link.append(el("strong", "", title), el("span", "hint", " · Vorschau-Link zum Teilen"));
    const previewUrl = $("#photo-album-preview-url");
    if (previewUrl) previewUrl.textContent = album.url;
    preview.hidden = false;
  } else {
    preview.hidden = true;
  }
  const form = $("#photo-album-form");
  if (form) {
    form.elements.url.value = album?.url || "";
    form.elements.title.value = album?.title || "";
  }
}

function renderAnswers(answers) {
  state.answers = answers || [];
  const body = $("#answers-body");
  if (!body) return;
  body.replaceChildren();
  const query = ($("#answers-search")?.value || "").trim().toLowerCase();
  const statusFilter = $("#answers-filter-status")?.value || "all";
  const filtered = state.answers.filter((item) => {
    const revoked = item.revokedAt || item.revoked_at;
    if (revoked) {
      if (statusFilter !== "all" && statusFilter !== "widerrufen") return false;
    } else if (statusFilter !== "all" && (item.attendance || "noch_offen") !== statusFilter) {
      return false;
    }
    if (!query) return true;
    return [
      item.email,
      item.name,
      item.attendance,
      campingLabels[item.camping],
      foodLabels[item.foodPreference || item.food_preference],
      item.foodNotes || item.food_notes,
      item.arrival,
      item.departure,
      item.notes,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(query);
  });
  if (!filtered.length) {
    const tr = el("tr");
    const td = el("td", "hint", state.answers.length ? "Keine Einträge für diesen Filter." : "Noch keine Antworten vorhanden.");
    td.colSpan = 8;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of filtered) {
    const tr = el("tr");
    const foodPref = item.foodPreference || item.food_preference || "noch_offen";
    const foodNote = item.foodNotes || item.food_notes || "";
    const revoked = item.revokedAt || item.revoked_at;
    tr.append(el("td", "mono", item.email));
    tr.append(el("td", "", item.name || "–"));
    const statusTd = el("td");
    statusTd.append(revoked ? el("span", "badge badge-no", "widerrufen") : statusBadge(item.attendance));
    tr.append(statusTd);
    tr.append(el("td", "", campingLabels[item.camping] || item.camping || "noch_offen"));
    const food = el("td", "", foodLabels[foodPref] || foodPref || "noch_offen");
    if (foodNote) food.append(document.createElement("br"), el("span", "hint", foodNote));
    tr.append(food);
    tr.append(el("td", "", [item.arrival, item.departure].filter(Boolean).join(" → ") || "–"));
    const notes = el("td");
    notes.append(el("span", "", item.notes || "–"));
    notes.append(document.createElement("br"), el("span", "hint", partyLabel(item)));
    tr.append(notes);
    const meta = el("td");
    const updated = item.updatedAt || item.updated_at;
    meta.append(el("span", "", updated ? fmtDate(updated) : "–"));
    if (item.privacyAcceptedAt || item.privacy_accepted_at) {
      meta.append(el("br"), el("span", "hint", "Datenschutz akzeptiert"));
    }
    if (item.email && state.me?.isOwner) {
      const promote = el("button", "btn btn-quiet btn-small", "Zum Admin machen");
      promote.type = "button";
      promote.dataset.promoteAdmin = item.email;
      meta.append(el("br"), promote);
    }
    tr.append(meta);
    body.append(tr);
  }
}

const todoStatusLabels = { open: "Offen", doing: "In Arbeit", done: "Erledigt" };
const todoPriorityLabels = { low: "Niedrig", medium: "Mittel", high: "Hoch", urgent: "Dringend" };

function renderTodos(todos) {
  state.todos = todos || [];
  const board = $("#todo-board");
  if (!board) return;
  board.replaceChildren();
  for (const status of ["open", "doing", "done"]) {
    const column = el("section", `todo-column todo-column-${status}`);
    const heading = el("h3", "", `${todoStatusLabels[status]} (${state.todos.filter((t) => t.status === status).length})`);
    column.append(heading);
    const items = state.todos.filter((t) => t.status === status);
    if (!items.length) column.append(el("p", "hint", "Keine Karten."));
    for (const todo of items) {
      const card = el("button", `todo-card priority-${todo.priority}`);
      card.type = "button";
      card.dataset.todoId = todo.id;
      card.append(el("strong", "", todo.title));
      const meta = [todo.assignee, todo.due_date ? `fällig ${todo.due_date}` : "", todoPriorityLabels[todo.priority] || todo.priority]
        .filter(Boolean)
        .join(" · ");
      if (meta) card.append(el("span", "todo-meta", meta));
      column.append(card);
    }
    board.append(column);
  }
}

function openTodoDialog(todo) {
  const dialog = $("#todo-dialog");
  if (!dialog) return;
  if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
  state.editingTodo = todo;
  const form = $("#todo-edit-form");
  for (const key of ["title", "assignee", "due_date", "status", "priority", "details"]) {
    if (form.elements[key]) form.elements[key].value = todo[key] ?? "";
  }
}

function fillNewsletter(recipientsCount, log, mailProvider) {
  const hint = $("#newsletter-recipient-hint");
  if (hint) hint.textContent = `Empfänger: ${recipientsCount} · Versand über ${mailProvider || "keinen Anbieter"}`;
  const body = $("#newsletter-log-body");
  if (!body) return;
  body.replaceChildren();
  if (!log?.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Newsletter versendet.");
    td.colSpan = 6;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of log) {
    const tr = el("tr");
    tr.append(el("td", "", fmtDate(item.created_at)));
    tr.append(el("td", "", item.subject));
    tr.append(el("td", "", String(item.recipients_total ?? item.recipientsTotal ?? 0)));
    tr.append(el("td", "", String(item.sent_count ?? item.sentCount ?? 0)));
    tr.append(el("td", "", String(item.failed_count ?? item.failedCount ?? 0)));
    tr.append(el("td", "mono", item.sent_by || item.sentBy || "–"));
    body.append(tr);
  }
}

const newsletterLabels = { on: "abonniert", off_self: "selbst abbestellt", off_admin: "entfernt" };

async function loadSubscribers() {
  const { subscribers } = await api("/admin/api/subscribers");
  const body = $("#subscribers-body");
  body.replaceChildren();
  const active = subscribers.filter((s) => s.newsletter === "on" && !s.revoked_at).length;
  $("#subscribers-count").textContent = `${active} ${active === 1 ? "Abonnent" : "Abonnenten"}`;
  for (const item of subscribers) {
    const tr = el("tr");
    tr.append(el("td", "mono", item.email), el("td", "", item.name || "–"));
    const status = el("td");
    const label = item.revoked_at ? "Zugang gesperrt" : newsletterLabels[item.newsletter];
    status.append(el("span", `badge ${item.newsletter === "on" && !item.revoked_at ? "badge-yes" : "badge-no"}`, label));
    const action = el("td");
    if (item.newsletter !== "off_self") {
      const button = el("button", "btn btn-quiet btn-small", item.newsletter === "on" ? "Entfernen" : "Wieder eintragen");
      button.type = "button";
      button.addEventListener("click", async () => {
        try {
          if (item.newsletter === "on") await api(`/admin/api/subscribers/${item.id}`, { method: "DELETE" });
          else await api("/admin/api/subscribers", { method: "POST", body: JSON.stringify({ email: item.email }) });
          await refresh();
        } catch (error) {
          setMessage("#subscriber-message", error.message, "error");
        }
      });
      action.append(button);
    }
    tr.append(status, action);
    body.append(tr);
  }
}

$("#subscriber-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api("/admin/api/subscribers", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    form.reset();
    setMessage("#subscriber-message", "Eingetragen.");
    await refresh();
  } catch (error) {
    setMessage("#subscriber-message", error.message, "error");
  }
});

async function loadNewsletter() {
  try {
    const audience = $("#newsletter-audience")?.value || "all";
    const data = await api(`/admin/api/newsletter?audience=${encodeURIComponent(audience)}`);
    state.newsletter = data;
    fillNewsletter(data.recipientsCount, data.log, data.mailProvider);
  } catch (error) {
    showError(error.message);
  }
}

function renderInvitations(invitations) {
  const body = $("#invitations-body");
  body.replaceChildren();
  if (!invitations.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Konten oder Einladungen angelegt.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of invitations) {
    const tr = el("tr");
    tr.append(el("td", "mono", item.email));
    tr.append(el("td", "", item.display_name || item.name || "–"));
    tr.append(el("td", "mono", item.code_hint || "E-Mail-Code"));
    const status = el("td");
    if (item.revoked_at) status.append(el("span", "badge badge-no", "widerrufen"));
    else if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) status.append(el("span", "badge badge-no", "abgelaufen"));
    else status.append(el("span", "badge badge-yes", "aktiv"));
    tr.append(status);
    tr.append(el("td", "", fmtDate(item.created_at)));
    tr.append(el("td", "", item.last_login_at ? fmtDate(item.last_login_at) : "noch nie"));
    const actions = el("td");
    const row = el("div", "row-actions");
    const rotate = el("button", "btn btn-outline btn-small", "Neuer Code");
    rotate.type = "button";
    rotate.dataset.action = "rotate";
    rotate.dataset.id = item.id;
    const toggle = el("button", "btn btn-outline btn-small", item.revoked_at ? "Reaktivieren" : "Widerrufen");
    toggle.type = "button";
    toggle.dataset.action = item.revoked_at ? "restore" : "revoke";
    toggle.dataset.id = item.id;
    const remove = el("button", "btn btn-quiet btn-small", "Löschen");
    remove.type = "button";
    remove.dataset.action = "delete";
    remove.dataset.id = item.id;
    row.append(rotate, toggle, remove);
    actions.append(row);
    tr.append(actions);
    body.append(tr);
  }
}

function renderAdmins(admins, isOwner) {
  const body = $("#admins-body");
  body.replaceChildren();
  for (const admin of admins) {
    const tr = el("tr");
    tr.append(el("td", "mono", admin.email));
    tr.append(el("td", "", admin.role === "owner" ? "Super-Admin" : "Admin"));
    const status = el("td");
    status.append(el("span", `badge ${admin.active ? "badge-yes" : "badge-no"}`, admin.active ? "aktiv" : "entzogen"));
    tr.append(status);
    tr.append(el("td", "", fmtDate(admin.created_at)));
    const action = el("td");
    if (isOwner && admin.role !== "owner" && admin.active && admin.email !== state.me.email) {
      const remove = el("button", "btn btn-quiet btn-small", "Entfernen");
      remove.type = "button";
      remove.dataset.removeAdmin = admin.id;
      action.append(remove);
    } else action.textContent = "–";
    tr.append(action);
    body.append(tr);
  }
  $("#admin-form").hidden = !isOwner;
  $("#admin-from-registration-form").hidden = !isOwner;
  $("#team-readonly").hidden = isOwner;
}

function fillEventForm(event) {
  const form = $("#event-form");
  for (const key of ["name", "claim", "dates", "location", "locationDetail", "publicNote", "description", "privateInfo", "contactEmail"]) {
    if (form.elements[key]) form.elements[key].value = event[key] ?? "";
  }
  form.elements.registrationOpen.checked = Boolean(event.registrationOpen);
  form.elements.invitationOnly.checked = Boolean(event.invitationOnly);
}

async function refresh() {
  try {
    const [overview, invitations] = await Promise.all([
      api("/admin/api/overview"),
      api("/admin/api/invitations"),
    ]);
    const optional = await Promise.allSettled([
      api("/admin/api/answers"),
      api("/admin/api/todos"),
      api(`/admin/api/newsletter?audience=${encodeURIComponent($("#newsletter-audience")?.value || "all")}`),
    ]);
    const optionalLabels = ["Antworten", "Todos", "Newsletter"];
    const optionalErrors = [];
    const [answersRes, todosRes, newsletterRes] = optional.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      optionalErrors.push(`${optionalLabels[index]}: ${result.reason?.message || "Laden fehlgeschlagen"}`);
      return null;
    });
    state.overview = overview;
    state.invitations = invitations.invitations;
    state.me = { email: overview.email, role: overview.role, isOwner: Boolean(overview.isOwner), authMethod: overview.authMethod };
    state.answers = answersRes?.answers || [];
    state.todos = todosRes?.todos || [];
    state.newsletter = newsletterRes || { recipientsCount: 0, log: [], mailProvider: overview.mailProvider };
    $("#admin-identity").textContent = overview.email;
    $("#admin-loading").hidden = true;
    $("#admin-denied").hidden = true;
    $("#admin-app").hidden = false;
    $("#side-nav").hidden = false;
    renderStats(overview.stats, overview.mailProvider);
    renderAudit(overview.audit);
    renderGuests(invitations.invitations);
    renderInvitations(invitations.invitations);
    renderAnswers(state.answers);
    renderTodos(state.todos);
    fillEventForm(overview.event);
    // Editor-Inhalte nur beim ersten Laden bzw. nach dem Speichern füllen,
    // sonst gehen ungespeicherte Eingaben bei jedem refresh() verloren.
    if (!state.contentDirty) fillContentForm(overview.content || {});
    renderPhotoAlbum(overview.photoAlbum || null);
    fillNewsletter(state.newsletter.recipientsCount || 0, state.newsletter.log || [], state.newsletter.mailProvider || overview.mailProvider);
    renderAdmins(overview.admins, overview.isOwner);
    await loadSubscribers();
    showError(optionalErrors.length ? `Einige Bereiche konnten nicht geladen werden: ${optionalErrors.join("; ")}` : "");
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      $("#admin-loading").hidden = true;
      $("#admin-app").hidden = true;
      $("#side-nav").hidden = true;
      $("#admin-denied").hidden = false;
      $("#admin-denied-text").textContent = error.message;
    } else {
      $("#admin-loading").hidden = true;
      showError(error.message || "Adminbereich konnte nicht geladen werden. Bitte Seite neu laden.");
    }
  }
}

$$(".tab").forEach((tab) => tab.addEventListener("click", () => showPane(tab.dataset.tab)));
$$("[data-open-tab]").forEach((button) => button.addEventListener("click", () => showPane(button.dataset.openTab)));
$("#guest-search")?.addEventListener("input", () => renderGuests(state.invitations));
$$("#guest-filter button").forEach((button) =>
  button.addEventListener("click", () => {
    state.guestFilter = button.dataset.status;
    renderGuests(state.invitations);
  }),
);
$("#answers-search")?.addEventListener("input", () => renderAnswers(state.answers));
$("#answers-filter-status")?.addEventListener("change", () => renderAnswers(state.answers));
$("#answers-refresh")?.addEventListener("click", () => refresh());
document.addEventListener("click", async (event) => {
  const promote = event.target.closest("[data-promote-admin]");
  if (!promote) return;
  const email = promote.dataset.promoteAdmin;
  if (!email || !confirm(`${email} wirklich zum Admin machen?`)) return;
  promote.disabled = true;
  try {
    const result = await api("/admin/api/admins/from-registration", { method: "POST", body: JSON.stringify({ email }) });
    setMessage("#team-message", `${result.email} ist jetzt Admin.`);
    await refresh();
  } catch (error) {
    showError(error.message);
  } finally {
    promote.disabled = false;
  }
});

$("#invitation-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.sendEmail = form.elements.sendEmail.checked;
  setMessage("#invitation-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    const result = await api("/admin/api/invitations", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    form.elements.sendEmail.checked = true;
    $("#new-code-value").textContent = result.code;
    $("#new-code-email").textContent = result.emailSent
      ? `Für ${result.invitation.email} · auch per E-Mail verschickt`
      : `Für ${result.invitation.email} · einmalig sichtbar`;
    $("#new-code-box").hidden = false;
    setMessage("#invitation-message", result.emailSent ? "Einladung angelegt und per E-Mail gesendet." : "Einladung wurde angelegt.");
    await refresh();
  } catch (error) {
    setMessage("#invitation-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#copy-code").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#new-code-value").textContent);
    $("#copy-code").textContent = "Kopiert";
    setTimeout(() => { $("#copy-code").textContent = "Code kopieren"; }, 1600);
  } catch {
    $("#copy-code").textContent = "Bitte manuell kopieren";
  }
});

$("#invitations-body").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "delete" && !confirm("Einladung und zugehörige Anmeldung wirklich löschen?")) return;
  if (action === "rotate" && !confirm("Neuen Code erzeugen? Der alte Code und alle Gastsitzungen werden ungültig.")) return;
  if (action === "revoke" && !confirm("Einladung widerrufen? Der Zugang des Gastes wird sofort gesperrt.")) return;
  button.disabled = true;
  try {
    if (action === "rotate") {
      const result = await api(`/admin/api/invitations/${id}/rotate-code`, { method: "POST", body: "{}" });
      const item = state.invitations.find((entry) => entry.id === id);
      $("#new-code-value").textContent = result.code;
      $("#new-code-email").textContent = `Neuer Code für ${item?.email || "Gast"} · einmalig sichtbar`;
      $("#new-code-box").hidden = false;
      setMessage("#invitation-message", "Neuer Code erzeugt. Alte Sitzungen sind beendet.");
    } else if (action === "delete") {
      await api(`/admin/api/invitations/${id}`, { method: "DELETE" });
      setMessage("#invitation-message", "Einladung gelöscht.");
    } else {
      await api(`/admin/api/invitations/${id}/${action}`, { method: "POST", body: "{}" });
      setMessage("#invitation-message", action === "revoke" ? "Einladung widerrufen." : "Einladung reaktiviert.");
    }
    await refresh();
  } catch (error) {
    setMessage("#invitation-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#guests-body").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-edit-registration]");
  if (!button) return;
  const item = state.invitations.find((entry) => entry.id === button.dataset.editRegistration);
  if (!item) return;
  const form = $("#edit-form");
  const values = {
    displayName: item.display_name || item.name || "",
    attendance: item.attendance || "noch_offen",
    adults: item.adults || 1,
    children: item.children || 0,
    camping: item.camping || "noch_offen",
    foodPreference: item.food_preference || "noch_offen",
    foodNotes: item.food_notes || "",
    arrival: item.arrival || "",
    departure: item.departure || "",
    notes: item.notes || "",
  };
  for (const [name, value] of Object.entries(values)) form.elements[name].value = String(value);
  form.dataset.id = item.id;
  $("#edit-email").textContent = item.email;
  setMessage("#edit-message", "");
  $("#edit-dialog").showModal();
});

$("#edit-close").addEventListener("click", () => $("#edit-dialog").close());

$("#edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api(`/admin/api/registrations/${form.dataset.id}`, {
      method: "PUT",
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    $("#edit-dialog").close();
    await refresh();
  } catch (error) {
    setMessage("#edit-message", error.message, "error");
  }
});

$("#event-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.registrationOpen = form.elements.registrationOpen.checked;
  data.invitationOnly = form.elements.invitationOnly.checked;
  setMessage("#event-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    await api("/admin/api/event", { method: "PUT", body: JSON.stringify(data) });
    setMessage("#event-message", "Festivaldaten gespeichert.");
    await refresh();
  } catch (error) {
    setMessage("#event-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#admin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  setMessage("#team-message", "");
  try {
    await api("/admin/api/admins", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    setMessage("#team-message", "Admin wurde eingerichtet und kann sich jetzt über Cloudflare Access anmelden.");
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

$("#admins-body").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-remove-admin]");
  if (!button) return;
  if (!confirm("Adminrechte für diese Person wirklich entziehen?")) return;
  try {
    await api(`/admin/api/admins/${button.dataset.removeAdmin}`, { method: "DELETE" });
    setMessage("#team-message", "Adminrechte entzogen.");
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

// ---------------------------------------------------------------------------
// Inhalte, Fotoalbum, Todos, Newsletter, Admin-Links
// ---------------------------------------------------------------------------

$("#content-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = {};
  for (const key of ["landing_hero", "landing_camp", "landing_disclaimer", "guests_welcome", "guests_info"]) {
    const editor = document.getElementById(`content-${key}`);
    if (editor) content[key] = editor.innerHTML;
  }
  setMessage("#content-message", "");
  const button = $("button[type='submit']", event.currentTarget);
  button.disabled = true;
  try {
    await api("/admin/api/content", { method: "PUT", body: JSON.stringify({ content }) });
    state.contentDirty = false;
    setMessage("#content-message", "Inhalte gespeichert. Die öffentlichen Seiten zeigen jetzt die neuen Texte.");
    await refresh();
  } catch (error) {
    setMessage("#content-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#photo-album-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  setMessage("#photo-album-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    await api("/admin/api/photo-album", {
      method: "PUT",
      body: JSON.stringify({
        photoAlbumUrl: form.elements.url.value.trim(),
        title: form.elements.title.value.trim(),
      }),
    });
    await refresh();
    setMessage("#photo-album-message", state.photoAlbum ? "Fotoalbum-Link gespeichert." : "Fotoalbum-Link entfernt.");
  } catch (error) {
    setMessage("#photo-album-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#content-image-insert")?.addEventListener("click", () => {
  const form = $("#content-image-form");
  const urlInput = form.querySelector('[name="url"]');
  const altInput = form.querySelector('[name="alt"]');
  const targetInput = form.querySelector('[name="target"]');
  const url = urlInput.value.trim();
  const alt = altInput.value.trim();
  const target = targetInput.value;
  setMessage("#image-message", "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("Bild-URL muss mit https:// beginnen.");
  } catch (error) {
    setMessage("#image-message", error.message || "Ungültige Bild-URL.", "error");
    return;
  }
  insertImageInEditor(target, url, alt);
  state.contentDirty = true;
  urlInput.value = "";
  altInput.value = "";
  setMessage("#image-message", "Bild eingefügt. Mit „Inhalte speichern“ übernehmen.", "ok");
});

$("#todo-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  setMessage("#todo-message", "");
  try {
    await api("/admin/api/todos", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    setMessage("#todo-message", "Todo-Karte angelegt.");
    const todos = await api("/admin/api/todos");
    renderTodos(todos.todos);
  } catch (error) {
    setMessage("#todo-message", error.message, "error");
  }
});

$("#todo-board")?.addEventListener("click", (event) => {
  const card = event.target.closest("[data-todo-id]");
  if (!card) return;
  const todo = state.todos.find((item) => item.id === card.dataset.todoId);
  if (todo) openTodoDialog(todo);
});

$("#todo-new")?.addEventListener("click", () => {
  const form = $("#todo-form");
  if (!form) return;
  setMessage("#todo-message", "");
  form.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
  const titleInput = form.querySelector('[name="title"]');
  if (titleInput) titleInput.focus({ preventScroll: true });
});

$("#todo-edit-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  const todo = state.editingTodo;
  if (!todo) return;
  try {
    const result = await api(`/admin/api/todos/${todo.id}`, { method: "PATCH", body: JSON.stringify(data) });
    $("#todo-dialog").close();
    const todos = await api("/admin/api/todos");
    renderTodos(todos.todos);
    const info = $("#todo-message");
    if (info) {
      info.textContent = "Todo aktualisiert.";
      info.className = "alert alert-ok";
      info.hidden = false;
    }
    return result;
  } catch (error) {
    const info = $("#todo-message");
    if (info) {
      info.textContent = error.message;
      info.className = "alert alert-error";
      info.hidden = false;
    }
  }
});

$("#todo-dialog-close")?.addEventListener("click", () => {
  $("#todo-dialog")?.close();
});

$("#todo-delete")?.addEventListener("click", async () => {
  const todo = state.editingTodo;
  if (!todo || !confirm("Todo-Karte wirklich löschen?")) return;
  try {
    await api(`/admin/api/todos/${todo.id}`, { method: "DELETE" });
    $("#todo-dialog").close();
    const todos = await api("/admin/api/todos");
    renderTodos(todos.todos);
  } catch (error) {
    setMessage("#todo-message", error.message, "error");
  }
});

$("#newsletter-preview-button")?.addEventListener("click", async () => {
  const form = $("#newsletter-form");
  const data = Object.fromEntries(new FormData(form).entries());
  const box = $("#newsletter-preview");
  try {
    const result = await api("/admin/api/newsletter/preview", { method: "POST", body: JSON.stringify(data) });
    box.replaceChildren();
    const subject = el("p", "hint", `Vorschau · Betreff: ${result.preview.subject}`);
    const body = document.createElement("div");
    body.className = "newsletter-preview-body rich-copy";
    // Server-sanitized content (same allowlist as page content).
    body.innerHTML = result.previewBodyHtml || "";
    box.append(subject, body);
    box.hidden = false;
  } catch (error) {
    setMessage("#newsletter-message", error.message, "error");
  }
});

let newsletterAudienceSeq = 0;
$("#newsletter-audience")?.addEventListener("change", async (event) => {
  const audience = event.currentTarget.value || "all";
  const requestId = ++newsletterAudienceSeq;
  const hint = $("#newsletter-recipient-hint");
  if (hint) hint.textContent = "Empfänger werden geladen …";
  try {
    const data = await api(`/admin/api/newsletter?audience=${encodeURIComponent(audience)}`);
    if (requestId !== newsletterAudienceSeq) return;
    state.newsletter = { ...(state.newsletter || {}), ...data };
    fillNewsletter(data.recipientsCount, data.log || state.newsletter.log || [], data.mailProvider);
    showError("");
  } catch (error) {
    if (requestId !== newsletterAudienceSeq) return;
    showError(error.message);
  }
});

$("#newsletter-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  if (!confirm(`Newsletter „${data.subject}“ jetzt an die gewählte Empfängergruppe senden?`)) return;
  setMessage("#newsletter-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    const campaignId = (crypto.randomUUID?.() || String(Date.now())).replace(/[^a-zA-Z0-9_-]/g, "");
    let offset = 0;
    let sent = 0;
    let failed = 0;
    let total = 0;
    const failures = [];
    for (let guard = 0; guard < 100; guard += 1) {
      if (offset === 0) {
        const preview = await api("/admin/api/newsletter/preview", { method: "POST", body: JSON.stringify(data) });
        const box = $("#newsletter-preview");
        if (box) {
          box.replaceChildren();
          const subject = el("p", "hint", `Vorschau · Betreff: ${preview.preview.subject}`);
          const body = document.createElement("div");
          body.className = "newsletter-preview-body rich-copy";
          body.innerHTML = preview.previewBodyHtml || "";
          box.append(subject, body);
          box.hidden = false;
        }
      }
      const result = await api(
        offset === 0 ? "/admin/api/newsletter/send" : "/admin/api/newsletter/continue",
        {
          method: "POST",
          body: JSON.stringify({ ...data, campaignId, offset }),
        },
      );
      sent += result.sent;
      failed += result.failed;
      total = result.total;
      failures.push(...(result.failures || []));
      offset = result.nextOffset;
      if (result.done) break;
      setMessage("#newsletter-message", `Versand läuft … ${offset} von ${total} verarbeitet.`, "ok");
    }
    const failedText = failures.length
      ? ` Fehlgeschlagen: ${failures.slice(0, 5).map((f) => f.to).join(", ")}${failures.length > 5 ? " …" : ""}.`
      : "";
    const text = `Versand abgeschlossen: ${sent} von ${total} erfolgreich, ${failed} Fehler.${failedText}`;
    setMessage("#newsletter-message", text, failed ? "error" : "ok");
    await loadNewsletter();
  } catch (error) {
    setMessage("#newsletter-message", error.message, "error");
  } finally {
    button.disabled = false;
  }
});

$("#admin-from-registration-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = form.elements.email.value.trim();
  setMessage("#team-message", "");
  try {
    const result = await api("/admin/api/admins/from-registration", { method: "POST", body: JSON.stringify({ email }) });
    form.reset();
    setMessage("#team-message", `${result.email} ist jetzt Admin.`);
    await refresh();
  } catch (error) {
    setMessage("#team-message", error.message, "error");
  }
});

$("#admin-access-retry")?.addEventListener("click", () => window.location.reload());

function guardRichEditors() {
  $$(".rte-editor").forEach((editor) => {
    editor.addEventListener("input", () => {
      state.contentDirty = true;
    });
  });
}

guardRichEditors();

buildRichToolbars();
refresh();
