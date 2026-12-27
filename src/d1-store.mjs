import { normalizeEmail, sanitizeText } from "./web-security.mjs";

export const DEFAULT_EVENT = {
  name: "Seeten-Festival",
  claim: "Camping. Disco. Halle.",
  description:
    "Vier Tage privates Festival für rund 100 Freunde: Zelten, Musik und der linke, nördliche Hallenteil als wetterfeste Party-Location.",
  dates: "Donnerstag, 29. Juli – Sonntag, 1. August 2027",
  location: "Remseder Straße 21, 49196 Bad Laer",
  locationDetail: "Linker Teil der Halle (nördlich) · Party-Location · wetterunabhängig",
  capacity: 100,
  registrationOpen: true,
  invitationOnly: false,
  publicNote: "Privates Festival ohne Eintritt – Party-Location ist der linke, nördliche Hallenteil. Einfach per E-Mail-Code anmelden.",
  privateInfo: "Treffpunkt und Party-Location ist der linke Teil der Halle an der Remseder Straße 21 (links, wenn man davorsteht, auf der Karte nördlich). So feiern wir komplett wetterunabhängig.",
  contactEmail: "",
};

export function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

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

export async function getEvent(db) {
  const stored = (await getSetting(db, "event", {})) || {};
  const merged = { ...DEFAULT_EVENT, ...stored };
  delete merged.price;
  return merged;
}

function clampCapacity(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return 100;
  return Math.min(number, 10000);
}

export async function saveEvent(db, patch, nowMs = Date.now()) {
  const current = await getEvent(db);
  const pick = (key, maxLength) => {
    if (patch[key] === undefined) return current[key];
    const value = sanitizeText(patch[key], maxLength);
    return value || current[key];
  };
  const next = {
    name: pick("name", 80),
    claim: pick("claim", 120),
    description: pick("description", 600),
    dates: pick("dates", 120),
    location: pick("location", 160),
    locationDetail: pick("locationDetail", 160),
    capacity: clampCapacity(patch.capacity ?? current.capacity),
    registrationOpen: patch.registrationOpen === undefined ? current.registrationOpen : Boolean(patch.registrationOpen),
    invitationOnly: patch.invitationOnly === undefined ? current.invitationOnly : Boolean(patch.invitationOnly),
    publicNote: pick("publicNote", 300),
    privateInfo: String(patch.privateInfo ?? current.privateInfo ?? "").slice(0, 4000),
    contactEmail: normalizeEmail(patch.contactEmail ?? current.contactEmail),
  };
  await setSetting(db, "event", next, nowMs);
  return next;
}

export async function ensureOwner(db, email, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const existing = await db.prepare("SELECT id, role FROM admins WHERE email = ?").bind(normalized).first();
  if (existing) return;
  const now = nowIso(nowMs);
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
              i.created_at, i.updated_at, i.last_login_at,
              r.display_name, r.attendance, r.camping, r.food_preference, r.food_notes,
              r.arrival, r.departure, r.guests_count, r.notes, r.privacy_accepted_at,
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
  await db
    .prepare(
      `INSERT INTO invitations
        (id, email, name, code_hash, code_hint, code_issued_at, expires_at, revoked_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .bind(id, normalized, cleanName, codeHash, codeHint, now, expiresAt, normalizeEmail(actorEmail), now, now)
    .run();
  await db
    .prepare(
      "INSERT INTO registrations (id, invitation_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(crypto.randomUUID(), id, cleanName, now, now)
    .run();
  return { id, email: normalized, name: cleanName };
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

export async function createLoginCode(db, { email, codeHash, expiresAt }, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  const now = nowIso(nowMs);
  const id = crypto.randomUUID();
  // Clean up expired codes for this email
  await db.prepare("DELETE FROM login_codes WHERE email = ? AND (expires_at <= ? OR consumed_at IS NOT NULL)").bind(normalized, now).run();
  await db
    .prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
    .bind(id, normalized, codeHash, expiresAt, now)
    .run();
  return id;
}

export async function findActiveLoginCodes(db, email, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  const now = nowIso(nowMs);
  const { results } = await db
    .prepare(
      "SELECT id, email, code_hash, expires_at FROM login_codes WHERE email = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 5",
    )
    .bind(normalized, now)
    .all();
  return results || [];
}

export async function consumeLoginCode(db, id, nowMs = Date.now()) {
  await db.prepare("UPDATE login_codes SET consumed_at = ? WHERE id = ?").bind(nowIso(nowMs), id).run();
}

export async function getRegistrationByInvitation(db, invitationId) {
  return db.prepare("SELECT * FROM registrations WHERE invitation_id = ?").bind(invitationId).first();
}

export async function saveRegistration(db, invitationId, patch, nowMs = Date.now()) {
  const allowedAttendance = new Set(["noch_offen", "zugesagt", "abgesagt"]);
  const allowedCamping = new Set(["noch_offen", "zelt", "camper", "wohnwagen", "halle", "ohne"]);
  const allowedFood = new Set(["noch_offen", "alles", "vegetarisch", "vegan", "sonstiges"]);

  const attendance = allowedAttendance.has(patch.attendance) ? patch.attendance : "noch_offen";
  const camping = allowedCamping.has(patch.camping) ? patch.camping : "noch_offen";
  const foodPreference = allowedFood.has(patch.food_preference) ? patch.food_preference : "noch_offen";
  const guestsCount = Math.max(1, Math.min(10, Number.parseInt(patch.guests_count ?? 1, 10) || 1));
  const now = nowIso(nowMs);

  await db
    .prepare(
      `UPDATE registrations
       SET display_name = ?, attendance = ?, camping = ?, food_preference = ?, food_notes = ?,
           arrival = ?, departure = ?, guests_count = ?, notes = ?,
           privacy_accepted_at = COALESCE(privacy_accepted_at, ?), updated_at = ?
       WHERE invitation_id = ?`,
    )
    .bind(
      sanitizeText(patch.display_name, 80),
      attendance,
      camping,
      foodPreference,
      sanitizeText(patch.food_notes, 300),
      sanitizeText(patch.arrival, 40),
      sanitizeText(patch.departure, 40),
      guestsCount,
      sanitizeText(patch.notes, 500),
      patch.privacyAccepted ? now : null,
      now,
      invitationId,
    )
    .run();
  return getRegistrationByInvitation(db, invitationId);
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

export async function touchSession(db, tokenHash, nowMs = Date.now()) {
  await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").bind(nowIso(nowMs), tokenHash).run();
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

export async function rateLimitHit(db, bucket, limit, windowMs, nowMs = Date.now()) {
  const row = await db.prepare("SELECT attempts, reset_at FROM rate_limits WHERE bucket = ?").bind(bucket).first();
  if (!row || new Date(row.reset_at).getTime() <= nowMs) {
    const resetAt = new Date(nowMs + windowMs).toISOString();
    await db
      .prepare(
        "INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = 1, reset_at = excluded.reset_at",
      )
      .bind(bucket, resetAt)
      .run();
    return { allowed: true, remaining: limit - 1, retryAfter: 0 };
  }
  const attempts = Number(row.attempts) + 1;
  await db.prepare("UPDATE rate_limits SET attempts = ? WHERE bucket = ?").bind(attempts, bucket).run();
  const retryAfter = Math.max(1, Math.ceil((new Date(row.reset_at).getTime() - nowMs) / 1000));
  return { allowed: attempts <= limit, remaining: Math.max(0, limit - attempts), retryAfter };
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
// Admin sessions (Google OAuth) + OAuth states
// ---------------------------------------------------------------------------

export async function createAdminSession(
  db,
  { tokenHash, adminId, email, authMethod = "google", expiresAt },
  nowMs = Date.now(),
) {
  const now = nowIso(nowMs);
  await db
    .prepare(
      `INSERT INTO admin_sessions (token_hash, admin_id, email, auth_method, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(tokenHash, adminId, normalizeEmail(email), authMethod, expiresAt, now, now)
    .run();
}

export async function findAdminSession(db, tokenHash, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const row = await db
    .prepare(
      `SELECT s.token_hash, s.admin_id, s.email, s.auth_method, s.expires_at, s.last_seen_at,
              a.role, a.active
       FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND a.active = 1`,
    )
    .bind(tokenHash, now)
    .first();
  return row || null;
}

export async function touchAdminSession(db, tokenHash, nowMs = Date.now()) {
  await db.prepare("UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?").bind(nowIso(nowMs), tokenHash).run();
}

export async function deleteAdminSession(db, tokenHash) {
  await db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function deleteAdminSessionsForAdmin(db, adminId) {
  await db.prepare("DELETE FROM admin_sessions WHERE admin_id = ?").bind(adminId).run();
}

export async function createOAuthState(
  db,
  { stateHash, csrfHash, nonce, codeVerifier, redirectUri, expiresAt },
  nowMs = Date.now(),
) {
  const now = nowIso(nowMs);
  // Opportunistic cleanup of expired states.
  await db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(now).run();
  await db
    .prepare(
      `INSERT INTO oauth_states (state_hash, csrf_hash, nonce, code_verifier, redirect_uri, created_at, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(stateHash, csrfHash, nonce, codeVerifier, redirectUri, now, expiresAt)
    .run();
}

export async function consumeOAuthState(db, stateHash, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const row = await db
    .prepare(
      "SELECT state_hash, csrf_hash, nonce, code_verifier, redirect_uri, expires_at, consumed_at FROM oauth_states WHERE state_hash = ?",
    )
    .bind(stateHash)
    .first();
  if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= nowMs) return null;
  const result = await db
    .prepare("UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL")
    .bind(now, stateHash)
    .run();
  if (!result?.meta || Number(result.meta.changes || 0) !== 1) return null;
  return row;
}

export async function createAdminInviteToken(
  db,
  { tokenHash, email, expiresAt, createdBy },
  nowMs = Date.now(),
) {
  const now = nowIso(nowMs);
  await db
    .prepare(
      `INSERT INTO admin_invite_tokens (token_hash, email, expires_at, consumed_at, created_by, created_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .bind(tokenHash, normalizeEmail(email), expiresAt, normalizeEmail(createdBy), now)
    .run();
}

export async function consumeAdminInviteToken(db, tokenHash, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const row = await db
    .prepare("SELECT token_hash, email, expires_at, consumed_at FROM admin_invite_tokens WHERE token_hash = ?")
    .bind(tokenHash)
    .first();
  if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= nowMs) return null;
  const result = await db
    .prepare("UPDATE admin_invite_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL")
    .bind(now, tokenHash)
    .run();
  if (!result?.meta || Number(result.meta.changes || 0) !== 1) return null;
  return row;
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
       WHERE i.revoked_at IS NULL AND i.email IS NOT NULL AND i.email <> '' ${filter}
       ORDER BY i.created_at ASC`,
    )
    .all();
  return (results || []).map((row) => ({ ...row, email: normalizeEmail(row.email) }));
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
              r.food_notes, r.arrival, r.departure, r.guests_count, r.notes, r.privacy_accepted_at,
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
    guestsCount: Number(row.guests_count || 1),
    notes: row.notes || "",
    privacyAcceptedAt: row.privacy_accepted_at || null,
    createdAt: row.registration_created_at || null,
    updatedAt: row.registration_updated_at || null,
  }));
}

const TODO_STATUSES = new Set(["open", "doing", "done"]);
const TODO_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);

function normalizeTodoInput(patch, current = {}) {
  const title = sanitizeText(patch.title ?? current.title ?? "", 160);
  if (!title) return { ok: false, error: "Titel fehlt." };
  const status = TODO_STATUSES.has(patch.status) ? patch.status : current.status || "open";
  const priority = TODO_PRIORITIES.has(patch.priority) ? patch.priority : current.priority || "medium";
  let dueDate = null;
  const rawDue = patch.due_date ?? patch.dueDate ?? current.due_date;
  if (rawDue) {
    const text = String(rawDue).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) dueDate = text;
    else return { ok: false, error: "Fälligkeitsdatum muss JJJJ-MM-TT sein." };
  }
  return {
    ok: true,
    todo: {
      title,
      assignee: sanitizeText(patch.assignee ?? current.assignee ?? "", 80),
      due_date: dueDate,
      status,
      details: sanitizeText(patch.details ?? current.details ?? "", 2000),
      priority,
    },
  };
}

export async function listTodos(db) {
  const { results } = await db
    .prepare(
      `SELECT id, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at
       FROM todos ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, due_date IS NULL, due_date ASC, created_at DESC`,
    )
    .all();
  return results || [];
}

export async function findTodoById(db, id) {
  return db.prepare("SELECT * FROM todos WHERE id = ?").bind(id).first();
}

export async function createTodo(db, patch, actorEmail, nowMs = Date.now()) {
  const normalized = normalizeTodoInput(patch);
  if (!normalized.ok) return normalized;
  const id = crypto.randomUUID();
  const now = nowIso(nowMs);
  await db
    .prepare(
      `INSERT INTO todos (id, title, assignee, due_date, status, details, priority, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      normalized.todo.title,
      normalized.todo.assignee,
      normalized.todo.due_date,
      normalized.todo.status,
      normalized.todo.details,
      normalized.todo.priority,
      normalizeEmail(actorEmail),
      now,
      now,
    )
    .run();
  return { ok: true, todo: await findTodoById(db, id) };
}

export async function updateTodo(db, id, patch, nowMs = Date.now()) {
  const current = await findTodoById(db, id);
  if (!current) return { ok: false, notFound: true, error: "Todo nicht gefunden." };
  const normalized = normalizeTodoInput(patch, current);
  if (!normalized.ok) return normalized;
  await db
    .prepare(
      `UPDATE todos SET title = ?, assignee = ?, due_date = ?, status = ?, details = ?, priority = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(
      normalized.todo.title,
      normalized.todo.assignee,
      normalized.todo.due_date,
      normalized.todo.status,
      normalized.todo.details,
      normalized.todo.priority,
      nowIso(nowMs),
      id,
    )
    .run();
  return { ok: true, todo: await findTodoById(db, id) };
}

export async function deleteTodo(db, id) {
  const result = await db.prepare("DELETE FROM todos WHERE id = ?").bind(id).run();
  return { ok: true, deleted: Number(result?.meta?.changes || 0) > 0 };
}

export async function getStats(db) {
  const { results: rows } = await db
    .prepare(
      `SELECT r.attendance, r.camping, r.food_preference, r.food_notes, r.guests_count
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

  const event = await getEvent(db);
  stats.capacity = event.capacity;
  stats.spotsLeft = Math.max(0, event.capacity - stats.acceptedPeople);
  return stats;
}
