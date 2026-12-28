export const MAX_BODY_BYTES = 64 * 1024;

export const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src-attr 'none'",
  "img-src 'self' data: https:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
].join("; ");

export function securityHeaders(extra = {}) {
  return {
    "Content-Security-Policy": CSP,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...extra,
  };
}

export function etagMatches(request, etag) {
  const header = request.headers.get("if-none-match");
  if (!header) return false;
  return header.split(",").some((raw) => {
    const value = raw.trim();
    return value === "*" || value === etag || value === `W/${etag}`;
  });
}

export function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  });
}

export function requestOriginAllowed(request, allowedOrigins) {
  const origin = request.headers.get("origin");
  if (origin) return allowedOrigins.has(origin);
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

export function clientIp(request, trustProxy) {
  if (trustProxy) {
    const cfIp = request.headers.get("cf-connecting-ip");
    if (cfIp && cfIp.trim()) return cfIp.trim();
  }
  return request.headers.get("x-client-ip") || "unknown";
}

export async function readJson(request) {
  const type = String(request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { ok: false, status: 415, error: "JSON erwartet." };
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "Anfrage zu groß." };
  }
  if (!text.trim()) return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "JSON-Objekt erwartet." };
    }
    return { ok: true, body: parsed };
  } catch {
    return { ok: false, status: 400, error: "Ungültiges JSON." };
  }
}

