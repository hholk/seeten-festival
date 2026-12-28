import { createApiClient } from "../api-client.js";
import {
  ARRIVAL_SLOTS,
  SLOT_KEYS,
  dayLabel,
  encodePlanValue,
  normalizePlanInput,
  planValueLabel,
  slotLabel,
} from "./arrival-plan.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const api = createApiClient();

const loadingView = $("#loading-view");
const loginView = $("#login-view");
const memberView = $("#member-view");
const authStageRequest = $("#auth-stage-request");
const requestCodeForm = $("#request-code-form");
const requestCodeMessage = $("#request-code-message");
const requestCodeSubmit = $("#request-code-submit");
const requestEmailError = $("#request-email-error");
const toggleCodeForm = $("#toggle-code-form");
const loginForm = $("#login-form");
const loginEmailDisplay = $("#login-email-display");
const loginEmailField = $("#login-email-field");
const changeEmailButton = $("#change-email-button");
const loginError = $("#login-error");
const loginSubmit = $("#login-submit");
const resendCodeButton = $("#resend-code-button");
const resendHint = $("#resend-hint");
const registrationForm = $("#registration-form");
const registrationMessage = $("#registration-message");
const logoutButton = $("#logout-button");
const summaryPanel = $("#summary-panel");
const registrationPanel = $("#registration-panel");
const summaryTitle = $("#summary-title");
const notesDetails = $("#notes-details");

const ATTENDANCE_LABELS = { zugesagt: "Ich bin dabei", abgesagt: "Ich kann leider nicht", noch_offen: "Noch offen" };
const CAMPING_LABELS = {
  zelt: "Zelt",
  camper: "Camper / Van",
  wohnwagen: "Wohnwagen",
  halle: "In der Halle",
  ohne: "Heimschläfer / ohne Übernachtung",
  noch_offen: "Noch offen",
};
const FOOD_LABELS = {
  alles: "Alles",
  vegetarisch: "Vegetarisch",
  vegan: "Vegan",
  sonstiges: "Sonstiges",
  noch_offen: "Noch offen",
};

let currentMember = null;
let publicContentPromise = null;
let publicContent = null;
let lastRequestedEmail = "";
let formDirty = false;
let requestCodePending = false;
let resendPending = false;
let loginPending = false;
let registrationPending = false;
let resendState = { remaining: null, until: 0, timer: null };
let logoutPending = false;
let pendingDraft = null; // { email, payload } – nur im Speicher, nie localStorage
let conflictState = null; // { fresh, attempted }

const conflictPanel = $("#conflict-panel");
const conflictText = $("#conflict-text");
const conflictKeep = $("#conflict-keep");
const conflictServer = $("#conflict-server");

function setStep(step) {
  for (const list of $$(".flow-progress")) {
    const items = $$("li", list);
    for (const item of items) {
      const value = Number(item.dataset.step);
      const current = value === step;
      item.classList.toggle("is-current", current);
      item.classList.toggle("is-done", value < step);
      if (current) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
  }
}

function show(view) {
  loadingView.hidden = view !== "loading";
  loginView.hidden = view !== "login";
  memberView.hidden = view !== "member";
  logoutButton.hidden = view !== "member";
  document.body.classList.toggle("is-member-view", view === "member");
  if (view === "login") setStep(1);
  // Schritt aus dem tatsächlich sichtbaren Zustand ableiten: Zusammenfassung
  // sichtbar = Fertig (3), Formular sichtbar = Rückmeldung (2).
  if (view === "member") setStep(summaryPanel && !summaryPanel.hidden ? 3 : 2);
}

function setText(selector, value, fallback = "Noch offen") {
  const element = $(selector);
  if (element) element.textContent = value || fallback;
}

function setRadioValue(name, value) {
  const radios = $$(`input[type="radio"][name="${name}"]`, registrationForm);
  if (!radios.length) return;
  const allowed = radios.some((radio) => radio.value === value);
  const target = allowed ? value : radios[0].value;
  for (const radio of radios) radio.checked = radio.value === target;
}

function selectedRadioLabel(name, labels, fallback = "Noch offen") {
  const checked = $(`input[type="radio"][name="${name}"]:checked`, registrationForm);
  return labels[checked?.value] || fallback;
}

const PLAN_SHORT_HINTS = { morning: "6–12", afternoon: "12–18", night: "18–6" };

function fillPlanDaySelect(select, days, value) {
  if (!select) return;
  select.replaceChildren();
  const open = document.createElement("option");
  open.value = "";
  open.textContent = "Tag: Noch offen";
  select.append(open);
  for (const date of days || []) {
    const option = document.createElement("option");
    option.value = date;
    option.textContent = dayLabel(date);
    select.append(option);
  }
  select.value = value && (days || []).includes(value) ? value : "";
}

function fillPlanSlotSelect(select, value) {
  if (!select) return;
  select.replaceChildren();
  const open = document.createElement("option");
  open.value = "";
  open.textContent = "Zeit: Noch offen";
  select.append(open);
  for (const entry of ARRIVAL_SLOTS) {
    const option = document.createElement("option");
    option.value = entry.key;
    option.textContent = `${entry.label} (${PLAN_SHORT_HINTS[entry.key] || entry.hint})`;
    select.append(option);
  }
  select.value = SLOT_KEYS.includes(value) ? value : "";
}

function readPlanEndpoint(prefix) {
  return {
    day: $(`#${prefix}-day`)?.value || "",
    slot: $(`#${prefix}-slot`)?.value || "",
  };
}

function writePlanEndpoint(prefix, day, slot) {
  const weekdays = currentMember?.festival?.days || [];
  fillPlanDaySelect($(`#${prefix}-day`), weekdays, day || "");
  fillPlanSlotSelect($(`#${prefix}-slot`), slot || "");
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

function updatePartyTotal() {
  const total = $("#party-total");
  if (!total) return;
  const adults = Number(registrationForm.elements.adults.value) || 1;
  const children = Number(registrationForm.elements.children.value) || 0;
  const people = adults + children;
  total.textContent = `Zusammen: ${people} ${people === 1 ? "Person" : "Personen"} (${adults} ${adults === 1 ? "Erwachsener" : "Erwachsene"}, ${children} ${children === 1 ? "Kind" : "Kinder"})`;
}

function updateAttendanceSections() {
  const attendance = registrationForm.elements.attendance.value || "noch_offen";
  const coming = attendance === "zugesagt";
  for (const id of ["#party-group", "#stay-section", "#travel-section"]) {
    const section = $(id);
    if (section) section.hidden = !coming;
  }
  if (coming) updatePartyTotal();
}

function slotIndex(slot) {
  return SLOT_KEYS.indexOf(slot);
}

function updatePlanUi() {
  const arrival = readPlanEndpoint("arrival");
  const departure = readPlanEndpoint("departure");
  const days = currentMember?.festival?.days || [];
  const arrivalDayIndex = days.indexOf(arrival.day);
  const departureDayIndex = days.indexOf(departure.day);

  // Frühere Abreisetage/-zeiten deaktivieren, ohne die Auswahl still zu ersetzen.
  for (const option of $$("#departure-day option")) {
    if (!option.value) continue;
    option.disabled = arrival.day && days.indexOf(option.value) < arrivalDayIndex;
  }
  for (const option of $$("#departure-slot option")) {
    if (!option.value) continue;
    const sameDay = arrival.day && departure.day && arrival.day === departure.day;
    option.disabled = Boolean(
      sameDay && arrival.slot && slotIndex(option.value) < slotIndex(arrival.slot),
    );
  }
  const departureDayInvalid = $("#departure-day")?.selectedOptions[0]?.disabled === true;
  const departureSlotInvalid = $("#departure-slot")?.selectedOptions[0]?.disabled === true;
  const departureInvalid = departureDayInvalid || departureSlotInvalid;
  $("#departure-day")?.setAttribute("aria-invalid", String(departureInvalid));

  const arrivalComplete = arrival.day && arrival.slot;
  const arrivalPartial = Boolean(arrival.day || arrival.slot) && !arrivalComplete;
  const arrivalSummary = $("#arrival-summary");
  if (arrivalSummary) {
    arrivalSummary.hidden = !(arrival.day || arrival.slot);
    arrivalSummary.classList.toggle("is-error", arrivalPartial);
    arrivalSummary.textContent = arrivalPartial
      ? "Bitte Tag und Tageszeit der Anreise wählen."
      : `Anreise: ${dayLabel(arrival.day)} · ${slotLabel(arrival.slot, { withHint: false })}`;
  }
  const departureComplete = departure.day && departure.slot;
  const departurePartial = Boolean(departure.day || departure.slot) && !departureComplete;
  const departureSummary = $("#departure-summary");
  if (departureSummary) {
    departureSummary.hidden = !(departure.day || departure.slot);
    const invalid = departureInvalid || departurePartial;
    departureSummary.classList.toggle("is-error", invalid);
    departureSummary.textContent = departureInvalid
      ? "Abreise muss nach der Anreise liegen."
      : departurePartial
        ? "Bitte Tag und Tageszeit der Abreise wählen."
        : `Abreise: ${dayLabel(departure.day)} · ${slotLabel(departure.slot, { withHint: false })}`;
  }
  void departureDayIndex;
}

function setFormDisabled(disabled) {
  for (const element of $$("input, select, textarea, button", registrationForm)) {
    if (element.id === "edit-registration") continue;
    element.disabled = disabled;
  }
  const submit = $("#registration-submit");
  if (submit) submit.disabled = disabled;
}

function renderMember(data) {
  currentMember = data;
  formDirty = false;
  conflictState = null;
  if (conflictPanel) conflictPanel.hidden = true;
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
  setRadioValue("attendance", registration.attendance || "noch_offen");
  setRadioValue("camping", registration.camping || "noch_offen");
  setRadioValue("foodPreference", registration.food_preference || "noch_offen");
  registrationForm.elements.foodNotes.value = registration.food_notes || "";
  writePlanEndpoint("arrival", registration.arrival_day, registration.arrival_slot);
  writePlanEndpoint("departure", registration.departure_day, registration.departure_slot);
  renderLegacyNote("#arrival-legacy", "Anreise", registration.arrival);
  renderLegacyNote("#departure-legacy", "Abreise", registration.departure);
  registrationForm.elements.notes.value = registration.notes || "";
  if (notesDetails) notesDetails.open = Boolean(String(registration.notes || "").trim());
  updateAttendanceSections();
  updatePlanUi();
  updateStepperButtons();

  const accepted = Boolean(registration.privacy_accepted_at);
  registrationForm.elements.privacyAccepted.checked = accepted;
  $("#privacy-row").hidden = accepted;
  registrationForm.elements.privacyAccepted.required = !accepted;
  registrationMessage.hidden = true;
  setFormDisabled(!festival.registrationOpen);
  if (!festival.registrationOpen) {
    registrationMessage.textContent = "Die Anmeldung ist derzeit geschlossen. Deine bisherigen Angaben bleiben sichtbar.";
    registrationMessage.className = "alert";
    registrationMessage.hidden = false;
  }
  // Beantwortet: Zusammenfassung zuerst, das Formular öffnet sich auf Wunsch.
  showSummary(registration.attendance !== "noch_offen");
  show("member");
}

function showSummary(visible, { focus = false } = {}) {
  summaryPanel.hidden = !visible;
  registrationPanel.hidden = visible;
  if (!visible) {
    setStep(2);
    return;
  }
  setStep(3);
  const { registration } = currentMember;
  const coming = registration.attendance === "zugesagt";
  const rows = [["Teilnahme", ATTENDANCE_LABELS[registration.attendance] || "Noch offen"]];
  if (coming) {
    const children = registration.children || 0;
    rows.push(
      ["Personen", `${registration.adults} ${registration.adults === 1 ? "Erwachsener" : "Erwachsene"}, ${children} ${children === 1 ? "Kind" : "Kinder"}`],
      ["Schlafen", CAMPING_LABELS[registration.camping] || "Noch offen"],
      ["Essen", [FOOD_LABELS[registration.food_preference] || "Noch offen", registration.food_notes].filter(Boolean).join(", ")],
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
  if (focus && summaryTitle) summaryTitle.focus({ preventScroll: false });
}

$("#edit-registration").addEventListener("click", () => {
  showSummary(false);
  const first = $('input[name="attendance"]:checked', registrationForm) || $('input[name="attendance"]', registrationForm);
  first?.focus();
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
    // Statischer Fallback-Text bleibt sichtbar.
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

// ---------------------------------------------------------------------
// Anmeldung: ein aktiver Schritt (E-Mail -> Code)
// ---------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function showRequestStage({ email = "", focus = true } = {}) {
  authStageRequest.hidden = false;
  requestCodeForm.hidden = false;
  loginForm.hidden = true;
  loginError.hidden = true;
  if (email) requestCodeForm.elements.email.value = email;
  if (focus) requestCodeForm.elements.email.focus();
}

function showCodeStage({ email = "", focusCode = true } = {}) {
  authStageRequest.hidden = true;
  loginForm.hidden = false;
  loginError.hidden = true;
  loginForm.elements.email.value = email;
  loginEmailDisplay.textContent = email || "deine E-Mail-Adresse";
  loginEmailField.hidden = Boolean(email);
  loginForm.elements.email.required = !email;
  updateResendUi();
  if (focusCode) loginForm.elements.code.focus();
}

function validateEmailField({ focus = false } = {}) {
  const input = requestCodeForm.elements.email;
  const value = input.value.trim();
  let message = "";
  if (!value) message = "Bitte gib deine E-Mail-Adresse ein.";
  else if (!EMAIL_RE.test(value)) message = "Bitte prüfe die E-Mail-Adresse – z. B. name@beispiel.de.";
  if (requestEmailError) {
    requestEmailError.textContent = message;
    requestEmailError.hidden = !message;
  }
  input.setAttribute("aria-invalid", String(Boolean(message)));
  if (message && focus) input.focus();
  return !message;
}

function stopResendTimer() {
  if (resendState.timer) window.clearInterval(resendState.timer);
  resendState.timer = null;
}

function updateResendUi() {
  if (!resendCodeButton || !resendHint) return;
  const now = Date.now();
  if (resendState.until > now) {
    const seconds = Math.max(1, Math.ceil((resendState.until - now) / 1000));
    const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
    const ss = String(seconds % 60).padStart(2, "0");
    resendCodeButton.disabled = true;
    resendHint.textContent = `Erneut senden in ${mm}:${ss}`;
    if (!resendState.timer) {
      resendState.timer = window.setInterval(() => {
        if (resendState.until <= Date.now()) {
          stopResendTimer();
          resendState.until = 0;
          resendState.remaining = null;
          updateResendUi();
        } else {
          updateResendUi();
        }
      }, 1000);
    }
    return;
  }
  stopResendTimer();
  if (resendState.remaining === 0) {
    resendCodeButton.disabled = true;
    resendHint.textContent = "Code-Limit erreicht. Bitte warte kurz.";
    return;
  }
  resendCodeButton.disabled = resendPending || requestCodePending;
  resendHint.textContent =
    typeof resendState.remaining === "number"
      ? `Noch ${resendState.remaining} von 5 Code-Anfragen in diesem Zeitfenster möglich.`
      : "";
}

function applyRateLimit(rateLimit) {
  if (!rateLimit || typeof rateLimit !== "object") return;
  if (typeof rateLimit.remaining === "number") resendState.remaining = rateLimit.remaining;
  if (resendState.remaining === 0 && Number(rateLimit.retryAfterSeconds) > 0) {
    resendState.until = Date.now() + Number(rateLimit.retryAfterSeconds) * 1000;
  }
  updateResendUi();
}

async function requestCode(email) {
  const message = await api("/api/auth/request-code", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
  lastRequestedEmail = email;
  requestCodeMessage.textContent =
    message.message || "Wir haben dir einen Code an deine E-Mail-Adresse geschickt.";
  requestCodeMessage.className = "alert alert-ok";
  requestCodeMessage.hidden = false;
  applyRateLimit(message.rateLimit);
  return message;
}

function restoreDraftToForm(payload) {
  registrationForm.elements.displayName.value = payload.displayName || "";
  registrationForm.elements.adults.value = String(payload.adults ?? 1);
  registrationForm.elements.children.value = String(payload.children ?? 0);
  registrationForm.elements.newsletter.checked = Boolean(payload.newsletter);
  setRadioValue("attendance", payload.attendance || "noch_offen");
  setRadioValue("camping", payload.camping || "noch_offen");
  setRadioValue("foodPreference", payload.foodPreference || "noch_offen");
  registrationForm.elements.foodNotes.value = payload.foodNotes || "";
  registrationForm.elements.notes.value = payload.notes || "";
  if (notesDetails) notesDetails.open = Boolean(String(payload.notes || "").trim());
  writePlanEndpoint("arrival", payload.arrivalDay || "", payload.arrivalSlot || "");
  writePlanEndpoint("departure", payload.departureDay || "", payload.departureSlot || "");
  registrationForm.elements.privacyAccepted.checked = Boolean(payload.privacyAccepted);
  updateAttendanceSections();
  updatePlanUi();
  updateStepperButtons();
  showSummary(false);
  formDirty = true;
}

function handleAuthenticated(data) {
  renderMember(data);
  if (pendingDraft) {
    const draft = pendingDraft;
    pendingDraft = null;
    if (draft.email === String(data.email || "").toLowerCase()) {
      restoreDraftToForm(draft.payload);
      registrationMessage.textContent =
        "Deine nicht gespeicherten Änderungen wurden wiederhergestellt. Bitte prüfe sie und speichere erneut.";
      registrationMessage.className = "alert alert-ok";
      registrationMessage.hidden = false;
      return;
    }
  }
  if (summaryPanel.hidden) {
    const first = $('input[name="attendance"]:checked', registrationForm) || $('input[name="attendance"]', registrationForm);
    first?.focus();
  } else if (summaryTitle) {
    summaryTitle.focus();
  }
}

function showConflictPanel(fresh) {
  if (!conflictPanel) return;
  conflictPanel.hidden = false;
  const closed = fresh?.festival?.registrationOpen === false;
  if (conflictText) {
    conflictText.textContent = closed
      ? "Diese Rückmeldung wurde zwischenzeitlich geändert und die Anmeldung ist jetzt geschlossen. Deine Eingaben sind noch hier – du kannst den Serverstand übernehmen."
      : "Diese Rückmeldung wurde zwischenzeitlich in einer anderen Sitzung geändert. Deine Eingaben sind noch hier – wähle bewusst, was gelten soll.";
  }
  if (conflictKeep) conflictKeep.disabled = closed;
  if (registrationMessage) registrationMessage.hidden = true;
  const target = conflictKeep && !conflictKeep.disabled ? conflictKeep : conflictServer;
  conflictPanel.scrollIntoView?.({ block: "nearest", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : "smooth" });
  target?.focus({ preventScroll: true });
}

function showMagicLink({ email, code }) {
  show("login");
  showCodeStage({ email, focusCode: false });
  loginForm.elements.code.value = code;
  requestCodeForm.hidden = true;
  loginSubmit.focus();
}

async function checkSession() {
  const magicLink = takeMagicLink();
  try {
    const data = await api("/api/me");
    if (data.authenticated && (!magicLink || magicLink.email === data.email)) renderMember(data);
    else if (magicLink) showMagicLink(magicLink);
    else {
      show("login");
      showRequestStage({ focus: false });
    }
  } catch (error) {
    if (error.status === 401 && magicLink) showMagicLink(magicLink);
    else if (error.status === 401) {
      show("login");
      showRequestStage({ focus: false });
    } else {
      show("login");
      showRequestStage({ focus: false });
      requestCodeMessage.textContent = "Der Gästebereich ist gerade nicht erreichbar. Bitte später erneut versuchen.";
      requestCodeMessage.className = "alert alert-error";
      requestCodeMessage.hidden = false;
    }
  }
}

requestCodeForm.elements.email.addEventListener("input", () => {
  if (requestEmailError && !requestEmailError.hidden) validateEmailField();
});
requestCodeForm.elements.email.addEventListener("blur", () => {
  if (requestCodeForm.elements.email.value.trim()) validateEmailField();
});

toggleCodeForm?.addEventListener("click", () => {
  const email = requestCodeForm.elements.email.value.trim();
  requestCodeMessage.hidden = true;
  showCodeStage({ email, focusCode: Boolean(email) });
  if (!email) loginForm.elements.email.focus();
});

changeEmailButton?.addEventListener("click", () => {
  requestCodeMessage.hidden = true;
  showRequestStage({ email: lastRequestedEmail || loginForm.elements.email.value.trim() });
});

requestCodeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (requestCodePending) return;
  requestCodeMessage.hidden = true;
  if (!validateEmailField({ focus: true })) return;
  const email = requestCodeForm.elements.email.value.trim();
  requestCodePending = true;
  requestCodeSubmit.disabled = true;
  requestCodeSubmit.textContent = "Wird gesendet …";
  try {
    await requestCode(email);
    showCodeStage({ email, focusCode: true });
  } catch (error) {
    requestCodeMessage.textContent = error.message;
    requestCodeMessage.className = "alert alert-error";
    requestCodeMessage.hidden = false;
    if (error.status === 429) {
      resendState.remaining = 0;
      resendState.until = Date.now() + (Number(error.retryAfter) || 60) * 1000;
      updateResendUi();
    }
  } finally {
    requestCodePending = false;
    requestCodeSubmit.disabled = false;
    requestCodeSubmit.textContent = "Code senden";
  }
});

resendCodeButton?.addEventListener("click", async () => {
  if (resendPending || requestCodePending) return;
  const email = lastRequestedEmail || loginForm.elements.email.value.trim();
  if (!email) {
    loginError.textContent = "Bitte gib zuerst deine E-Mail-Adresse ein.";
    loginError.hidden = false;
    return;
  }
  resendPending = true;
  loginError.hidden = true;
  resendCodeButton.disabled = true;
  resendHint.textContent = "Wird gesendet …";
  try {
    await requestCode(email);
    resendState.until = 0;
    updateResendUi();
  } catch (error) {
    resendHint.textContent = error.message;
    if (error.status === 429) {
      resendState.remaining = 0;
      resendState.until = Date.now() + (Number(error.retryAfter) || 60) * 1000;
      updateResendUi();
    }
  } finally {
    resendPending = false;
    updateResendUi();
  }
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (loginPending) return;
  loginError.hidden = true;
  const email = loginForm.elements.email.value.trim() || lastRequestedEmail;
  const code = loginForm.elements.code.value.trim();
  if (!email || !code) {
    loginError.textContent = !email ? "Bitte gib deine E-Mail-Adresse ein." : "Bitte gib den Code aus deiner E-Mail ein.";
    loginError.hidden = false;
    if (!email) loginForm.elements.email.focus();
    else loginForm.elements.code.focus();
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
    lastRequestedEmail = "";
    stopResendTimer();
    resendState = { remaining: null, until: 0, timer: null };
    const data = await api("/api/me");
    loginForm.elements.code.value = "";
    handleAuthenticated(data);
  } catch (error) {
    loginError.textContent =
      error.status === 0
        ? `${error.message} Falls der Code bereits verbraucht wurde, fordere einen neuen Code an.`
        : error.message;
    loginError.hidden = false;
    loginForm.elements.code.focus();
  } finally {
    loginPending = false;
    loginSubmit.disabled = false;
    loginSubmit.textContent = "Anmelden";
  }
});

// ---------------------------------------------------------------------
// Rückmeldung
// ---------------------------------------------------------------------
registrationForm.addEventListener("input", () => {
  formDirty = true;
});
registrationForm.addEventListener("change", (event) => {
  formDirty = true;
  const target = event.target;
  if (target?.name === "attendance") updateAttendanceSections();
  if (target?.name === "adults" || target?.name === "children") updatePartyTotal();
  if (["arrival-day", "arrival-slot", "departure-day", "departure-slot"].includes(target?.id)) updatePlanUi();
});

for (const button of $$(".stepper-btn", registrationForm)) {
  button.addEventListener("click", () => {
    const name = button.dataset.stepper;
    const delta = Number(button.dataset.delta);
    const select = registrationForm.elements[name];
    if (!select) return;
    const min = name === "adults" ? 1 : 0;
    const max = 10;
    const next = Math.max(min, Math.min(max, (Number(select.value) || min) + delta));
    if (next === Number(select.value)) return;
    select.value = String(next);
    formDirty = true;
    updatePartyTotal();
    updateStepperButtons();
  });
}

function updateStepperButtons() {
  for (const button of $$(".stepper-btn", registrationForm)) {
    const name = button.dataset.stepper;
    const delta = Number(button.dataset.delta);
    const value = Number(registrationForm.elements[name]?.value || 0);
    const min = name === "adults" ? 1 : 0;
    button.disabled = delta < 0 ? value <= min : value >= 10;
  }
}

function markFieldError(element, message) {
  const target = element?.closest?.("label, fieldset") || element;
  if (element?.scrollIntoView && !isElementVisible(element)) {
    element.scrollIntoView({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : "smooth" });
  }
  element?.focus?.({ preventScroll: true });
  void target;
  registrationMessage.textContent = message;
  registrationMessage.className = "alert alert-error";
  registrationMessage.hidden = false;
}

function isElementVisible(element) {
  const rect = element.getBoundingClientRect();
  return rect.top >= 0 && rect.bottom <= window.innerHeight;
}

registrationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (registrationPending) return;
  registrationMessage.hidden = true;
  if (conflictPanel) conflictPanel.hidden = true;
  conflictState = null;
  const checkout = (message, element) => {
    markFieldError(element, message);
    loginError.hidden = true;
    return false;
  };

  const attendanceInput = $('input[name="attendance"]:checked', registrationForm);
  if (!attendanceInput) {
    checkout("Bitte wähle zuerst, ob du kommst.", $('input[name="attendance"]', registrationForm));
    return;
  }
  const attendance = attendanceInput.value;
  if (!["zugesagt", "abgesagt", "noch_offen"].includes(attendance)) {
    checkout("Bitte wähle eine gültige Teilnahme.", attendanceInput);
    return;
  }

  const arrivalPlan = readPlanEndpoint("arrival");
  const departurePlan = readPlanEndpoint("departure");
  let planFields = {};
  if (attendance === "zugesagt") {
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
      const target =
        planCheck.error.includes("Abreise") && !planCheck.error.includes("Anreise")
          ? ($("#departure-day")?.value ? $("#departure-slot") : $("#departure-day"))
          : ($("#arrival-day")?.value ? $("#arrival-slot") : $("#arrival-day"));
      checkout(planCheck.error, target);
      return;
    }
    planFields = {
      arrivalDay: planCheck.plan.arrival_day,
      arrivalSlot: planCheck.plan.arrival_slot,
      departureDay: planCheck.plan.departure_day,
      departureSlot: planCheck.plan.departure_slot,
    };
  } else {
    // Bestehende strukturierte Angaben nicht still überschreiben: bisherige
    // Werte bleiben erhalten, wenn sie nicht aktiv geändert wurden.
    const previous = currentMember?.registration || {};
    planFields = {
      arrivalDay: previous.arrival_day || "",
      arrivalSlot: previous.arrival_slot || "",
      departureDay: previous.departure_day || "",
      departureSlot: previous.departure_slot || "",
    };
  }

  const privacyInput = registrationForm.elements.privacyAccepted;
  if (privacyInput.required && !privacyInput.checked) {
    checkout("Bitte bestätige die Datenschutzhinweise, bevor du speicherst.", privacyInput);
    return;
  }

  const previous = currentMember?.registration || {};
  const payload = {
    displayName: registrationForm.elements.displayName.value.trim(),
    adults: Number(registrationForm.elements.adults.value),
    children: Number(registrationForm.elements.children.value),
    newsletter: registrationForm.elements.newsletter.checked,
    attendance,
    camping: registrationForm.elements.camping.value || "noch_offen",
    foodPreference: registrationForm.elements.foodPreference.value || "noch_offen",
    foodNotes: registrationForm.elements.foodNotes.value.trim(),
    arrival: previous.arrival || "",
    departure: previous.departure || "",
    ...planFields,
    expectedRevision: previous.revision,
    notes: registrationForm.elements.notes.value.trim(),
    privacyAccepted: privacyInput.checked,
  };
  const button = $("#registration-submit");
  registrationPending = true;
  button.disabled = true;
  button.classList.add("is-busy");
  button.textContent = "Wird gespeichert …";
  try {
    const data = await api("/api/me/registration", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    const saved = data.registration;
    formDirty = false;
    pendingDraft = null;
    renderMember({ ...currentMember, newsletter: payload.newsletter, registration: saved });
    const savedAttendance = saved.attendance;
    const message =
      savedAttendance === "zugesagt"
        ? "Gespeichert: Deine Rückmeldung ist da. Wir freuen uns auf euch!"
        : "Gespeichert: Deine Rückmeldung ist da.";
    if (savedAttendance === "noch_offen") {
      registrationMessage.textContent = message;
      registrationMessage.className = "alert alert-ok";
      registrationMessage.hidden = false;
      const first = $('input[name="attendance"]:checked', registrationForm);
      first?.focus();
    } else {
      // renderMember zeigt die Zusammenfassung; Erfolgstext danach setzen,
      // damit showSummary ihn nicht wieder ausblendet.
      const target = $("#summary-message");
      target.textContent = message;
      target.className = "alert alert-ok";
      target.hidden = false;
      summaryTitle?.focus();
    }
  } catch (error) {
    if (error.status === 401) {
      pendingDraft = { email: String(currentMember?.email || "").toLowerCase(), payload };
      stopResendTimer();
      show("login");
      showCodeStage({ email: currentMember?.email || lastRequestedEmail || "", focusCode: true });
      loginError.textContent =
        "Deine Sitzung ist abgelaufen. Deine nicht gespeicherten Änderungen bleiben für diese E-Mail erhalten – bitte melde dich erneut an.";
      loginError.hidden = false;
    } else if (error.status === 409) {
      try {
        const fresh = await api("/api/me");
        conflictState = { fresh, attempted: payload };
        showConflictPanel(fresh);
      } catch {
        registrationMessage.textContent = error.message || "Deine Angaben wurden zwischenzeitlich geändert. Bitte prüfen und erneut speichern.";
        registrationMessage.className = "alert alert-error";
        registrationMessage.hidden = false;
      }
    } else {
      registrationMessage.textContent = error.message;
      registrationMessage.className = "alert alert-error";
      registrationMessage.hidden = false;
    }
  } finally {
    registrationPending = false;
    button.disabled = false;
    button.classList.remove("is-busy");
    button.textContent = "Speichern";
    if (currentMember?.festival && !currentMember.festival.registrationOpen) button.disabled = true;
  }
});

conflictKeep?.addEventListener("click", () => {
  if (!conflictState) return;
  const { fresh, attempted } = conflictState;
  if (fresh?.festival?.registrationOpen === false) return;
  const daysBefore = JSON.stringify(currentMember?.festival?.days || []);
  const daysAfter = JSON.stringify(fresh?.festival?.days || []);
  currentMember = { ...fresh };
  conflictState = null;
  if (conflictPanel) conflictPanel.hidden = true;
  if (daysBefore !== daysAfter) {
    // Event-Konfiguration hat sich geändert: Reisezeiten gegen neue Tage prüfen,
    // übrige Eingaben bleiben erhalten, keine stillen veralteten Werte senden.
    writePlanEndpoint("arrival", attempted.arrivalDay || "", attempted.arrivalSlot || "");
    writePlanEndpoint("departure", attempted.departureDay || "", attempted.departureSlot || "");
    updatePlanUi();
    const check = normalizePlanInput(
      {
        arrivalDay: attempted.arrivalDay || "",
        arrivalSlot: attempted.arrivalSlot || "",
        departureDay: attempted.departureDay || "",
        departureSlot: attempted.departureSlot || "",
      },
      fresh?.festival?.days || [],
    );
    if (!check.ok) {
      formDirty = true;
      showSummary(false);
      registrationMessage.textContent =
        "Die Festivaltage wurden geändert. Deine übrigen Eingaben bleiben erhalten – bitte wähle Anreise und Abreise neu.";
      registrationMessage.className = "alert alert-error";
      registrationMessage.hidden = false;
      $("#arrival-day")?.focus();
      return;
    }
  }
  showSummary(false);
  formDirty = true;
  registrationMessage.textContent = "Deine Änderungen bleiben erhalten. Bitte prüfe sie und speichere erneut.";
  registrationMessage.className = "alert alert-ok";
  registrationMessage.hidden = false;
  $("#registration-submit")?.focus();
});

conflictServer?.addEventListener("click", () => {
  if (!conflictState) return;
  const { fresh } = conflictState;
  conflictState = null;
  if (conflictPanel) conflictPanel.hidden = true;
  renderMember(fresh);
  showSummary(false);
  formDirty = false;
  registrationMessage.textContent = "Serverstand übernommen. Deine Eingaben entsprechen jetzt dem gespeicherten Stand.";
  registrationMessage.className = "alert alert-ok";
  registrationMessage.hidden = false;
  const first = $('input[name="attendance"]:checked', registrationForm);
  first?.focus();
});

logoutButton.addEventListener("click", async () => {
  if (logoutPending) return;
  logoutPending = true;
  try {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
  } catch {
    // Logout bleibt lokal wirksam, auch wenn das Netzwerk kurzzeitig gestört ist.
  } finally {
    logoutPending = false;
    formDirty = false;
    pendingDraft = null;
    conflictState = null;
    if (conflictPanel) conflictPanel.hidden = true;
    loginForm.hidden = true;
    show("login");
    showRequestStage({ focus: true });
  }
});

window.addEventListener("beforeunload", (event) => {
  if (!formDirty || memberView.hidden || registrationPanel.hidden) return;
  event.preventDefault();
  event.returnValue = "";
});

updateStepperButtons();
updatePartyTotal();
updateResendUi();
checkSession();
