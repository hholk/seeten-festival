import { base64UrlToBytes } from "./web-security.mjs";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const CLOCK_SKEW_SECONDS = 30;
const FETCH_TIMEOUT_MS = 3500;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
export const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_ENDPOINT = "https://www.googleapis.com/oauth2/v3/certs";

function decodeSegment(segment) {
  if (typeof segment !== "string" || !segment) return null;
  try {
    return JSON.parse(decoder.decode(base64UrlToBytes(segment)));
  } catch {
    return null;
  }
}

function normalizePem(pem) {
  const text = String(pem ?? "").trim();
  const match = text.match(/-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/);
  if (!match) return null;
  const binary = atob(match[1].replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class GoogleOidcVerifier {
  constructor({ clientId, fetchImpl = globalThis.fetch, now = () => Date.now(), jwksUrl = GOOGLE_JWKS_ENDPOINT }) {
    this.clientId = String(clientId ?? "").trim();
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.jwksUrl = jwksUrl;
    this.cache = null;
    this.lastForcedRefresh = 0;
    this.refreshInFlight = null;
    this.injectedKeys = null;
  }

  configured() {
    return Boolean(this.clientId);
  }

  /** Test hook: inject either JWKS payload {keys:[...]} or PEM public key. */
  setInjectedJwks(value) {
    this.injectedKeys = null;
    if (!value) return;
    this.jwksPayload = value;
  }

  async importJwks(payload) {
    const map = new Map();
    for (const key of payload?.keys ?? []) {
      if (key?.kty !== "RSA" || !key?.kid || !key?.n || !key?.e) continue;
      try {
        const imported = await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n: key.n, e: key.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        map.set(String(key.kid), imported);
      } catch {
        // Ignore unusable keys.
      }
    }
    return map;
  }

  async keys(force = false) {
    if (this.jwksPayload) return this.importJwks(this.jwksPayload);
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(this.jwksUrl, {
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json", "user-agent": "seeten-festival/0.4" },
      });
      if (!response.ok) throw new Error(`JWKS HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_JWKS_BYTES) throw new Error("JWKS too large");
      const payload = JSON.parse(text);
      const keys = await this.importJwks(payload);
      if (!keys.size) throw new Error("JWKS has no RSA keys");
      return keys;
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyToken(token, { nonce = null } = {}) {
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
    if (!GOOGLE_ISSUERS.has(String(payload.iss ?? ""))) return { ok: false, reason: "issuer" };
    if (!audience.includes(this.clientId)) return { ok: false, reason: "audience" };
    if (!Number.isFinite(payload.exp) || payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) {
      return { ok: false, reason: "expired" };
    }
    if (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds)) {
      return { ok: false, reason: "not_yet_valid" };
    }
    if (typeof payload.sub !== "string" || !payload.sub) return { ok: false, reason: "no_sub" };
    if (typeof payload.email !== "string" || !payload.email) return { ok: false, reason: "no_email" };
    if (payload.email_verified !== true && payload.email_verified !== "true") {
      return { ok: false, reason: "email_not_verified" };
    }
    if (nonce !== null) {
      const expected = String(nonce);
      if (typeof payload.nonce !== "string" || payload.nonce !== expected) {
        return { ok: false, reason: "nonce" };
      }
    }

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
      sub: payload.sub,
      name: typeof payload.name === "string" ? payload.name : "",
      exp: payload.exp,
      emailVerified: true,
    };
  }
}

function asJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function acceptHeader(request) {
  return String(request.headers.get("accept") ?? "");
}

function wantsJson(request) {
  const accept = acceptHeader(request);
  return accept.includes("application/json") && !accept.includes("text/html");
}

function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", ...extraHeaders },
  });
}

function randomString(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let binary = "";
  for (let i = 0; i < buf.length; i += 1) binary += String.fromCharCode(buf[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  let binary = "";
  const bytes = new Uint8Array(digest);
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function createGoogleOAuthStart({
  db,
  env,
  request,
  url,
  now,
  nowMs,
  allowedOrigins,
  secureCookies,
  clientIpValue = "unknown",
  store,
  hashSessionToken,
  serializeCookie,
}) {
  const clientId = String(env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  if (!clientId || !allowedOrigins.size) {
    return asJsonResponse(503, { error: "Google-OAuth ist noch nicht konfiguriert." });
  }
  const fallbackOrigin = [...allowedOrigins][0];
  const redirectUri = String(env.GOOGLE_OAUTH_REDIRECT_URI || "").trim() || `${fallbackOrigin}/admin/api/auth/google/callback`;
  try {
    const parsedRedirect = new URL(redirectUri);
    if (!["http:", "https:"].includes(parsedRedirect.protocol) || !allowedOrigins.has(parsedRedirect.origin)) {
      return asJsonResponse(503, { error: "GOOGLE_OAUTH_REDIRECT_URI passt nicht zur APP_ORIGIN." });
    }
  } catch {
    return asJsonResponse(503, { error: "GOOGLE_OAUTH_REDIRECT_URI ist ungültig." });
  }
  const ip = String(clientIpValue || "unknown").slice(0, 80);
  const limit = await store.rateLimitHit(db, `google-oauth-start:${ip}`, 20, 15 * 60 * 1000, nowMs);
  if (!limit.allowed) {
    return asJsonResponse(429, { error: "Zu viele Anmeldeversuche. Bitte warte ein paar Minuten." });
  }
  const state = randomString(32);
  const nonce = randomString(32);
  const codeVerifier = randomString(48);
  const stateHash = await hashSessionToken(state, env.SESSION_SECRET);
  const codeChallenge = await pkceChallenge(codeVerifier);
  const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
  // Path-scoped to the OAuth routes; Secure/HttpOnly/SameSite=Lax in production.
  const stateCookieName2 = "seeten_oauth_csrf";
  const csrf = randomString(24);
  const csrfHash = await hashSessionToken(csrf, env.SESSION_SECRET);
  await store.createOAuthState(db, { stateHash, csrfHash, nonce, codeVerifier, redirectUri, expiresAt }, nowMs);
  const stateCookie = serializeCookie(stateCookieName2, csrfHash, {
    path: "/admin/api/auth/google",
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    maxAge: 10 * 60,
  });
  const authorizationUrl = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
  authorizationUrl.searchParams.set("client_id", clientId);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", "openid email profile");
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("nonce", nonce);
  authorizationUrl.searchParams.set("code_challenge", codeChallenge);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("prompt", "select_account");
  if (wantsJson(request)) {
    const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    headers.append("Set-Cookie", stateCookie);
    return new Response(JSON.stringify({ authorizationUrl: authorizationUrl.toString(), state, expiresAt }), {
      status: 200,
      headers,
    });
  }
  return redirect(authorizationUrl.toString(), {
    "Set-Cookie": stateCookie,
    "Referrer-Policy": "no-referrer",
  });
}

export async function handleGoogleOAuthCallback({
  db,
  env,
  request,
  url,
  now,
  nowMs,
  allowedOrigins,
  secureCookies,
  store,
  hashSessionToken,
  serializeCookie,
  googleVerifier,
}) {
  const stateCookieName2 = "seeten_oauth_csrf";
  const clearStateCookie = serializeCookie(stateCookieName2, "", {
    path: "/admin/api/auth/google",
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    maxAge: 0,
  });
  const fail = (reason, detail = null) => {
    if (detail) console.warn("Google OAuth callback rejected:", reason, detail);
    if (wantsJson(request)) {
      return asJsonResponse(400, { error: "Google-Anmeldung fehlgeschlagen.", reason }, { "Set-Cookie": clearStateCookie });
    }
    const target = new URL("/admin", [...allowedOrigins][0] || url.origin);
    target.searchParams.set("authError", reason);
    return redirect(target.toString(), { "Set-Cookie": clearStateCookie });
  };
  const clientId = String(env.GOOGLE_OAUTH_CLIENT_ID ?? "").trim();
  if (!clientId) return fail("not_configured");
  const state = String(url.searchParams.get("state") ?? "");
  const code = String(url.searchParams.get("code") ?? "");
  const error = String(url.searchParams.get("error") ?? "");
  if (error) return fail("denied");
  if (!state || !code) return fail("missing_params");
  // Bind callback to the browser that started the flow via a separate HttpOnly cookie.
  const cookieHeader = request.headers.get("cookie") ?? "";
  const cookies = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        cookies[key] = value;
      }
    }
  }
  const cookieCsrfHash = cookies[stateCookieName2] || "";
  if (!cookieCsrfHash) return fail("missing_state_cookie");
  const stateHash = await hashSessionToken(state, env.SESSION_SECRET);
  const oauthState = await store.consumeOAuthState(db, stateHash, nowMs);
  if (!oauthState) return fail("invalid_or_expired_state");
  // Bind the callback to the browser that started the flow. The CSRF cookie is
  // independent from the one-time state and stored hashed in oauth_states.
  if (!oauthState.csrf_hash || cookieCsrfHash !== oauthState.csrf_hash) return fail("state_cookie_mismatch");
  const redirectUri = oauthState.redirect_uri || `${[...allowedOrigins][0]}/admin/api/auth/google/callback`;

  let tokenResponse;
  let tokenPayload;
  try {
    tokenResponse = await googleVerifier.fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET || "",
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: oauthState.code_verifier,
      }).toString(),
    });
    if (!tokenResponse.ok) return fail("token_exchange_failed", `HTTP ${tokenResponse.status}`);
    tokenPayload = await tokenResponse.json();
  } catch {
    return fail("token_exchange_failed");
  }
  if (!tokenPayload || typeof tokenPayload.id_token !== "string") return fail("no_id_token");
  const verified = await googleVerifier.verifyToken(tokenPayload.id_token, { nonce: oauthState.nonce });
  if (!verified.ok) return fail(`id_token_${verified.reason}`);
  if (verified.email.toLowerCase() === String(env.ADMIN_EMAIL ?? "").trim().toLowerCase()) {
    await store.ensureOwner(db, verified.email, nowMs);
  }
  const admin = await store.findAdminByEmail(db, verified.email);
  if (!admin || !admin.active) {
    await store.logAudit(db, verified.email, "admin_google_login_denied", verified.email, nowMs);
    return fail("not_admin");
  }
  const token = randomString(32);
  const expiresAt = new Date(nowMs + 8 * 60 * 60 * 1000).toISOString();
  await store.createAdminSession(db, {
    tokenHash: await hashSessionToken(token, env.SESSION_SECRET),
    adminId: admin.id,
    email: admin.email,
    authMethod: "google",
    expiresAt,
  }, nowMs);
  await store.logAudit(db, admin.email, "admin_google_login", admin.id, nowMs);
  const adminCookieName = "seeten_admin";
  const adminCookie = serializeCookie(adminCookieName, token, {
    path: "/admin",
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    maxAge: 8 * 60 * 60,
  });
  const stateCleared = serializeCookie(stateCookieName2, "", {
    path: "/admin/api/auth/google",
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    maxAge: 0,
  });
  const destination = new URL("/admin", [...allowedOrigins][0] || url.origin);
  destination.searchParams.set("auth", "ok");
  // Multiple Set-Cookie headers require a Headers object.
  const headers = new Headers({ Location: destination.toString(), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", adminCookie);
  headers.append("Set-Cookie", stateCleared);
  if (wantsJson(request)) {
    const jsonHeaders = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    jsonHeaders.append("Set-Cookie", adminCookie);
    jsonHeaders.append("Set-Cookie", stateCleared);
    return new Response(JSON.stringify({ ok: true, email: admin.email, role: admin.role }), {
      status: 200,
      headers: jsonHeaders,
    });
  }
  return new Response(null, { status: 302, headers });
}

export async function handleGoogleOAuthLogout({ db, request, secureCookies, store, hashSessionToken, env, serializeCookie }) {
  const cookieHeader = request.headers.get("cookie") ?? "";
  const adminCookieName = "seeten_admin";
  let token = "";
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === adminCookieName) {
      try {
        token = decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        token = part.slice(idx + 1).trim();
      }
    }
  }
  if (token) {
    await store.deleteAdminSession(db, await hashSessionToken(token, env.SESSION_SECRET)).catch(() => {});
  }
  const cleared = serializeCookie(adminCookieName, "", {
    path: "/admin",
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    maxAge: 0,
  });
  return asJsonResponse(200, { ok: true }, { "Set-Cookie": cleared });
}

export { randomString, pkceChallenge, normalizePem };
