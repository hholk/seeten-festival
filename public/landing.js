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
  if (status && !event.registrationOpen) {
    status.textContent = "Die Anmeldung ist gerade geschlossen.";
    status.hidden = false;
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
