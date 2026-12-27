const $ = (selector) => document.querySelector(selector);

function setText(selector, value) {
  const element = $(selector);
  if (element && value) element.textContent = value;
}

// Server-sanitized rich text (allowlist in src/html-sanitizer.mjs). Never inject raw
// input from the client; content from /api/content was sanitized before storage.
function setRich(selector, html) {
  const element = $(selector);
  if (element && typeof html === "string" && html.trim()) element.innerHTML = html;
}

function applyPhotoAlbum(album) {
  const section = $("#photo-album-section");
  const link = $("#photo-album-link");
  if (!section || !link) return;
  if (!album || !album.url) {
    section.hidden = true;
    link.removeAttribute("href");
    return;
  }
  link.href = album.url;
  section.hidden = false;
}

async function fetchJson(path) {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${path} failed (${response.status})`);
  return response.json();
}

function applyEvent(event) {
  if (!event) return;
  setText("#hero-claim", event.claim);
  setText("#hero-desc", event.description);
  setText("#event-dates", event.dates);
  setText("#event-location", event.location);
  setText("#event-location-detail", event.locationDetail);
  setText("#event-note", event.publicNote);
  const status = $("#registration-status");
  if (status) {
    if (!event.registrationOpen) {
      status.textContent = "Anmeldung derzeit geschlossen";
    } else if (event.dates && event.location) {
      status.textContent = `${event.dates} · ${event.location}`;
    }
  }
}

function applyContent({ content, photoAlbum } = {}) {
  if (content) {
    setRich("#hero-claim", content.landing_hero);
    setRich("#landing-camp-copy", content.landing_camp);
    setRich("#event-note", content.landing_disclaimer);
  }
  applyPhotoAlbum(photoAlbum);
}

async function loadPageData() {
  const [eventResult, contentResult] = await Promise.allSettled([
    fetchJson("/api/event"),
    fetchJson("/api/content"),
  ]);
  // Apply event data first so custom WYSIWYG content can override shared fields
  // (#hero-claim, #event-note, ...) regardless of which response arrived first.
  if (eventResult.status === "fulfilled") {
    applyEvent(eventResult.value?.event);
  }
  if (contentResult.status === "fulfilled") {
    applyContent(contentResult.value);
  }
}

loadPageData();

const popup = $("#banner-popup");
const requestForm = $("#banner-request-form");
const requestError = $("#banner-request-error");
const requestSubmit = $("#banner-request-submit");
const verifyForm = $("#banner-verify-form");
const verifyInfo = $("#banner-info");
const verifyError = $("#banner-error");
const verifySubmit = $("#banner-submit");
const popupClose = $("#banner-close");
const haveCodeBtn = $("#banner-have-code");
const backBtn = $("#banner-back");

function switchToVerify(email = "", infoMessage = "") {
  if (email && verifyForm) verifyForm.elements.email.value = email;
  if (requestForm) requestForm.hidden = true;
  if (verifyForm) verifyForm.hidden = false;
  if (verifyError) verifyError.hidden = true;
  if (verifyInfo) {
    verifyInfo.textContent = infoMessage;
    verifyInfo.hidden = !infoMessage;
  }
  verifyForm?.elements.code.focus();
}

function switchToRequest() {
  if (verifyForm) verifyForm.hidden = true;
  if (requestForm) requestForm.hidden = false;
  if (requestError) requestError.hidden = true;
}

async function openBanner() {
  if (!popup || typeof popup.showModal !== "function") return;
  if (sessionStorage.getItem("seeten-banner-dismissed") === "1") return;
  try {
    const response = await fetch("/api/me", { credentials: "same-origin", headers: { accept: "application/json" } });
    if (response.ok) return;
  } catch {
    // Show banner even if API is briefly unavailable.
  }
  if (!popup.open) popup.showModal();
}

function closeBanner() {
  sessionStorage.setItem("seeten-banner-dismissed", "1");
  if (popup?.open) popup.close();
}

popupClose?.addEventListener("click", closeBanner);
popup?.addEventListener("click", (event) => {
  if (event.target === popup) closeBanner();
});
haveCodeBtn?.addEventListener("click", () => switchToVerify(requestForm?.elements.email.value.trim() || ""));
backBtn?.addEventListener("click", switchToRequest);

requestForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  requestError.hidden = true;
  const email = requestForm.elements.email.value.trim();
  if (!email) {
    requestError.textContent = "Bitte gib deine E-Mail-Adresse ein.";
    requestError.hidden = false;
    return;
  }
  requestSubmit.disabled = true;
  requestSubmit.textContent = "Wird gesendet …";
  try {
    const response = await fetch("/api/auth/request-code", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Code konnte nicht gesendet werden.");
    switchToVerify(email, payload.message || "Code wurde an deine E-Mail-Adresse geschickt.");
  } catch (error) {
    requestError.textContent = error.message;
    requestError.hidden = false;
  } finally {
    requestSubmit.disabled = false;
    requestSubmit.textContent = "Code per E-Mail senden →";
  }
});

verifyForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  verifyError.hidden = true;
  const email = verifyForm.elements.email.value.trim();
  const code = verifyForm.elements.code.value.trim();
  if (!email || !code) {
    verifyError.textContent = "Bitte E-Mail-Adresse und Code eingeben.";
    verifyError.hidden = false;
    return;
  }
  verifySubmit.disabled = true;
  verifySubmit.textContent = "Wird geprüft …";
  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email, code }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "E-Mail-Adresse oder Code ist nicht korrekt.");
    sessionStorage.removeItem("seeten-banner-dismissed");
    window.location.assign("/anmeldung");
  } catch (error) {
    verifyError.textContent = error.message;
    verifyError.hidden = false;
    verifySubmit.disabled = false;
    verifySubmit.textContent = "Anmelden →";
  }
});

setTimeout(openBanner, 550);
