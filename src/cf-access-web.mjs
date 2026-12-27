import { base64UrlToBytes } from "./web-security.mjs";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const CLOCK_SKEW_SECONDS = 30;
const FETCH_TIMEOUT_MS = 3500;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

function decodeSegment(segment) {
  if (typeof segment !== "string" || !segment) return null;
  try {
    return JSON.parse(decoder.decode(base64UrlToBytes(segment)));
  } catch {
    return null;
  }
}

function normalizeIssuer(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

export class CfAccessVerifier {
  constructor({ teamDomain, audience, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
    this.teamDomain = normalizeIssuer(teamDomain);
    this.audience = String(audience ?? "").trim();
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cache = null;
    this.lastForcedRefresh = 0;
    this.refreshInFlight = null;
  }

  configured() {
    return Boolean(this.teamDomain && this.audience);
  }

  async keys(force = false) {
    if (this.cache && this.now() - this.cache.fetchedAt < CACHE_TTL_MS && !force) return this.cache.keys;
    if (force && this.cache && this.now() - this.lastForcedRefresh < REFRESH_COOLDOWN_MS) return this.cache.keys;
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.fetchKeys()
      .then((keys) => {
        this.cache = { fetchedAt: this.now(), keys };
        if (force) this.lastForcedRefresh = this.now();
        return keys;
      })
      .catch((error) => {
        if (force) this.lastForcedRefresh = this.now();
        if (this.cache) return this.cache.keys;
        throw error;
      })
      .finally(() => {
        this.refreshInFlight = null;
      });
    return this.refreshInFlight;
  }

  async fetchKeys() {
    const url = `${this.teamDomain}/cdn-cgi/access/certs`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        // Workers reject redirect: "error"; a redirect fails the ok check below.
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: "application/json", "user-agent": "seeten-festival/0.3" },
      });
      if (!response.ok) throw new Error(`JWKS HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_JWKS_BYTES) throw new Error("JWKS too large");
      const payload = JSON.parse(text);
      const map = new Map();
      for (const key of payload.keys ?? []) {
        if (key?.kty === "RSA" && key?.kid && key?.n && key?.e) {
          const imported = await crypto.subtle.importKey(
            "jwk",
            { kty: "RSA", n: key.n, e: key.e, alg: "RS256", ext: true },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"],
          );
          map.set(String(key.kid), imported);
        }
      }
      if (!map.size) throw new Error("JWKS has no RSA keys");
      return map;
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyToken(token) {
    if (!this.configured()) return { ok: false, reason: "not_configured" };
    if (typeof token !== "string" || token.length > MAX_TOKEN_BYTES) {
      return { ok: false, reason: "missing_token" };
    }
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed_token" };
    const header = decodeSegment(parts[0]);
    const payload = decodeSegment(parts[1]);
    if (!header || !payload || header.alg !== "RS256" || !header.kid) {
      return { ok: false, reason: "unsupported_token" };
    }
    let keys;
    try {
      keys = await this.keys(false);
      if (!keys.has(String(header.kid))) keys = await this.keys(true);
    } catch {
      return { ok: false, reason: "jwks_unavailable" };
    }
    const publicKey = keys.get(String(header.kid));
    if (!publicKey) return { ok: false, reason: "unknown_key" };

    const nowSeconds = Math.floor(this.now() / 1000);
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (normalizeIssuer(payload.iss) !== this.teamDomain) return { ok: false, reason: "issuer" };
    if (!audience.includes(this.audience)) return { ok: false, reason: "audience" };
    if (!Number.isFinite(payload.exp) || payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) {
      return { ok: false, reason: "expired" };
    }
    if (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds)) {
      return { ok: false, reason: "not_yet_valid" };
    }
    if (typeof payload.email !== "string") return { ok: false, reason: "no_email" };

    let valid = false;
    try {
      const signature = base64UrlToBytes(parts[2]);
      valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        signature,
        encoder.encode(`${parts[0]}.${parts[1]}`),
      );
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, reason: "signature" };
    return {
      ok: true,
      email: payload.email.trim().toLowerCase(),
      sub: typeof payload.sub === "string" ? payload.sub : "",
      exp: payload.exp,
    };
  }

  async verifyHeaders(headers) {
    let token = null;
    if (headers && typeof headers.get === "function") {
      token = headers.get("cf-access-jwt-assertion");
      if (!token) token = cookieValue(headers.get("cookie"), "CF_Authorization");
    } else if (headers) {
      const raw = headers["cf-access-jwt-assertion"];
      token = Array.isArray(raw) ? raw[0] : raw;
      if (!token) token = cookieValue(headers.cookie, "CF_Authorization");
    }
    return this.verifyToken(token);
  }
}

function cookieValue(header, name) {
  if (!header) return null;
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}
