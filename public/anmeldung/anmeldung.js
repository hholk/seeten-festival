import { createApiClient } from "../api-client.js";
import {
  ARRIVAL_SLOTS,
  dayLabel,
  decodePlanValue,
  encodePlanValue,
  normalizePlanInput,
  slotLabel,
} from "./arrival-plan.js";

const $ = (selector, root = document) => root.querySelector(selector);
const api = createApiClient();

const loadingView = $("#loading-view");
const loginView = $("#login-view");
const memberView = $("#member-view");
const requestCodeForm = $("#request-code-form");
const requestCodeMessage = $("#request-code-message");
const requestCodeSubmit = $("#request-code-submit");
const toggleCodeForm = $("#toggle-code-form");
const loginForm = $("#login-form");
const loginError = $("#login-error");
const loginSubmit = $("#login-submit");
const registrationForm = $("#registration-form");
const registrationMessage = $("#registration-message");
const logoutButton = $("#logout-button");

let currentMember = null;
let publicContentPromise = null;
let publicContent = null;

function show(view) {
  loadingView.hidden = view !== "loading";
  loginView.hidden = view !== "login";
  memberView.hidden = view !== "member";
  logoutButton.hidden = view !== "member";
}

function setText(selector, value, fallback = "Noch offen") {
  const element = $(selector);
  if (element) element.textContent = value || fallback;
}

function fillPlanSelect(select, days, day, slot) {
  if (!select) return;
  select.replaceChildren();
  const open = document.createElement("option");
  open.value = "";
  open.textContent = "Noch offen";
  select.append(open);
  for (const date of days || []) {
    const group = document.createElement("optgroup");
    group.label = dayLabel(date);
    for (const entry of ARRIVAL_SLOTS) {
      const option = document.createElement("option");
      option.value = encodePlanValue(date, entry.key);
      option.textContent = `${dayLabel(date)} · ${entry.label} (${entry.hint})`;
      group.append(option);
    }
    select.append(group);
  }
  select.value = encodePlanValue(day, slot);
  if (select.value !== encodePlanValue(day, slot)) select.value = "";
}

function renderLegacyNote(selector, label, text) {
  const element = $(selector);
  if (!element) return;
  if (text && String(text).trim()) {
    element.textContent = `Bisherige Angabe zur ${label}: „${String(text).trim()}“`;
    element.hidden = false;
  } else {
    element.textContent = "";
    element.hidden = true;
  }
}

function planSummary(registration, label) {
  if (label === "Anreise") {
    if (registration.arrival_day && registration.arrival_slot) {
      return `${dayLabel(registration.arrival_day)} · ${slotLabel(registration.arrival_slot)}`;
    }
    return registration.arrival ? `${registration.arrival} (bisherige Angabe, nicht eingeordnet)` : "Noch offen";
  }
  if (registration.departure_day && registration.departure_slot) {
    return `${dayLabel(registration.departure_day)} · ${slotLabel(registration.departure_slot)}`;
  }
  return registration.departure ? `${registration.departure} (bisherige Angabe, nicht eingeordnet)` : "Noch offen";
}

function renderMember(data) {
  currentMember = data;
  const { email, registration, festival } = data;
  setText("#member-email", email, "");
  setText("#data-dates", festival.dates, "Freitag, 30. Juli – Sonntag, 1. August 2027");
  setText("#data-location", festival.location, "Remseder Straße 21, 49196 Bad Laer");
  setText("#data-location-detail", festival.locationDetail, "Linker Teil der Halle (nördlich) · Party-Location");

  const privateInfo = $("#data-private-info");
  if (festival.privateInfo) {
    privateInfo.textContent = festival.privateInfo;
    privateInfo.hidden = false;
  } else {
    privateInfo.hidden = true;
  }
  // Server-sanitized rich text from /api/content (same allowlist as landing page).
  applyPublicContent();
  const contact = $("#data-contact-line");
  if (festival.contactEmail) {
    contact.textContent = `Fragen? Kontakt: ${festival.contactEmail}`;
    contact.hidden = false;
  } else {
    contact.hidden = true;
  }

  registrationForm.elements.displayName.value = registration.display_name || "";
  registrationForm.elements.adults.value = String(registration.adults || 1);
  registrationForm.elements.children.value = String(registration.children || 0);
  registrationForm.elements.newsletter.checked = data.newsletter !== false;
  registrationForm.elements.attendance.value = registration.attendance || "noch_offen";
  registrationForm.elements.camping.value = registration.camping || "noch_offen";
  registrationForm.elements.foodPreference.value = registration.food_preference || "noch_offen";
  registrationForm.elements.foodNotes.value = registration.food_notes || "";
  const planDays = Array.isArray(festival.days) ? festival.days : [];
  fillPlanSelect($("#arrival-plan"), planDays, registration.arrival_day, registration.arrival_slot);
  fillPlanSelect($("#departure-plan"), planDays, registration.departure_day, registration.departure_slot);
  renderLegacyNote("#arrival-legacy", "Anreise", registration.arrival);
  renderLegacyNote("#departure-legacy", "Abreise", registration.departure);
  registrationForm.elements.notes.value = registration.notes || "";

  const accepted = Boolean(registration.privacy_accepted_at);
  registrationForm.elements.privacyAccepted.checked = accepted;
  $("#privacy-row").hidden = accepted;
  registrationForm.elements.privacyAccepted.required = !accepted;
  registrationMessage.hidden = true;
  registrationForm.elements.attendance.disabled = !festival.registrationOpen;
  $("#registration-submit").disabled = !festival.registrationOpen;
  if (!festival.registrationOpen) {
    registrationMessage.textContent = "Die Anmeldung ist derzeit geschlossen. Deine bisherigen Angaben bleiben sichtbar.";
    registrationMessage.className = "alert";
    registrationMessage.hidden = false;
  }
  // Answered already: show the summary first, the form opens on demand.
  showSummary(registration.attendance !== "noch_offen");
  show("member");
}

const selectedLabel = (name) => registrationForm.elements[name].selectedOptions[0]?.textContent || "";

function showSummary(visible) {
  $("#summary-panel").hidden = !visible;
  $("#registration-panel").hidden = visible;
  if (!visible) return;
  const { registration } = currentMember;
  const coming = registration.attendance === "zugesagt";
  const rows = [["Teilnahme", selectedLabel("attendance")]];
  if (coming) {
    const children = registration.children || 0;
    rows.push(
      ["Personen", `${registration.adults} ${registration.adults === 1 ? "Erwachsener" : "Erwachsene"}, ${children} ${children === 1 ? "Kind" : "Kinder"}`],
      ["Schlafen", selectedLabel("camping")],
      ["Essen", [selectedLabel("foodPreference"), registration.food_notes].filter(Boolean).join(", ")],
      ["Anreise", planSummary(registration, "Anreise")],
      ["Abreise", planSummary(registration, "Abreise")],
    );
  }
  rows.push(["Newsletter", currentMember.newsletter ? "abonniert" : "abbestellt"]);
  $("#summary-list").replaceChildren(
    ...rows.map(([term, value]) => {
      const row = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = term;
      dd.textContent = value;
      row.append(dt, dd);
      return row;
    }),
  );
  $("#summary-message").hidden = true;
}

$("#edit-registration").addEventListener("click", () => {
  showSummary(false);
  registrationForm.elements.attendance.focus();
});

function renderPublicContent(content) {
  if (content?.guests_welcome) $("#welcome-title").innerHTML = content.guests_welcome;
  if (content?.guests_info) $("#guests-info-copy").innerHTML = content.guests_info;
}

function fetchPublicContent() {
  if (!publicContentPromise) {
    publicContentPromise = fetch("/api/content", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Inhalte konnten nicht geladen werden (${response.status}).`);
      const payload = await response.json();
      publicContent = payload?.content || {};
      return publicContent;
    });
  }
  return publicContentPromise;
}

async function applyPublicContent() {
  if (publicContent) {
    renderPublicContent(publicContent);
    return;
  }
  try {
    const content = await fetchPublicContent();
    renderPublicContent(content);
  } catch {
    // Static fallback copy remains visible.
  }
}

function takeMagicLink() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const email = params.get("email");
  const code = params.get("code");
  if (!email || !code) return null;
  window.history.replaceState(null, "", window.location.pathname);
  return { email, code };
}

// One click confirms the login, so mail scanners cannot use up the code and
// nobody is signed in to a foreign address without seeing it.
function showMagicLink({ email, code }) {
  show("login");
  loginForm.elements.email.value = email;
  loginForm.elements.code.value = code;
  requestCodeForm.hidden = true;
  loginForm.hidden = false;
  loginSubmit.focus();
}

async function checkSession() {
  const magicLink = takeMagicLink();
  try {
    const data = await api("/api/me");
    if (data.authenticated && (!magicLink || magicLink.email === data.email)) renderMember(data);
    else if (magicLink) showMagicLink(magicLink);
    else show("login");
  } catch (error) {
    if (error.status === 401 && magicLink) showMagicLink(magicLink);
    else if (error.status === 401) show("login");
    else {
      show("login");
      requestCodeMessage.textContent = "Der Gästebereich ist gerade nicht erreichbar. Bitte später erneut versuchen.";
      requestCodeMessage.className = "alert alert-error";
      requestCodeMessage.hidden = false;
    }
  }
}

toggleCodeForm?.addEventListener("click", () => {
  const email = requestCodeForm.elements.email.value.trim();
  if (email) loginForm.elements.email.value = email;
  loginForm.hidden = false;
  loginForm.elements.code.focus();
});

let requestCodePending = false;

requestCodeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (requestCodePending) return;
  requestCodeMessage.hidden = true;
  const email = requestCodeForm.elements.email.value.trim();
  if (!email) {
    requestCodeMessage.textContent = "Bitte gib deine E-Mail-Adresse ein.";
    requestCodeMessage.className = "alert alert-error";
    requestCodeMessage.hidden = false;
    return;
  }
  requestCodePending = true;
  requestCodeSubmit.disabled = true;
  requestCodeSubmit.textContent = "Wird gesendet …";
  try {
    const payload = await api("/api/auth/request-code", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
    requestCodeMessage.textContent = payload.message || "Code wurde an deine E-Mail-Adresse geschickt.";
    requestCodeMessage.className = "alert alert-ok";
    requestCodeMessage.hidden = false;
    loginForm.elements.email.value = email;
    loginForm.hidden = false;
    loginForm.elements.code.focus();
  } catch (error) {
    requestCodeMessage.textContent = error.message;
    requestCodeMessage.className = "alert alert-error";
    requestCodeMessage.hidden = false;
    loginForm.elements.email.value = email;
    loginForm.hidden = false;
  } finally {
    requestCodePending = false;
    requestCodeSubmit.disabled = false;
    requestCodeSubmit.textContent = "Code senden";
  }
});

let loginPending = false;

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (loginPending) return;
  loginError.hidden = true;
  const email = loginForm.elements.email.value.trim();
  const code = loginForm.elements.code.value.trim();
  if (!email || !code) {
    loginError.textContent = "Bitte E-Mail-Adresse und Code eingeben.";
    loginError.hidden = false;
    return;
  }
  loginPending = true;
  loginSubmit.disabled = true;
  loginSubmit.textContent = "Wird geprüft …";
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, code }),
    });
    loginForm.reset();
    requestCodeForm.hidden = false;
    const data = await api("/api/me");
    renderMember(data);
  } catch (error) {
    requestCodeForm.hidden = false;
    loginError.textContent =
      error.status === 0
        ? `${error.message} Falls der Code bereits verbraucht wurde, fordere einen neuen Code an.`
        : error.message;
    loginError.hidden = false;
  } finally {
    loginPending = false;
    loginSubmit.disabled = false;
    loginSubmit.textContent = "Anmelden";
  }
});

let registrationPending = false;

registrationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (registrationPending) return;
  registrationMessage.hidden = true;
  const arrivalPlan = decodePlanValue($("#arrival-plan")?.value || "");
  const departurePlan = decodePlanValue($("#departure-plan")?.value || "");
  const planCheck = normalizePlanInput(
    {
      arrivalDay: arrivalPlan.day,
      arrivalSlot: arrivalPlan.slot,
      departureDay: departurePlan.day,
      departureSlot: departurePlan.slot,
    },
    currentMember?.festival?.days || [],
  );
  if (!planCheck.ok) {
    registrationMessage.textContent = planCheck.error;
    registrationMessage.className = "alert alert-error";
    registrationMessage.hidden = false;
    return;
  }
  const previous = currentMember?.registration || {};
  const payload = {
    displayName: registrationForm.elements.displayName.value.trim(),
    adults: Number(registrationForm.elements.adults.value),
    children: Number(registrationForm.elements.children.value),
    newsletter: registrationForm.elements.newsletter.checked,
    attendance: registrationForm.elements.attendance.value,
    camping: registrationForm.elements.camping.value,
    foodPreference: registrationForm.elements.foodPreference.value,
    foodNotes: registrationForm.elements.foodNotes.value.trim(),
    arrival: previous.arrival || "",
    departure: previous.departure || "",
    arrivalDay: arrivalPlan.day,
    arrivalSlot: arrivalPlan.slot,
    departureDay: departurePlan.day,
    departureSlot: departurePlan.slot,
    expectedRevision: previous.revision,
    notes: registrationForm.elements.notes.value.trim(),
    privacyAccepted: registrationForm.elements.privacyAccepted.checked,
  };
  const button = $("#registration-submit");
  registrationPending = true;
  button.disabled = true;
  button.textContent = "Speichert …";
  try {
    const data = await api("/api/me/registration", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    renderMember({ ...currentMember, newsletter: payload.newsletter, registration: data.registration });
    const message = data.registration.attendance === "zugesagt" ? "Gespeichert. Wir freuen uns auf euch!" : "Gespeichert.";
    const target = data.registration.attendance === "noch_offen" ? registrationMessage : $("#summary-message");
    target.textContent = message;
    target.className = "alert alert-ok";
    target.hidden = false;
  } catch (error) {
    if (error.status === 401) {
      show("login");
      loginForm.hidden = false;
      loginError.textContent = "Deine Sitzung ist abgelaufen. Bitte erneut anmelden.";
      loginError.hidden = false;
    } else if (error.status === 409) {
      try {
        const fresh = await api("/api/me");
        renderMember(fresh);
        showSummary(false);
      } catch {
        // Ursprüngliche Fehlermeldung bleibt sichtbar.
      }
      registrationMessage.textContent = error.message || "Deine Angaben wurden zwischenzeitlich geändert. Bitte prüfen und erneut speichern.";
      registrationMessage.className = "alert alert-error";
      registrationMessage.hidden = false;
    } else {
      registrationMessage.textContent = error.message;
      registrationMessage.className = "alert alert-error";
      registrationMessage.hidden = false;
    }
  } finally {
    registrationPending = false;
    button.disabled = false;
    button.textContent = "Speichern";
  }
});

let logoutPending = false;

logoutButton.addEventListener("click", async () => {
  if (logoutPending) return;
  logoutPending = true;
  try {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
  } catch {
    // Logout bleibt lokal wirksam, auch wenn das Netzwerk kurzzeitig gestört ist.
  } finally {
    logoutPending = false;
    show("login");
  }
});

checkSession();
