import crypto from "node:crypto";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const CLOCK_SKEW_SECONDS = 30;
const FETCH_TIMEOUT_MS = 3000;

function decodeSegment(segment) {
  if (typeof segment !== "string" || !segment) return null;
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function normalizeIssuer(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

export class CfAccessVerifier {
  constructor({ teamDomain, audience, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    this.teamDomain = normalizeIssuer(teamDomain);
    this.audience = String(audience ?? "").trim();
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cache = null;
    this.lastForcedRefresh = 0;
    this.refreshInFlight = null;
    this.lastRefreshFailed = false;
  }

  configured() {
    return Boolean(this.teamDomain && this.audience);
  }

  async keys(force = false) {
    const now = this.now();
    if (this.cache && this.now() - this.cache.fetchedAt < CACHE_TTL_MS && !force) return this.cache.keys;
    if (force && this.cache && this.now() - this.lastForcedRefresh < REFRESH_COOLDOWN_MS) return this.cache.keys;
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.fetchKeys()
      .then((keys) => {
        this.cache = { fetchedAt: this.now(), keys };
        this.lastRefreshFailed = false;
        if (force) this.lastForcedRefresh = this.now();
        return keys;
      })
      .catch((error) => {
        this.lastRefreshFailed = true;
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
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json", "user-agent": "seeten-festival/0.2" },
      });
      if (!response.ok) throw new Error(`JWKS HTTP ${response.status}`);
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_JWKS_BYTES) throw new Error("JWKS too large");
      const payload = JSON.parse(text);
      const map = new Map();
      for (const key of payload.keys ?? []) {
        if (key?.kty === "RSA" && key?.kid && key?.n && key?.e) {
          map.set(String(key.kid), crypto.createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" }));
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
    if (typeof token !== "string" || Buffer.byteLength(token, "utf8") > MAX_TOKEN_BYTES) {
      return { ok: false, reason: "missing_token" };
    }
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed_token" };
    let header;
    let payload;
    try {
      header = decodeSegment(parts[0]);
      payload = decodeSegment(parts[1]);
    } catch {
      return { ok: false, reason: "malformed_token" };
    }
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

    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    let valid = false;
    try {
      valid = verifier.verify(publicKey, Buffer.from(parts[2], "base64url"));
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
    const token = headers?.["cf-access-jwt-assertion"];
    return this.verifyToken(Array.isArray(token) ? token[0] : token);
  }
}
