import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addAdmin,
  createInvitation,
  createSession,
  deactivateAdmin,
  deleteExpiredSessions,
  deleteInvitation,
  deleteSession,
  ensureOwner,
  findAdminByEmail,
  findInvitationByEmail,
  findInvitationById,
  findSession,
  getEvent,
  getRegistrationByInvitation,
  getStats,
  listAdmins,
  listAudit,
  listInvitations,
  logAudit,
  openDatabase,
  rateLimitHit,
  restoreInvitation,
  revokeInvitation,
  rotateInvitationCode,
  saveEvent,
  saveRegistration,
  touchSession,
  updateInvitationMeta,
} from "./src/db.mjs";
import { CfAccessVerifier } from "./src/cf-access.mjs";
import {
  hashInviteCode,
  hashSessionToken,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeEmail,
  parseCookies,
  randomCode,
  randomToken,
  serializeCookie,
  toCsv,
  verifyInviteCode,
} from "./src/security.mjs";

const DEFAULT_PORT = 4173;
const DEFAULT_HOST = "127.0.0.1";
const ROOT = resolve(fileURLToPath(new URL("./public", import.meta.url)));
const MAX_BODY_BYTES = 32 * 1024;
const SESSION_DAYS = 7;
const DUMMY_PACKED_CODE = `${"00".repeat(16)}:${"00".repeat(32)}`;

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
].join("; ");

function securityHeaders(extra = {}) {
  return {
    "Content-Security-Policy": CSP,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...extra,
  };
}

function json(response, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...extraHeaders,
  }));
  response.end(body);
}

function text(response, status, body, extraHeaders = {}) {
  const buffer = Buffer.from(body);
  response.writeHead(status, securityHeaders({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
    ...extraHeaders,
  }));
  response.end(buffer);
}

function formatCode(raw) {
  return raw.match(/.{1,4}/g).join("-");
}

function publicEvent(event) {
  const { privateInfo, contactEmail, ...safe } = event;
  return { ...safe, hasContact: Boolean(contactEmail) };
}

function privateEvent(event) {
  return {
    name: event.name,
    dates: event.dates,
    location: event.location,
    price: event.price,
    privateInfo: event.privateInfo,
    contactEmail: event.contactEmail,
    registrationOpen: event.registrationOpen,
    publicNote: event.publicNote,
  };
}

function requestOriginAllowed(request, config) {
  const origin = request.headers.origin;
  if (origin) return config.allowedOrigins.has(origin);
  const site = request.headers["sec-fetch-site"];
  return !site || site === "same-origin" || site === "none";
}

function clientIp(request, config) {
  if (config.trustProxy) {
    const forwarded = request.headers["cf-connecting-ip"];
    if (typeof forwarded === "string" && forwarded.trim()) return forwarded.trim();
  }
  return request.socket.remoteAddress || "unknown";
}

async function readJson(request) {
  const type = String(request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { ok: false, status: 415, error: "JSON erwartet." };
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: "Anfrage zu groß." };
    chunks.push(chunk);
  }
  if (!size) return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "JSON-Objekt erwartet." };
    }
    return { ok: true, body: parsed };
  } catch {
    return { ok: false, status: 400, error: "Ungültiges JSON." };
  }
}

function parseDateOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const textValue = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(textValue)) return undefined;
  const parsed = new Date(`${textValue}T23:59:59.999Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function resolveRequestPath(urlPath, root = ROOT) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  if (decoded.split(/[/\\]/).some((segment) => segment === "..")) return null;
  const base = resolve(root);
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  const absolute = resolve(base, relative);
  if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) return null;
  return absolute;
}

export function createApp({
  root = ROOT,
  databasePath = ":memory:",
  sessionSecret = "test-session-secret-".padEnd(48, "x"),
  codePepper = "test-code-pepper-".padEnd(48, "y"),
  adminEmail = "owner@example.test",
  cfVerifier = null,
  allowedOrigins = ["http://127.0.0.1:4173", "http://localhost:4173"],
  secureCookies = false,
  trustProxy = false,
  now = () => Date.now(),
} = {}) {
  if (!isStrongEnoughSecret(sessionSecret) || !isStrongEnoughSecret(codePepper)) {
    throw new Error("SESSION_SECRET and CODE_PEPPER must each be at least 32 characters");
  }
  const db = openDatabase(databasePath);
  ensureOwner(db, adminEmail);
  deleteExpiredSessions(db);
  const config = {
    adminEmail: normalizeEmail(adminEmail),
    allowedOrigins: new Set(allowedOrigins),
    secureCookies,
    trustProxy,
    cookieName: secureCookies ? "__Host-seeten_session" : "seeten_session",
  };
  const verifier = cfVerifier ?? new CfAccessVerifier({ teamDomain: "", audience: "" });

  async function authenticateGuest(request) {
    const cookies = parseCookies(request.headers.cookie);
    const token = cookies[config.cookieName];
    if (!token) return null;
    const tokenHash = hashSessionToken(token, sessionSecret);
    const session = findSession(db, tokenHash);
    if (!session) return null;
    if (session.invitation_expires_at && new Date(session.invitation_expires_at).getTime() <= now()) return null;
    touchSession(db, tokenHash);
    return { tokenHash, session };
  }

  async function authenticateAdmin(request) {
    if (!verifier.configured()) {
      return { ok: false, status: 503, error: "Admin-Anmeldung ist noch nicht konfiguriert." };
    }
    const verified = await verifier.verifyHeaders(request.headers);
    if (!verified.ok) {
      return { ok: false, status: 403, error: "Kein gültiger Cloudflare-Access-Nachweis." };
    }
    if (verified.email === config.adminEmail) ensureOwner(db, verified.email);
    const admin = findAdminByEmail(db, verified.email);
    if (!admin || !admin.active) {
      return { ok: false, status: 403, error: "Dieses Konto hat keine Adminrechte in der App." };
    }
    return { ok: true, admin: { id: admin.id, email: admin.email, role: admin.role }, verified };
  }

  function setSessionCookie(response, token, maxAgeSeconds) {
    response.setHeader(
      "Set-Cookie",
      serializeCookie(config.cookieName, token, {
        path: "/",
        httpOnly: true,
        secure: config.secureCookies,
        sameSite: "Lax",
        maxAge: maxAgeSeconds,
      }),
    );
  }

  async function handleApi(request, response, pathname, method) {
    if (method === "GET" && pathname === "/api/event") {
      json(response, 200, { event: publicEvent(getEvent(db)) });
      return true;
    }

    if (method === "GET" && pathname === "/api/health") {
      json(response, 200, { ok: true });
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      if (!requestOriginAllowed(request, config)) {
        json(response, 403, { error: "Ungültige Herkunft." });
        return true;
      }
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const email = normalizeEmail(parsed.body.email);
      const code = String(parsed.body.code ?? "");
      if (!isValidEmail(email) || !code.trim()) {
        json(response, 400, { error: "Bitte E-Mail-Adresse und Code eingeben." });
        return true;
      }
      const ip = clientIp(request, config);
      const perIdentity = rateLimitHit(db, `login:${ip}:${email}`, 10, 15 * 60 * 1000);
      if (!perIdentity.allowed) {
        json(response, 429, { error: "Zu viele Versuche. Bitte in einigen Minuten erneut versuchen." }, {
          "Retry-After": String(perIdentity.retryAfter),
        });
        return true;
      }
      const invitation = findInvitationByEmail(db, email);
      const usable = Boolean(invitation && !invitation.revoked_at);
      const valid = await verifyInviteCode(code, usable ? invitation.code_hash : DUMMY_PACKED_CODE, codePepper);
      if (!usable || !valid || (invitation.expires_at && new Date(invitation.expires_at).getTime() <= now())) {
        json(response, 401, { error: "E-Mail-Adresse oder Code ist nicht korrekt." });
        return true;
      }
      const token = randomToken(32);
      const expiresAt = new Date(now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
      createSession(db, hashSessionToken(token, sessionSecret), invitation.id, expiresAt);
      db.prepare("UPDATE invitations SET last_login_at = ?, updated_at = ? WHERE id = ?").run(
        new Date(now()).toISOString(),
        new Date(now()).toISOString(),
        invitation.id,
      );
      logAudit(db, email, "guest_login", invitation.id);
      setSessionCookie(response, token, SESSION_DAYS * 24 * 60 * 60);
      json(response, 200, { ok: true, email });
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      if (!requestOriginAllowed(request, config)) {
        json(response, 403, { error: "Ungültige Herkunft." });
        return true;
      }
      const auth = await authenticateGuest(request);
      if (auth) deleteSession(db, auth.tokenHash);
      setSessionCookie(response, "", 0);
      json(response, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/api/me") {
      const auth = await authenticateGuest(request);
      if (!auth) {
        json(response, 401, { authenticated: false });
        return true;
      }
      json(response, 200, {
        authenticated: true,
        email: auth.session.email,
        registration: getRegistrationByInvitation(db, auth.session.invitation_id),
        festival: privateEvent(getEvent(db)),
      });
      return true;
    }

    if (method === "PUT" && pathname === "/api/me/registration") {
      if (!requestOriginAllowed(request, config)) {
        json(response, 403, { error: "Ungültige Herkunft." });
        return true;
      }
      const auth = await authenticateGuest(request);
      if (!auth) {
        json(response, 401, { error: "Bitte zuerst anmelden." });
        return true;
      }
      const event = getEvent(db);
      if (!event.registrationOpen) {
        json(response, 403, { error: "Die Anmeldung ist derzeit geschlossen." });
        return true;
      }
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const existing = getRegistrationByInvitation(db, auth.session.invitation_id);
      if (!parsed.body.privacyAccepted && !existing?.privacy_accepted_at) {
        json(response, 400, { error: "Bitte bestätige die Datenschutzhinweise." });
        return true;
      }
      const registration = saveRegistration(db, auth.session.invitation_id, {
        display_name: parsed.body.displayName,
        attendance: parsed.body.attendance,
        camping: parsed.body.camping,
        arrival: parsed.body.arrival,
        departure: parsed.body.departure,
        notes: parsed.body.notes,
        privacyAccepted: Boolean(parsed.body.privacyAccepted),
      });
      logAudit(db, auth.session.email, "registration_updated", auth.session.invitation_id);
      json(response, 200, { ok: true, registration });
      return true;
    }

    if (pathname === "/admin/api" || pathname.startsWith("/admin/api/")) {
      return handleAdminApi(request, response, pathname, method);
    }

    if (pathname.startsWith("/api/")) {
      json(response, 404, { error: "Nicht gefunden." });
      return true;
    }
    return false;
  }

  async function handleAdminApi(request, response, pathname, method) {
    const auth = await authenticateAdmin(request);
    if (!auth.ok) {
      json(response, auth.status, { error: auth.error });
      return true;
    }
    const actor = auth.admin.email;
    const isOwner = auth.admin.role === "owner";

    if (!["GET", "HEAD"].includes(method) && !requestOriginAllowed(request, config)) {
      json(response, 403, { error: "Ungültige Herkunft." });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/me") {
      json(response, 200, { email: actor, role: auth.admin.role, isOwner });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/overview") {
      json(response, 200, {
        stats: getStats(db),
        event: getEvent(db),
        admins: listAdmins(db),
        audit: listAudit(db, 20),
        isOwner,
        email: actor,
      });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/invitations") {
      json(response, 200, { invitations: listInvitations(db) });
      return true;
    }

    if (method === "POST" && pathname === "/admin/api/invitations") {
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) {
        json(response, 400, { error: "Bitte eine gültige E-Mail-Adresse eingeben." });
        return true;
      }
      const expiresAt = parseDateOrNull(parsed.body.expiresAt);
      if (expiresAt === undefined) {
        json(response, 400, { error: "Ungültiges Ablaufdatum." });
        return true;
      }
      if (findInvitationByEmail(db, email)) {
        json(response, 409, { error: "Für diese E-Mail-Adresse existiert bereits eine Einladung." });
        return true;
      }
      const rawCode = randomCode(12);
      const codeHash = await hashInviteCode(rawCode, codePepper);
      const invitation = createInvitation(db, {
        email,
        name: parsed.body.name,
        codeHash,
        codeHint: `••••-••••-${rawCode.slice(-4)}`,
        expiresAt,
        actorEmail: actor,
      });
      logAudit(db, actor, "invitation_created", invitation.id);
      json(response, 201, { invitation, code: formatCode(rawCode) });
      return true;
    }

    const invitationMatch = pathname.match(/^\/admin\/api\/invitations\/([0-9a-f-]+)(?:\/(rotate-code|revoke|restore))?$/i);
    if (invitationMatch) {
      const id = invitationMatch[1];
      const action = invitationMatch[2] || "";
      const invitation = findInvitationById(db, id);
      if (!invitation) {
        json(response, 404, { error: "Einladung nicht gefunden." });
        return true;
      }
      if (method === "PATCH" && !action) {
        const parsed = await readJson(request);
        if (!parsed.ok) {
          json(response, parsed.status, { error: parsed.error });
          return true;
        }
        const expiresAt = parseDateOrNull(parsed.body.expiresAt ?? invitation.expires_at);
        if (expiresAt === undefined) {
          json(response, 400, { error: "Ungültiges Ablaufdatum." });
          return true;
        }
        updateInvitationMeta(db, id, { name: parsed.body.name ?? invitation.name, expiresAt });
        logAudit(db, actor, "invitation_updated", id);
        json(response, 200, { ok: true });
        return true;
      }
      if (method === "POST" && action === "rotate-code") {
        const rawCode = randomCode(12);
        const codeHash = await hashInviteCode(rawCode, codePepper);
        rotateInvitationCode(db, id, codeHash, `••••-••••-${rawCode.slice(-4)}`);
        logAudit(db, actor, "invitation_code_rotated", id);
        json(response, 200, { code: formatCode(rawCode) });
        return true;
      }
      if (method === "POST" && action === "revoke") {
        revokeInvitation(db, id);
        logAudit(db, actor, "invitation_revoked", id);
        json(response, 200, { ok: true });
        return true;
      }
      if (method === "POST" && action === "restore") {
        restoreInvitation(db, id);
        logAudit(db, actor, "invitation_restored", id);
        json(response, 200, { ok: true });
        return true;
      }
      if (method === "DELETE" && !action) {
        deleteInvitation(db, id);
        logAudit(db, actor, "invitation_deleted", id);
        json(response, 200, { ok: true });
        return true;
      }
    }

    const registrationMatch = pathname.match(/^\/admin\/api\/registrations\/([0-9a-f-]+)$/i);
    if (registrationMatch && method === "PUT") {
      const id = registrationMatch[1];
      if (!findInvitationById(db, id)) {
        json(response, 404, { error: "Einladung nicht gefunden." });
        return true;
      }
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const registration = saveRegistration(db, id, {
        display_name: parsed.body.displayName,
        attendance: parsed.body.attendance,
        camping: parsed.body.camping,
        arrival: parsed.body.arrival,
        departure: parsed.body.departure,
        notes: parsed.body.notes,
        privacyAccepted: false,
      });
      logAudit(db, actor, "registration_admin_updated", id);
      json(response, 200, { ok: true, registration });
      return true;
    }

    if (method === "PUT" && pathname === "/admin/api/event") {
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const requestedCapacity = Number(parsed.body.capacity);
      if (!Number.isInteger(requestedCapacity) || requestedCapacity < 1) {
        json(response, 400, { error: "Kapazität muss eine positive ganze Zahl sein." });
        return true;
      }
      const currentStats = getStats(db);
      if (requestedCapacity < currentStats.accepted) {
        json(response, 400, { error: `Kapazität darf nicht unter ${currentStats.accepted} Zusagen liegen.` });
        return true;
      }
      if (parsed.body.contactEmail && !isValidEmail(parsed.body.contactEmail)) {
        json(response, 400, { error: "Kontakt-E-Mail ist ungültig." });
        return true;
      }
      const event = saveEvent(db, parsed.body);
      logAudit(db, actor, "event_updated", "event");
      json(response, 200, { ok: true, event });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/admins") {
      json(response, 200, { admins: listAdmins(db), isOwner });
      return true;
    }

    if (method === "POST" && pathname === "/admin/api/admins") {
      if (!isOwner) {
        json(response, 403, { error: "Nur der Owner kann Admins einrichten." });
        return true;
      }
      const parsed = await readJson(request);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.error });
        return true;
      }
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) {
        json(response, 400, { error: "Bitte eine gültige E-Mail-Adresse eingeben." });
        return true;
      }
      const result = addAdmin(db, email, actor);
      logAudit(db, actor, "admin_added", email);
      json(response, 201, { ok: true, id: result.id, email });
      return true;
    }

    const adminMatch = pathname.match(/^\/admin\/api\/admins\/([0-9a-f-]+)$/i);
    if (adminMatch && method === "DELETE") {
      if (!isOwner) {
        json(response, 403, { error: "Nur der Owner kann Adminrechte entziehen." });
        return true;
      }
      const result = deactivateAdmin(db, adminMatch[1], actor);
      if (!result.ok) {
        json(response, 400, { error: result.error });
        return true;
      }
      logAudit(db, actor, "admin_removed", adminMatch[1]);
      json(response, 200, { ok: true });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/audit") {
      json(response, 200, { audit: listAudit(db, 100) });
      return true;
    }

    if (method === "GET" && pathname === "/admin/api/export.csv") {
      const type = new URL(request.url ?? "/", "http://localhost").searchParams.get("type") || "registrations";
      const rows = listInvitations(db).map((item) => ({
        email: item.email,
        name: item.name,
        display_name: item.display_name || "",
        attendance: item.attendance || "noch_offen",
        camping: item.camping || "noch_offen",
        arrival: item.arrival || "",
        departure: item.departure || "",
        notes: item.notes || "",
        privacy_accepted_at: item.privacy_accepted_at || "",
        code_hint: item.code_hint,
        code_issued_at: item.code_issued_at,
        last_login_at: item.last_login_at || "",
        revoked_at: item.revoked_at || "",
        status: item.revoked_at ? "widerrufen" : "aktiv",
      }));
      const csv = toCsv(rows);
      const safeName = type === "invitations" ? "seeten-einladungen.csv" : "seeten-anmeldungen.csv";
      response.writeHead(200, securityHeaders({
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeName}"`,
        "Content-Length": Buffer.byteLength(csv),
        "Cache-Control": "no-store",
      }));
      response.end(csv);
      return true;
    }

    json(response, 404, { error: "Admin-Endpunkt nicht gefunden." });
    return true;
  }

  const server = http.createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      if (method !== "HEAD" && !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        text(response, 405, "Method Not Allowed", { Allow: "GET, HEAD, POST, PUT, PATCH, DELETE" });
        return;
      }
      const pathname = (request.url ?? "/").split(/[?#]/, 1)[0];
      if (await handleApi(request, response, pathname, method)) return;

      let file;
      if (["/", "/index.html"].includes(pathname)) file = join(root, "index.html");
      else if (["/anmeldung", "/anmeldung/"].includes(pathname)) file = join(root, "anmeldung", "index.html");
      else if (["/admin", "/admin/"].includes(pathname)) file = join(root, "admin", "index.html");
      else if (pathname === "/impressum") file = join(root, "impressum", "index.html");
      else if (pathname === "/datenschutz") file = join(root, "datenschutz", "index.html");
      else {
        const requested = resolveRequestPath(pathname, root);
        if (!requested) {
          text(response, 400, "Bad Request");
          return;
        }
        file = requested;
      }

      try {
        let info = await stat(file);
        if (!info.isFile()) throw new Error("not file");
        const body = await readFile(file);
        const isHtml = extname(file) === ".html";
        response.writeHead(200, securityHeaders({
          "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
          "Content-Length": body.length,
          "Cache-Control": isHtml ? "no-cache" : "public, max-age=300",
        }));
        if (method === "HEAD") response.end();
        else response.end(body);
      } catch {
        if (pathname.startsWith("/api/")) json(response, 404, { error: "Nicht gefunden." });
        else text(response, 404, "Not Found");
      }
    } catch (error) {
      console.error("request failed", error?.message || error);
      if (!response.headersSent) json(response, 500, { error: "Interner Serverfehler." });
      else response.end();
    }
  });
  server.on("close", () => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  });
  server.appDb = db;
  server.appConfig = config;
  return server;
}

export function loadConfigFromEnv(env = process.env) {
  const production = env.NODE_ENV === "production";
  const port = Number(env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT ungültig");
  const allowedOrigins = (env.APP_ORIGIN || `http://${DEFAULT_HOST}:${port}`)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const secureCookies = env.COOKIE_SECURE ? env.COOKIE_SECURE === "true" : production || allowedOrigins.some((origin) => origin.startsWith("https://"));
  return {
    host: env.HOST || DEFAULT_HOST,
    port,
    production,
    databasePath: env.DATABASE_PATH || join(resolve(env.DATA_DIR || ".local"), "seeten.sqlite"),
    sessionSecret: env.SESSION_SECRET || "",
    codePepper: env.CODE_PEPPER || "",
    adminEmail: env.ADMIN_EMAIL || "",
    cfTeamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
    cfAudience: env.CF_ACCESS_AUD || "",
    allowedOrigins,
    secureCookies,
    trustProxy: env.TRUST_PROXY === "true",
  };
}

if (process.argv[1]?.endsWith("server.mjs")) {
  const config = loadConfigFromEnv();
  if (!isStrongEnoughSecret(config.sessionSecret) || !isStrongEnoughSecret(config.codePepper)) {
    console.error("SESSION_SECRET and CODE_PEPPER must each be at least 32 characters");
    process.exit(1);
  }
  const verifier = new CfAccessVerifier({ teamDomain: config.cfTeamDomain, audience: config.cfAudience });
  const localServer = createApp({
    databasePath: config.databasePath,
    sessionSecret: config.sessionSecret,
    codePepper: config.codePepper,
    adminEmail: config.adminEmail,
    cfVerifier: verifier,
    allowedOrigins: config.allowedOrigins,
    secureCookies: config.secureCookies,
    trustProxy: config.trustProxy,
  });
  localServer.listen(config.port, config.host, () => {
    console.log(`Seeten-Festival läuft auf http://${config.host}:${config.port}`);
  });
}
