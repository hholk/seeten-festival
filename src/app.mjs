import { CfAccessVerifier } from "./cf-access-web.mjs";
import {
  MAX_BODY_BYTES,
  CSP,
  securityHeaders,
  jsonResponse,
  etagMatches,
  requestOriginAllowed,
  clientIp,
  readJson,
} from "./http.mjs";
import { respondWithPublicData } from "./public-cache.mjs";
export { MAX_BODY_BYTES, CSP, securityHeaders } from "./http.mjs";
import { sanitizeRichText } from "./html-sanitizer.mjs";
import { validatePhotoAlbumUrl } from "./photo-album.mjs";
import {
  addAdmin,
  consumeLoginCode,
  createInvitation,
  createLoginCode,
  createSession,
  createTodoList,
  createTodo,
  deactivateAdmin,
  deleteInvitation,
  deleteSession,
  deleteTodoList,
  deleteTodo,
  ensureOwner,
  findActiveLoginCodes,
  findAdminByEmail,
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
  listNewsletterCampaigns,
  listSubscribers,
  createNewsletterCampaign,
  findNewsletterCampaign,
  getNewsletterCampaignState,
  claimNewsletterRecipients,
  getNewsletterSendAuthorization,
  markNewsletterRecipients,
  createNewsletterRequest,
  completeNewsletterRequest,
  runMaintenance,
  setNewsletter,
  listPlanRegistrations,
  listTodoLists,
  listTodos,
  logAudit,
  nowIso,
  rateLimitHit,
  RateLimitUnavailableError,
  recordNewsletterSend,
  restoreInvitation,
  revokeInvitation,
  rotateInvitationCode,
  saveContentBlocks,
  saveEvent,
  saveEventCas,
  saveRegistration,
  setSetting,
  touchInvitationLogin,
  touchSession,
  updateTodoList,
  updateTodo,
  updateInvitationMeta,
  TODO_LABELS,
  TODO_PRIORITIES,
} from "./d1-store.mjs";
import { aggregateArrivalPlan, normalizeDays, normalizeMealTimes, normalizePlanInput } from "../public/anmeldung/arrival-plan.js";
import { getMcpAdminStatus, revokeMcpAdminGrant } from "./mcp.mjs";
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
  hmacHex,
  isStrongEnoughSecret,
  isValidEmail,
  normalizeEmail,
  parseCookies,
  randomCode,
  randomNumericCode,
  randomToken,
  safeEqual,
  sanitizeText,
  serializeCookie,
  toCsv,
  verifyInviteCode,
} from "./web-security.mjs";

const SESSION_DAYS = 7;
const OTP_MINUTES = 15;
const DUMMY_PACKED_CODE = `pbkdf2:${"00".repeat(16)}:${"00".repeat(32)}`;

export const CONTENT_DEFAULTS = {
  landing_hero: "Ein Wochenende in und vor der Halle. Zelt aufbauen, Musik an, bleiben.",
  landing_camp: "Auf der Wiese ist Platz für Zelte, Camper und Wohnwagen, in der Halle gibt es Schlafplätze. Wer zu Hause schläft, kommt einfach so vorbei.",
  landing_disclaimer: "Eine private Feier unter Freunden. Kein Eintritt, kein Ticketverkauf.",
  guests_welcome: "Schön, dass du da bist.",
  guests_info: "Kommst du, wie viele seid ihr, wo schlaft ihr und was esst ihr? Du kannst alles später noch ändern.",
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

function publicContent(rows = [], event = null) {
  const byKey = Object.fromEntries(rows.map((row) => [row.content_key, row.value_html || ""]));
  const fallbacks = {
    ...CONTENT_DEFAULTS,
    ...(event?.claim ? { landing_hero: event.claim } : {}),
    ...(event?.publicNote ? { landing_disclaimer: event.publicNote } : {}),
  };
  const result = {};
  for (const key of CONTENT_KEYS) {
    const custom = byKey[key];
    result[key] = typeof custom === "string" && custom.trim() ? custom : sanitizeRichText(fallbacks[key]);
  }
  return result;
}

function sanitizePhotoAlbumTitle(raw) {
  const stripped = String(raw || "")
    .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return stripped || "Google-Fotos-Album";
}

function publicPhotoAlbum(setting) {
  if (!setting || typeof setting !== "object") return null;
  const validated = validatePhotoAlbumUrl(setting.url);
  if (!validated.ok || !validated.url) return null;
  return {
    url: validated.url,
    title: sanitizePhotoAlbumTitle(setting.title),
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
    return { ok: true, value: { url: validated.url, title: sanitizePhotoAlbumTitle(raw.title) } };
  }
  return { ok: false, error: "Fotoalbum-Einstellung ist ungültig." };
}

let lastMaintenanceMs = 0;

function formatCode(raw) {
  return raw.match(/.{1,4}/g).join("-");
}

function publicEvent(event) {
  const { privateInfo, contactEmail, days, mealTimes, ...safe } = event;
  return { ...safe, hasContact: Boolean(contactEmail) };
}

function privateEvent(event) {
  return {
    name: event.name,
    dates: event.dates,
    days: event.days,
    mealTimes: event.mealTimes,
    location: event.location,
    locationDetail: event.locationDetail,
    privateInfo: event.privateInfo,
    contactEmail: event.contactEmail,
    registrationOpen: event.registrationOpen,
    publicNote: event.publicNote,
  };
}

function normalizeOrigin(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

function parseAllowedOrigins(env, requestUrl) {
  const configured = parseConfiguredOrigins(env.APP_ORIGIN);
  if (configured.length) return new Set(configured);
  return new Set([new URL(requestUrl).origin]);
}

function parseConfiguredOrigins(value) {
  return String(value || "")
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
}

function parseDateOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const textValue = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(textValue)) return undefined;
  const parsed = new Date(`${textValue}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== textValue) return undefined;
  return `${textValue}T23:59:59.999Z`;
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
  // Opportunistischer, streng begrenzter TTL-Cleanup (max. 1×/60s pro Isolate,
  // Budget pro Tabelle) nur auf Auth-Endpunkten; Fehler beeinflussen Auth nie.
  if (
    method === "POST" &&
    (pathname === "/api/auth/login" || pathname === "/api/auth/request-code") &&
    nowMs - lastMaintenanceMs >= 60 * 1000
  ) {
    lastMaintenanceMs = nowMs;
    await runMaintenance(db, nowMs).catch(() => {});
  }
  const configuredOrigins = parseConfiguredOrigins(env.APP_ORIGIN);
  const appOrigin = configuredOrigins[0] || url.origin;
  const allowedOrigins = parseAllowedOrigins(env, request.url);
  const secureCookies =
    env.COOKIE_SECURE !== undefined
      ? String(env.COOKIE_SECURE) === "true"
      : url.protocol === "https:";
  const trustProxy = env.TRUST_PROXY !== undefined ? String(env.TRUST_PROXY) === "true" : true;
  const cookieName = secureCookies ? "__Host-seeten_session" : "seeten_session";
  // Path-scoped to /admin, so no __Host- prefix (which requires Path=/).
  const adminEmail = normalizeEmail(env.ADMIN_EMAIL || "");
  const verifier =
    options.cfVerifier ??
    new CfAccessVerifier({
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN || "",
      audience: env.CF_ACCESS_AUD || "",
      now,
    });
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
    // Admin-Login ausschließlich über Cloudflare Access (Header oder CF_Authorization-Cookie).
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
    const mailReady = getMailProvider(env) !== "none";
    return respondWithPublicData(db, request, sessionSecret, {
      variant: "event",
      mailReady,
      loadFn: async () => ({ event: publicEvent(await getEvent(db)), mailReady }),
    });
  }

  if (method === "GET" && pathname === "/api/content") {
    return respondWithPublicData(db, request, sessionSecret, {
      variant: "content",
      loadFn: async () => {
        const [rows, albumSetting, event] = await Promise.all([
          getContentBlocks(db),
          getSetting(db, PHOTO_ALBUM_SETTING_KEY, null),
          getEvent(db),
        ]);
        return { content: publicContent(rows, event), photoAlbum: publicPhotoAlbum(albumSetting) };
      },
    });
  }

  // Gebündelte öffentliche Landing-Daten: eine Anfrage statt /api/event + /api/content,
  // ETag/304 vermeidet erneute Übertragung unveränderter Daten. Keine privaten Felder.
  if (method === "GET" && pathname === "/api/public") {
    const mailReady = getMailProvider(env) !== "none";
    return respondWithPublicData(db, request, sessionSecret, {
      variant: "public",
      mailReady,
      loadFn: async () => {
        const [rows, albumSetting, event] = await Promise.all([
          getContentBlocks(db),
          getSetting(db, PHOTO_ALBUM_SETTING_KEY, null),
          getEvent(db),
        ]);
        return {
          event: publicEvent(event),
          mailReady,
          content: publicContent(rows, event),
          photoAlbum: publicPhotoAlbum(albumSetting),
        };
      },
    });
  }

  const unsubscribeToken = (id) => hashSessionToken(`newsletter:${id}`, sessionSecret);

  // Link from a newsletter mail. POST only, so mail scanners cannot unsubscribe anyone.
  if (method === "POST" && pathname === "/api/newsletter/unsubscribe") {
    if (!requestOriginAllowed(request, allowedOrigins)) {
      return jsonResponse(403, { error: "Ungültige Herkunft." });
    }
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
    const id = String(parsed.body.id || "");
    if (!safeEqual(String(parsed.body.token || ""), await unsubscribeToken(id)) || !(await findInvitationById(db, id))) {
      return jsonResponse(400, { error: "Dieser Abmeldelink ist ungültig." });
    }
    await setNewsletter(db, id, "off_self", nowMs);
    await logAudit(db, "newsletter-link", "newsletter_unsubscribed", id, nowMs);
    return jsonResponse(200, { ok: true });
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
    let ipLimit;
    let emailLimit;
    try {
      ipLimit = await rateLimitHit(db, `otp-ip:${ip}`, 12, 15 * 60 * 1000, nowMs);
      emailLimit = await rateLimitHit(db, `otp-email:${email}`, 5, 15 * 60 * 1000, nowMs);
    } catch (error) {
      if (!(error instanceof RateLimitUnavailableError)) throw error;
      return jsonResponse(503, { error: "Der Anmeldedienst ist gerade nicht verfügbar. Bitte versuche es in Kürze erneut." });
    }
    if (!ipLimit.allowed || !emailLimit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.max(ipLimit.retryAfter, emailLimit.retryAfter));
      return jsonResponse(
        429,
        { error: "Zu viele Code-Anfragen. Bitte warte ein paar Minuten.", retryAfterSeconds },
        { "Retry-After": String(retryAfterSeconds) },
      );
    }
    const rateLimitInfo = {
      remaining: Math.min(ipLimit.remaining, emailLimit.remaining),
      limit: Math.min(12, 5),
      retryAfterSeconds: Math.max(ipLimit.retryAfter, emailLimit.retryAfter),
    };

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
        message: "Falls deine E-Mail-Adresse freigeschaltet ist, haben wir dir einen 6-stelligen Anmeldecode geschickt. Schau auch im Spam-Ordner nach.",
        rateLimit: rateLimitInfo,
      });
    }
    if (event.invitationOnly && !invitation) {
      return jsonResponse(200, {
        ok: true,
        message: "Falls deine E-Mail-Adresse freigeschaltet ist, haben wir dir einen 6-stelligen Anmeldecode geschickt. Schau auch im Spam-Ordner nach.",
        rateLimit: rateLimitInfo,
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
      appOrigin,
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
      message: "Wir haben dir einen 6-stelligen Anmeldecode an deine E-Mail-Adresse geschickt. Er ist 15 Minuten gültig. Schau auch im Spam-Ordner nach.",
      rateLimit: rateLimitInfo,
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
    let perIdentity;
    let perEmail;
    try {
      perIdentity = await rateLimitHit(db, `login:${ip}:${email}`, 10, 15 * 60 * 1000, nowMs);
      // Verteiltes Ausprobieren über viele IPs darf pro E-Mail nicht unbegrenzt sein.
      perEmail = await rateLimitHit(db, `login-email:${email}`, 20, 15 * 60 * 1000, nowMs);
    } catch (error) {
      if (!(error instanceof RateLimitUnavailableError)) throw error;
      return jsonResponse(503, { error: "Der Anmeldedienst ist gerade nicht verfügbar. Bitte versuche es in Kürze erneut." });
    }
    if (!perIdentity.allowed || !perEmail.allowed) {
      return jsonResponse(
        429,
        { error: "Zu viele Versuche. Bitte in einigen Minuten erneut versuchen." },
        { "Retry-After": String(Math.max(perIdentity.retryAfter, perEmail.retryAfter)) },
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
        (!invitation || !invitation.expires_at || new Date(invitation.expires_at).getTime() > nowMs) &&
        (!event.invitationOnly || Boolean(invitation)),
    );

    if (!otpValid && !(usableInvitation && matchedInviteCode)) {
      return jsonResponse(401, { error: "E-Mail-Adresse oder Code ist nicht korrekt oder abgelaufen." });
    }

    if (matchedOtpId) {
      const consumed = await consumeLoginCode(db, matchedOtpId, nowMs);
      if (!consumed) {
        return jsonResponse(401, { error: "E-Mail-Adresse oder Code ist nicht korrekt oder abgelaufen." });
      }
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
      newsletter: (await findInvitationById(db, auth.session.invitation_id))?.newsletter === "on",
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
    if (parsed.body.privacyAccepted !== true && !existing?.privacy_accepted_at) {
      return jsonResponse(400, { error: "Bitte bestätige die Datenschutzhinweise." });
    }
    // Redaktionelle Gästehinweise dürfen die Eingabegrenzen nicht umgehen.
    if (typeof parsed.body.displayName === "string" && parsed.body.displayName.length > 80) {
      return jsonResponse(400, { error: "Name ist zu lang." });
    }
    let planFields = {};
    const hasPlanInput = ["arrivalDay", "arrivalSlot", "departureDay", "departureSlot"].some(
      (key) => key in parsed.body,
    );
    if (hasPlanInput) {
      const plan = normalizePlanInput(
        {
          arrivalDay: parsed.body.arrivalDay,
          arrivalSlot: parsed.body.arrivalSlot,
          departureDay: parsed.body.departureDay,
          departureSlot: parsed.body.departureSlot,
        },
        event.days,
      );
      if (!plan.ok) return jsonResponse(400, { error: plan.error });
      planFields = plan.plan;
    }
    const saved = await saveRegistration(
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
        ...planFields,
        guests_count: parsed.body.guestsCount,
        adults: parsed.body.adults,
        children: parsed.body.children,
        notes: parsed.body.notes,
        privacyAccepted: parsed.body.privacyAccepted === true,
        ...(parsed.body.expectedRevision !== undefined ? { expectedRevision: parsed.body.expectedRevision } : {}),
      },
      nowMs,
    );
    if (!saved.ok) {
      if (saved.conflict) {
        return jsonResponse(409, { error: saved.error, conflict: true, registration: saved.registration });
      }
      return jsonResponse(400, { error: saved.error });
    }
    if (typeof parsed.body.newsletter === "boolean") {
      await setNewsletter(db, auth.session.invitation_id, parsed.body.newsletter ? "on" : "off_self", nowMs);
    }
    await logAudit(db, auth.session.email, "registration_updated", auth.session.invitation_id, nowMs);
    return jsonResponse(200, { ok: true, registration: saved.registration });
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
        mailProvider: getMailProvider(env),
      });
    }

    if (method === "GET" && pathname === "/admin/api/mcp/status") {
      const mcp = await getMcpAdminStatus({ env, requestUrl: request.url, actor });
      return jsonResponse(200, { mcp });
    }

    if (method === "POST" && pathname === "/admin/api/mcp/revoke") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const result = await revokeMcpAdminGrant({ env, requestUrl: request.url, actor, grantId: parsed.body.grantId });
      if (!result.ok) return jsonResponse(result.status, { error: result.error });
      await logAudit(db, actor, "mcp_grant_revoked", String(parsed.body.grantId || "").slice(0, 200), nowMs);
      return jsonResponse(200, { ok: true });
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
        if (raw !== null && raw !== undefined && String(raw).length > 16000) {
          return jsonResponse(413, { error: `Inhalt „${key}“ ist zu lang.` });
        }
        const sanitized = sanitizeRichText(raw, { maxLength: 8000 });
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
      const hasPhotoAlbumUrl = "photoAlbumUrl" in parsed.body;
      const hasUrl = "url" in parsed.body;
      if (!hasPhotoAlbumUrl && !hasUrl) {
        return jsonResponse(400, { error: "Fotoalbum-Feld photoAlbumUrl fehlt." });
      }
      const rawUrl = hasPhotoAlbumUrl ? parsed.body.photoAlbumUrl : parsed.body.url;
      const raw =
        rawUrl && typeof parsed.body.title === "string"
          ? { url: rawUrl, title: parsed.body.title }
          : rawUrl;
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

    // Todos (Trello-ähnliches Board)
    if (method === "GET" && pathname === "/admin/api/todos") {
      const [allLists, allTodos] = await Promise.all([listTodoLists(db), listTodos(db)]);
      const lists = allLists.filter((list) => !list.archived_at);
      const activeIds = new Set(lists.map((list) => list.id));
      const archivedLists = allLists
        .filter((list) => list.archived_at)
        .map((list) => ({ ...list, cardCount: allTodos.filter((todo) => todo.status === list.id).length }));
      return jsonResponse(200, {
        lists,
        archivedLists,
        todos: allTodos.filter((todo) => activeIds.has(todo.status)),
        labels: TODO_LABELS,
        priorities: TODO_PRIORITIES,
      });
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
      if (!result.ok) {
        if (result.conflict) {
          return jsonResponse(409, { error: result.error, conflict: true, todo: result.todo || null });
        }
        return jsonResponse(result.notFound ? 404 : 400, { error: result.error });
      }
      await logAudit(db, actor, "todo_updated", result.todo.id, nowMs);
      return jsonResponse(200, { ok: true, todo: result.todo });
    }
    if (todoMatch && method === "DELETE") {
      const result = await deleteTodo(db, todoMatch[1]);
      if (!result.deleted) return jsonResponse(404, { error: "Todo nicht gefunden." });
      await logAudit(db, actor, "todo_deleted", todoMatch[1], nowMs);
      return jsonResponse(200, { ok: true });
    }

    // Todo-Listen
    if (method === "POST" && pathname === "/admin/api/todo-lists") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const body = parsed.body.list && typeof parsed.body.list === "object" ? parsed.body.list : parsed.body;
      const result = await createTodoList(db, body, nowMs);
      if (!result.ok) return jsonResponse(400, { error: result.error });
      await logAudit(db, actor, "todo_list_created", result.list.id, nowMs);
      return jsonResponse(201, { ok: true, list: result.list });
    }

    const todoListMatch = pathname.match(/^\/admin\/api\/todo-lists\/([0-9a-z-]+)$/i);
    if (todoListMatch && method === "PATCH") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const body = parsed.body.list && typeof parsed.body.list === "object" ? parsed.body.list : parsed.body;
      const result = await updateTodoList(db, todoListMatch[1], body, nowMs);
      if (!result.ok) {
        if (result.conflict) {
          return jsonResponse(409, { error: result.error, conflict: true, list: result.list || null });
        }
        return jsonResponse(result.notFound ? 404 : 400, { error: result.error });
      }
      const auditAction =
        body.archived === true || body.archived === 1 || body.archived === "1"
          ? "todo_list_archived"
          : body.archived === false || body.archived === 0 || body.archived === "0"
            ? "todo_list_restored"
            : "todo_list_updated";
      await logAudit(db, actor, auditAction, result.list.id, nowMs);
      return jsonResponse(200, { ok: true, list: result.list });
    }
    if (todoListMatch && method === "DELETE") {
      const result = await deleteTodoList(db, todoListMatch[1], nowMs);
      if (!result.ok) return jsonResponse(result.notFound ? 404 : 400, { error: result.error });
      await logAudit(db, actor, "todo_list_deleted", todoListMatch[1], nowMs);
      return jsonResponse(200, { ok: true, movedCards: result.movedCards, targetListId: result.targetListId });
    }

    // Newsletter: Vorschau, Empfängerzahl, Versand + Historie
    if (method === "GET" && pathname === "/admin/api/newsletter") {
      const audience = url.searchParams.get("audience") || "all";
      const [recipients, log, campaigns] = await Promise.all([
        listNewsletterRecipients(db, { audience }),
        listNewsletterLog(db, 20),
        listNewsletterCampaigns(db, actor, 10),
      ]);
      return jsonResponse(200, {
        recipientsCount: recipients.length,
        recipients: recipients.map((r) => ({ email: r.email, name: r.name })),
        log,
        campaigns,
        mailProvider: getMailProvider(env),
      });
    }

    const newsletterCampaignMatch = pathname.match(/^\/admin\/api\/newsletter\/campaigns\/([a-zA-Z0-9_-]+)$/);
    if (newsletterCampaignMatch && method === "GET") {
      const campaign = await findNewsletterCampaign(db, newsletterCampaignMatch[1]);
      if (!campaign) return jsonResponse(404, { error: "Kampagne nicht gefunden." });
      if (campaign.actor !== actor) return jsonResponse(403, { error: "Diese Newsletter-Kampagne gehört nicht zu deinem Versand." });
      return jsonResponse(200, { campaign: await getNewsletterCampaignState(db, campaign.id) });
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
      const isContinuation = pathname === "/admin/api/newsletter/continue";
      const provider = getMailProvider(env);
      if (provider === "none") {
        return jsonResponse(503, { error: "Kein E-Mail-Anbieter konfiguriert." });
      }
      const rawCampaignId = String(parsed.body.campaignId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
      if (isContinuation && !rawCampaignId) {
        return jsonResponse(400, { error: "campaignId erforderlich." });
      }
      const campaignId = rawCampaignId || crypto.randomUUID();
      const requestedOffset = Number.parseInt(parsed.body.offset, 10);
      const safeOffset = Number.isInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
      const rawKey =
        parsed.body.idempotencyKey ||
        request.headers.get("idempotency-key") ||
        (isContinuation ? `continue:${campaignId}:${safeOffset}` : `start:${campaignId}`);
      const idempotencyKey = String(rawKey).replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, 128);
      if (!idempotencyKey) return jsonResponse(400, { error: "Ungültiger Idempotency-Key." });

      let campaign;
      let subject;
      let text;
      let html;
      let audience;
      if (isContinuation) {
        campaign = await findNewsletterCampaign(db, campaignId);
        if (!campaign) return jsonResponse(404, { error: "Kampagne nicht gefunden." });
        if (campaign.actor !== actor) {
          return jsonResponse(403, { error: "Diese Newsletter-Kampagne gehört nicht zu deinem Versand." });
        }
        // Inhalt, Zielgruppe und Absender sind serverseitig unveränderlich.
        if (parsed.body.subject !== undefined && sanitizeText(parsed.body.subject || "", 200) !== campaign.subject) {
          return jsonResponse(409, { error: "Der Kampagneninhalt ist unveränderlich. Bitte neu starten." });
        }
        if (parsed.body.audience !== undefined && parsed.body.audience !== campaign.audience) {
          return jsonResponse(409, { error: "Die Zielgruppe der Kampagne ist unveränderlich." });
        }
        if (parsed.body.text !== undefined && String(parsed.body.text || "").slice(0, 20000) !== campaign.body_text) {
          return jsonResponse(409, { error: "Der Kampagneninhalt ist unveränderlich. Bitte neu starten." });
        }
        if (parsed.body.html !== undefined && String(parsed.body.html || "").slice(0, 24000) !== campaign.body_html) {
          return jsonResponse(409, { error: "Der Kampagneninhalt ist unveränderlich. Bitte neu starten." });
        }
        subject = campaign.subject;
        text = campaign.body_text;
        html = campaign.body_html;
        audience = campaign.audience;
      } else {
        subject = sanitizeText(parsed.body.subject || "", 200);
        text = String(parsed.body.text || "").slice(0, 20000);
        html = String(parsed.body.html || "").slice(0, 24000);
        audience = ["all", "registered", "accepted"].includes(parsed.body.audience) ? parsed.body.audience : "all";
        if (!subject || (!text.trim() && !html.trim())) {
          return jsonResponse(400, { error: "Betreff und Text sind erforderlich." });
        }
      }

      // Idempotency-Key ist an Actor, Art, Kampagne und kanonischen Inhalt gebunden.
      const requestHash = await hmacHex(
        JSON.stringify({
          actor,
          kind: isContinuation ? "continue" : "start",
          campaignId,
          subject,
          text,
          html,
          audience,
        }),
        sessionSecret,
      );
      const requestRow = await createNewsletterRequest(
        db,
        idempotencyKey,
        campaignId,
        isContinuation ? "continue" : "start",
        actor,
        requestHash,
        nowMs,
      );
      if (!requestRow.created) {
        const existing = requestRow.row;
        const sameRequest =
          existing &&
          existing.campaign_id === campaignId &&
          existing.kind === (isContinuation ? "continue" : "start") &&
          existing.actor === normalizeEmail(actor) &&
          existing.request_hash === requestHash;
        if (!sameRequest) {
          // Niemals gespeicherte Antwortdetails an fremde/abweichende Anfragen leaken.
          return jsonResponse(409, { error: "Idempotency-Key passt nicht zu dieser Anfrage." });
        }
        if (existing.status === "done" && existing.response_json) {
          return jsonResponse(200, { ...JSON.parse(existing.response_json), replayed: true });
        }
        return jsonResponse(409, { error: "Diese Anfrage wird bereits verarbeitet. Bitte kurz warten." });
      }

      const failRequest = async (status, payload, headers) => {
        // Fehlgeschlagene Vorprüfungen dürfen den Key nicht dauerhaft blockieren.
        await db
          .prepare("DELETE FROM newsletter_campaign_requests WHERE idempotency_key = ? AND status = 'in_progress'")
          .bind(idempotencyKey)
          .run();
        return jsonResponse(status, payload, headers);
      };

      if (!isContinuation) {
        const existingCampaign = await findNewsletterCampaign(db, campaignId);
        if (existingCampaign) {
          return failRequest(409, { error: "Diese Kampagne existiert bereits. Bitte fortsetzen oder neuen campaignId verwenden." });
        }
        let limit;
        try {
          limit = await rateLimitHit(db, `newsletter-send:${actor}`, 10, 10 * 60 * 1000, nowMs);
        } catch (error) {
          if (!(error instanceof RateLimitUnavailableError)) throw error;
          return failRequest(503, { error: "Der Versand ist gerade nicht verfügbar. Bitte versuche es in Kürze erneut." });
        }
        if (!limit.allowed) {
          return failRequest(
            429,
            { error: "Newsletter wurde gerade mehrfach versendet. Bitte warte ein paar Minuten." },
            { "Retry-After": String(limit.retryAfter) },
          );
        }
        const allRecipients = await listNewsletterRecipients(db, { audience });
        if (!allRecipients.length) {
          return failRequest(400, { error: "Keine aktiven Empfänger mit E-Mail-Adresse gefunden." });
        }
        const event = await getEvent(db);
        const created = await createNewsletterCampaign(
          db,
          { id: campaignId, actor, subject, text, html, eventName: event.name, audience, recipients: allRecipients },
          nowMs,
        );
        if (!created.ok) {
          return failRequest(409, { error: "Diese Kampagne existiert bereits. Bitte fortsetzen oder neuen campaignId verwenden." });
        }
        campaign = created.campaign;
      }

      const event = await getEvent(db);
      const eventName = campaign.event_name || event.name;
      const maxPerCall = provider === "stalwart" ? 12 : 40;
      const requestedLimit = Number.parseInt(parsed.body.limit, 10);
      const batchLimit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, maxPerCall) : maxPerCall;
      const claimId = crypto.randomUUID();
      const claimedRows = await claimNewsletterRecipients(db, campaignId, batchLimit, claimId, nowMs);

      let batchSent = 0;
      let batchFailed = 0;
      let batchUnknown = 0;
      let batchSkipped = 0;
      const failures = [];
      const persistOutcome = async (update, atMs = now()) => {
        const results = await markNewsletterRecipients(db, campaignId, claimId, [update], atMs);
        return Number(results?.[0]?.meta?.changes || 0) === 1;
      };
      // Jeder Empfänger wird unmittelbar vor dem tatsächlichen Provider-Aufruf
      // frisch autorisiert (Claim, Kampagne/Actor, Opt-in/Revocation, aktuelle
      // Adresse, frische Uhrzeit). Outcomes werden sofort persistiert.
      for (const claimed of claimedRows) {
        let auth;
        try {
          auth = await getNewsletterSendAuthorization(
            db,
            campaignId,
            claimed.invitation_id,
            claimId,
            actor,
            now(),
            claimed.email,
          );
        } catch {
          auth = { status: "transient" };
        }
        if (auth.status === "lost") {
          // Claim inzwischen abgelaufen/entzogen: nicht senden, konservativ unknown.
          batchUnknown += 1;
          await persistOutcome({ invitation_id: claimed.invitation_id, status: "unknown", error: "claim_expired_or_lost" });
          continue;
        }
        if (auth.status === "transient") {
          // DB-Prüfung fehlgeschlagen: klar von echter Abmeldung getrennt, kein Versand.
          batchUnknown += 1;
          await persistOutcome({ invitation_id: claimed.invitation_id, status: "unknown", error: "eligibility_check_failed" });
          continue;
        }
        if (auth.status === "ineligible") {
          const changed = await persistOutcome({ invitation_id: claimed.invitation_id, status: "skipped", error: auth.reason });
          if (changed) batchSkipped += 1;
          else batchUnknown += 1; // Claim inzwischen verloren → tatsächlicher State ist unknown.
          continue;
        }
        // Frische Adresse/Name verwenden, niemals den beim Claim gecachten Stand.
        const recipient = {
          invitation_id: claimed.invitation_id,
          email: auth.email,
          name: auth.name,
          unsubscribeUrl: `${appOrigin}/abmelden#id=${claimed.invitation_id}&token=${await unsubscribeToken(claimed.invitation_id)}`,
        };
        let failure = null;
        try {
          const result = await sendNewsletterEmail(env, {
            subject,
            text,
            html,
            recipients: [recipient],
            eventName,
            appOrigin,
            batchSize: 1,
          });
          if (result.sent === 1 && !(result.failures || []).length) {
            const changed = await persistOutcome({ invitation_id: claimed.invitation_id, status: "sent" }, now());
            if (changed) {
              batchSent += 1;
            } else {
              // Zustellung passiert, aber Claim war bei der Bestätigung nicht mehr aktiv:
              // konservativ unknown, niemals erneut senden.
              batchUnknown += 1;
              failures.push({
                to: recipient.email,
                error: "Zustellung bestätigt, Claim aber nicht mehr aktiv (unknown)",
                status: "unknown",
              });
            }
            continue;
          }
          failure = (result.failures || [])[0] || { error: "Versand nicht bestätigt", definitive: false };
        } catch (error) {
          failure = { error: String(error?.message || "Versand unklar"), definitive: false };
        }
        // Nur typisierte definitive Ablehnungen sind sicher "nicht gesendet";
        // Timeouts/Netz/5xx/fehlende Bestätigung bleiben konservativ "unknown".
        const errorText = String(failure.error || "Versand fehlgeschlagen");
        if (failure.definitive === true) {
          const changed = await persistOutcome(
            { invitation_id: claimed.invitation_id, status: "failed", error: errorText },
            now(),
          );
          if (changed) {
            batchFailed += 1;
            failures.push({ to: recipient.email, error: errorText, status: "failed" });
          } else {
            batchUnknown += 1;
            failures.push({
              to: recipient.email,
              error: `${errorText} (Claim nicht mehr aktiv, unknown)`,
              status: "unknown",
            });
          }
        } else {
          batchUnknown += 1;
          await persistOutcome({ invitation_id: claimed.invitation_id, status: "unknown", error: errorText }, now());
          failures.push({ to: recipient.email, error: errorText, status: "unknown" });
        }
      }

      const state = await getNewsletterCampaignState(db, campaignId);
      const finishMs = now();
      if (state.done && !state.completedAt) {
        await db
          .prepare("UPDATE newsletter_campaigns SET completed_at = ?, updated_at = ? WHERE id = ?")
          .bind(nowIso(finishMs), nowIso(finishMs), campaignId)
          .run();
      }

      const storedHtml = buildNewsletterEmail({ subject, text, html, eventName, appOrigin }).html;
      const storedText = text || subject;
      const record = await recordNewsletterSend(
        db,
        {
          subject,
          bodyText: storedText,
          bodyHtml: storedHtml,
          recipientsTotal: claimedRows.length,
          sentCount: batchSent,
          failedCount: batchFailed + batchUnknown,
          failedRecipients: failures.map((f) => ({ to: f.to, error: f.error, status: f.status })),
          provider,
          sentBy: actor,
        },
        finishMs,
      );
      const hasProblems = batchFailed + batchUnknown > 0;
      await logAudit(
        db,
        actor,
        hasProblems ? "newsletter_sent_with_errors" : "newsletter_sent",
        `${campaignId}:${state.processed}/${state.total}:${batchSent}/${claimedRows.length}`,
        finishMs,
      );
      const responseBody = {
        ok: batchSent > 0 && !hasProblems,
        partial: batchSent > 0 && hasProblems,
        campaignId,
        newsletterId: record.id,
        provider,
        subject,
        audience,
        total: state.total,
        batchTotal: claimedRows.length,
        sent: batchSent,
        failed: batchFailed,
        unknown: batchUnknown,
        skipped: batchSkipped,
        failures,
        offset: state.processed - claimedRows.length,
        nextOffset: state.processed,
        remaining: state.remaining,
        done: state.done,
        counts: state.counts,
      };
      await completeNewsletterRequest(db, idempotencyKey, responseBody, finishMs);
      return jsonResponse(200, responseBody);
    }

    if (method === "GET" && pathname === "/admin/api/subscribers") {
      return jsonResponse(200, { subscribers: await listSubscribers(db) });
    }

    if (method === "POST" && pathname === "/admin/api/subscribers") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      const email = normalizeEmail(parsed.body.email);
      if (!isValidEmail(email)) return jsonResponse(400, { error: "Bitte eine gültige E-Mail-Adresse eingeben." });
      const existing = await findInvitationByEmail(db, email);
      if (existing?.newsletter === "off_self") {
        return jsonResponse(409, { error: "Diese Person hat den Newsletter selbst abbestellt." });
      }
      if (existing) await setNewsletter(db, existing.id, "on", nowMs);
      else {
        await createInvitation(db, { email, name: parsed.body.name, codeHint: "Newsletter", actorEmail: actor }, nowMs);
      }
      await logAudit(db, actor, "newsletter_subscriber_added", email, nowMs);
      return jsonResponse(201, { ok: true });
    }

    const subscriberMatch = pathname.match(/^\/admin\/api\/subscribers\/([0-9a-f-]+)$/i);
    if (subscriberMatch && method === "DELETE") {
      const invitation = await findInvitationById(db, subscriberMatch[1]);
      if (!invitation) return jsonResponse(404, { error: "Eintrag nicht gefunden." });
      if (invitation.newsletter === "on") await setNewsletter(db, invitation.id, "off_admin", nowMs);
      await logAudit(db, actor, "newsletter_subscriber_removed", invitation.id, nowMs);
      return jsonResponse(200, { ok: true });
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
      if (!invitation.created) {
        return jsonResponse(409, { error: "Für diese E-Mail-Adresse existiert bereits eine Einladung." });
      }
      let emailSent = false;
      if (parsed.body.sendEmail && getMailProvider(env) !== "none") {
        const event = await getEvent(db);
        const sent = await sendLoginCodeEmail(env, { to: email, code: formatted, event, appOrigin, kind: "invite" });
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
      let adminPlanFields = {};
      const hasAdminPlanInput = ["arrivalDay", "arrivalSlot", "departureDay", "departureSlot"].some(
        (key) => key in parsed.body,
      );
      if (hasAdminPlanInput) {
        const plan = normalizePlanInput(
          {
            arrivalDay: parsed.body.arrivalDay,
            arrivalSlot: parsed.body.arrivalSlot,
            departureDay: parsed.body.departureDay,
            departureSlot: parsed.body.departureSlot,
          },
          (await getEvent(db)).days,
        );
        if (!plan.ok) return jsonResponse(400, { error: plan.error });
        adminPlanFields = plan.plan;
      }
      const saved = await saveRegistration(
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
          ...adminPlanFields,
          guests_count: parsed.body.guestsCount,
          adults: parsed.body.adults,
          children: parsed.body.children,
          notes: parsed.body.notes,
          privacyAccepted: false,
          ...(parsed.body.expectedRevision !== undefined ? { expectedRevision: parsed.body.expectedRevision } : {}),
        },
        nowMs,
      );
      if (!saved.ok) {
        if (saved.conflict) {
          return jsonResponse(409, { error: saved.error, conflict: true, registration: saved.registration });
        }
        return jsonResponse(400, { error: saved.error });
      }
      await logAudit(db, actor, "registration_admin_updated", id, nowMs);
      return jsonResponse(200, { ok: true, registration: saved.registration });
    }

    if (method === "PUT" && pathname === "/admin/api/event") {
      const parsed = await readJson(request);
      if (!parsed.ok) return jsonResponse(parsed.status, { error: parsed.error });
      if (parsed.body.contactEmail && !isValidEmail(parsed.body.contactEmail)) {
        return jsonResponse(400, { error: "Kontakt-E-Mail ist ungültig." });
      }
      if (parsed.body.days !== undefined && !normalizeDays(parsed.body.days)) {
        return jsonResponse(400, { error: "Bitte genau drei aufsteigende Festivaltage im Format JJJJ-MM-TT angeben." });
      }
      if (parsed.body.mealTimes !== undefined && !normalizeMealTimes(parsed.body.mealTimes)) {
        return jsonResponse(400, { error: "Mahlzeiten müssen als Uhrzeit HH:MM angegeben werden." });
      }
      const saved = await saveEventCas(db, parsed.body, nowMs);
      if (!saved.ok) {
        return jsonResponse(409, { error: saved.error, conflict: true, event: saved.current });
      }
      await logAudit(db, actor, "event_updated", "event", nowMs);
      return jsonResponse(200, { ok: true, event: saved.event });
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

    const adminMatch = pathname.match(/^\/admin\/api\/admins\/([0-9a-f-]+)$/i);
    if (adminMatch && method === "DELETE") {
      if (!isOwner) return jsonResponse(403, { error: "Nur der Owner kann Adminrechte entziehen." });
      const result = await deactivateAdmin(db, adminMatch[1], actor, nowMs);
      if (!result.ok) return jsonResponse(400, { error: result.error });
      await logAudit(db, actor, "admin_removed", adminMatch[1], nowMs);
      return jsonResponse(200, { ok: true });
    }

    if (method === "GET" && pathname === "/admin/api/plan") {
      const [rows, event] = await Promise.all([listPlanRegistrations(db), getEvent(db)]);
      return jsonResponse(200, { plan: aggregateArrivalPlan(rows, event) });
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
        erwachsene: item.adults || 1,
        kinder: item.children || 0,
        newsletter: item.newsletter === "on" ? "ja" : "nein",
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
