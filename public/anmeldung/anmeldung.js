const $ = (selector, root = document) => root.querySelector(selector);

const loadingView = $("#loading-view");
const loginView = $("#login-view");
const memberView = $("#member-view");
const loginForm = $("#login-form");
const loginError = $("#login-error");
const loginSubmit = $("#login-submit");
const registrationForm = $("#registration-form");
const registrationMessage = $("#registration-message");
const logoutButton = $("#logout-button");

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
    // Keep the HTTP error.
  }
  if (!response.ok) {
    const error = new Error(payload.error || `Anfrage fehlgeschlagen (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function renderMember(data) {
  const { email, registration, festival } = data;
  setText("#member-email", email, "");
  setText("#data-dates", festival.dates);
  setText("#data-location", festival.location);
  setText("#data-price", festival.price);
  const privateInfo = $("#data-private-info");
  if (festival.privateInfo) {
    privateInfo.textContent = festival.privateInfo;
    privateInfo.hidden = false;
  } else {
    privateInfo.hidden = true;
  }
  const contact = $("#data-contact-line");
  if (festival.contactEmail) {
    contact.textContent = `Fragen? Kontakt: ${festival.contactEmail}`;
    contact.hidden = false;
  } else {
    contact.hidden = true;
  }
  registrationForm.elements.displayName.value = registration.display_name || "";
  registrationForm.elements.attendance.value = registration.attendance || "noch_offen";
  registrationForm.elements.camping.value = registration.camping || "noch_offen";
  registrationForm.elements.arrival.value = registration.arrival || "";
  registrationForm.elements.departure.value = registration.departure || "";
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
  show("member");
}

async function checkSession() {
  try {
    const data = await api("/api/me");
    if (data.authenticated) renderMember(data);
    else show("login");
  } catch (error) {
    if (error.status === 401) show("login");
    else {
      show("login");
      loginError.textContent = "Der Gästebereich ist gerade nicht erreichbar. Bitte später erneut versuchen.";
      loginError.hidden = false;
    }
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.hidden = true;
  const email = loginForm.elements.email.value.trim();
  const code = loginForm.elements.code.value.trim();
  if (!email || !code) {
    loginError.textContent = "Bitte E-Mail-Adresse und Code eingeben.";
    loginError.hidden = false;
    return;
  }
  loginSubmit.disabled = true;
  loginSubmit.textContent = "Wird geprüft …";
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, code }),
    });
    loginForm.reset();
    const data = await api("/api/me");
    renderMember(data);
  } catch (error) {
    loginError.textContent = error.message;
    loginError.hidden = false;
  } finally {
    loginSubmit.disabled = false;
    loginSubmit.textContent = "Daten abrufen →";
  }
});

registrationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  registrationMessage.hidden = true;
  const payload = {
    displayName: registrationForm.elements.displayName.value.trim(),
    attendance: registrationForm.elements.attendance.value,
    camping: registrationForm.elements.camping.value,
    arrival: registrationForm.elements.arrival.value.trim(),
    departure: registrationForm.elements.departure.value.trim(),
    notes: registrationForm.elements.notes.value.trim(),
    privacyAccepted: registrationForm.elements.privacyAccepted.checked,
  };
  const button = $("#registration-submit");
  button.disabled = true;
  button.textContent = "Speichert …";
  try {
    const data = await api("/api/me/registration", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    const current = await api("/api/me");
    renderMember(current);
    registrationMessage.textContent =
      data.registration.attendance === "zugesagt"
        ? "Gespeichert. Wir freuen uns auf dich!"
        : "Deine Anmeldung wurde gespeichert.";
    registrationMessage.className = "alert alert-ok";
    registrationMessage.hidden = false;
  } catch (error) {
    if (error.status === 401) {
      show("login");
      loginError.textContent = "Deine Sitzung ist abgelaufen. Bitte erneut anmelden.";
      loginError.hidden = false;
    } else {
      registrationMessage.textContent = error.message;
      registrationMessage.className = "alert alert-error";
      registrationMessage.hidden = false;
    }
  } finally {
    button.disabled = false;
    button.textContent = "Anmeldung speichern";
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
  } finally {
    show("login");
  }
});

checkSession();
