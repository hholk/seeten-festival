const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let state = {
  me: null,
  overview: null,
  invitations: [],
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

function fmtShortDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().slice(0, 10);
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
  if (message) window.scrollTo({ top: 0, behavior: "smooth" });
}

function showPane(name) {
  $$(".tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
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

function renderStats(stats, event) {
  const grid = $("#stats-grid");
  grid.replaceChildren();
  const cards = [
    ["Eingeladen", stats.invitations],
    ["Zugesagt", stats.accepted],
    ["Noch offen", stats.undecided],
    ["Freie Plätze", stats.spotsLeft],
  ];
  for (const [label, value] of cards) {
    const card = el("div", "stat");
    card.append(el("small", "", label), el("strong", "", String(value)));
    grid.append(card);
  }
  const pct = Math.min(100, Math.round((stats.accepted / Math.max(1, event.capacity)) * 100));
  const bar = $("#capacity-bar");
  bar.setAttribute("data-progress", String(Math.round(pct / 10) * 10));
  bar.setAttribute("aria-valuenow", String(pct));
  $("#capacity-text").textContent = `${stats.accepted} von ${event.capacity} Plätzen zugesagt (${pct} %).`;
  $("#stat-accepted").textContent = String(stats.accepted);
  $("#stat-declined").textContent = String(stats.declined);
  $("#stat-undecided").textContent = String(stats.undecided);
  $("#stat-camping").textContent = String(stats.camping);
}

function renderAudit(entries) {
  const list = $("#audit-list");
  list.replaceChildren();
  list.replaceChildren(
    ...entries.map((entry) => {
      const item = el("li", "", `${fmtDate(entry.created_at)} · ${entry.action} · ${entry.actor}`);
      return item;
    }),
  );
  if (!entries.length) list.append(el("li", "", "Noch keine Aktivitäten."));
}

function statusBadge(attendance) {
  if (attendance === "zugesagt") return el("span", "badge badge-yes", "zugesagt");
  if (attendance === "abgesagt") return el("span", "badge badge-no", "abgesagt");
  return el("span", "badge", "noch offen");
}

const campingLabels = {
  noch_offen: "offen",
  zelt: "Zelt",
  wohnwagen: "Wohnwagen",
  camper: "Camper / Van",
  ohne: "ohne Übernachtung",
};

function renderGuests(invitations) {
  const body = $("#guests-body");
  body.replaceChildren();
  if (!invitations.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Einladungen angelegt.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of invitations) {
    const tr = el("tr");
    const email = el("td");
    email.append(el("span", "mono", item.email));
    const name = el("td", "", item.display_name || item.name || "–");
    const attendance = el("td");
    attendance.append(item.revoked_at ? el("span", "badge badge-no", "widerrufen") : statusBadge(item.attendance));
    const camping = el("td", "", campingLabels[item.camping] || "offen");
    const travel = el("td", "", [item.arrival, item.departure].filter(Boolean).join(" / ") || "–");
    const updated = el("td", "", fmtDate(item.registration_updated_at));
    const actions = el("td");
    const button = el("button", "btn btn-outline btn-small", "Bearbeiten");
    button.type = "button";
    button.dataset.editRegistration = item.id;
    actions.append(button);
    tr.append(email, name, attendance, camping, travel, updated, actions);
    body.append(tr);
  }
}

function renderInvitations(invitations) {
  const body = $("#invitations-body");
  body.replaceChildren();
  if (!invitations.length) {
    const tr = el("tr");
    const td = el("td", "hint", "Noch keine Einladungen angelegt.");
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const item of invitations) {
    const tr = el("tr");
    tr.append(el("td", "mono", item.email));
    tr.append(el("td", "", item.name || "–"));
    tr.append(el("td", "mono", item.code_hint || "–"));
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
    tr.append(el("td", "", admin.role === "owner" ? "Owner" : "Admin"));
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
  $("#team-readonly").hidden = isOwner;
}

function fillEventForm(event) {
  const form = $("#event-form");
  for (const key of ["name", "claim", "dates", "location", "price", "capacity", "publicNote", "description", "privateInfo", "contactEmail"]) {
    if (form.elements[key]) form.elements[key].value = event[key] ?? "";
  }
  form.elements.registrationOpen.checked = Boolean(event.registrationOpen);
}

async function refresh() {
  try {
    const [overview, invitations] = await Promise.all([
      api("/admin/api/overview"),
      api("/admin/api/invitations"),
    ]);
    state.overview = overview;
    state.invitations = invitations.invitations;
    state.me = { email: overview.email, role: overview.role };
    $("#admin-identity").textContent = overview.email;
    $("#admin-loading").hidden = true;
    $("#admin-denied").hidden = true;
    $("#admin-app").hidden = false;
    renderStats(overview.stats, overview.event);
    renderAudit(overview.audit);
    renderGuests(invitations.invitations);
    renderInvitations(invitations.invitations);
    renderAdmins(overview.admins, overview.isOwner);
    fillEventForm(overview.event);
    showError("");
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      $("#admin-loading").hidden = true;
      $("#admin-app").hidden = true;
      $("#admin-denied").hidden = false;
      $("#admin-denied-text").textContent = error.message;
    } else {
      showError(error.message);
    }
  }
}

$$(".tab").forEach((tab) => tab.addEventListener("click", () => showPane(tab.dataset.tab)));
$$("[data-open-tab]").forEach((button) => button.addEventListener("click", () => showPane(button.dataset.openTab)));

$("#invitation-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  setMessage("#invitation-message", "");
  const button = $("button[type='submit']", form);
  button.disabled = true;
  try {
    const result = await api("/admin/api/invitations", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    $("#new-code-value").textContent = result.code;
    $("#new-code-email").textContent = `Für ${result.invitation.email} · einmalig sichtbar`;
    $("#new-code-box").hidden = false;
    setMessage("#invitation-message", "Einladung wurde angelegt.");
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
  showPane("guests");
  const row = button.closest("tr");
  const item = state.invitations.find((entry) => entry.id === button.dataset.editRegistration);
  if (!item) return;
  const email = prompt("E-Mail des Gastes", item.email);
  if (email === null) return;
  const note = prompt("Interne Notiz (nur für Admins sichtbar, optional)", item.notes || "");
  if (note === null) return;
  const attendance = prompt("Teilnahme: zugesagt, abgesagt oder noch_offen", item.attendance || "noch_offen");
  if (attendance === null) return;
  const camping = prompt("Übernachtung: noch_offen, zelt, wohnwagen, camper oder ohne", item.camping || "noch_offen");
  if (camping === null) return;
  api(`/admin/api/registrations/${item.id}`, {
    method: "PUT",
    body: JSON.stringify({
      displayName: item.display_name || item.name || "",
      attendance,
      camping,
      arrival: item.arrival || "",
      departure: item.departure || "",
      notes: note,
    }),
  }).then(refresh).catch((error) => setMessage("#invitation-message", error.message, "error"));
});

$("#event-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.capacity = Number(data.capacity);
  data.registrationOpen = form.elements.registrationOpen.checked;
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

refresh();
