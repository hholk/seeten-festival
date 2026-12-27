// Validates Google Photos album share links. Only https links on official Google-hosted
// domains are accepted; credentials, non-default ports, fragments and whitespace are rejected.

const ALLOWED_HOSTS = new Set(["photos.app.goo.gl", "photos.google.com", "google.com", "www.google.com"]);
const MAX_URL_LENGTH = 1000;

export function validatePhotoAlbumUrl(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return { ok: true, url: null };
  }
  if (typeof raw !== "string") return { ok: false, error: "Fotoalbum-Link muss Text sein." };
  const trimmed = raw.trim();
  if (trimmed.length > MAX_URL_LENGTH) return { ok: false, error: "Fotoalbum-Link ist zu lang." };
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: "Fotoalbum-Link darf keine Leer- oder Steuerzeichen enthalten." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Fotoalbum-Link ist keine gültige URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Fotoalbum-Link muss mit https:// beginnen." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Fotoalbum-Link darf keine Zugangsdaten enthalten." };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, error: "Fotoalbum-Link darf keinen abweichenden Port verwenden." };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    return { ok: false, error: "Nur Links zu photos.app.goo.gl oder google.com sind erlaubt." };
  }
  const path = parsed.pathname || "/";
  if (host === "photos.app.goo.gl" && path.replace(/\/+$/, "").length <= 1) {
    return { ok: false, error: "Der Google-Fotos-Kurzlink ist unvollständig." };
  }
  if (["google.com", "www.google.com"].includes(host) && !/^\/photos(\/|$)/.test(path)) {
    return { ok: false, error: "Google-Links müssen auf /photos verweisen." };
  }
  if (host === "photos.google.com" && path === "/") {
    return { ok: false, error: "Der Google-Fotos-Link ist unvollständig." };
  }
  parsed.hash = "";
  return { ok: true, url: parsed.toString() };
}
