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

function renderPills(containerSelector, counts, labels) {
  const list = $(containerSelector);
  list.replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const li = el("li");
    li.append(el("span", "", label), el("strong", "", String(counts?.[key] || 0)));
    list.append(li);
  }
}

function renderStats(stats, event, mailProvider) {
  const grid = $("#stats-grid");
  grid.replaceChildren();
  const cards = [
    ["Zugesagt (Pers.)", `${stats.acceptedPeople ?? stats.accepted}`],
    ["Anmeldungen", `${stats.invitations}`],
    ["Noch offen", `${stats.undecided}`],
    ["Freie Plätze", `${stats.spotsLeft}`],
  ];
  for (const [label, value] of cards) {
    const card = el("div", "stat");
    card.append(el("small", "", label), el("strong", "", String(value)));
    grid.append(card);
  }
  const people = stats.acceptedPeople ?? stats.accepted;
  const pct = Math.min(100, Math.round((people / Math.max(1, event.capacity)) * 100));
  const bar = $("#capacity-bar");
  bar.setAttribute("data-progress", String(Math.round(pct / 10) * 10));
  bar.setAttribute("aria-valuenow", String(pct));
  $("#capacity-text").textContent = `${people} von ${event.capacity} Plätzen zugesagt (${pct} %).`;
  $("#stat-accepted").textContent = `${stats.accepted} (${people} Pers.)`;
  $("#stat-declined").textContent = String(stats.declined);
  $("#stat-undecided").textContent = String(stats.undecided);
  $("#stat-camping").textContent = String(stats.camping);

  renderPills("#sleeping-breakdown", stats.campingTypes, campingLabels);
  renderPills("#food-breakdown", stats.foodTypes, foodLabels);
  $("#dietary-notes-summary").textContent =
    stats.dietaryNotesCount > 0
      ? `${stats.dietaryNotesCount} Person(en) haben Allergien oder besondere Essenswünsche angegeben.`
      : "Bisher keine besonderen Allergien oder Essenshinweise eingetragen.";

  const mailBanner = $("#mail-status-banner");
  if (mailProvider === "none") {
    mailBanner.textContent =
      "Hinweis E-Mail-Versand: Noch kein Mail-API-Key (z. B. RESEND_API_KEY oder BREVO_API_KEY) hinterlegt. Persönliche Codes aus dem Tab ‚Einladungen‘ funktionieren sofort; für den automatischen E-Mail-Code-Versand bitte den Secret im Worker setzen.";
    mailBanner.hidden = false;
  } else {
    mailBanner.textContent = `E-Mail-Versand für Anmeldecodes aktiv (${mailProvider}).`;
    mailBanner.hidden = false;
  }
}

function renderAudit(entries) {
  const list = $("#audit-list");
  list.replaceChildren();
  if (!entries.length) {
    list.append(el("li", "", "Noch keine Aktivitäten."));
    return;
  }
  list.replaceChildren(
    ...entries.map((entry) => el("li", "", `${fmtDate(entry.created_at)} · ${entry.action} · ${entry.actor}`)),
  );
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
  const statusFilter = $("#guest-filter-status")?.value || "all";

  const filtered = invitations.filter((item) => {
    if (statusFilter !== "all" && (item.attendance || "noch_offen") !== statusFilter) return false;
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
    const countSuffix = Number(item.guests_count || 1) > 1 ? ` (${item.guests_count} Pers.)` : "";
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
    const button = el("button", "btn btn-outline btn-small", "Bearbeiten");
    button.type = "button";
    button.dataset.editRegistration = item.id;
    actionsTd.append(button);

    tr.append(personTd, statusTd, sleepTd, foodTd, travelTd, notesTd, actionsTd);
    body.append(tr);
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
  for (const key of ["name", "claim", "dates", "location", "locationDetail", "capacity", "publicNote", "description", "privateInfo", "contactEmail"]) {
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
    state.overview = overview;
    state.invitations = invitations.invitations;
    state.me = { email: overview.email, role: overview.role };
    $("#admin-identity").textContent = overview.email;
    $("#admin-loading").hidden = true;
    $("#admin-denied").hidden = true;
    $("#admin-app").hidden = false;
    renderStats(overview.stats, overview.event, overview.mailProvider);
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
$("#guest-search")?.addEventListener("input", () => renderGuests(state.invitations));
$("#guest-filter-status")?.addEventListener("change", () => renderGuests(state.invitations));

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
  const attendance = prompt("Teilnahme: zugesagt, abgesagt oder noch_offen", item.attendance || "noch_offen");
  if (attendance === null) return;
  const camping = prompt("Schlafen: zelt, camper, wohnwagen, halle, ohne oder noch_offen", item.camping || "noch_offen");
  if (camping === null) return;
  const foodPreference = prompt("Essen: alles, vegetarisch, vegan, sonstiges oder noch_offen", item.food_preference || "noch_offen");
  if (foodPreference === null) return;
  const foodNotes = prompt("Allergien / Essenswünsche (optional)", item.food_notes || "");
  if (foodNotes === null) return;
  const note = prompt("Mitbringsel / Notiz (optional)", item.notes || "");
  if (note === null) return;
  api(`/admin/api/registrations/${item.id}`, {
    method: "PUT",
    body: JSON.stringify({
      displayName: item.display_name || item.name || "",
      guestsCount: item.guests_count || 1,
      attendance,
      camping,
      foodPreference,
      foodNotes,
      arrival: item.arrival || "",
      departure: item.departure || "",
      notes: note,
    }),
  }).then(refresh).catch((error) => showError(error.message));
});

$("#event-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form).entries());
  data.capacity = Number(data.capacity);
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

refresh();
