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

let registrationOpen = true;
let stickyCtaVisible = false;

function updateMobileCta() {
  const cta = $("#mobile-cta");
  if (!cta) return;
  const isMobile = window.matchMedia?.("(max-width: 760px)")?.matches;
  const show = Boolean(isMobile && registrationOpen && stickyCtaVisible);
  cta.hidden = !show;
  document.body.classList.toggle("has-mobile-cta", show);
}

function applyEvent(event) {
  if (!event) return;
  setText("#hero-claim", event.claim);
  setText("#hero-desc", event.description);
  setText("#event-dates", event.dates);
  setText("#event-location", event.location);
  setText("#event-location-detail", event.locationDetail);
  setText("#event-note", event.publicNote);
  if (event.dates) {
    const compact = String(event.dates).replace(/^.*?(\d{1,2}\.\s*\w+).*?(\d{1,2}\.\s*\w+\s*\d{4}).*$/, "$1 – $2");
    setText("#hero-ticket-date", compact.length <= 32 ? compact : event.dates);
  }
  if (event.location) {
    setText("#hero-ticket-place", String(event.location).replace(/,\s*\d{5}\s+/, " · "));
    const mapLink = $("#map-link");
    if (mapLink) {
      mapLink.href = `https://www.openstreetmap.org/search?query=${encodeURIComponent(event.location)}`;
    }
    const knownLocation = "Remseder Straße 21, 49196 Bad Laer";
    const aerialBlock = document.querySelector(".aerial-block");
    const isKnown = String(event.location).trim() === knownLocation;
    aerialBlock?.classList.toggle("is-illustrative", !isKnown);
    const note = $("#aerial-note");
    if (note) {
      note.textContent = isKnown
        ? "Gelb markiert: der linke, nördliche Hallenteil."
        : "Illustration – die genaue Lage steht in der Adresse und auf der Karte.";
    }
  }
  registrationOpen = event.registrationOpen !== false;
  for (const cta of document.querySelectorAll("[data-registration-cta]")) {
    if (registrationOpen) {
      cta.classList.remove("is-disabled");
      cta.removeAttribute("aria-disabled");
      cta.removeAttribute("tabindex");
    } else {
      cta.classList.add("is-disabled");
      cta.setAttribute("aria-disabled", "true");
      cta.setAttribute("tabindex", "-1");
      if (cta.classList.contains("btn")) cta.textContent = "Anmeldung geschlossen";
    }
  }
  const status = $("#registration-status");
  if (status) {
    if (!registrationOpen) {
      status.textContent = "Die Anmeldung ist gerade geschlossen. Schau später noch einmal vorbei.";
      status.hidden = false;
    } else {
      status.hidden = true;
    }
  }
  updateMobileCta();
}

function setupMobileCta() {
  const primary = document.querySelector(".hero-actions [data-registration-cta]");
  const cta = $("#mobile-cta");
  if (!primary || !cta) return;
  if (!("IntersectionObserver" in window)) {
    stickyCtaVisible = true;
    updateMobileCta();
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      stickyCtaVisible = !entries[0]?.isIntersecting;
      updateMobileCta();
    },
    { threshold: 0.01 },
  );
  observer.observe(primary);
  window.addEventListener("resize", updateMobileCta, { passive: true });
}

function setupScrollReveal() {
  const root = document.documentElement;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  if (reduce?.matches) return;
  // Moderne Browser nutzen CSS scroll-driven animations; ältere bekommen einen
  // einzelnen IntersectionObserver als Fallback. Ohne JS bleibt alles sichtbar.
  if (window.CSS?.supports?.("animation-timeline: view()")) return;
  if (!("IntersectionObserver" in window)) return;
  root.classList.add("js-reveal");
  const observer = new IntersectionObserver(
    (entries, obs) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        obs.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.05 },
  );
  for (const section of document.querySelectorAll(".reveal-art")) observer.observe(section);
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
  // Eine gebündelte öffentliche Anfrage; der Browser revalidiert per ETag/If-None-Match.
  const [result] = await Promise.allSettled([fetchJson("/api/public")]);
  if (result.status === "fulfilled") {
    applyEvent(result.value?.event);
    applyContent(result.value);
  }
}

setupMobileCta();
setupScrollReveal();
loadPageData();
