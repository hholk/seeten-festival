import { CfAccessVerifier } from "./cf-access-web.mjs";
import {
  GoogleOidcVerifier,
  createGoogleOAuthStart,
  handleGoogleOAuthCallback,
  handleGoogleOAuthLogout,
} from "./google-oidc.mjs";
import { sanitizeRichText } from "./html-sanitizer.mjs";
import { validatePhotoAlbumUrl } from "./photo-album.mjs";
import {
  addAdmin,
  consumeOAuthState,
  consumeLoginCode,
  createAdminInviteToken,
  createAdminSession,
  createOAuthState,
  createInvitation,
  createLoginCode,
  createSession,
  createTodo,
  deactivateAdmin,
  deleteAdminSession,
  deleteAdminSessionsForAdmin,
  deleteInvitation,
  deleteSession,
  deleteTodo,
  ensureOwner,
  findActiveLoginCodes,
  findAdminByEmail,
  findAdminSession,
  findInvitationByEmail,
  findInvitationById,
  findSession,
  findTodoById,
  getSetting,
  getEvent,
  getContentBlocks,
  getRegistrationByInvitation,
  getStats,
  listAdmins,
  listAnswers,
  listAudit,
  listInvitations,
  listNewsletterLog,
  listNewsletterRecipients,
  listTodos,
  logAudit,
  rateLimitHit,
  recordNewsletterSend,
  restoreInvitation,
  revokeInvitation,
  rotateInvitationCode,
  saveContentBlocks,
  saveEvent,
  saveRegistration,
  setSetting,
  touchAdminSession,
  touchInvitationLogin,
  touchSession,
  consumeAdminInviteToken,
  updateTodo,
  updateInvitationMeta,
} from "./d1-store.mjs";
import {
  buildNewsletterBodyHtml,
  buildNewsletterEmail,
  getMailProvider,
  sendLoginCodeEmail,
  sendNewsletterEmail,
} from "./mailer.mjs";
import {
  hashInviteCode,
  hashSessionToken,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeEmail,
  parseCookies,
  randomCode,
  randomNumericCode,
  randomToken,
  sanitizeText,
  serializeCookie,
  toCsv,
  verifyInviteCode,
} from "./web-security.mjs";

const MAX_BODY_BYTES = 64 * 1024;
const SESSION_DAYS = 7;
const OTP_MINUTES = 15;
const ADMIN_SESSION_HOURS = 8;
const DUMMY_PACKED_CODE = `pbkdf2:${"00".repeat(16)}:${"00".repeat(32)}`;

export const CONTENT_DEFAULTS = {
  landing_hero: "Camping. Disco. Halle.",
  landing_camp: "Ob Zelt auf der Wiese, Camper, Wohnwagen oder Schlafplatz in der Halle: Sag uns bei der Anmeldung einfach kurz Bescheid, wie du übernachten möchtest. Die Party-Location ist der linke, nördliche Hallenteil.",
  landing_disclaimer: "Privates Festival ohne Eintritt – Party-Location ist der linke, nördliche Hallenteil. Einfach per E-Mail-Code anmelden.",
  guests_welcome: "Willkommen beim Seeten-Festival!",
  guests_info: "Trag hier ein, ob du dabei bist, wie du übernachten möchtest und was wir beim Essen beachten sollen. Du kannst deine Angaben jederzeit anpassen.",
};

export const CONTENT_KEYS = Object.keys(CONTENT_DEFAULTS);

export const PHOTO_ALBUM_SETTING_KEY = "photo_album";

function contentRecordToMap(rows = []) {
  const map = {};
  for (const row of rows) {
    map[row.content_key] = {
      html: row.value_html || "",
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null,
    };
  }
  return map;
}

function publicContent(rows = []) {
  const byKey = Object.fromEntries(rows.map((row) => [row.content_key, row.value_html || ""]));
  const result = {};
  for (const key of CONTENT_KEYS) {
    const custom = byKey[key];
    result[key] = typeof custom === "string" && custom.trim() ? custom : sanitizeRichText(CONTENT_DEFAULTS[key]);
  }
  return result;
}

function publicPhotoAlbum(setting) {
  if (!setting || typeof setting !== "object") return null;
  const validated = validatePhotoAlbumUrl(setting.url);
  if (!validated.ok || !validated.url) return null;
  return {
    url: validated.url,
    title: sanitizeRichText(setting.title || "Google-Fotos-Album", { maxLength: 120 }) || "Google-Fotos-Album",
    updatedAt: setting.updatedAt || null,
  };
}

function parsePhotoAlbum(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === "string") {
    const validated = validatePhotoAlbumUrl(raw);
    if (!validated.ok) return { ok: false, error: validated.error };
    return { ok: true, value: validated.url ? { url: validated.url, title: "Google-Fotos-Album" } : null };
  }
  if (typeof raw === "object") {
    const validated = validatePhotoAlbumUrl(raw.url);
    if (!validated.ok) return { ok: false, error: validated.error };
    if (!validated.url) return { ok: true, value: null };
    const title = sanitizeRichText(raw.title || "Google-Fotos-Album", { maxLength: 120 }) || "Google-Fotos-Album";
    return { ok: true, value: { url: validated.url, title } };
  }
  return { ok: false, error: "Fotoalbum-Einstellung ist ungültig." };
}

export const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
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

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  });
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
    locationDetail: event.locationDetail,
    privateInfo: event.privateInfo,
    contactEmail: event.contactEmail,
    registrationOpen: event.registrationOpen,
    publicNote: event.publicNote,
  };
}

function parseAllowedOrigins(env, requestUrl) {
  const configured = String(env.APP_ORIGIN || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (configured.length) return new Set(configured);
  return new Set([new URL(requestUrl).origin]);
}

function requestOriginAllowed(request, allowedOrigins) {
  const origin = request.headers.get("origin");
  if (origin) return allowedOrigins.has(origin);
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

function clientIp(request, trustProxy) {
  if (trustProxy) {
    const cfIp = request.headers.get("cf-connecting-ip");
    if (cfIp && cfIp.trim()) return cfIp.trim();
  }
  return request.headers.get("x-client-ip") || "unknown";
}

async function readJson(request) {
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

function parseDateOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const textValue = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(textValue)) return undefined;
  const parsed = new Date(`${textValue}T23:59:59.999Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export async function handleApiRequest(request, env, options = {}) {
  const db = env.DB;
  const sessionSecret = env.SESSION_SECRET || "";
  const codePepper = env.CODE_PEPPER || "";
  if (!isStrongEnoughSecret(sessionSecret) || !isStrongEnoughSecret(codePepper)) {
    return jsonResponse(503, { error: "Server-Secrets sind noch nicht konfiguriert." });
  }

  const now = options.now ?? (() => Date.now());
  const nowMs = now();
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();
  const appOrigin = env.APP_ORIGIN || url.origin;
  const allowedOrigins = parseAllowedOrigins(env, request.url);
  const secureCookies =
    env.COOKIE_SECURE !== undefined
      ? String(env.COOKIE_SECURE) === "true"
      : url.protocol === "https:";
  const trustProxy = env.TRUST_PROXY !== undefined ? String(env.TRUST_PROXY) === "true" : true;
  const cookieName = secureCookies ? "__Host-seeten_session" : "seeten_session";
  // Path-scoped to /admin, so no __Host- prefix (which requires Path=/).
  const adminCookieName = "seeten_admin";
  const adminEmail = normalizeEmail(env.ADMIN_EMAIL || "");
  const verifier =
    options.cfVerifier ??
    new CfAccessVerifier({
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
      audience: env.CF_ACCESS_AUD || "",
      now,
    });
  const googleVerifier =
    options.googleVerifier ??
    new GoogleOidcVerifier({
      clientId: env.GOOGLE_OAUTH_CLIENT_ID || "",
      fetchImpl: options.fetch ?? env.GOOGLE_FETCH ?? globalThis.fetch,
      now,
    });

  if (adminEmail) await ensureOwner(db, adminEmail, nowMs);

  async function authenticateAdminSession() {
    const cookies = parseCookies(request.headers.get("cookie"));
    const token = cookies[adminCookieName];
    if (!token) return null;
    const tokenHash = await hashSessionToken(token, sessionSecret);
    const session = await findAdminSession(db, tokenHash, nowMs);
    if (!session) return null;
    await touchAdminSession(db, tokenHash, nowMs);
    return session;
  }

  async function authenticateGuest() {
    const cookies = parseCookies(request.headers.get("cookie"));
    const token = cookies[cookieName];
    if (!token) return null;
    const tokenHash = await hashSessionToken(token, sessionSecret);
    const session = await findSession(db, tokenHash, nowMs);
    if (!session) return null;
    if (session.invitation_expires_at && new Date(session.invitation_expires_at).getTime() <= nowMs) return null;
    await touchSession(db, tokenHash, nowMs);
    return { tokenHash, session };
  }

  async function authenticateAdmin() {
    // 1) Google-OAuth-Admin-Session (eigenes HttpOnly-Cookie, serverseitig gehasht in D1)
    const oauthSession = await authenticateAdminSession();
    if (oauthSession) {
      return {
        ok: true,
        admin: { id: oauthSession.admin_id, email: oauthSession.email, role: oauthSession.role },
        authMethod: "google",
      };
    }
    // 2) Cloudflare Access (bestehender Pfad)
    if (!verifier.configured()) {
      return { ok: false, status: 503, error: "Admin-Anmeldung ist noch nicht konfiguriert." };
    }
    const verified = await verifier.verifyHeaders(request.headers);
    if (!verified.ok) {
      return { ok: false, status: 403, error: "Kein gültiger Cloudflare-Access-Nachweis." };
    }
    if (verified.email === adminEmail) await ensureOwner(db, verified.email, nowMs);
    const admin = await findAdminByEmail(db, verified.email);
    if (!admin || !admin.active) {
      return { ok: false, status: 403, error: "Dieses Konto hat keine Adminrechte in der App." };
    }
    return { ok: true, admin: { id: admin.id, email: admin.email, role: admin.role }, verified, authMethod: "cf-access" };
  }

  function sessionCookieHeader(token, maxAgeSeconds) {
    return serializeCookie(cookieName, token, {
      path: "/",
      httpOnly: true,
      secure: secureCookies,
      sameSite: "Lax",
      maxAge: maxAgeSeconds,
    });
  }

  if (method === "GET" && pathname === "/api/health") {
    return jsonResponse(200, { ok: true, mailProvider: getMailProvider(env) });
  }

  if (method === "GET" && pathname === "/api/event") {
    const event = await getEvent(db);
    return jsonResponse(200, { event: publicEvent(event), mailReady: getMailProvider(env) !== "none" });
  }

  if (method === "GET" && pathname === "/api/content") {
    const [rows, albumSetting] = await Promise.all([
      getContentBlocks(db),
      getSetting(db, PHOTO_ALBUM_SETTING_KEY, null),
    ]);
    return jsonResponse(200, {
      content: publicContent(rows),
      photoAlbum: publicPhotoAlbum(albumSetting),
    });
  }

  // -------------------------------------------------------------------------
  // Admin auth: Google OIDC Authorization-Code-Flow + PKCE S256 (zusätzlich zu CF Access)
  // -------------------------------------------------------------------------
  if (method === "GET" && pathname === "/admin/api/auth/google/start") {
    return createGoogleOAuthStart({
      db,
      env,
      request,
      url,
      now,
      nowMs,
      allowedOrigins,
      secureCookies,
      clientIpValue: clientIp(request, trustProxy),
      store: { rateLimitHit, createOAuthState, logAudit },
      hashSessionToken,
      serializeCookie,
    });
  }

  if (method === "GET" && pathname === "/admin/api/auth/google/callback") {
    return handleGoogleOAuthCallback({
      db,
      env,
      request,
      url,
      now,
      nowMs,
      allowedOrigins,
      secureCookies,
      store: {
        consumeOAuthState,
        ensureOwner,
        findAdminByEmail,
        createAdminSession,
        logAudit,
      },
      hashSessionToken,
      serializeCookie,
      googleVerifier,
    });
  }

  if (method === "POST" && pathname === "/admin/api/auth/logout") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    return handleGoogleOAuthLogout({
      db,
      request,
      secureCookies,
      store: { deleteAdminSession },
      hashSessionToken,
      env,
      serializeCookie,
    });
  }

  // Passwortloser Admin-Beitritt per E-Mail-Einmalcode (nur Owner erzeugt den Link)
  if (method === "POST" && pathname === "/admin/api/auth/invite") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
    const loginToken = String(parsed.body.token ?? "");
    if (!loginToken) return jsonResponse(400, { error: "Token fehlt." });
    const tokenHash = await hashSessionToken(loginToken, sessionSecret);
    const inviteToken = await consumeAdminInviteToken(db, tokenHash, nowMs);
    if (!inviteToken) return jsonResponse(401, { error: "Dieser Admin-Link ist ungültig oder abgelaufen." });
    if (inviteToken.email === adminEmail) await ensureOwner(db, inviteToken.email, nowMs);
    const admin = await findAdminByEmail(db, inviteToken.email);
    if (!admin || !admin.active) {
      return jsonResponse(403, { error: "Für diese E-Mail-Adresse ist keine Adminrolle aktiv." });
    }
    const sessionToken = randomToken(32);
    const expiresAt = new Date(nowMs + ADMIN_SESSION_HOURS * 60 * 60 * 1000).toISOString();
    await createAdminSession(
      db,
      {
        tokenHash: await hashSessionToken(sessionToken, sessionSecret),
        adminId: admin.id,
        email: admin.email,
        authMethod: "invite",
        expiresAt,
      },
      nowMs,
    );
    await logAudit(db, admin.email, "admin_invite_login", admin.id, nowMs);
    const cookie = serializeCookie(adminCookieName, sessionToken, {
      path: "/admin",
      httpOnly: true,
      secure: secureCookies,
      sameSite: "Lax",
      maxAge: ADMIN_SESSION_HOURS * 60 * 60,
    });
    return jsonResponse(200, { ok: true, email: admin.email, role: admin.role }, { "Set-Cookie": cookie });
  }

  // Step 1 of email-code login: send a 6-digit code to the user's email
  if (method === "POST" && pathname === "/api/auth/request-code") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
    const email = normalizeEmail(parsed.body.email);
    if (!isValidEmail(email)) {
      return jsonResponse(400, { error: "Bitte gib eine gültige E-Mail-Adresse ein." });
    }

    const ip = clientIp(request, trustProxy);
    const ipLimit = await rateLimitHit(db, `otp-ip:${ip}`, 12, 15 * 60 * 1000, nowMs);
    const emailLimit = await rateLimitHit(db, `otp-email:${email}`, 5, 15 * 60 * 1000, nowMs);
    if (!ipLimit.allowed || !emailLimit.allowed) {
      return jsonResponse(
        429,
        { error: "Zu viele Code-Anfragen. Bitte warte ein paar Minuten." },
        { "Retry-After": String(Math.max(ipLimit.retryAfter, emailLimit.retryAfter)) },
      );
    }

    const provider = getMailProvider(env);
    if (provider === "none") {
      return jsonResponse(503, {
        error: "Der automatische E-Mail-Versand ist noch nicht aktiviert. Falls du schon einen Code hast, gib ihn direkt unten ein.",
      });
    }

    const event = await getEvent(db);
    const invitation = await findInvitationByEmail(db, email);

    // If revoked or invite-only without invitation, return neutral response to prevent enumeration
    if (invitation?.revoked_at) {
      return jsonResponse(200, {
        ok: true,
        message: "Falls deine E-Mail-Adresse freigeschaltet ist, haben wir dir einen 6-stelligen Anmeldecode geschickt.",
      });
    }
    if (event.invitationOnly && !invitation) {
      return jsonResponse(200, {
        ok: true,
        message: "Falls deine E-Mail-Adresse freigeschaltet ist, haben wir dir einen 6-stelligen Anmeldecode geschickt.",
      });
    }

    const otp = randomNumericCode(6);
    const codeHash = await hashInviteCode(otp, codePepper);
    const expiresAt = new Date(nowMs + OTP_MINUTES * 60 * 1000).toISOString();
    await createLoginCode(db, { email, codeHash, expiresAt }, nowMs);

    const sent = await sendLoginCodeEmail(env, {
      to: email,
      code: otp,
      event,
      appOrigin: url.origin,
    });
    if (!sent.ok) {
      await logAudit(db, email, "otp_send_failed", sent.error?.slice(0, 120), nowMs);
      return jsonResponse(502, {
        error: "Die E-Mail konnte gerade nicht versendet werden. Bitte versuche es in Kürze erneut.",
      });
    }

    await logAudit(db, email, "otp_sent", sent.provider, nowMs);
    return jsonResponse(200, {
      ok: true,
      message: "Wir haben dir einen 6-stelligen Anmeldecode an deine E-Mail-Adresse geschickt. Er ist 15 Minuten gültig.",
    });
  }

  // Step 2: verify email + code (accepts 6-digit email OTP OR personal admin invite code)
  if (method === "POST" && pathname === "/api/auth/login") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
    const email = normalizeEmail(parsed.body.email);
    const code = String(parsed.body.code ?? "");
    if (!isValidEmail(email) || !code.trim()) {
      return jsonResponse(400, { error: "Bitte E-Mail-Adresse und Code eingeben." });
    }
    const ip = clientIp(request, trustProxy);
    const perIdentity = await rateLimitHit(db, `login:${ip}:${email}`, 10, 15 * 60 * 1000, nowMs);
    if (!perIdentity.allowed) {
      return jsonResponse(
        429,
        { error: "Zu viele Versuche. Bitte in einigen Minuten erneut versuchen." },
        { "Retry-After": String(perIdentity.retryAfter) },
      );
    }

    const event = await getEvent(db);
    let invitation = await findInvitationByEmail(db, email);

    // 1) Check active 6-digit email OTP codes
    let matchedOtpId = null;
    const activeCodes = await findActiveLoginCodes(db, email, nowMs);
    for (const row of activeCodes) {
      if (await verifyInviteCode(code, row.code_hash, codePepper)) {
        matchedOtpId = row.id;
        break;
      }
    }

    // 2) Fallback: check personal invitation code (constant-time dummy verify if absent)
    const usableInvitation = Boolean(
      invitation &&
        !invitation.revoked_at &&
        invitation.code_hash &&
        (!invitation.expires_at || new Date(invitation.expires_at).getTime() > nowMs),
    );
    const matchedInviteCode = await verifyInviteCode(
      code,
      usableInvitation ? invitation.code_hash : DUMMY_PACKED_CODE,
      codePepper,
    );

    const otpValid = Boolean(
      matchedOtpId &&
        (!invitation || !invitation.revoked_at) &&
        (!event.invitationOnly || Boolean(invitation)),
    );

    if (!otpValid && !(usableInvitation && matchedInviteCode)) {
      return jsonResponse(401, { error: "E-Mail-Adresse oder Code ist nicht korrekt oder abgelaufen." });
    }

    if (matchedOtpId) {
      await consumeLoginCode(db, matchedOtpId, nowMs);
      if (!invitation) {
        invitation = await createInvitation(
          db,
          { email, name: "", codeHash: "", codeHint: "E-Mail-Code", actorEmail: "self" },
          nowMs,
        );
      }
    }

    const token = randomToken(32);
    const expiresAt = new Date(nowMs + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await createSession(db, await hashSessionToken(token, sessionSecret), invitation.id, expiresAt, nowMs);
    await touchInvitationLogin(db, invitation.id, nowMs);
    await logAudit(db, email, matchedOtpId ? "guest_login_otp" : "guest_login_code", invitation.id, nowMs);

    return jsonResponse(
      200,
      { ok: true, email },
      { "Set-Cookie": sessionCookieHeader(token, SESSION_DAYS * 24 * 60 * 60) },
    );
  }

  if (method === "POST" && pathname === "/api/auth/logout") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const auth = await authenticateGuest();
    if (auth) await deleteSession(db, auth.tokenHash);
    return jsonResponse(200, { ok: true }, { "Set-Cookie": sessionCookieHeader("", 0) });
  }

  if (method === "GET" && pathname === "/api/me") {
    const auth = await authenticateGuest();
    if (!auth) return jsonResponse(401, { authenticated: false });
    const [registration, event] = await Promise.all([
      getRegistrationByInvitation(db, auth.session.invitation_id),
      getEvent(db),
    ]);
    return jsonResponse(200, {
      authenticated: true,
      email: auth.session.email,
      registration,
      festival: privateEvent(event),
    });
  }

  if (method === "PUT" && pathname === "/api/me/registration") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const auth = await authenticateGuest();
    if (!auth) return jsonResponse(401, { error: "Bitte zuerst anmelden." });
    const event = await getEvent(db);
    if (!event.registrationOpen) {
      return jsonResponse(403, { error: "Die Anmeldung ist derzeit geschlossen." });
    }
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
    const existing = await getRegistrationByInvitation(db, auth.session.invitation_id);
    if (!parsed.body.privacyAccepted && !existing?.privacy_accepted_at) {
      return jsonResponse(400, { error: "Bitte bestätige die Datenschutzhinweise." });
    }
    // Redaktionelle Gästehinweise dürfen die Eingabegrenzen nicht umgehen.
    if (typeof parsed.body.displayName === "string" && parsed.body.displayName.length > 80) {
      return jsonResponse(400, { error: "Name ist zu lang." });
    }
    const registration = await saveRegistration(
      db,
      auth.session.invitation_id,
      {
        display_name: parsed.body.displayName,
        attendance: parsed.body.attendance,
        camping: parsed.body.camping,
        food_preference: parsed.body.foodPreference,
        food_notes: parsed.body.foodNotes,
        arrival: parsed.body.arrival,
        departure: parsed.body.departure,
        guests_count: parsed.body.guestsCount,
        notes: parsed.body.notes,
        privacyAccepted: Boolean(parsed.body.privacyAccepted),
      },
      nowMs,
    );
    await logAudit(db, auth.session.email, "registration_updated", auth.session.invitation_id, nowMs);
    return jsonResponse(200, { ok: true, registration });
  }

  if (pathname === "/admin/api" || pathname.startsWith("/admin/api/")) {
    const auth = await authenticateAdmin();
    if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
    const actor = auth.admin.email;
    const isOwner = auth.admin.role === "owner";

    if (!["GET", "HEAD"].includes(method) && !requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }

    if (method === "GET" && pathname === "/admin/api/me") {
      return jsonResponse(200, {
        email: actor,
        role: auth.admin.role,
        isOwner,
        authMethod: auth.authMethod,
        googleConfigured: Boolean(env.GOOGLE_OAUTH_CLIENT_ID),
        mailProvider: getMailProvider(env),
      });
    }

    if (method === "GET" && pathname === "/admin/api/overview") {
      const [stats, event, admins, audit, contentRows, albumSetting] = await Promise.all([
        getStats(db),
        getEvent(db),
        listAdmins(db),
        listAudit(db, 20),
        getContentBlocks(db),
        getSetting(db, PHOTO_ALBUM_SETTING_KEY, null),
      ]);
      const content = contentRecordToMap(contentRows);
      return jsonResponse(200, {
        stats,
        event,
        admins,
        audit,
        mailProvider: getMailProvider(env),
        isOwner,
        email: actor,
        role: auth.admin.role,
        authMethod: auth.authMethod,
        googleConfigured: Boolean(env.GOOGLE_OAUTH_CLIENT_ID),
        content: Object.fromEntries(
          CONTENT_KEYS.map((key) => [key, content[key]?.html?.trim() ? content[key].html : sanitizeRichText(CONTENT_DEFAULTS[key])]),
        ),
        contentMeta: content,
        photoAlbum: publicPhotoAlbum(albumSetting),
      });
    }

    // Redaktionelle Seiteninhalte (WYSIWYG, serverseitig sanitized)
    if (method === "GET" && pathname === "/admin/api/content") {
      const rows = await getContentBlocks(db);
      const map = contentRecordToMap(rows);
      return jsonResponse(200, {
        content: Object.fromEntries(
          CONTENT_KEYS.map((key) => [key, map[key]?.html?.trim() ? map[key].html : sanitizeRichText(CONTENT_DEFAULTS[key])]),
        ),
        meta: map,
        keys: CONTENT_KEYS,
      });
    }

    if (method === "PUT" && pathname === "/admin/api/content") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const source = parsed.body.content && typeof parsed.body.content === "object" ? parsed.body.content : parsed.body;
      const updates = {};
      for (const [key, raw] of Object.entries(source)) {
        if (!CONTENT_KEYS.includes(key)) continue;
        const sanitized = sanitizeRichText(raw, { maxLength: 8000 });
        if (sanitized.length > 8000) return jsonResponse(413, { error: `Inhalt „${key}“ ist zu lang.` });
        updates[key] = sanitized;
      }
      if (!Object.keys(updates).length) {
        return jsonResponse(400, { error: "Keine bekannten Inhalte zum Speichern übergeben." });
      }
      const saved = await saveContentBlocks(db, updates, actor, nowMs);
      await logAudit(db, actor, "content_updated", Object.keys(saved).join(","), nowMs);
      return jsonResponse(200, { ok: true, content: saved });
    }

    // Google-Fotos-Album-Link (nur https, Google-Domains)
    if (method === "GET" && pathname === "/admin/api/photo-album") {
      const setting = await getSetting(db, PHOTO_ALBUM_SETTING_KEY, null);
      return jsonResponse(200, { photoAlbum: publicPhotoAlbum(setting) });
    }

    if (method === "PUT" && pathname === "/admin/api/photo-album") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const raw = parsed.body.photoAlbum ?? parsed.body;
      const checked = parsePhotoAlbum(raw);
      if (!checked.ok) return jsonResponse(400, { error: checked.error });
      const value = checked.value ? { ...checked.value, updatedAt: new Date(nowMs).toISOString() } : null;
      await setSetting(db, PHOTO_ALBUM_SETTING_KEY, value, nowMs);
      await logAudit(db, actor, "photo_album_updated", value?.url || "cleared", nowMs);
      return jsonResponse(200, { ok: true, photoAlbum: publicPhotoAlbum(value) });
    }

    // Antworten aller Gäste (gruppiert nach E-Mail)
    if (method === "GET" && pathname === "/admin/api/answers") {
      const answers = await listAnswers(db);
      return jsonResponse(200, { answers, total: answers.length });
    }

    // Todos (Trello-Karten)
    if (method === "GET" && pathname === "/admin/api/todos") {
      return jsonResponse(200, { todos: await listTodos(db) });
    }

    if (method === "POST" && pathname === "/admin/api/todos") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const body = parsed.body.todo && typeof parsed.body.todo === "object" ? parsed.body.todo : parsed.body;
      const result = await createTodo(db, body, actor, nowMs);
      if (!result.ok) return jsonResponse(400, { error: result.error });
      await logAudit(db, actor, "todo_created", result.todo.id, nowMs);
      return jsonResponse(201, { ok: true, todo: result.todo });
    }

    const todoMatch = pathname.match(/^\/admin\/api\/todos\/([0-9a-f-]+)$/i);
    if (todoMatch && method === "GET") {
      const todo = await findTodoById(db, todoMatch[1]);
      if (!todo) return jsonResponse(404, { error: "Todo nicht gefunden." });
      return jsonResponse(200, { todo });
    }
    if (todoMatch && method === "PATCH") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const body = parsed.body.todo && typeof parsed.body.todo === "object" ? parsed.body.todo : parsed.body;
      const result = await updateTodo(db, todoMatch[1], body, nowMs);
      if (!result.ok) return jsonResponse(result.notFound ? 404 : 400, { error: result.error });
      await logAudit(db, actor, "todo_updated", result.todo.id, nowMs);
      return jsonResponse(200, { ok: true, todo: result.todo });
    }
    if (todoMatch && method === "DELETE") {
      const result = await deleteTodo(db, todoMatch[1]);
      if (!result.deleted) return jsonResponse(404, { error: "Todo nicht gefunden." });
      await logAudit(db, actor, "todo_deleted", todoMatch[1], nowMs);
      return jsonResponse(200, { ok: true });
    }

    // Newsletter: Vorschau, Empfängerzahl, Versand + Historie
    if (method === "GET" && pathname === "/admin/api/newsletter") {
      const audience = url.searchParams.get("audience") || "all";
      const [recipients, log] = await Promise.all([
        listNewsletterRecipients(db, { audience }),
        listNewsletterLog(db, 20),
      ]);
      return jsonResponse(200, {
        recipientsCount: recipients.length,
        recipients: recipients.map((r) => ({ email: r.email, name: r.name })),
        log,
        mailProvider: getMailProvider(env),
      });
    }

    if (method === "POST" && pathname === "/admin/api/newsletter/preview") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const subject = sanitizeText(parsed.body.subject || "", 200);
      const text = String(parsed.body.text || "").slice(0, 20000);
      const html = String(parsed.body.html || "").slice(0, 24000);
      if (!subject || (!text.trim() && !html.trim())) {
        return jsonResponse(400, { error: "Betreff und Text sind erforderlich." });
      }
      const event = await getEvent(db);
      const preview = buildNewsletterEmail({
        subject,
        text,
        html,
        eventName: event.name,
        appOrigin,
        recipientName: parsed.body.recipientName || "Gast",
      });
      return jsonResponse(200, {
        ok: true,
        preview,
        previewBodyHtml: buildNewsletterBodyHtml({ text, html }),
      });
    }

    if (method === "POST" && (pathname === "/admin/api/newsletter/send" || pathname === "/admin/api/newsletter/continue")) {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const subject = sanitizeText(parsed.body.subject || "", 200);
      const text = String(parsed.body.text || "").slice(0, 20000);
      const html = String(parsed.body.html || "").slice(0, 24000);
      const audience = ["all", "registered", "accepted"].includes(parsed.body.audience) ? parsed.body.audience : "all";
      if (!subject || (!text.trim() && !html.trim())) {
        return jsonResponse(400, { error: "Betreff und Text sind erforderlich." });
      }
      const provider = getMailProvider(env);
      if (provider === "none") {
        return jsonResponse(503, { error: "Kein E-Mail-Anbieter konfiguriert." });
      }
      const isContinuation = pathname === "/admin/api/newsletter/continue";
      // Fortsetzungen eines laufenden Versands zählen nicht gegen das Startlimit (max. 100 Batches/Kampagne im UI).
      if (!isContinuation) {
        const limit = await rateLimitHit(db, `newsletter-send:${actor}`, 10, 10 * 60 * 1000, nowMs);
        if (!limit.allowed) {
          return jsonResponse(
            429,
            { error: "Newsletter wurde gerade mehrfach versendet. Bitte warte ein paar Minuten." },
            { "Retry-After": String(limit.retryAfter) },
          );
        }
      }
      const campaignId = String(parsed.body.campaignId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || crypto.randomUUID();
      if (isContinuation && !parsed.body.campaignId) {
        return jsonResponse(400, { error: "campaignId erforderlich." });
      }
      const allRecipients = await listNewsletterRecipients(db, { audience });
      if (!allRecipients.length) {
        return jsonResponse(400, { error: "Keine aktiven Empfänger mit E-Mail-Adresse gefunden." });
      }
      // Cloudflare Workers have a per-invocation subrequest limit. The UI sends
      // sequential batches via offset; one call defaults to a bounded slice.
      const requestedLimit = Number.parseInt(parsed.body.limit, 10);
      const requestedOffset = Number.parseInt(parsed.body.offset, 10);
      const maxPerCall = provider === "stalwart" ? 12 : 40;
      const batchLimit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, maxPerCall) : maxPerCall;
      const offset = Number.isInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
      const recipients = allRecipients.slice(offset, offset + batchLimit);
      // Fortsetzungen dürfen nur mit einer Kampagne laufen, die dieser Admin gestartet hat.
      const campaignActorKey = `newsletter-campaign:${campaignId}`;
      if (!isContinuation) {
        await setSetting(db, campaignActorKey, { actor, subject, audience, createdAt: new Date(nowMs).toISOString() }, nowMs);
      } else {
        const campaign = await getSetting(db, campaignActorKey, null);
        if (!campaign || campaign.actor !== actor || campaign.subject !== subject || campaign.audience !== audience) {
          return jsonResponse(403, { error: "Diese Newsletter-Kampagne gehört nicht zu deinem Versand." });
        }
      }
      if (!recipients.length) {
        return jsonResponse(400, { error: "Keine weiteren Empfänger für diesen Offset gefunden." });
      }
      const event = await getEvent(db);
      const result = await sendNewsletterEmail(env, {
        subject,
        text,
        html,
        recipients,
        eventName: event.name,
        appOrigin,
        batchSize: provider === "stalwart" ? 4 : 10,
      });
      const storedHtml = buildNewsletterEmail({ subject, text, html, eventName: event.name, appOrigin }).html;
      const storedText = text || subject;
      const record = await recordNewsletterSend(
        db,
        {
          subject,
          bodyText: storedText,
          bodyHtml: storedHtml,
          recipientsTotal: result.total,
          sentCount: result.sent,
          failedCount: result.failed,
          failedRecipients: result.failures.map((f) => ({ to: f.to, error: f.error })),
          provider: result.provider,
          sentBy: actor,
        },
        nowMs,
      );
      await logAudit(
        db,
        actor,
        result.failed ? "newsletter_sent_with_errors" : "newsletter_sent",
        `${campaignId}:${offset}/${allRecipients.length}:${result.sent}/${result.total}`,
        nowMs,
      );
      const nextOffset = offset + recipients.length;
      const remaining = Math.max(0, allRecipients.length - nextOffset);
      return jsonResponse(200, {
        ok: result.sent > 0 && result.failed === 0,
        partial: result.sent > 0 && result.failed > 0,
        campaignId,
        newsletterId: record.id,
        provider: result.provider,
        total: allRecipients.length,
        batchTotal: result.total,
        sent: result.sent,
        failed: result.failed,
        failures: result.failures,
        audience,
        offset,
        nextOffset,
        remaining,
        done: remaining === 0,
      });
    }

    if (method === "GET" && pathname === "/admin/api/invitations") {
      return jsonResponse(200, { invitations: await listInvitations(db) });
    }

    if (method === "POST" && pathname === "/admin/api/invitations") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) {
        return jsonResponse(400, { error: "Bitte eine gültige E-Mail-Adresse eingeben." });
      }
      const expiresAt = parseDateOrNull(parsed.body.expiresAt);
      if (expiresAt === undefined) {
        return jsonResponse(400, { error: "Ungültiges Ablaufdatum." });
      }
      if (await findInvitationByEmail(db, email)) {
        return jsonResponse(409, { error: "Für diese E-Mail-Adresse existiert bereits eine Einladung." });
      }
      const rawCode = randomCode(12);
      const codeHash = await hashInviteCode(rawCode, codePepper);
      const formatted = formatCode(rawCode);
      const invitation = await createInvitation(
        db,
        {
          email,
          name: parsed.body.name,
          codeHash,
          codeHint: `••••-••••-${rawCode.slice(-4)}`,
          expiresAt,
          actorEmail: actor,
        },
        nowMs,
      );
      let emailSent = false;
      if (parsed.body.sendEmail && getMailProvider(env) !== "none") {
        const event = await getEvent(db);
        const sent = await sendLoginCodeEmail(env, { to: email, code: formatted, event, appOrigin: url.origin });
        emailSent = sent.ok;
      }
      await logAudit(db, actor, "invitation_created", invitation.id, nowMs);
      return jsonResponse(201, { invitation, code: formatted, emailSent });
    }

    const invitationMatch = pathname.match(/^\/admin\/api\/invitations\/([0-9a-f-]+)(?:\/(rotate-code|revoke|restore))?$/i);
    if (invitationMatch) {
      const id = invitationMatch[1];
      const action = invitationMatch[2] || "";
      const invitation = await findInvitationById(db, id);
      if (!invitation) return jsonResponse(404, { error: "Einladung nicht gefunden." });

      if (method === "PATCH" && !action) {
        const parsed = await readJson(request);
        if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
        const expiresAt = parseDateOrNull(parsed.body.expiresAt ?? invitation.expires_at);
        if (expiresAt === undefined) return jsonResponse(400, { error: "Ungültiges Ablaufdatum." });
        await updateInvitationMeta(db, id, { name: parsed.body.name ?? invitation.name, expiresAt }, nowMs);
        await logAudit(db, actor, "invitation_updated", id, nowMs);
        return jsonResponse(200, { ok: true });
      }
      if (method === "POST" && action === "rotate-code") {
        const rawCode = randomCode(12);
        const codeHash = await hashInviteCode(rawCode, codePepper);
        await rotateInvitationCode(db, id, codeHash, `••••-••••-${rawCode.slice(-4)}`, nowMs);
        await logAudit(db, actor, "invitation_code_rotated", id, nowMs);
        return jsonResponse(200, { code: formatCode(rawCode) });
      }
      if (method === "POST" && action === "revoke") {
        await revokeInvitation(db, id, nowMs);
        await logAudit(db, actor, "invitation_revoked", id, nowMs);
        return jsonResponse(200, { ok: true });
      }
      if (method === "POST" && action === "restore") {
        await restoreInvitation(db, id, nowMs);
        await logAudit(db, actor, "invitation_restored", id, nowMs);
        return jsonResponse(200, { ok: true });
      }
      if (method === "DELETE" && !action) {
        await deleteInvitation(db, id);
        await logAudit(db, actor, "invitation_deleted", id, nowMs);
        return jsonResponse(200, { ok: true });
      }
    }

    const registrationMatch = pathname.match(/^\/admin\/api\/registrations\/([0-9a-f-]+)$/i);
    if (registrationMatch && method === "PUT") {
      const id = registrationMatch[1];
      if (!(await findInvitationById(db, id))) {
        return jsonResponse(404, { error: "Einladung nicht gefunden." });
      }
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const registration = await saveRegistration(
        db,
        id,
        {
          display_name: parsed.body.displayName,
          attendance: parsed.body.attendance,
          camping: parsed.body.camping,
          food_preference: parsed.body.foodPreference,
          food_notes: parsed.body.foodNotes,
          arrival: parsed.body.arrival,
          departure: parsed.body.departure,
          guests_count: parsed.body.guestsCount,
          notes: parsed.body.notes,
          privacyAccepted: false,
        },
        nowMs,
      );
      await logAudit(db, actor, "registration_admin_updated", id, nowMs);
      return jsonResponse(200, { ok: true, registration });
    }

    if (method === "PUT" && pathname === "/admin/api/event") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const requestedCapacity = Number(parsed.body.capacity);
      if (!Number.isInteger(requestedCapacity) || requestedCapacity < 1) {
        return jsonResponse(400, { error: "Kapazität muss eine positive ganze Zahl sein." });
      }
      const currentStats = await getStats(db);
      if (requestedCapacity < currentStats.accepted) {
        return jsonResponse(400, { error: `Kapazität darf nicht unter ${currentStats.accepted} Zusagen liegen.` });
      }
      if (parsed.body.contactEmail && !isValidEmail(parsed.body.contactEmail)) {
        return jsonResponse(400, { error: "Kontakt-E-Mail ist ungültig." });
      }
      const event = await saveEvent(db, parsed.body, nowMs);
      await logAudit(db, actor, "event_updated", "event", nowMs);
      return jsonResponse(200, { ok: true, event });
    }

    if (method === "GET" && pathname === "/admin/api/admins") {
      return jsonResponse(200, { admins: await listAdmins(db), isOwner });
    }

    if (method === "POST" && pathname === "/admin/api/admins") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Admins einrichten." });
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) {
        return jsonResponse(400, { error: "Bitte eine gültige E-Mail-Adresse eingeben." });
      }
      const result = await addAdmin(db, email, actor, nowMs);
      await logAudit(db, actor, "admin_added", email, nowMs);
      return jsonResponse(201, { ok: true, id: result.id, email });
    }

    // Angemeldeten Gast direkt zum Admin machen (nur Owner)
    if (method === "POST" && pathname === "/admin/api/admins/from-registration") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Admins einrichten." });
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      let email = normalizeEmail(parsed.body.email);
      const invitationId = String(parsed.body.invitationId || "").trim();
      if (!email && invitationId) {
        const invitation = await findInvitationById(db, invitationId);
        if (!invitation) return jsonResponse(404, { error: "Einladung nicht gefunden." });
        if (invitation.revoked_at) return jsonResponse(400, { error: "Die Einladung ist widerrufen." });
        email = normalizeEmail(invitation.email);
      }
      if (!isValidEmail(email)) {
        return jsonResponse(400, { error: "Bitte eine gültige E-Mail-Adresse oder invitationId angeben." });
      }
      const invitation = await findInvitationByEmail(db, email);
      if (!invitation || invitation.revoked_at) {
        return jsonResponse(404, { error: "Keine aktive Anmeldung für diese E-Mail-Adresse gefunden." });
      }
      const result = await addAdmin(db, email, actor, nowMs);
      await logAudit(db, actor, "admin_added_from_registration", email, nowMs);
      return jsonResponse(201, {
        ok: true,
        id: result.id,
        email,
        invitationId: invitation.id,
        reactivated: Boolean(result.reactivated),
      });
    }

    // Einmal-Login-Link für einen Admin erzeugen (nur Owner, 15 Minuten gültig)
    if (method === "POST" && pathname === "/admin/api/admins/invite-link") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Admin-Einladungen erzeugen." });
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) return jsonResponse(400, { error: "Bitte eine gültige E-Mail-Adresse angeben." });
      const admin = await findAdminByEmail(db, email);
      if (!admin || !admin.active) {
        return jsonResponse(404, { error: "Diese E-Mail-Adresse hat keine aktive Adminrolle." });
      }
      const rawToken = randomToken(32);
      const expiresAt = new Date(nowMs + 15 * 60 * 1000).toISOString();
      await createAdminInviteToken(
        db,
        {
          tokenHash: await hashSessionToken(rawToken, sessionSecret),
          email,
          expiresAt,
          createdBy: actor,
        },
        nowMs,
      );
      await logAudit(db, actor, "admin_invite_link_created", email, nowMs);
      return jsonResponse(201, { ok: true, email, token: rawToken, expiresAt, path: `/admin?invite=${rawToken}` });
    }

    const adminMatch = pathname.match(/^\/admin\/api\/admins\/([0-9a-f-]+)$/i);
    if (adminMatch && method === "DELETE") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Adminrechte entziehen." });
      const result = await deactivateAdmin(db, adminMatch[1], actor, nowMs);
      if (!result.ok) return jsonResponse(400, { error: result.error });
      await deleteAdminSessionsForAdmin(db, adminMatch[1]);
      await logAudit(db, actor, "admin_removed", adminMatch[1], nowMs);
      return jsonResponse(200, { ok: true });
    }

    if (method === "GET" && pathname === "/admin/api/audit") {
      return jsonResponse(200, { audit: await listAudit(db, 100) });
    }

    if (method === "GET" && pathname === "/admin/api/export.csv") {
      const type = url.searchParams.get("type") || "registrations";
      const rows = (await listInvitations(db)).map((item) => ({
        person: item.display_name || item.name || "",
        email: item.email,
        teilnahme: item.attendance || "noch_offen",
        personen: item.guests_count || 1,
        schlafen: item.camping || "noch_offen",
        essen: item.food_preference || "noch_offen",
        allergien_wuensche: item.food_notes || "",
        anreise: item.arrival || "",
        abreise: item.departure || "",
        notizen: item.notes || "",
        datenschutz_akzeptiert: item.privacy_accepted_at || "",
        letzter_login: item.last_login_at || "",
        status: item.revoked_at ? "widerrufen" : "aktiv",
      }));
      const csv = toCsv(rows);
      const safeName = type === "invitations" ? "seeten-einladungen.csv" : "seeten-anmeldungen.csv";
      return new Response(csv, {
        status: 200,
        headers: securityHeaders({
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeName}"`,
          "Cache-Control": "no-store",
        }),
      });
    }

    return jsonResponse(404, { error: "Admin-Endpunkt nicht gefunden." });
  }

  if (pathname.startsWith("/api/")) {
    return jsonResponse(404, { error: "Nicht gefunden." });
  }

  return null;
}
