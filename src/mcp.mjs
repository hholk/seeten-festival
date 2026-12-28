import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  getOAuthApi,
  insufficientScope,
} from "@cloudflare/workers-oauth-provider";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import {
  consumeLoginCode,
  createLoginCode,
  ensureOwner,
  findActiveLoginCodes,
  findAdminByEmail,
  getEvent,
  logAudit,
} from "./d1-store.mjs";
import { CfAccessVerifier } from "./cf-access-web.mjs";
import { escapeHtml } from "./html-sanitizer.mjs";
import { CSP, clientIp, jsonResponse, requestOriginAllowed, securityHeaders } from "./http.mjs";
import { sendLoginCodeEmail } from "./mailer.mjs";
import { RateLimitUnavailableError, rateLimitHit } from "./store-runtime.mjs";
import { buildMcpServer, MCP_SCOPES, MCP_SCOPE_IDS, scopeForTool } from "./mcp-tools.mjs";
import {
  hashInviteCode,
  hmacHex,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeCode,
  normalizeEmail,
  parseCookies,
  randomNumericCode,
  randomToken,
  safeEqual,
  serializeCookie,
  verifyInviteCode,
} from "./web-security.mjs";

const AUTH_COOKIE = "seeten_mcp_auth";
const AUTH_TTL_SECONDS = 10 * 60;
const OTP_MINUTES = 10;
const OAUTH_PATH_PREFIXES = ["/mcp", "/authorize", "/oauth/", "/.well-known/oauth-", "/.well-known/openid-configuration"];
const BODY_LIMIT_MCP = 64 * 1024;
const BODY_LIMIT_OAUTH_JSON = 16 * 1024;
const BODY_LIMIT_FORM = 8 * 1024;
const parsedBodyCache = new WeakMap();

export function mcpSecretsConfigured(env) {
  return isStrongEnoughSecret(env?.SESSION_SECRET || "") && isStrongEnoughSecret(env?.CODE_PEPPER || "");
}

function bodyLimitForPath(pathname) {
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return BODY_LIMIT_MCP;
  if (pathname === "/oauth/register" || pathname === "/oauth/token") return BODY_LIMIT_OAUTH_JSON;
  return BODY_LIMIT_FORM;
}

function expectedContentKind(pathname) {
  if (pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname === "/oauth/register") return "json";
  if (pathname === "/oauth/token") return "oauth_token";
  if (pathname === "/authorize" || pathname.startsWith("/oauth/admin/")) return "form";
  return null;
}

function contentTypeAllowed(kind, header) {
  if (!kind) return true;
  const mediaType = String(header || "").split(";")[0].trim().toLowerCase();
  if (kind === "json") return mediaType === "application/json";
  if (kind === "form") return mediaType === "application/x-www-form-urlencoded";
  if (kind === "oauth_token") return mediaType === "application/x-www-form-urlencoded" || mediaType === "application/json";
  return false;
}

function preflightError(pathname, status, message) {
  if (pathname === "/authorize" || pathname.startsWith("/oauth/admin/")) {
    const title = status === 413 ? "Anfrage zu groß" : status === 415 ? "Medientyp nicht unterstützt" : "Ungültige Anfrage";
    return htmlResponse(errorPage(message, { title }), status);
  }
  const error = status === 413 ? "request_too_large" : status === 415 ? "unsupported_media_type" : "invalid_request";
  return jsonResponse(status, { error, error_description: message });
}

// Liest den Request-Body streambasiert und bricht beim Überschreiten des Limits
// sofort ab (auch ohne Content-Length / bei gelogenem Content-Length).
async function readBoundedBytes(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0 || !Number.isInteger(length)) {
      return { ok: false, status: 400, message: "Ungültige Content-Length." };
    }
    if (length > maxBytes) {
      try {
        await request.body?.cancel();
      } catch {
        // Body bereits geschlossen.
      }
      return { ok: false, status: 413, message: "Anfrage ist zu groß." };
    }
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, message: "Anfrage ist zu groß." };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, status: 400, message: "Anfrage konnte nicht gelesen werden." };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

function rebuildRequestWithBody(request, bytes) {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: bytes,
  });
}

async function preflightMcpRequest(request) {
  const method = request.method.toUpperCase();
  if (!["POST", "PUT", "PATCH"].includes(method)) return { ok: true, request };
  const pathname = new URL(request.url).pathname;
  const kind = expectedContentKind(pathname);
  if (kind && !contentTypeAllowed(kind, request.headers.get("content-type"))) {
    return {
      ok: false,
      response: preflightError(pathname, 415, "Content-Type wird nicht unterstützt."),
    };
  }
  const limit = bodyLimitForPath(pathname);
  const read = await readBoundedBytes(request, limit);
  if (!read.ok) return { ok: false, response: preflightError(pathname, read.status, read.message) };
  const rebuilt = rebuildRequestWithBody(request, read.bytes);
  let parsedBody;
  if (kind === "json" || kind === "oauth_token") {
    const mediaType = String(request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (mediaType === "application/json") {
      try {
        const text = new TextDecoder().decode(read.bytes);
        parsedBody = text.trim() ? JSON.parse(text) : null;
      } catch {
        parsedBody = undefined;
      }
    }
  }
  parsedBodyCache.set(rebuilt, parsedBody);
  return { ok: true, request: rebuilt };
}

export function isMcpPath(pathname) {
  return OAUTH_PATH_PREFIXES.some((prefix) => (prefix.endsWith("/") || prefix.endsWith("-") ? pathname.startsWith(prefix) : pathname === prefix || pathname.startsWith(`${prefix}/`)));
}

export function mcpBaseUrl(env, requestUrl) {
  const configured = String(env?.APP_ORIGIN || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)[0];
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fallback auf Request-Origin nur für lokale Konfiguration.
    }
  }
  return new URL(requestUrl).origin;
}

function cookieSecure(env, request) {
  if (env.COOKIE_SECURE !== undefined) return String(env.COOKIE_SECURE) === "true";
  return new URL(request.url).protocol === "https:";
}

function htmlResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: securityHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  });
}

function pageShell({ title, body }) {
  return `<!doctype html>
<html lang="de">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${escapeHtml(title)} · Seeten-Festival</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/festival.css" />
  </head>
  <body class="app-shell oauth-shell">
    <header class="topbar">
      <a class="brand" href="/"><img src="/icon.svg" alt="" width="32" height="32" /><span>Seeten-Festival</span></a>
      <nav aria-label="Navigation"><a class="nav-link" href="/">Startseite</a></nav>
    </header>
    <main id="app-main" class="app-main narrow oauth-main">
      <div class="oauth-card">${body}</div>
    </main>
  </body>
</html>`;
}

function errorPage(message, { title = "Zugang nicht möglich", retryHref = "" } = {}) {
  const retry = retryHref
    ? `<p><a class="btn btn-outline btn-small" href="${escapeHtml(retryHref)}">Erneut versuchen</a></p>`
    : "";
  return pageShell({
    title,
    body: `<h1>${escapeHtml(title)}</h1><p class="oauth-error" role="alert">${escapeHtml(message)}</p>${retry}`,
  });
}

function safeReturnTo(value, baseUrl) {
  const raw = String(value || "/authorize");
  if (!raw.startsWith("/authorize")) return "/authorize";
  try {
    const url = new URL(raw, baseUrl);
    if (url.origin !== baseUrl || url.pathname !== "/authorize") return "/authorize";
    return `${url.pathname}${url.search}`;
  } catch {
    return "/authorize";
  }
}

async function activeAdminFor(env, email, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  if (normalized === normalizeEmail(env.ADMIN_EMAIL || "")) await ensureOwner(env.DB, normalized, nowMs);
  const admin = await findAdminByEmail(env.DB, normalized);
  return admin && admin.active ? admin : null;
}

async function signAuthCookie(env, email, nowMs) {
  if (!isStrongEnoughSecret(env.SESSION_SECRET || "")) throw new Error("SESSION_SECRET missing");
  const payload = Buffer.from(
    JSON.stringify({ e: normalizeEmail(email), exp: Math.floor(nowMs / 1000) + AUTH_TTL_SECONDS, n: randomToken(8) }),
  ).toString("base64url");
  const signature = await hmacHex(`mcp-auth:${payload}`, env.SESSION_SECRET || "");
  return `${payload}.${signature}`;
}

async function verifyAuthCookie(env, request, options) {
  if (!isStrongEnoughSecret(env.SESSION_SECRET || "")) return "";
  const cookie = parseCookies(request.headers.get("cookie") || "")[AUTH_COOKIE];
  if (!cookie || !cookie.includes(".")) return "";
  const [payload, signature] = cookie.split(".");
  const expected = await hmacHex(`mcp-auth:${payload}`, env.SESSION_SECRET || "");
  if (!safeEqual(signature, expected)) return "";
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const nowSec = Math.floor((options?.now ? options.now() : Date.now()) / 1000);
    if (!data || typeof data.e !== "string" || !Number.isFinite(data.exp) || data.exp <= nowSec) return "";
    const admin = await activeAdminFor(env, data.e, options?.now ? options.now() : Date.now());
    return admin ? admin.email : "";
  } catch {
    return "";
  }
}

async function verifyAccessIdentity(env, request, options) {
  const verifier =
    options?.cfVerifier ||
    new CfAccessVerifier({
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
      audience: env.CF_ACCESS_AUD || "",
      now: options?.now || (() => Date.now()),
    });
  if (!verifier.configured()) return "";
  try {
    const verified = await verifier.verifyHeaders(request.headers);
    if (!verified?.ok || !verified.email) return "";
    const admin = await activeAdminFor(env, verified.email, options?.now ? options.now() : Date.now());
    return admin ? admin.email : "";
  } catch {
    return "";
  }
}

async function signedInAdmin(env, request, options) {
  return (await verifyAuthCookie(env, request, options)) || (await verifyAccessIdentity(env, request, options));
}

function requestAllowed(request, env, baseUrl) {
  return requestOriginAllowed(request, new Set([baseUrl]));
}

function safeHeaderMap(headers) {
  const out = {};
  if (!headers) return out;
  for (const [key, value] of headers.entries()) out[key] = value;
  return out;
}

function loginRequestPage({ returnTo, baseUrl, message = "" }) {
  const safeReturn = escapeHtml(safeReturnTo(returnTo, baseUrl));
  const notice = message ? `<p class="alert alert-error" role="alert">${escapeHtml(message)}</p>` : "";
  return pageShell({
    title: "Admin-Anmeldung für KI-Zugang",
    body: `<p class="section-kicker">KI / MCP · Admin</p>
      <h1>Admin-Anmeldung</h1>
      <p class="hint">Der KI-Zugang ist nur für aktive Admins des Seeten-Festivals. Wir senden dir einen 6-stelligen Code per E-Mail – kein Passwort, keine Codes im Chat.</p>
      ${notice}
      <form method="post" action="/oauth/admin/request-code" class="oauth-form" novalidate>
        <input type="hidden" name="return_to" value="${safeReturn}" />
        <label class="field">
          <span>Admin-E-Mail-Adresse</span>
          <input name="email" type="email" autocomplete="email" inputmode="email" required maxlength="254" placeholder="name@beispiel.de" autofocus />
        </label>
        <div class="form-actions"><button class="btn btn-yellow" type="submit">Code an Admin-E-Mail senden</button></div>
      </form>
      <p class="hint">Kein Code angekommen? Nur aktive Admin-Konten erhalten einen Code. Der Code ist ${OTP_MINUTES} Minuten gültig und einmal verwendbar.</p>`,
  });
}

function codeEntryPage({ email, returnTo, baseUrl, message = "", error = "" }) {
  const safeReturn = escapeHtml(safeReturnTo(returnTo, baseUrl));
  const notice = error ? `<p class="alert alert-error" role="alert">${escapeHtml(error)}</p>` : "";
  const info = message ? `<p class="alert alert-ok" role="status">${escapeHtml(message)}</p>` : "";
  return pageShell({
    title: "Admin-Code eingeben",
    body: `<p class="section-kicker">KI / MCP · Admin</p>
      <h1>Code aus deiner Mail eingeben</h1>
      <p class="hint">Gesendet an <strong>${escapeHtml(email)}</strong>. Gib den Code hier im Anmeldefenster ein – nicht in einen Chat.</p>
      ${info}${notice}
      <form method="post" action="/oauth/admin/verify" class="oauth-form" novalidate>
        <input type="hidden" name="email" value="${escapeHtml(email)}" />
        <input type="hidden" name="return_to" value="${safeReturn}" />
        <label class="field">
          <span>6-stelliger Admin-Code</span>
          <input name="code" type="text" autocomplete="one-time-code" inputmode="text" autocapitalize="characters" spellcheck="false" required minlength="6" maxlength="24" placeholder="123456" autofocus />
          <small>Einmalig gültig, ${OTP_MINUTES} Minuten. Einfügen ist erlaubt.</small>
        </label>
        <div class="form-actions"><button class="btn btn-pink" type="submit">Anmelden</button></div>
      </form>
      <p><a class="btn btn-quiet btn-small" href="${safeReturn}">Zurück</a></p>`,
  });
}

function scopeLabels(scopes) {
  const map = new Map(MCP_SCOPES.map((scope) => [scope.id, scope]));
  return scopes.map((id) => map.get(id) || { id, label: id, description: "" });
}

function consentFormActionCsp(redirectUri) {
  let source = "";
  try {
    const url = new URL(redirectUri);
    source = url.protocol === "http:" || url.protocol === "https:" ? url.origin : url.protocol;
  } catch {
    source = "";
  }
  return source ? CSP.replace("form-action 'self'", `form-action 'self' ${source}`) : CSP;
}

function consentPage({ details, handle, email, scopes }) {
  const clientName = escapeHtml(details.clientName || "Unbekannter Client");
  const originText = details.clientDomain
    ? `Veröffentlicht von <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "Dieser Client hat sich selbst registriert; sein Name ist nicht verifiziert.";
  const loopback = details.redirectIsLoopback
    ? `<p class="oauth-warning"><strong>Lokaler Client:</strong> Der Zugang geht an eine Anwendung auf deinem Gerät. Fahre nur fort, wenn du die Anmeldung gerade dort gestartet hast.</p>`
    : "";
  const checkbox = scopeLabels(scopes)
    .map(
      (scope) => `<label class="oauth-scope">
        <input type="checkbox" name="scope" value="${escapeHtml(scope.id)}" checked />
        <span><strong>${escapeHtml(scope.label)}</strong> <small>(${escapeHtml(scope.id)})</small><br /><small>${escapeHtml(scope.description)}</small></span>
      </label>`,
    )
    .join("");
  return pageShell({
    title: "KI-Zugang erlauben",
    body: `<p class="section-kicker">KI / MCP · Einwilligung</p>
      <h1>Zugriff für „${clientName}“ erlauben?</h1>
      <p class="hint">Angemeldet als <strong>${escapeHtml(email)}</strong> (Admin). ${originText}</p>
      <p class="oauth-warning">Der Zugang wird an <strong>${escapeHtml(details.redirectHost || details.redirectUri)}</strong> gesendet${details.redirectUri && details.redirectHost !== details.redirectUri ? ` (<code>${escapeHtml(details.redirectUri)}</code>)` : ""}.</p>
      ${loopback}
      <form method="post" action="" class="oauth-form" novalidate>
        <input type="hidden" name="handle" value="${escapeHtml(handle)}" />
        <fieldset class="oauth-scopes">
          <legend>Berechtigungen</legend>
          ${checkbox}
        </fieldset>
        <p class="hint">Der Zugang gilt nur für das Seeten-Festival. Du kannst ihn jederzeit im Adminbereich unter „KI / MCP“ widerrufen. Keine Tokens oder Codes in Chats kopieren.</p>
        <div class="form-actions oauth-actions">
          <button class="btn btn-outline" type="submit" name="decision" value="deny">Ablehnen</button>
          <button class="btn btn-yellow" type="submit" name="decision" value="approve">Erlauben</button>
        </div>
      </form>`,
  });
}

async function readLimitedForm(request, maxBytes = 8 * 1024) {
  const read = await readBoundedBytes(request, maxBytes);
  if (!read.ok) return null;
  return new URLSearchParams(new TextDecoder().decode(read.bytes));
}

export function buildOAuthProviderOptions({ env, baseUrl, options = {} }) {
  const now = options.now || (() => Date.now());
  return {
    apiRoute: "/mcp",
    apiHandler: {
      async fetch(request, workerEnv, ctx) {
        try {
          const email = normalizeEmail(ctx?.props?.email || ctx?.auth?.userId || "");
          if (!email || !ctx?.auth) return jsonResponse(401, { error: "unauthorized" });
          const admin = await activeAdminFor(workerEnv, email, now());
          if (!admin) {
            return jsonResponse(403, { error: "admin_revoked", message: "Dieses Konto hat keine aktiven Adminrechte mehr." });
          }
          const tokenScopes = Array.isArray(ctx.auth.scope) ? ctx.auth.scope : [];
          if (!tokenScopes.includes("mcp:read")) {
            return insufficientScope(ctx.auth, ["mcp:read"]);
          }
          // Body wurde in handleMcpRoute bereits streambasiert auf 64 KB begrenzt
          // und (falls JSON) einmal geparst; kein clone/tee mehr nötig.
          let sdkRequest = request;
          let parsedBody = parsedBodyCache.get(request);
          if (parsedBody === undefined) {
            const read = await readBoundedBytes(request, BODY_LIMIT_MCP);
            if (!read.ok) return jsonResponse(read.status, { error: read.status === 413 ? "request_too_large" : "invalid_request" });
            sdkRequest = rebuildRequestWithBody(request, read.bytes);
            try {
              const text = new TextDecoder().decode(read.bytes);
              parsedBody = text.trim() ? JSON.parse(text) : null;
            } catch {
              parsedBody = undefined;
            }
          }
          if (request.method === "POST" && parsedBody && typeof parsedBody === "object") {
            const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
            for (const message of messages) {
              if (!message || typeof message !== "object" || message.method !== "tools/call") continue;
              const required = scopeForTool(message.params?.name);
              if (required && !tokenScopes.includes(required)) {
                return insufficientScope(ctx.auth, [...new Set(["mcp:read", required])]);
              }
            }
          }
          const handler = createMcpHandler(
            (serverCtx) =>
              buildMcpServer({
                McpServer,
                env: workerEnv,
                authInfo: serverCtx.authInfo,
                now,
              }),
            {
              legacy: "stateless",
              logger: { debug() {}, info() {}, warn() {}, error() {} },
              onerror() {},
            },
          );
          return handler.fetch(sdkRequest, {
            authInfo: {
              token: "",
              clientId: ctx.auth.clientId,
              scopes: tokenScopes,
              expiresAt: ctx.auth.expiresAt,
              extra: { email },
            },
            ...(parsedBody !== undefined ? { parsedBody } : {}),
          });
        } catch {
          return jsonResponse(500, { error: "mcp_internal_error" });
        }
      },
    },
    defaultHandler: {
      async fetch(request, workerEnv, workerCtx) {
        return handleOAuthUi(request, workerEnv, workerCtx, { baseUrl, options });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: MCP_SCOPE_IDS,
    resourceMetadata: {
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
    },
    requiredScopes: ["mcp:read"],
    accessTokenTTL: Math.max(60, Number(env.MCP_ACCESS_TOKEN_TTL) || 900),
    refreshTokenTTL: 30 * 24 * 60 * 60,
    clientIdMetadataDocumentEnabled: true,
    onError(error) {
      // Nur Kategorie/Grund loggen – niemals Tokens, Codes oder Client-Daten.
      const category = error?.internal?.category || "oauth";
      const reason = error?.internal?.reason || "error";
      console.error(`mcp oauth error: ${category}/${reason}`);
    },
  };
}

function getProvider(env, baseUrl, options) {
  return new OAuthProvider(buildOAuthProviderOptions({ env, baseUrl, options }));
}

async function handleOAuthUi(request, env, ctx, { baseUrl, options }) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();
  const oauth = env.OAUTH_PROVIDER || getOAuthApi(buildOAuthProviderOptions({ env, baseUrl, options }), env);
  try {
    if (pathname === "/authorize") {
      if (method === "GET") return await authorizeGet(request, env, { baseUrl, oauth, options });
      if (method === "POST") return await authorizePost(request, env, { baseUrl, oauth, options });
      return htmlResponse(errorPage("Methode nicht erlaubt.", { title: "Methode nicht erlaubt" }), 405);
    }
    if (pathname === "/oauth/admin/request-code" && method === "POST") {
      return await adminRequestCode(request, env, { baseUrl, oauth, options });
    }
    if (pathname === "/oauth/admin/verify" && method === "POST") {
      return await adminVerifyCode(request, env, { baseUrl, oauth, options });
    }
    return htmlResponse(errorPage("Seite nicht gefunden.", { title: "Nicht gefunden" }), 404);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (error.redirectTo) {
        return new Response(null, {
          status: 302,
          headers: securityHeaders({ Location: error.redirectTo, "Cache-Control": "no-store" }),
        });
      }
      return htmlResponse(errorPage(error.description || "Autorisierungsanfrage ungültig.", { title: "Ungültige Anfrage" }), 400);
    }
    if (error instanceof CimdFetchError) {
      return htmlResponse(errorPage("Der Client konnte nicht verifiziert werden.", { title: "Client nicht verifiziert" }), 400);
    }
    return htmlResponse(errorPage("Der Anmeldedienst ist gerade nicht verfügbar. Bitte später erneut versuchen.", { title: "Dienst nicht verfügbar" }), 500);
  }
}

async function authorizeGet(request, env, { baseUrl, oauth, options }) {
  const authRequest = await oauth.parseAuthRequest(request);
  const adminEmail = await signedInAdmin(env, request, options);
  if (!adminEmail) {
    return htmlResponse(loginRequestPage({ returnTo: `${new URL(request.url).pathname}${new URL(request.url).search}`, baseUrl }));
  }
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const scopes = Array.isArray(details.scope) && details.scope.length ? details.scope : ["mcp:read"];
  const html = consentPage({ details: { ...details, scope: scopes }, handle: consent.handle, email: adminEmail, scopes });
  return htmlResponse(html, 200, {
    ...safeHeaderMap(consent.headers),
    "Content-Security-Policy": consentFormActionCsp(details.redirectUri),
  });
}

async function authorizePost(request, env, { baseUrl, oauth, options }) {
  if (!requestAllowed(request, env, baseUrl)) {
    return htmlResponse(errorPage("Ungültige Herkunft.", { title: "Ungültige Herkunft" }), 403);
  }
  const adminEmail = await signedInAdmin(env, request, options);
  if (!adminEmail) {
    return htmlResponse(errorPage("Bitte melde dich zuerst als Admin an.", { title: "Anmeldung erforderlich" }), 401);
  }
  const form = await readLimitedForm(request);
  if (!form) return htmlResponse(errorPage("Anfrage zu groß.", { title: "Ungültige Anfrage" }), 413);
  const handle = String(form.get("handle") || "");
  if (!handle) return htmlResponse(errorPage("Einwilligung abgelaufen oder ungültig.", { title: "Einwilligung ungültig" }), 400);
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    const headers = safeHeaderMap(denied.headers);
    headers["Cache-Control"] = "no-store";
    return new Response(null, { status: 302, headers: securityHeaders(headers) });
  }
  const approvedScopes = form.getAll("scope").map(String).filter((scope) => MCP_SCOPE_IDS.includes(scope));
  if (!approvedScopes.length) {
    const retry = escapeHtml(`${new URL(request.url).pathname}${new URL(request.url).search}`);
    return htmlResponse(
      pageShell({
        title: "Berechtigung wählen",
        body: `<h1>Bitte mindestens eine Berechtigung wählen</h1><p class="oauth-error" role="alert">Ohne Berechtigung kann der Client nicht auf Daten zugreifen.</p><p><a class="btn btn-outline btn-small" href="${retry}">Zurück zur Einwilligung</a></p>`,
      }),
      400,
    );
  }
  const approved = await oauth.approveConsent(request, handle, { scope: approvedScopes });
  const admin = await activeAdminFor(env, adminEmail, options?.now ? options.now() : Date.now());
  if (!admin) {
    return htmlResponse(errorPage("Dein Adminzugang ist nicht mehr aktiv.", { title: "Zugang widerrufen" }), 403);
  }
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: admin.email,
    metadata: {},
    scope: approved.request.scope,
    props: { email: admin.email },
  });
  await logAudit(env.DB, admin.email, "mcp_authorization_granted", "mcp", options?.now ? options.now() : Date.now());
  const headers = safeHeaderMap(approved.headers);
  headers.Location = redirectTo;
  headers["Cache-Control"] = "no-store";
  return new Response(null, { status: 302, headers: securityHeaders(headers) });
}

async function adminRequestCode(request, env, { baseUrl, options }) {
  const now = options?.now || (() => Date.now());
  if (!requestAllowed(request, env, baseUrl)) {
    return htmlResponse(loginRequestPage({ returnTo: "/authorize", baseUrl, message: "Ungültige Herkunft." }), 403);
  }
  const form = await readLimitedForm(request);
  if (!form) return htmlResponse(errorPage("Anfrage zu groß.", { title: "Ungültige Anfrage" }), 413);
  const returnTo = safeReturnTo(form.get("return_to"), baseUrl);
  const email = normalizeEmail(form.get("email"));
  if (!isValidEmail(email)) {
    return htmlResponse(loginRequestPage({ returnTo, baseUrl, message: "Bitte gib eine gültige E-Mail-Adresse ein." }), 400);
  }
  const ip = clientIp(request, env.TRUST_PROXY === "true");
  let ipLimit;
  let emailLimit;
  try {
    ipLimit = await rateLimitHit(env.DB, `mcp-otp-ip:${ip}`, 12, 15 * 60 * 1000, now());
    emailLimit = await rateLimitHit(env.DB, `mcp-otp-email:${email}`, 5, 15 * 60 * 1000, now());
  } catch (error) {
    if (!(error instanceof RateLimitUnavailableError)) throw error;
    return htmlResponse(errorPage("Der Anmeldedienst ist gerade nicht verfügbar. Bitte versuche es in Kürze erneut.", { retryHref: returnTo }), 503);
  }
  if (!ipLimit.allowed || !emailLimit.allowed) {
    const retryAfter = Math.max(1, ipLimit.retryAfter, emailLimit.retryAfter);
    return htmlResponse(
      codeEntryPage({
        email,
        returnTo,
        baseUrl,
        error: `Zu viele Code-Anfragen. Bitte warte ${retryAfter} Sekunden.`,
      }),
      429,
      { "Retry-After": String(retryAfter) },
    );
  }
  const admin = await activeAdminFor(env, email, now());
  const genericMessage = "Falls diese E-Mail-Adresse zu einem aktiven Admin-Konto gehört, wurde ein 6-stelliger Code geschickt.";
  if (!admin) {
    // Kein Code, keine Mail, gleiche Antwort (keine Konto-Enumeration).
    return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, message: genericMessage }));
  }
  const code = randomNumericCode(6);
  const codeHash = await hashInviteCode(code, env.CODE_PEPPER || "");
  const expiresAt = new Date(now() + OTP_MINUTES * 60 * 1000).toISOString();
  await createLoginCode(env.DB, { email, codeHash, expiresAt, purpose: "mcp_admin" }, now());
  const event = await getEvent(env.DB);
  const sent = await sendLoginCodeEmail(env, { to: email, code, event, appOrigin: baseUrl, kind: "mcp_admin" });
  if (!sent.ok) {
    console.error(`mcp admin code mail failed: ${sent.provider || "unknown"}`);
    return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, error: "Die E-Mail konnte gerade nicht versendet werden. Bitte versuche es erneut." }), 502);
  }
  await logAudit(env.DB, email, "mcp_admin_code_requested", "mcp", now());
  return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, message: genericMessage }));
}

async function adminVerifyCode(request, env, { baseUrl, options }) {
  const now = options?.now || (() => Date.now());
  if (!requestAllowed(request, env, baseUrl)) {
    return htmlResponse(loginRequestPage({ returnTo: "/authorize", baseUrl, message: "Ungültige Herkunft." }), 403);
  }
  const form = await readLimitedForm(request);
  if (!form) return htmlResponse(errorPage("Anfrage zu groß.", { title: "Ungültige Anfrage" }), 413);
  const returnTo = safeReturnTo(form.get("return_to"), baseUrl);
  const email = normalizeEmail(form.get("email"));
  const code = normalizeCode(form.get("code"));
  if (!isValidEmail(email) || code.length < 6 || code.length > 24) {
    return htmlResponse(codeEntryPage({ email: email || "deine E-Mail-Adresse", returnTo, baseUrl, error: "Bitte E-Mail-Adresse und Code eingeben." }), 400);
  }
  const ip = clientIp(request, env.TRUST_PROXY === "true");
  let identityLimit;
  let emailLimit;
  try {
    identityLimit = await rateLimitHit(env.DB, `mcp-login:${ip}:${email}`, 10, 15 * 60 * 1000, now());
    emailLimit = await rateLimitHit(env.DB, `mcp-login-email:${email}`, 20, 15 * 60 * 1000, now());
  } catch (error) {
    if (!(error instanceof RateLimitUnavailableError)) throw error;
    return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, error: "Der Anmeldedienst ist gerade nicht verfügbar." }), 503);
  }
  if (!identityLimit.allowed || !emailLimit.allowed) {
    const retryAfter = Math.max(1, identityLimit.retryAfter, emailLimit.retryAfter);
    return htmlResponse(
      codeEntryPage({ email, returnTo, baseUrl, error: `Zu viele Versuche. Bitte warte ${retryAfter} Sekunden.` }),
      429,
      { "Retry-After": String(retryAfter) },
    );
  }
  const admin = await activeAdminFor(env, email, now());
  const candidates = admin ? await findActiveLoginCodes(env.DB, email, now(), "mcp_admin") : [];
  for (const candidate of candidates) {
    if (!(await verifyInviteCode(code, candidate.code_hash, env.CODE_PEPPER || ""))) continue;
    if (!(await consumeLoginCode(env.DB, candidate.id, now(), "mcp_admin"))) continue;
    const fresh = await activeAdminFor(env, email, now());
    if (!fresh) {
      return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, error: "Dieses Konto hat keine aktiven Adminrechte mehr." }), 403);
    }
    const cookie = await signAuthCookie(env, fresh.email, now());
    await logAudit(env.DB, fresh.email, "mcp_admin_login", "mcp", now());
    return new Response(null, {
      status: 303,
      headers: securityHeaders({
        Location: returnTo,
        "Set-Cookie": serializeCookie(AUTH_COOKIE, cookie, {
          path: "/",
          httpOnly: true,
          secure: cookieSecure(env, request),
          sameSite: "Lax",
          maxAge: AUTH_TTL_SECONDS,
        }),
        "Cache-Control": "no-store",
      }),
    });
  }
  return htmlResponse(codeEntryPage({ email, returnTo, baseUrl, error: "Code ungültig oder abgelaufen. Bitte neuen Code anfordern." }), 400);
}

const OAUTH_RATE_RULES = {
  "/oauth/register": {
    methods: ["POST"],
    ipLimit: 10,
    ipWindowMs: 10 * 60 * 1000,
    globalLimit: 500,
    globalWindowMs: 15 * 60 * 1000,
    bucket: "register",
  },
  "/oauth/token": {
    methods: ["POST"],
    ipLimit: 60,
    ipWindowMs: 5 * 60 * 1000,
    globalLimit: 3000,
    globalWindowMs: 5 * 60 * 1000,
    bucket: "token",
  },
  "/authorize": {
    methods: ["GET", "POST"],
    ipLimit: 30,
    ipWindowMs: 5 * 60 * 1000,
    globalLimit: 2000,
    globalWindowMs: 5 * 60 * 1000,
    bucket: "authorize",
  },
};

function oauthRateLimitResponse(pathname, status, message, retryAfter) {
  const headers = retryAfter ? { "Retry-After": String(retryAfter) } : {};
  if (pathname === "/authorize" || pathname.startsWith("/oauth/admin/")) {
    return htmlResponse(
      errorPage(message, { title: status === 429 ? "Zu viele Anfragen" : "Dienst nicht verfügbar" }),
      status,
      headers,
    );
  }
  return jsonResponse(
    status,
    {
      error: "temporarily_unavailable",
      error_description: message,
      ...(retryAfter ? { retryAfterSeconds: retryAfter } : {}),
    },
    headers,
  );
}

// Öffentliche OAuth-Endpunkte sind anonym erreichbar. Pro IP + fester Route und
// zusätzlich global (feste Buckets, kurze Fenster, bestehende D1-Cleanup-/Rate-
// Limit-Infrastruktur) werden Anfragen begrenzt; bei Speicherausfall fail closed.
async function enforceOAuthRateLimit(request, env, pathname, options = {}) {
  const rule = OAUTH_RATE_RULES[pathname];
  if (!rule) return null;
  const method = request.method.toUpperCase();
  if (!rule.methods.includes(method)) return null;
  const nowMs = options?.now ? options.now() : Date.now();
  const ip = clientIp(request, env.TRUST_PROXY === "true");
  try {
    const ipResult = await rateLimitHit(
      env.DB,
      `rl-mcp:${rule.bucket}:ip:${ip}`,
      rule.ipLimit,
      rule.ipWindowMs,
      nowMs,
    );
    const globalResult = await rateLimitHit(
      env.DB,
      `rl-mcp:${rule.bucket}:global`,
      rule.globalLimit,
      rule.globalWindowMs,
      nowMs,
    );
    if (!ipResult.allowed || !globalResult.allowed) {
      const retryAfter = Math.max(1, ipResult.allowed ? 0 : ipResult.retryAfter, globalResult.allowed ? 0 : globalResult.retryAfter);
      return oauthRateLimitResponse(
        pathname,
        429,
        "Zu viele Anfragen. Bitte warte kurz und versuche es erneut.",
        retryAfter,
      );
    }
    return null;
  } catch (error) {
    if (!(error instanceof RateLimitUnavailableError)) throw error;
    return oauthRateLimitResponse(
      pathname,
      503,
      "Der Anmeldedienst ist gerade nicht verfügbar. Bitte versuche es in Kürze erneut.",
      0,
    );
  }
}

export async function handleMcpRoute(request, env, ctx = {}, options = {}) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  // Fail closed VOR dem Provider: ohne starke Secrets (gleicher Validator wie app.mjs)
  // werden weder OAuth-Cookies signiert noch OTP-Codes geprüft noch Tokens ausgegeben.
  if (!env || !env.DB || !mcpSecretsConfigured(env)) {
    if (pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/")) {
      return jsonResponse(503, { error: "mcp_not_configured" });
    }
    return htmlResponse(errorPage("Der KI-/MCP-Zugang ist nicht sicher konfiguriert (Secrets fehlen oder sind zu schwach).", { title: "Nicht konfiguriert" }), 503);
  }
  if (!env.OAUTH_KV) {
    if (pathname === "/mcp" || pathname.startsWith("/mcp/") || pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/")) {
      return jsonResponse(503, { error: "mcp_not_configured" });
    }
    return htmlResponse(errorPage("Der KI-/MCP-Zugang ist in dieser Umgebung noch nicht aktiviert.", { title: "Noch nicht aktiviert" }), 503);
  }
  const limited = await enforceOAuthRateLimit(request, env, pathname, options);
  if (limited) return limited;
  const preflight = await preflightMcpRequest(request);
  if (!preflight.ok) return preflight.response;
  const baseUrl = mcpBaseUrl(env, request.url);
  const provider = getProvider(env, baseUrl, options);
  const executionCtx = ctx && typeof ctx.waitUntil === "function" ? ctx : { waitUntil() {}, passThroughOnException() {} };
  return provider.fetch(preflight.request, env, executionCtx);
}

export function isMcpConfigured(env) {
  return Boolean(env && env.OAUTH_KV && env.DB && mcpSecretsConfigured(env));
}

export async function getMcpAdminStatus({ env, requestUrl, actor }) {
  const baseUrl = mcpBaseUrl(env, requestUrl);
  const base = {
    name: "Seeten-Festival",
    endpoint: `${baseUrl}/mcp`,
    issuer: baseUrl,
    transport: "Streamable HTTP",
    auth: "OAuth 2.1 · Authorization Code + PKCE (S256)",
    scopes: MCP_SCOPES,
    docs: {
      chatgpt: "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
      claude: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    },
    grants: [],
  };
  if (!isMcpConfigured(env)) {
    return {
      ...base,
      available: false,
      reason: !mcpSecretsConfigured(env) ? "secrets_missing_or_weak" : "OAUTH_KV binding not configured",
      role: null,
    };
  }
  const admin = await activeAdminFor(env, actor);
  if (!admin) return { ...base, available: false, reason: "admin_inactive" };
  let grants = [];
  try {
    const helpers = getOAuthApi(buildOAuthProviderOptions({ env, baseUrl, options: {} }), env);
    const result = await helpers.listUserGrants(admin.email);
    const items = [];
    for (const grant of result.items || []) {
      let clientName = "Externer Client";
      try {
        const client = await helpers.lookupClient(grant.clientId);
        if (client?.clientName) clientName = String(client.clientName).slice(0, 120);
      } catch {
        clientName = "Externer Client";
      }
      let redirectHost = "";
      try {
        redirectHost = grant.redirectUri ? new URL(grant.redirectUri).host : "";
      } catch {
        redirectHost = "";
      }
      items.push({
        id: grant.id,
        clientName,
        redirectHost,
        scopes: Array.isArray(grant.scope) ? grant.scope.filter((scope) => MCP_SCOPE_IDS.includes(scope)) : [],
        createdAt: grant.createdAt ? new Date(grant.createdAt * 1000).toISOString() : null,
        expiresAt: grant.expiresAt ? new Date(grant.expiresAt * 1000).toISOString() : null,
        readOnly: !(grant.scope || []).some((scope) => scope.endsWith(".write")),
      });
    }
    grants = items;
  } catch {
    grants = [];
  }
  return { ...base, available: true, role: admin.role, grants };
}

export async function revokeMcpAdminGrant({ env, requestUrl, actor, grantId }) {
  if (!isMcpConfigured(env)) return { ok: false, status: 503, error: "MCP ist in dieser Umgebung nicht aktiviert." };
  if (typeof grantId !== "string" || grantId.length < 1 || grantId.length > 200) {
    return { ok: false, status: 400, error: "Ungültige Verbindungs-ID." };
  }
  const admin = await activeAdminFor(env, actor);
  if (!admin) return { ok: false, status: 403, error: "Kein aktiver Adminzugang." };
  const baseUrl = mcpBaseUrl(env, requestUrl);
  const helpers = getOAuthApi(buildOAuthProviderOptions({ env, baseUrl, options: {} }), env);
  const result = await helpers.listUserGrants(admin.email);
  const grant = (result.items || []).find((item) => item.id === grantId);
  if (!grant) return { ok: false, status: 404, error: "Verbindung nicht gefunden." };
  await helpers.revokeGrant(grant.id, admin.email);
  return { ok: true };
}
