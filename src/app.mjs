import { CfAccessVerifier } from "./cf-access-web.mjs";
import {
  addAdmin,
  consumeLoginCode,
  createInvitation,
  createLoginCode,
  createSession,
  deactivateAdmin,
  deleteInvitation,
  deleteSession,
  ensureOwner,
  findActiveLoginCodes,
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
  rateLimitHit,
  restoreInvitation,
  revokeInvitation,
  rotateInvitationCode,
  saveEvent,
  saveRegistration,
  touchInvitationLogin,
  touchSession,
  updateInvitationMeta,
} from "./d1-store.mjs";
import { getMailProvider, sendLoginCodeEmail } from "./mailer.mjs";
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
  serializeCookie,
  toCsv,
  verifyInviteCode,
} from "./web-security.mjs";

const MAX_BODY_BYTES = 32 * 1024;
const SESSION_DAYS = 7;
const OTP_MINUTES = 15;
const DUMMY_PACKED_CODE = `pbkdf2:${"00".repeat(16)}:${"00".repeat(32)}`;

export const CSP = [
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
  const allowedOrigins = parseAllowedOrigins(env, request.url);
  const secureCookies =
    env.COOKIE_SECURE !== undefined
      ? String(env.COOKIE_SECURE) === "true"
      : url.protocol === "https:";
  const trustProxy = env.TRUST_PROXY !== undefined ? String(env.TRUST_PROXY) === "true" : true;
  const cookieName = secureCookies ? "__Host-seeten_session" : "seeten_session";
  const adminEmail = normalizeEmail(env.ADMIN_EMAIL || "");
  const verifier =
    options.cfVerifier ??
    new CfAccessVerifier({
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
      audience: env.CF_ACCESS_AUD || "",
      now,
    });

  if (adminEmail) await ensureOwner(db, adminEmail, nowMs);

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
    return { ok: true, admin: { id: admin.id, email: admin.email, role: admin.role }, verified };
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
      return jsonResponse(200, { email: actor, role: auth.admin.role, isOwner });
    }

    if (method === "GET" && pathname === "/admin/api/overview") {
      const [stats, event, admins, audit] = await Promise.all([
        getStats(db),
        getEvent(db),
        listAdmins(db),
        listAudit(db, 20),
      ]);
      return jsonResponse(200, {
        stats,
        event,
        admins,
        audit,
        mailProvider: getMailProvider(env),
        isOwner,
        email: actor,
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

    const adminMatch = pathname.match(/^\/admin\/api\/admins\/([0-9a-f-]+)$/i);
    if (adminMatch && method === "DELETE") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Adminrechte entziehen." });
      const result = await deactivateAdmin(db, adminMatch[1], actor, nowMs);
      if (!result.ok) return jsonResponse(400, { error: result.error });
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
