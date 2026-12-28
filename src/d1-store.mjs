import { normalizeEmail, sanitizeText } from "./web-security.mjs";
import { normalizeDays, normalizeMealTimes } from "../public/anmeldung/arrival-plan.js";
import {
  nowIso,
  runStatements,
  RateLimitUnavailableError,
  rateLimitHit,
  getPublicRevision,
  MAINTENANCE_BUDGET,
  MAINTENANCE_INTERVAL_MS,
  runMaintenance,
} from "./store-runtime.mjs";
import {
  NEWSLETTER_CLAIM_STALE_MS,
  createNewsletterCampaign,
  findNewsletterCampaign,
  getNewsletterCampaignCounts,
  getNewsletterCampaignState,
  listNewsletterCampaigns,
  claimNewsletterRecipients,
  getNewsletterSendAuthorization,
  markNewsletterRecipients,
  createNewsletterRequest,
  completeNewsletterRequest,
} from "./store-newsletter-campaigns.mjs";

export {
  nowIso,
  RateLimitUnavailableError,
  rateLimitHit,
  getPublicRevision,
  MAINTENANCE_BUDGET,
  MAINTENANCE_INTERVAL_MS,
  runMaintenance,
  NEWSLETTER_CLAIM_STALE_MS,
  createNewsletterCampaign,
  findNewsletterCampaign,
  getNewsletterCampaignCounts,
  getNewsletterCampaignState,
  listNewsletterCampaigns,
  claimNewsletterRecipients,
  getNewsletterSendAuthorization,
  markNewsletterRecipients,
  createNewsletterRequest,
  completeNewsletterRequest,
};

export const DEFAULT_EVENT = {
  name: "Seeten-Festival",
  claim: "Ein Wochenende in und vor der Halle. Zelt aufbauen, Musik an, bleiben.",
  description:
    "Ein privates Wochenende unter Freunden. Gefeiert wird drinnen, der linke, nördliche Hallenteil ist unsere wetterfeste Party-Location.",
  dates: "Freitag, 30. Juli – Sonntag, 1. August 2027",
  days: ["2027-07-30", "2027-07-31", "2027-08-01"],
  mealTimes: { breakfast: "09:00", lunch: "13:00", dinner: "19:00" },
  location: "Remseder Straße 21, 49196 Bad Laer",
  locationDetail: "Linker Teil der Halle (nördlich) · Party-Location",
  registrationOpen: true,
  invitationOnly: false,
  publicNote: "Eine private Feier unter Freunden. Kein Eintritt, kein Ticketverkauf.",
  privateInfo: "Wir feiern im linken Teil der Halle an der Remseder Straße 21 (links, wenn man davorsteht, auf der Karte nördlich).",
  contactEmail: "",
};

export async function getSetting(db, key, fallback = null) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export async function setSetting(db, key, value, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db
    .prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key, JSON.stringify(value), now)
    .run();
}

function normalizeEventStored(stored) {
  const record = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const merged = { ...DEFAULT_EVENT, ...record };
  merged.days = normalizeDays(record.days) || [...DEFAULT_EVENT.days];
  merged.mealTimes = normalizeMealTimes(record.mealTimes) || { ...DEFAULT_EVENT.mealTimes };
  delete merged.price;
  delete merged.capacity;
  delete merged.revision;
  const rawRevision = Number(record.revision);
  const revision = Number.isSafeInteger(rawRevision) && rawRevision >= 1 ? rawRevision : 1;
  return { event: merged, revision };
}

// Liest Event-Inhalt und Revision aus genau derselben settings-Zeile (ein Snapshot).
async function readEventSnapshot(db) {
  const stored = (await getSetting(db, "event", null)) ?? {};
  const { event, revision } = normalizeEventStored(stored);
  return { event, revision, exists: stored !== null && stored !== undefined && Object.keys(stored).length > 0 };
}

export async function getEvent(db) {
  return (await readEventSnapshot(db)).event;
}

export async function getEventRevision(db) {
  return (await readEventSnapshot(db)).revision;
}

function buildNextEvent(current, patch) {
  const pick = (key, maxLength) => {
    if (patch[key] === undefined) return current[key];
    const value = sanitizeText(patch[key], maxLength);
    return value || current[key];
  };
  return {
    name: pick("name", 80),
    claim: pick("claim", 120),
    description: pick("description", 600),
    dates: pick("dates", 120),
    location: pick("location", 160),
    locationDetail: pick("locationDetail", 160),
    days: normalizeDays(patch.days) || current.days,
    mealTimes: normalizeMealTimes(patch.mealTimes) || current.mealTimes,
    registrationOpen: patch.registrationOpen === undefined ? current.registrationOpen : Boolean(patch.registrationOpen),
    invitationOnly: patch.invitationOnly === undefined ? current.invitationOnly : Boolean(patch.invitationOnly),
    publicNote: pick("publicNote", 300),
    privateInfo: String(patch.privateInfo ?? current.privateInfo ?? "").slice(0, 4000),
    contactEmail: normalizeEmail(patch.contactEmail ?? current.contactEmail),
  };
}

async function writeEventCas(db, nextEvent, nextRevision, expectedRevision, nowMs) {
  const result = await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       SELECT 'event', ?, ?
       WHERE ? = 1 OR EXISTS (SELECT 1 FROM settings WHERE key = 'event')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE COALESCE(json_extract(settings.value, '$.revision'), 1) = ?`,
    )
    .bind(JSON.stringify({ ...nextEvent, revision: nextRevision }), nowIso(nowMs), expectedRevision, expectedRevision)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

// Atomarer CAS für Event-Änderungen: erwartete Revision wird in derselben
// SQL-Anweisung geprüft, die schreibt; parallele Änderungen können nicht clobbern.
export async function updateEventCas(db, patch, expectedRevision, nowMs = Date.now()) {
  const expected = Number(expectedRevision);
  if (!Number.isSafeInteger(expected) || expected < 1) {
    return { ok: false, conflict: false, error: "Ungültige Revision." };
  }
  const snapshot = await readEventSnapshot(db);
  if (snapshot.revision !== expected) {
    return { ok: false, conflict: true, currentRevision: snapshot.revision, current: snapshot.event };
  }
  const next = buildNextEvent(snapshot.event, patch);
  const nextRevision = snapshot.revision + 1;
  const written = await writeEventCas(db, next, nextRevision, expected, nowMs);
  if (!written) {
    const latest = await readEventSnapshot(db);
    return { ok: false, conflict: true, currentRevision: latest.revision, current: latest.event };
  }
  return { ok: true, event: next, revision: nextRevision };
}

// Web-Teilupdates: bei CAS-Konflikt wird der Patch auf den frischen Snapshot
// erneut angewendet (bounded retries), damit unabhängige Felder nicht verloren gehen.
export async function saveEventCas(db, patch, nowMs = Date.now(), { maxAttempts = 3 } = {}) {
  const attempts = Math.max(1, Math.min(5, Number(maxAttempts) || 3));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const snapshot = await readEventSnapshot(db);
    const next = buildNextEvent(snapshot.event, patch);
    const nextRevision = snapshot.revision + 1;
    const written = await writeEventCas(db, next, nextRevision, snapshot.revision, nowMs);
    if (written) return { ok: true, event: next, revision: nextRevision, attempts: attempt };
  }
  const latest = await readEventSnapshot(db);
  return {
    ok: false,
    conflict: true,
    error: "Festivaldaten wurden zwischenzeitlich geändert. Bitte erneut versuchen.",
    current: latest.event,
    currentRevision: latest.revision,
  };
}

export async function saveEvent(db, patch, nowMs = Date.now()) {
  const result = await saveEventCas(db, patch, nowMs);
  if (!result.ok) {
    const error = new Error(result.error);
    error.conflict = true;
    error.event = result.current;
    throw error;
  }
  return result.event;
}

export async function ensureOwner(db, email, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const existing = await db.prepare("SELECT id, role, active FROM admins WHERE email = ?").bind(normalized).first();
  const now = nowIso(nowMs);
  // ADMIN_EMAIL is always the active owner, even if the row was changed before.
  if (existing) {
    if (existing.role !== "owner" || !existing.active) {
      await db.prepare("UPDATE admins SET role = 'owner', active = 1, updated_at = ? WHERE id = ?").bind(now, existing.id).run();
    }
    return;
  }
  await db
    .prepare(
      "INSERT INTO admins (id, email, role, active, created_at, created_by, updated_at) VALUES (?, ?, 'owner', 1, ?, 'system', ?)",
    )
    .bind(crypto.randomUUID(), normalized, now, now)
    .run();
}

export async function findAdminByEmail(db, email) {
  return db
    .prepare("SELECT id, email, role, active, created_at, created_by FROM admins WHERE email = ?")
    .bind(normalizeEmail(email))
    .first();
}

export async function listAdmins(db) {
  const { results } = await db
    .prepare("SELECT id, email, role, active, created_at, created_by, updated_at FROM admins ORDER BY role DESC, email")
    .all();
  return (results || []).map((row) => ({ ...row, active: Boolean(row.active) }));
}

export async function addAdmin(db, email, actorEmail, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, error: "E-Mail fehlt." };
  const existing = await findAdminByEmail(db, normalized);
  const now = nowIso(nowMs);
  if (existing) {
    await db.prepare("UPDATE admins SET active = 1, updated_at = ? WHERE id = ?").bind(now, existing.id).run();
    return { ok: true, id: existing.id, reactivated: true };
  }
  const id = crypto.randomUUID();
  await db
    .prepare(
      "INSERT INTO admins (id, email, role, active, created_at, created_by, updated_at) VALUES (?, ?, 'admin', 1, ?, ?, ?)",
    )
    .bind(id, normalized, now, normalizeEmail(actorEmail), now)
    .run();
  return { ok: true, id, reactivated: false };
}

export async function deactivateAdmin(db, id, actorEmail, nowMs = Date.now()) {
  const row = await db.prepare("SELECT id, email, role, active FROM admins WHERE id = ?").bind(id).first();
  if (!row) return { ok: false, error: "Admin nicht gefunden." };
  if (row.role === "owner" || row.email === normalizeEmail(actorEmail)) {
    return { ok: false, error: "Der Owner oder der aktuelle Zugang kann nicht entfernt werden." };
  }
  await db.prepare("UPDATE admins SET active = 0, updated_at = ? WHERE id = ?").bind(nowIso(nowMs), id).run();
  return { ok: true };
}

export async function listInvitations(db) {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.email, i.name, i.code_hint, i.code_issued_at, i.expires_at, i.revoked_at,
              i.created_at, i.updated_at, i.last_login_at, i.newsletter,
              r.display_name, r.attendance, r.camping, r.food_preference, r.food_notes,
              r.arrival, r.departure, r.guests_count, r.adults, r.children, r.notes, r.privacy_accepted_at,
              r.updated_at AS registration_updated_at
       FROM invitations i
       LEFT JOIN registrations r ON r.invitation_id = i.id
       ORDER BY i.created_at DESC`,
    )
    .all();
  return results || [];
}

export async function findInvitationByEmail(db, email) {
  return db.prepare("SELECT * FROM invitations WHERE email = ?").bind(normalizeEmail(email)).first();
}

export async function findInvitationById(db, id) {
  return db.prepare("SELECT * FROM invitations WHERE id = ?").bind(id).first();
}

export async function createInvitation(
  db,
  { email, name = "", codeHash = "", codeHint = "", expiresAt = null, actorEmail = "self" },
  nowMs = Date.now(),
) {
  const normalized = normalizeEmail(email);
  const cleanName = sanitizeText(name, 80);
  const now = nowIso(nowMs);
  const id = crypto.randomUUID();
  // Ein Batch verhindert halbe Einladungen (Invitation ohne Registration) und
  // macht parallele Doppelanfragen für dieselbe E-Mail konfliktfrei.
  await runStatements(db, [
    db
      .prepare(
        `INSERT INTO invitations
          (id, email, name, code_hash, code_hint, code_issued_at, expires_at, revoked_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(email) DO NOTHING`,
      )
      .bind(id, normalized, cleanName, codeHash, codeHint, now, expiresAt, normalizeEmail(actorEmail), now, now),
    db
      .prepare(
        `INSERT INTO registrations (id, invitation_id, display_name, created_at, updated_at)
         SELECT ?, i.id, ?, ?, ? FROM invitations i WHERE i.email = ?
         ON CONFLICT(invitation_id) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), cleanName, now, now, normalized),
  ]);
  const row = await findInvitationByEmail(db, normalized);
  if (!row) throw new Error("Invitation could not be created");
  return { id: row.id, email: row.email, name: row.name, created: row.id === id };
}

export async function updateInvitationMeta(db, id, { name, expiresAt }, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db
    .prepare("UPDATE invitations SET name = ?, expires_at = ?, updated_at = ? WHERE id = ?")
    .bind(sanitizeText(name, 80), expiresAt || null, now, id)
    .run();
}

export async function rotateInvitationCode(db, id, codeHash, codeHint, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db
    .prepare("UPDATE invitations SET code_hash = ?, code_hint = ?, code_issued_at = ?, updated_at = ? WHERE id = ?")
    .bind(codeHash, codeHint, now, now, id)
    .run();
  await db.prepare("DELETE FROM sessions WHERE invitation_id = ?").bind(id).run();
}

export async function revokeInvitation(db, id, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db.prepare("UPDATE invitations SET revoked_at = ?, updated_at = ? WHERE id = ?").bind(now, now, id).run();
  await db.prepare("DELETE FROM sessions WHERE invitation_id = ?").bind(id).run();
}

export async function restoreInvitation(db, id, nowMs = Date.now()) {
  await db.prepare("UPDATE invitations SET revoked_at = NULL, updated_at = ? WHERE id = ?").bind(nowIso(nowMs), id).run();
}

export async function deleteInvitation(db, id) {
  await db.prepare("DELETE FROM invitations WHERE id = ?").bind(id).run();
}

const LOGIN_CODE_PURPOSES = new Set(["guest", "mcp_admin"]);

function normalizeLoginCodePurpose(purpose) {
  return LOGIN_CODE_PURPOSES.has(purpose) ? purpose : "guest";
}

export async function createLoginCode(db, { email, codeHash, expiresAt, purpose = "guest" }, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  const codePurpose = normalizeLoginCodePurpose(purpose);
  const now = nowIso(nowMs);
  const id = crypto.randomUUID();
  // Atomar in einer D1-Batch-Transaktion: alte Codes desselben Zwecks aufräumen,
  // übrige desselben Zwecks entwerten und den neuen Code anlegen. Codes für
  // andere Zwecke (Gast vs. Admin-MCP) bleiben unberührt und sind nicht nutzbar.
  await runStatements(db, [
    db
      .prepare("DELETE FROM login_codes WHERE email = ? AND purpose = ? AND (expires_at <= ? OR consumed_at IS NOT NULL)")
      .bind(normalized, codePurpose, now),
    db
      .prepare("UPDATE login_codes SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL")
      .bind(now, normalized, codePurpose),
    db
      .prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at, purpose) VALUES (?, ?, ?, ?, NULL, ?, ?)")
      .bind(id, normalized, codeHash, expiresAt, now, codePurpose),
  ]);
  return id;
}

export async function findActiveLoginCodes(db, email, nowMs = Date.now(), purpose = "guest") {
  const normalized = normalizeEmail(email);
  const codePurpose = normalizeLoginCodePurpose(purpose);
  const now = nowIso(nowMs);
  const { results } = await db
    .prepare(
      "SELECT id, email, code_hash, expires_at, purpose FROM login_codes WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 5",
    )
    .bind(normalized, codePurpose, now)
    .all();
  return results || [];
}

export async function consumeLoginCode(db, id, nowMs = Date.now(), purpose = "guest") {
  const codePurpose = normalizeLoginCodePurpose(purpose);
  const now = nowIso(nowMs);
  const result = await db
    .prepare(
      "UPDATE login_codes SET consumed_at = ? WHERE id = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?",
    )
    .bind(now, id, codePurpose, now)
    .run();
  return Boolean(result?.meta?.changes === 1);
}

export async function getRegistrationByInvitation(db, invitationId) {
  return db.prepare("SELECT * FROM registrations WHERE invitation_id = ?").bind(invitationId).first();
}

export async function saveRegistration(db, invitationId, patch, nowMs = Date.now()) {
  const allowedAttendance = new Set(["noch_offen", "zugesagt", "abgesagt"]);
  const allowedCamping = new Set(["noch_offen", "zelt", "camper", "wohnwagen", "halle", "ohne"]);
  const allowedFood = new Set(["noch_offen", "alles", "vegetarisch", "vegan", "sonstiges"]);
  const existing = await getRegistrationByInvitation(db, invitationId);

  const attendance = allowedAttendance.has(patch.attendance) ? patch.attendance : "noch_offen";
  const camping = allowedCamping.has(patch.camping) ? patch.camping : "noch_offen";
  const foodPreference = allowedFood.has(patch.food_preference) ? patch.food_preference : "noch_offen";
  const clampInt = (value, min, max) => Math.max(min, Math.min(max, Number.parseInt(value, 10) || min));
  const adults = clampInt(patch.adults ?? patch.guests_count ?? 1, 1, 10);
  const children = clampInt(patch.children ?? 0, 0, 10);
  const now = nowIso(nowMs);
  const keep = (value, fallback) =>
    value === undefined ? sanitizeText(fallback, 40) : sanitizeText(value, 40);
  const keepPlan = (value, fallback) => (value === undefined ? String(fallback || "") : String(value || ""));

  const expectedRevision =
    patch.expectedRevision === undefined || patch.expectedRevision === null
      ? Number(existing?.revision || 1)
      : Number(patch.expectedRevision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { ok: false, conflict: false, error: "Ungültige Revision." };
  }

  const result = await db
    .prepare(
      `UPDATE registrations
       SET display_name = ?, attendance = ?, camping = ?, food_preference = ?, food_notes = ?,
           arrival = ?, departure = ?, arrival_day = ?, arrival_slot = ?, departure_day = ?, departure_slot = ?,
           guests_count = ?, adults = ?, children = ?, notes = ?,
           privacy_accepted_at = COALESCE(privacy_accepted_at, ?), updated_at = ?, revision = revision + 1
       WHERE invitation_id = ? AND revision = ?`,
    )
    .bind(
      sanitizeText(patch.display_name, 80),
      attendance,
      camping,
      foodPreference,
      sanitizeText(patch.food_notes, 300),
      keep(patch.arrival, existing?.arrival || ""),
      keep(patch.departure, existing?.departure || ""),
      keepPlan(patch.arrival_day, existing?.arrival_day),
      keepPlan(patch.arrival_slot, existing?.arrival_slot),
      keepPlan(patch.departure_day, existing?.departure_day),
      keepPlan(patch.departure_slot, existing?.departure_slot),
      adults + children,
      adults,
      children,
      sanitizeText(patch.notes, 500),
      patch.privacyAccepted === true ? now : null,
      now,
      invitationId,
      expectedRevision,
    )
    .run();
  if (Number(result?.meta?.changes || 0) !== 1) {
    return {
      ok: false,
      conflict: true,
      error: "Deine Angaben wurden zwischenzeitlich geändert. Bitte neu laden.",
      registration: await getRegistrationByInvitation(db, invitationId),
    };
  }
  return { ok: true, conflict: false, registration: await getRegistrationByInvitation(db, invitationId) };
}

export async function createSession(db, tokenHash, invitationId, expiresAt, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db
    .prepare(
      "INSERT INTO sessions (token_hash, invitation_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(tokenHash, invitationId, expiresAt, now, now)
    .run();
}

export async function findSession(db, tokenHash, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const row = await db
    .prepare(
      `SELECT s.token_hash, s.invitation_id, s.expires_at, s.last_seen_at,
              i.email, i.name, i.revoked_at, i.expires_at AS invitation_expires_at
       FROM sessions s JOIN invitations i ON i.id = s.invitation_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND i.revoked_at IS NULL`,
    )
    .bind(tokenHash, now)
    .first();
  return row || null;
}

export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export async function touchSession(db, tokenHash, nowMs = Date.now()) {
  const cutoff = nowIso(nowMs - SESSION_TOUCH_INTERVAL_MS);
  await db
    .prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ? AND last_seen_at <= ?")
    .bind(nowIso(nowMs), tokenHash, cutoff)
    .run();
}

export async function deleteSession(db, tokenHash) {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function touchInvitationLogin(db, invitationId, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  await db
    .prepare("UPDATE invitations SET last_login_at = ?, updated_at = ? WHERE id = ?")
    .bind(now, now, invitationId)
    .run();
}

export async function logAudit(db, actor, action, target = null, nowMs = Date.now()) {
  await db
    .prepare("INSERT INTO audit_log (actor, action, target, created_at) VALUES (?, ?, ?, ?)")
    .bind(String(actor || "system"), String(action), target ? String(target) : null, nowIso(nowMs))
    .run();
}

export async function listAudit(db, limit = 50) {
  const { results } = await db
    .prepare("SELECT id, actor, action, target, created_at FROM audit_log ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all();
  return results || [];
}

// ---------------------------------------------------------------------------
// Content blocks, photo album setting
// ---------------------------------------------------------------------------

export async function getContentBlocks(db) {
  const { results } = await db
    .prepare("SELECT content_key, value_html, updated_by, updated_at FROM content_blocks ORDER BY content_key")
    .all();
  return results || [];
}

// Atomarer CAS für einen Inhaltsbaustein gegen die öffentliche Revision.
// Der AFTER-UPDATE-Trigger erhöht public_revision nur bei tatsächlicher Änderung;
// bei abweichender Revision schreibt die Anweisung 0 Zeilen (kein Clobber).
export async function updateContentBlockCas(db, key, html, expectedRevision, actorEmail, nowMs = Date.now()) {
  const expected = String(expectedRevision ?? "");
  if (!/^\d+$/.test(expected)) return { ok: false, conflict: false, error: "Ungültige Revision." };
  const now = nowIso(nowMs);
  const result = await db
    .prepare(
      `INSERT INTO content_blocks (content_key, value_html, updated_by, updated_at)
       SELECT ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM public_revision WHERE id = 1 AND CAST(revision AS TEXT) = ?)
       ON CONFLICT(content_key) DO UPDATE SET
         value_html = excluded.value_html, updated_by = excluded.updated_by, updated_at = excluded.updated_at
       WHERE EXISTS (SELECT 1 FROM public_revision WHERE id = 1 AND CAST(revision AS TEXT) = ?)`,
    )
    .bind(key, html, normalizeEmail(actorEmail), now, expected, expected)
    .run();
  if (Number(result?.meta?.changes || 0) !== 1) {
    return { ok: false, conflict: true, currentRevision: await getPublicRevision(db), error: "Öffentliche Inhalte wurden zwischenzeitlich geändert." };
  }
  return { ok: true, content: html, revision: await getPublicRevision(db) };
}

export async function saveContentBlocks(db, updates, actorEmail, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const saved = {};
  for (const [key, html] of Object.entries(updates)) {
    await db
      .prepare(
        `INSERT INTO content_blocks (content_key, value_html, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(content_key) DO UPDATE SET value_html = excluded.value_html, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .bind(key, html, normalizeEmail(actorEmail), now)
      .run();
    saved[key] = html;
  }
  return saved;
}

// ---------------------------------------------------------------------------
// Newsletter
// ---------------------------------------------------------------------------

export async function listNewsletterRecipients(db, { audience = "all" } = {}) {
  const filter =
    audience === "accepted"
      ? "AND r.attendance = 'zugesagt'"
      : audience === "registered"
        ? "AND i.last_login_at IS NOT NULL"
        : "";
  const { results } = await db
    .prepare(
      `SELECT i.id AS invitation_id, i.email, COALESCE(NULLIF(r.display_name, ''), i.name, '') AS name, r.attendance
       FROM invitations i
       LEFT JOIN registrations r ON r.invitation_id = i.id
       WHERE i.revoked_at IS NULL AND i.newsletter = 'on' AND i.email IS NOT NULL AND i.email <> '' ${filter}
       ORDER BY i.created_at ASC`,
    )
    .all();
  return (results || []).map((row) => ({ ...row, email: normalizeEmail(row.email) }));
}

export async function listSubscribers(db) {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.email, COALESCE(NULLIF(r.display_name, ''), i.name, '') AS name, i.newsletter, i.revoked_at
       FROM invitations i LEFT JOIN registrations r ON r.invitation_id = i.id
       ORDER BY i.email`,
    )
    .all();
  return results || [];
}

export async function setNewsletter(db, invitationId, status, nowMs = Date.now()) {
  await db
    .prepare("UPDATE invitations SET newsletter = ?, updated_at = ? WHERE id = ?")
    .bind(status, nowIso(nowMs), invitationId)
    .run();
}

export async function recordNewsletterSend(
  db,
  { subject, bodyText, bodyHtml, recipientsTotal, sentCount, failedCount, failedRecipients, provider, sentBy },
  nowMs = Date.now(),
) {
  const id = crypto.randomUUID();
  const now = nowIso(nowMs);
  await db
    .prepare(
      `INSERT INTO newsletter_log
        (id, subject, body_text, body_html, recipients_total, sent_count, failed_count, failed_recipients, provider, sent_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      subject,
      bodyText,
      bodyHtml,
      recipientsTotal,
      sentCount,
      failedCount,
      JSON.stringify(failedRecipients),
      provider || null,
      normalizeEmail(sentBy),
      now,
    )
    .run();
  return { id, createdAt: now };
}

export async function listNewsletterLog(db, limit = 20) {
  const { results } = await db
    .prepare(
      `SELECT id, subject, recipients_total, sent_count, failed_count, failed_recipients, provider, sent_by, created_at
       FROM newsletter_log ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(limit)
    .all();
  return (results || []).map((row) => ({
    ...row,
    failed_recipients: (() => {
      try {
        return JSON.parse(row.failed_recipients || "[]");
      } catch {
        return [];
      }
    })(),
  }));
}

// ---------------------------------------------------------------------------
// Answers (grouped per invitation) und Todos
// ---------------------------------------------------------------------------

export async function listAnswers(db) {
  const { results } = await db
    .prepare(
      `SELECT i.id AS invitation_id, i.email, i.name AS invitation_name, i.revoked_at, i.last_login_at,
              r.id AS registration_id, r.display_name, r.attendance, r.camping, r.food_preference,
              r.food_notes, r.arrival, r.departure, r.arrival_day, r.arrival_slot, r.departure_day, r.departure_slot,
              r.revision, r.guests_count, r.adults, r.children, r.notes, r.privacy_accepted_at,
              r.created_at AS registration_created_at, r.updated_at AS registration_updated_at
       FROM invitations i
       LEFT JOIN registrations r ON r.invitation_id = i.id
       ORDER BY i.created_at DESC`,
    )
    .all();
  return (results || []).map((row) => ({
    invitationId: row.invitation_id,
    email: row.email,
    name: row.display_name || row.invitation_name || "",
    invitationName: row.invitation_name || "",
    revokedAt: row.revoked_at,
    lastLoginAt: row.last_login_at,
    registrationId: row.registration_id,
    attendance: row.attendance || "noch_offen",
    camping: row.camping || "noch_offen",
    foodPreference: row.food_preference || "noch_offen",
    foodNotes: row.food_notes || "",
    arrival: row.arrival || "",
    departure: row.departure || "",
    arrivalDay: row.arrival_day || "",
    arrivalSlot: row.arrival_slot || "",
    departureDay: row.departure_day || "",
    departureSlot: row.departure_slot || "",
    revision: Number(row.revision || 1),
    guestsCount: Number(row.guests_count || 1),
    adults: Number(row.adults || 1),
    children: Number(row.children || 0),
    notes: row.notes || "",
    privacyAcceptedAt: row.privacy_accepted_at || null,
    createdAt: row.registration_created_at || null,
    updatedAt: row.registration_updated_at || null,
  }));
}

// Nicht-personenbezogene Registrierungsstatus für sichere Admin-/MCP-Auswertung.
export async function listRegistrationStatuses(db) {
  const { results } = await db
    .prepare(
      `SELECT r.invitation_id, r.attendance, r.guests_count, r.adults, r.children,
              r.arrival_day, r.arrival_slot, r.departure_day, r.departure_slot,
              r.arrival, r.departure, r.updated_at, r.revision,
              i.revoked_at, i.expires_at, i.newsletter,
              CASE WHEN TRIM(r.notes) <> '' THEN 1 ELSE 0 END AS has_notes,
              CASE WHEN TRIM(r.food_notes) <> '' THEN 1 ELSE 0 END AS has_food_notes
       FROM registrations r JOIN invitations i ON i.id = r.invitation_id
       ORDER BY r.updated_at DESC`
    )
    .all();
  return results || [];
}

// Nur aggregierte Auswertung: keine E-Mails/Namen für die Anreise-/Mahlzeitenplanung.
export async function listPlanRegistrations(db) {
  const { results } = await db
    .prepare(
      `SELECT r.attendance, r.guests_count, r.adults, r.children,
              r.arrival_day, r.arrival_slot, r.departure_day, r.departure_slot, r.arrival, r.departure
       FROM registrations r
       JOIN invitations i ON i.id = r.invitation_id
       WHERE i.revoked_at IS NULL`,
    )
    .all();
  return results || [];
}

export const TODO_PRIORITIES = ["low", "medium", "high", "urgent"];
export const TODO_LABELS = ["important", "logistics", "food", "music", "helpers", "budget"];
const TODO_PRIORITY_SET = new Set(TODO_PRIORITIES);
const TODO_LABEL_SET = new Set(TODO_LABELS);
const TODO_MAX_LISTS = 20;
const TODO_MAX_CHECKLIST = 100;

// Snapshot-basiertes Ranking (CTE + ROW_NUMBER), damit sich die Zeilen
// innerhalb eines UPDATE nicht gegenseitig während der Iteration beeinflussen.
const NORMALIZE_TODOS_SQL = `WITH ranked AS (
  SELECT id, position AS old_position, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, id ASC) - 1 AS new_position
  FROM todos WHERE status = ?
)
UPDATE todos
SET position = (SELECT new_position FROM ranked WHERE ranked.id = todos.id),
    revision = revision + 1
WHERE status = ?
  AND id IN (SELECT id FROM ranked)
  AND position != (SELECT new_position FROM ranked WHERE ranked.id = todos.id)`;

function normalizeTodosStatement(db, listId, gate = null) {
  if (gate) {
    return db
      .prepare(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, id ASC) - 1 AS new_position
           FROM todos WHERE status = ?
         )
         UPDATE todos
         SET position = (SELECT new_position FROM ranked WHERE ranked.id = todos.id),
             revision = revision + 1
         WHERE status = ?
           AND id IN (SELECT id FROM ranked)
           AND position != (SELECT new_position FROM ranked WHERE ranked.id = todos.id)
           AND EXISTS (SELECT 1 FROM todos g WHERE g.id = ? AND g.mutation_token = ?)`,
      )
      .bind(listId, listId, gate.id, gate.token);
  }
  return db.prepare(NORMALIZE_TODOS_SQL).bind(listId, listId);
}

const NORMALIZE_LISTS_SQL = `WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, id ASC) - 1 AS new_position
  FROM todo_lists
)
UPDATE todo_lists
SET position = (SELECT new_position FROM ranked WHERE ranked.id = todo_lists.id),
    revision = revision + 1
WHERE id IN (SELECT id FROM ranked)
  AND position != (SELECT new_position FROM ranked WHERE ranked.id = todo_lists.id)`;

const NORMALIZE_ALL_TODOS_SQL = `WITH ranked AS (
  SELECT id, status, ROW_NUMBER() OVER (PARTITION BY status ORDER BY position ASC, created_at ASC, id ASC) - 1 AS new_position
  FROM todos
)
UPDATE todos
SET position = (SELECT new_position FROM ranked WHERE ranked.id = todos.id),
    revision = revision + 1
WHERE id IN (SELECT id FROM ranked)
  AND position != (SELECT new_position FROM ranked WHERE ranked.id = todos.id)`;

function normalizeListsStatement(db, gate = null) {
  if (gate) {
    return db
      .prepare(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, id ASC) - 1 AS new_position
           FROM todo_lists
         )
         UPDATE todo_lists
         SET position = (SELECT new_position FROM ranked WHERE ranked.id = todo_lists.id),
             revision = revision + 1
         WHERE id IN (SELECT id FROM ranked)
           AND position != (SELECT new_position FROM ranked WHERE ranked.id = todo_lists.id)
           AND EXISTS (SELECT 1 FROM todo_lists g WHERE g.id = ? AND g.mutation_token = ?)`,
      )
      .bind(gate.id, gate.token);
  }
  return db.prepare(NORMALIZE_LISTS_SQL);
}

function parseLabels(raw) {
  if (Array.isArray(raw)) return raw.filter((key) => TODO_LABEL_SET.has(key));
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((key) => TODO_LABEL_SET.has(key)) : [];
  } catch {
    return [];
  }
}

function normalizeChecklist(raw, existing = []) {
  if (raw === undefined) return { ok: true, items: existing, changed: false };
  if (!Array.isArray(raw)) return { ok: false, error: "Checkliste muss eine Liste sein." };
  if (raw.length > TODO_MAX_CHECKLIST) return { ok: false, error: "Zu viele Checklisten-Einträge." };
  const existingIds = new Set(existing.map((item) => item.id));
  const seen = new Set();
  const items = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "Checklisten-Eintrag ist ungültig." };
    }
    const text = sanitizeText(entry.text ?? entry.title ?? "", 200);
    if (!text) return { ok: false, error: "Checklisten-Eintrag braucht einen Text." };
    let itemId = typeof entry.id === "string" && existingIds.has(entry.id) && !seen.has(entry.id) ? entry.id : crypto.randomUUID();
    while (seen.has(itemId)) itemId = crypto.randomUUID();
    seen.add(itemId);
    items.push({
      id: itemId,
      text,
      done: entry.done === true || entry.done === 1 || entry.done === "1" ? 1 : 0,
      position: items.length,
    });
  }
  return { ok: true, items, changed: true };
}

function normalizeLabels(raw, current = []) {
  if (raw === undefined) return { ok: true, labels: current };
  if (!Array.isArray(raw)) return { ok: false, error: "Labels müssen eine Liste sein." };
  const labels = [];
  for (const entry of raw) {
    const key = typeof entry === "string" ? entry.trim() : "";
    if (!TODO_LABEL_SET.has(key)) return { ok: false, error: "Unbekanntes Label." };
    if (!labels.includes(key)) labels.push(key);
  }
  return { ok: true, labels };
}

function normalizeDueDate(raw) {
  if (raw === null || raw === undefined || raw === "") return { ok: true, value: null };
  const text = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return { ok: false, error: "Fälligkeitsdatum muss JJJJ-MM-TT sein." };
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    return { ok: false, error: "Fälligkeitsdatum ist kein gültiges Datum." };
  }
  return { ok: true, value: text };
}

function todoRowToJson(row, checklist = []) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    assignee: row.assignee || "",
    due_date: row.due_date || null,
    status: row.status,
    details: row.details || "",
    priority: row.priority || "medium",
    labels: parseLabels(row.labels),
    position: Number(row.position || 0),
    checklist: checklist.map((item) => ({
      id: item.id,
      text: item.text,
      done: Boolean(item.done),
      position: Number(item.position || 0),
    })),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    revision: Number(row.revision || 1),
  };
}

async function checklistByTodo(db, todoIds) {
  const map = new Map();
  if (!todoIds.length) return map;
  // D1 erlaubt max. 100 gebundene Parameter pro Query: in Blöcken von 80 lesen
  // (weiterhin konstant 2 Queries für typische Boards, kein N+1).
  for (let offset = 0; offset < todoIds.length; offset += 80) {
    const chunk = todoIds.slice(offset, offset + 80);
    const placeholders = chunk.map(() => "?").join(",");
    const { results } = await db
      .prepare(
        `SELECT id, todo_id, text, done, position FROM todo_checklist_items
         WHERE todo_id IN (${placeholders}) ORDER BY position ASC, created_at ASC, id ASC`,
      )
      .bind(...chunk)
      .all();
    for (const row of results || []) {
      if (!map.has(row.todo_id)) map.set(row.todo_id, []);
      map.get(row.todo_id).push(row);
    }
  }
  return map;
}

export async function listTodoLists(db) {
  const { results } = await db
    .prepare(
      "SELECT id, title, position, revision, archived_at, archived_from_position, created_at, updated_at FROM todo_lists ORDER BY position ASC, created_at ASC, id ASC",
    )
    .all();
  return (results || []).map((row) => ({
    ...row,
    position: Number(row.position || 0),
    revision: Number(row.revision || 1),
    archived_at: row.archived_at || null,
    archived_from_position: row.archived_from_position === null || row.archived_from_position === undefined ? null : Number(row.archived_from_position),
  }));
}

export async function listTodos(db) {
  const { results } = await db
    .prepare(
      `SELECT id, title, assignee, due_date, status, details, priority, labels, position, revision, created_by, created_at, updated_at
       FROM todos ORDER BY position ASC, created_at ASC, id ASC`,
    )
    .all();
  const rows = results || [];
  const checklists = await checklistByTodo(db, rows.map((row) => row.id));
  return rows.map((row) => todoRowToJson(row, checklists.get(row.id)));
}

export async function findTodoById(db, id) {
  const row = await db
    .prepare(
      `SELECT id, title, assignee, due_date, status, details, priority, labels, position, revision, created_by, created_at, updated_at
       FROM todos WHERE id = ?`,
    )
    .bind(id)
    .first();
  if (!row) return null;
  const checklists = await checklistByTodo(db, [row.id]);
  return todoRowToJson(row, checklists.get(row.id));
}

async function listExists(db, id) {
  return Boolean(await db.prepare("SELECT 1 FROM todo_lists WHERE id = ? AND archived_at IS NULL").bind(id).first());
}

function normalizeTodoInput(patch, current = null) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Todo-Daten." };
  }
  const title = sanitizeText(patch.title ?? current?.title ?? "", 160);
  if (!title) return { ok: false, error: "Titel fehlt." };

  const rawStatus = patch.status ?? patch.list_id ?? patch.listId ?? current?.status ?? "open";
  const status = String(rawStatus);

  const rawPriority = patch.priority ?? current?.priority ?? "medium";
  const priority = String(rawPriority);
  if (!TODO_PRIORITY_SET.has(priority)) return { ok: false, error: "Unbekannte Priorität." };

  const due = normalizeDueDate(patch.due_date ?? patch.dueDate ?? current?.due_date ?? null);
  if (!due.ok) return due;

  const labels = normalizeLabels(patch.labels, current ? parseLabels(current.labels) : []);
  if (!labels.ok) return labels;

  let position = null;
  const rawPosition = patch.position;
  if (rawPosition !== undefined && rawPosition !== null && rawPosition !== "") {
    const parsed = Number(rawPosition);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10000) {
      return { ok: false, error: "Ungültige Position." };
    }
    position = parsed;
  }

  return {
    ok: true,
    todo: {
      title,
      assignee: sanitizeText(patch.assignee ?? current?.assignee ?? "", 80),
      due_date: due.value,
      status,
      details: sanitizeText(patch.details ?? current?.details ?? "", 2000),
      priority,
      labels: labels.labels,
      position,
    },
  };
}

export async function createTodo(db, patch, actorEmail, nowMs = Date.now(), idempotency = null) {
  const normalized = normalizeTodoInput(patch);
  if (!normalized.ok) return normalized;
  const listId = normalized.todo.status;
  if (!(await listExists(db, listId))) return { ok: false, error: "Liste nicht gefunden." };
  const checklist = normalizeChecklist(patch.checklist, []);
  if (!checklist.ok) return checklist;

  const id = crypto.randomUUID();
  const now = nowIso(nowMs);
  const siblings = await db
    .prepare("SELECT id, position FROM todos WHERE status = ? ORDER BY position ASC, created_at ASC, id ASC")
    .bind(listId)
    .all();
  const ordered = (siblings.results || []).map((row) => row.id);
  const insertAt =
    normalized.todo.position === null
      ? ordered.length
      : Math.min(normalized.todo.position, ordered.length);
  const finalOrder = [...ordered.slice(0, insertAt), id, ...ordered.slice(insertAt)];

  // Atomarer Batch: Karte einfügen, Reihenfolge set-basiert über json_each
  // schreiben, Checkliste anlegen und Positionen deterministisch normalisieren.
  const statements = [];
  if (idempotency) {
    statements.push(
      db
        .prepare(
          "INSERT INTO mcp_idempotency (actor, key_hash, tool, target_id, intent_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(idempotency.actor, idempotency.keyHash, idempotency.tool, id, idempotency.intentHash, now),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO todos (id, title, assignee, due_date, status, details, priority, labels, position, revision, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(
        id,
        normalized.todo.title,
        normalized.todo.assignee,
        normalized.todo.due_date,
        listId,
        normalized.todo.details,
        normalized.todo.priority,
        JSON.stringify(normalized.todo.labels),
        insertAt,
        normalizeEmail(actorEmail),
        now,
        now,
      ),
  );
  statements.push(
    db
      .prepare(
        `UPDATE todos
         SET position = (
           SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todos.id
         ), revision = revision + 1
         WHERE status = ? AND id IN (SELECT value FROM json_each(?))
           AND position != (
             SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todos.id
           )`,
      )
      .bind(JSON.stringify(finalOrder), listId, JSON.stringify(finalOrder), JSON.stringify(finalOrder)),
    normalizeTodosStatement(db, listId),
  );
  checklist.items.forEach((item, index) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO todo_checklist_items (id, todo_id, text, done, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(item.id, id, item.text, item.done, index, now, now),
    );
  });
  try {
    await runStatements(db, statements);
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("todo_list_missing")) {
      return { ok: false, error: "Liste nicht gefunden." };
    }
    if (idempotency && /mcp_idempotency|UNIQUE constraint failed|PRIMARY KEY/i.test(message)) {
      return { ok: false, idempotencyConflict: true, error: "Idempotenzschlüssel bereits verwendet." };
    }
    throw error;
  }
  return { ok: true, todo: await findTodoById(db, id) };
}

export async function updateTodo(db, id, patch, nowMs = Date.now()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Todo-Daten." };
  }
  const currentRow = await db
    .prepare(
      `SELECT id, title, assignee, due_date, status, details, priority, labels, position, revision, created_by, created_at, updated_at
       FROM todos WHERE id = ?`,
    )
    .bind(id)
    .first();
  if (!currentRow) return { ok: false, notFound: true, error: "Todo nicht gefunden." };
  const normalized = normalizeTodoInput(patch, currentRow);
  if (!normalized.ok) return normalized;
  const targetList = normalized.todo.status;
  if (!(await listExists(db, targetList))) return { ok: false, error: "Liste nicht gefunden." };
  const currentChecklists = await checklistByTodo(db, [id]);
  const checklist = normalizeChecklist(patch.checklist, currentChecklists.get(id) || []);
  if (!checklist.ok) return checklist;

  const now = nowIso(nowMs);
  const sourceList = currentRow.status;
  const movedList = sourceList !== targetList;
  const explicitlyPositioned = normalized.todo.position !== null;
  const explicitDue = patch.due_date !== undefined || patch.dueDate !== undefined;
  const explicitDetails = patch.details !== undefined;
  const explicitAssignee = patch.assignee !== undefined;
  const explicitPriority = patch.priority !== undefined;
  const explicitLabels = patch.labels !== undefined;
  const explicitTitle = patch.title !== undefined;

  const next = {
    title: explicitTitle ? normalized.todo.title : currentRow.title,
    assignee: explicitAssignee ? normalized.todo.assignee : currentRow.assignee,
    due_date: explicitDue ? normalized.todo.due_date : currentRow.due_date,
    details: explicitDetails ? normalized.todo.details : currentRow.details,
    priority: explicitPriority ? normalized.todo.priority : currentRow.priority,
    labels: explicitLabels ? JSON.stringify(normalized.todo.labels) : currentRow.labels,
  };

  const expectedRevision = patch.expectedRevision ?? patch.revision ?? Number(currentRow.revision || 1);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { ok: false, error: "Ungültige Revision." };
  }

  let finalPosition = Number(currentRow.position || 0);
  const targetOrder = [];
  if (movedList || explicitlyPositioned) {
    const targetRows = await db
      .prepare("SELECT id FROM todos WHERE status = ? AND id != ? ORDER BY position ASC, created_at ASC, id ASC")
      .bind(targetList, id)
      .all();
    const targetIds = (targetRows.results || []).map((row) => row.id);
    finalPosition = explicitlyPositioned
      ? Math.min(normalized.todo.position, targetIds.length)
      : targetIds.length;
    targetOrder.push(...targetIds.slice(0, finalPosition), id, ...targetIds.slice(finalPosition));
  }

  const token = crypto.randomUUID();
  const gateSql = "EXISTS (SELECT 1 FROM todos g WHERE g.id = ? AND g.mutation_token = ?)";
  const gate = () => [id, token];
  const statements = [
    // Atomarer CAS mit eindeutigem Gate-Token. Alle Folgeoperationen sind an
    // dieses Token gebunden: ein CAS-Loser (oder Fehler) ändert nichts anderes.
    db
      .prepare(
        `UPDATE todos
         SET title = ?, assignee = ?, due_date = ?, status = ?, details = ?, priority = ?, labels = ?, position = ?,
             revision = revision + 1, mutation_token = ?, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .bind(
        next.title,
        next.assignee,
        next.due_date,
        targetList,
        next.details,
        next.priority,
        next.labels,
        finalPosition,
        token,
        now,
        id,
        expectedRevision,
      ),
  ];
  if (movedList || explicitlyPositioned) {
    statements.push(
      db
        .prepare(
          `UPDATE todos
           SET position = (
             SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todos.id
           ), revision = revision + 1
           WHERE status = ? AND id IN (SELECT value FROM json_each(?))
             AND ${gateSql}
             AND position != (
               SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todos.id
             )`,
        )
        .bind(JSON.stringify(targetOrder), targetList, JSON.stringify(targetOrder), ...gate(), JSON.stringify(targetOrder)),
      normalizeTodosStatement(db, targetList, { id, token }),
    );
    if (movedList) statements.push(normalizeTodosStatement(db, sourceList, { id, token }));
  }
  if (checklist.changed) {
    const existingIds = new Set((currentChecklists.get(id) || []).map((item) => item.id));
    const keptIds = new Set(checklist.items.map((item) => item.id));
    for (const oldId of existingIds) {
      if (!keptIds.has(oldId)) {
        statements.push(
          db
            .prepare(`DELETE FROM todo_checklist_items WHERE id = ? AND todo_id = ? AND ${gateSql}`)
            .bind(oldId, id, ...gate()),
        );
      }
    }
    checklist.items.forEach((item, index) => {
      if (existingIds.has(item.id)) {
        statements.push(
          db
            .prepare(
              `UPDATE todo_checklist_items SET text = ?, done = ?, position = ?, updated_at = ?
               WHERE id = ? AND todo_id = ? AND ${gateSql}`,
            )
            .bind(item.text, item.done, index, now, item.id, id, ...gate()),
        );
      } else {
        statements.push(
          db
            .prepare(
              `INSERT INTO todo_checklist_items (id, todo_id, text, done, position, created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${gateSql}`,
            )
            .bind(item.id, id, item.text, item.done, index, now, now, ...gate()),
        );
      }
    });
  }
  statements.push(db.prepare("UPDATE todos SET mutation_token = NULL WHERE id = ? AND mutation_token = ?").bind(id, token));
  let results;
  try {
    results = await runStatements(db, statements);
  } catch (error) {
    if (String(error?.message || "").includes("todo_list_missing")) {
      return { ok: false, error: "Liste nicht gefunden." };
    }
    throw error;
  }
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
    const current = await findTodoById(db, id);
    if (!current) return { ok: false, notFound: true, error: "Todo nicht gefunden." };
    return {
      ok: false,
      conflict: true,
      todo: current,
      error: "Todo wurde zwischenzeitlich geändert. Bitte neu laden.",
    };
  }
  const fresh = await findTodoById(db, id);
  if (!fresh) return { ok: false, notFound: true, error: "Todo nicht gefunden." };
  return { ok: true, todo: fresh };
}

export async function deleteTodo(db, id) {
  const existing = await db.prepare("SELECT id, status FROM todos WHERE id = ?").bind(id).first();
  if (!existing) return { ok: true, deleted: false };
  const results = await runStatements(db, [
    db.prepare("DELETE FROM todo_checklist_items WHERE todo_id = ?").bind(id),
    db.prepare("DELETE FROM todos WHERE id = ?").bind(id),
    normalizeTodosStatement(db, existing.status),
  ]);
  const deleted = Number(results?.[1]?.meta?.changes ?? 1) === 1;
  return { ok: true, deleted };
}

// ---------------------------------------------------------------------------
// Todo-Listen
// ---------------------------------------------------------------------------

export async function createTodoList(db, patch, nowMs = Date.now(), idempotency = null) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Listendaten." };
  }
  const title = sanitizeText(patch.title, 60);
  if (!title) return { ok: false, error: "Listenname fehlt." };
  const allLists = await listTodoLists(db);
  const activeLists = allLists.filter((list) => !list.archived_at);
  if (activeLists.length >= TODO_MAX_LISTS) return { ok: false, error: "Zu viele Listen." };
  const id = `list-${crypto.randomUUID()}`;
  const now = nowIso(nowMs);
  let position = activeLists.length;
  if (patch.position !== undefined) {
    const parsed = Number(patch.position);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > TODO_MAX_LISTS) {
      return { ok: false, error: "Ungültige Listenposition." };
    }
    position = Math.min(parsed, activeLists.length);
  }
  const activeOrder = activeLists.map((list) => list.id);
  activeOrder.splice(position, 0, id);
  const order = [...activeOrder, ...allLists.filter((list) => list.archived_at).map((list) => list.id)];
  const statements = [];
  if (idempotency) {
    statements.push(
      db
        .prepare(
          "INSERT INTO mcp_idempotency (actor, key_hash, tool, target_id, intent_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(idempotency.actor, idempotency.keyHash, idempotency.tool, id, idempotency.intentHash, now),
    );
  }
  statements.push(
    db
      .prepare("INSERT INTO todo_lists (id, title, position, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
      .bind(id, title, position, now, now),
    db
      .prepare(
        `UPDATE todo_lists
         SET position = (
           SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todo_lists.id
         ), revision = revision + 1
         WHERE id IN (SELECT value FROM json_each(?))
           AND position != (
             SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todo_lists.id
           )`,
      )
      .bind(JSON.stringify(order), JSON.stringify(order), JSON.stringify(order)),
    normalizeListsStatement(db),
  );
  try {
    await runStatements(db, statements);
  } catch (error) {
    const message = String(error?.message || "");
    if (idempotency && /mcp_idempotency|UNIQUE constraint failed|PRIMARY KEY/i.test(message)) {
      return { ok: false, idempotencyConflict: true, error: "Idempotenzschlüssel bereits verwendet." };
    }
    throw error;
  }
  return { ok: true, list: (await listTodoLists(db)).find((list) => list.id === id) };
}

export async function updateTodoList(db, id, patch, nowMs = Date.now()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Listendaten." };
  }
  const lists = await listTodoLists(db);
  const current = lists.find((list) => list.id === id);
  if (!current) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
  const now = nowIso(nowMs);

  let title = current.title;
  if (patch.title !== undefined) {
    title = sanitizeText(patch.title, 60);
    if (!title) return { ok: false, error: "Listenname fehlt." };
  }

  const currentActiveIndex = lists.filter((list) => !list.archived_at).findIndex((list) => list.id === id);
  let archivedAt = current.archived_at;
  let archivedFromPosition = current.archived_from_position ?? null;
  if (patch.archived !== undefined) {
    const wantArchived = patch.archived === true || patch.archived === 1 || patch.archived === "1";
    if (wantArchived && !archivedAt) {
      const otherActive = lists.filter((list) => list.id !== id && !list.archived_at);
      if (!otherActive.length) return { ok: false, error: "Mindestens eine Liste muss aktiv bleiben." };
      archivedAt = now;
      archivedFromPosition = Math.max(0, currentActiveIndex);
    } else if (!wantArchived) {
      archivedAt = null;
    }
  }

  const activeOthers = lists.filter((list) => list.id !== id && !list.archived_at).map((list) => list.id);
  const archivedOthers = lists.filter((list) => list.id !== id && list.archived_at).map((list) => list.id);
  let requestedPosition = null;
  if (patch.position !== undefined) {
    const parsed = Number(patch.position);
    const limit = archivedAt ? archivedOthers.length : activeOthers.length;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > limit) {
      return { ok: false, error: "Ungültige Listenposition." };
    }
    requestedPosition = parsed;
  }
  let order;
  if (!archivedAt) {
    const restoredIndex = Number.isInteger(archivedFromPosition) ? archivedFromPosition : Math.max(0, currentActiveIndex);
    const fallbackIndex = archivedAt !== null || archivedFromPosition !== null ? restoredIndex : Math.max(0, currentActiveIndex);
    const targetIndex = requestedPosition === null ? Math.min(Math.max(0, fallbackIndex), activeOthers.length) : requestedPosition;
    activeOthers.splice(targetIndex, 0, id);
    order = [...activeOthers, ...archivedOthers];
  } else {
    const targetIndex = requestedPosition === null ? archivedOthers.length : requestedPosition;
    archivedOthers.splice(targetIndex, 0, id);
    order = [...activeOthers, ...archivedOthers];
  }
  const position = order.indexOf(id);
  const reorder = lists.some((list) => list.position !== order.indexOf(list.id));

  const expectedRevision = patch.expectedRevision ?? patch.revision ?? current.revision;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { ok: false, error: "Ungültige Revision." };
  }
  const token = crypto.randomUUID();
  const statements = [
    db
      .prepare(
        `UPDATE todo_lists
         SET title = ?, position = ?, archived_at = ?, archived_from_position = ?, revision = revision + 1, mutation_token = ?, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .bind(title, position, archivedAt, archivedFromPosition, token, now, id, expectedRevision),
  ];
  if (reorder) {
    statements.push(
      db
        .prepare(
          `UPDATE todo_lists
           SET position = (
             SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todo_lists.id
           ), revision = revision + 1
           WHERE id IN (SELECT value FROM json_each(?))
             AND EXISTS (SELECT 1 FROM todo_lists g WHERE g.id = ? AND g.mutation_token = ?)
             AND position != (
               SELECT CAST(json_each.key AS INTEGER) FROM json_each(?) WHERE json_each.value = todo_lists.id
             )`,
        )
        .bind(JSON.stringify(order), JSON.stringify(order), id, token, JSON.stringify(order)),
      normalizeListsStatement(db, { id, token }),
    );
  }
  statements.push(db.prepare("UPDATE todo_lists SET mutation_token = NULL WHERE id = ? AND mutation_token = ?").bind(id, token));
  const results = await runStatements(db, statements);
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
    const fresh = (await listTodoLists(db)).find((list) => list.id === id) || null;
    if (!fresh) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
    return {
      ok: false,
      conflict: true,
      list: fresh,
      error: "Liste wurde zwischenzeitlich geändert. Bitte neu laden.",
    };
  }
  return { ok: true, list: (await listTodoLists(db)).find((list) => list.id === id) };
}

export async function deleteTodoList(db, id, nowMs = Date.now()) {
  const lists = await listTodoLists(db);
  const current = lists.find((list) => list.id === id);
  if (!current) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
  const activeLists = lists.filter((list) => !list.archived_at);
  if (!current.archived_at && activeLists.length <= 1) {
    return { ok: false, error: "Mindestens eine Liste muss bestehen bleiben." };
  }
  if (lists.length <= 1) return { ok: false, error: "Mindestens eine Liste muss bestehen bleiben." };
  const now = nowIso(nowMs);
  // Ziel wird innerhalb des Batches live gewählt; Trigger erzwingen zusätzlich,
  // dass weder Karten in gelöschten Listen noch eine leere Listenmenge entstehen.
  const targetSubquery =
    "(SELECT id FROM todo_lists WHERE id != ? AND archived_at IS NULL ORDER BY position ASC, created_at ASC, id ASC LIMIT 1)";
  let results;
  try {
    results = await runStatements(db, [
      db
        .prepare(
          `UPDATE todos
           SET position = position + (SELECT COUNT(*) FROM todos WHERE status = ${targetSubquery})
           WHERE status = ? AND EXISTS (SELECT 1 FROM todo_lists WHERE id != ?)`,
        )
        .bind(id, id, id),
      db
        .prepare(
          `UPDATE todos
           SET status = ${targetSubquery}, revision = revision + 1, updated_at = ?
           WHERE status = ? AND EXISTS (SELECT 1 FROM todo_lists WHERE id != ?)`,
        )
        .bind(id, now, id, id),
      db.prepare(NORMALIZE_ALL_TODOS_SQL),
      db.prepare("DELETE FROM todo_lists WHERE id = ? AND (SELECT COUNT(*) FROM todo_lists) > 1").bind(id),
      db.prepare(NORMALIZE_LISTS_SQL),
    ]);
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("last_todo_list")) {
      return { ok: false, error: "Mindestens eine Liste muss bestehen bleiben." };
    }
    if (message.includes("todo_list_missing")) {
      return { ok: false, notFound: true, error: "Liste nicht gefunden." };
    }
    throw error;
  }
  const movedCards = Number(results?.[1]?.meta?.changes ?? 0);
  if (Number(results?.[3]?.meta?.changes ?? 0) !== 1) {
    const stillExists = (await listTodoLists(db)).some((list) => list.id === id);
    if (stillExists) return { ok: false, error: "Mindestens eine Liste muss bestehen bleiben." };
    return { ok: false, notFound: true, error: "Liste nicht gefunden." };
  }
  const remaining = await listTodoLists(db);
  return { ok: true, movedCards, targetListId: (remaining.find((list) => !list.archived_at) || remaining[0])?.id ?? null };
}

export async function getStats(db) {
  const { results: rows } = await db
    .prepare(
      `SELECT r.attendance, r.camping, r.food_preference, r.food_notes, r.guests_count, r.adults, r.children
       FROM registrations r
       JOIN invitations i ON i.id = r.invitation_id
       WHERE i.revoked_at IS NULL`,
    )
    .all();
  const invitations = await db
    .prepare("SELECT COUNT(*) AS count, SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked FROM invitations")
    .first();

  const stats = {
    invitations: Number(invitations?.count || 0),
    revoked: Number(invitations?.revoked || 0),
    accepted: 0,
    acceptedPeople: 0,
    acceptedAdults: 0,
    acceptedChildren: 0,
    declined: 0,
    undecided: 0,
    camping: 0,
    campingTypes: { zelt: 0, camper: 0, wohnwagen: 0, halle: 0, ohne: 0, noch_offen: 0 },
    foodTypes: { alles: 0, vegetarisch: 0, vegan: 0, sonstiges: 0, noch_offen: 0 },
    dietaryNotesCount: 0,
  };

  for (const row of rows || []) {
    const people = Math.max(1, Number(row.guests_count || 1));
    if (row.attendance === "zugesagt") {
      stats.accepted += 1;
      stats.acceptedPeople += people;
      stats.acceptedAdults += Number(row.adults || 1);
      stats.acceptedChildren += Number(row.children || 0);
      const campKey = row.camping || "noch_offen";
      stats.campingTypes[campKey] = (stats.campingTypes[campKey] || 0) + 1;
      if (!["noch_offen", "ohne"].includes(campKey)) stats.camping += 1;
      const foodKey = row.food_preference || "noch_offen";
      stats.foodTypes[foodKey] = (stats.foodTypes[foodKey] || 0) + 1;
      if (String(row.food_notes || "").trim()) stats.dietaryNotesCount += 1;
    } else if (row.attendance === "abgesagt") {
      stats.declined += 1;
    } else {
      stats.undecided += 1;
    }
  }

  return stats;
}
