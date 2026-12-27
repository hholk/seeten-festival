const $ = (selector) => document.querySelector(selector);

function setText(selector, value) {
  const element = $(selector);
  if (element) element.textContent = value;
}

async function loadEvent() {
  try {
    const response = await fetch("/api/event", { headers: { accept: "application/json" } });
    if (!response.ok) return;
    const { event } = await response.json();
    if (!event) return;
    setText("#hero-claim", event.claim || "Camping. Disco. See.");
    setText("#event-dates", event.dates || "Termin folgt in Kürze");
    setText("#event-location", event.location || "Ort wird noch bekannt gegeben");
    setText("#event-price", event.price || "Preis folgt");
    setText("#event-note", event.publicNote || "");
    const status = $("#registration-status");
    if (status) {
      if (event.capacity) status.textContent = `Für rund ${event.capacity} Menschen`;
      if (!event.registrationOpen) status.textContent = "Anmeldung derzeit geschlossen";
    }
  } catch {
    // Static fallback copy remains visible.
  }
}

loadEvent();

const popup = document.querySelector("#banner-popup");
const popupForm = document.querySelector("#banner-form");
const popupError = document.querySelector("#banner-error");
const popupSubmit = document.querySelector("#banner-submit");
const popupClose = document.querySelector("#banner-close");

async function openBanner() {
  if (!popup || typeof popup.showModal !== "function") return;
  if (sessionStorage.getItem("seeten-banner-dismissed") === "1") return;
  try {
    const response = await fetch("/api/me", { credentials: "same-origin", headers: { accept: "application/json" } });
    if (response.ok) return;
  } catch {
    // Show the banner even if the API is briefly unavailable.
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
popupForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  popupError.hidden = true;
  const email = popupForm.elements.email.value.trim();
  const code = popupForm.elements.code.value.trim();
  if (!email || !code) {
    popupError.textContent = "Bitte E-Mail-Adresse und Code eingeben.";
    popupError.hidden = false;
    return;
  }
  popupSubmit.disabled = true;
  popupSubmit.textContent = "Wird geprüft …";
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
    popupError.textContent = error.message;
    popupError.hidden = false;
    popupSubmit.disabled = false;
    popupSubmit.textContent = "Daten abrufen →";
  }
});

setTimeout(openBanner, 450);
