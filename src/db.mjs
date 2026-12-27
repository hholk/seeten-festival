import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeEmail, sanitizeText } from "./security.mjs";

const DEFAULT_EVENT = {
  name: "Seeten-Festival",
  claim: "Camping. Disco. See.",
  description:
    "Ein Wochenende am Wasser für rund 100 Menschen: Zelte aufbauen, zusammen feiern und die Nacht zum Tag machen.",
  dates: "",
  location: "",
  price: "",
  capacity: 100,
  registrationOpen: true,
  invitationOnly: true,
  publicNote: "Termin und Ort werden noch bekannt gegeben.",
  privateInfo: "",
  contactEmail: "",
};

export function openDatabase(path) {
  if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admins (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('owner','admin')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      code_hash TEXT NOT NULL,
      code_hint TEXT NOT NULL DEFAULT '',
      code_issued_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS registrations (
      id TEXT PRIMARY KEY,
      invitation_id TEXT NOT NULL UNIQUE REFERENCES invitations(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL DEFAULT '',
      attendance TEXT NOT NULL DEFAULT 'noch_offen' CHECK (attendance IN ('noch_offen','zugesagt','abgesagt')),
      camping TEXT NOT NULL DEFAULT 'noch_offen' CHECK (camping IN ('noch_offen','zelt','wohnwagen','camper','ohne')),
      arrival TEXT NOT NULL DEFAULT '',
      departure TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      privacy_accepted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      invitation_id TEXT NOT NULL REFERENCES invitations(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rate_limits (
      bucket TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      reset_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  const existing = db.prepare("SELECT value FROM settings WHERE key = 'event'").get();
  if (!existing) {
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('event', ?, ?)").run(
      JSON.stringify(DEFAULT_EVENT),
      now,
    );
  }
  return db;
}

export function nowIso() {
  return new Date().toISOString();
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setSetting(db, key, value) {
  const now = nowIso();
  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, JSON.stringify(value), now);
}

export function getEvent(db) {
  return { ...DEFAULT_EVENT, ...(getSetting(db, "event", {}) || {}) };
}

export function saveEvent(db, patch) {
  const current = getEvent(db);
  const next = {
    ...current,
    name: sanitizeText(patch.name ?? current.name, 80) || DEFAULT_EVENT.name,
    claim: sanitizeText(patch.claim ?? current.claim, 120),
    description: sanitizeText(patch.description ?? current.description, 600),
    dates: sanitizeText(patch.dates ?? current.dates, 120),
    location: sanitizeText(patch.location ?? current.location, 160),
    price: sanitizeText(patch.price ?? current.price, 120),
    capacity: clampCapacity(patch.capacity ?? current.capacity),
    registrationOpen: patch.registrationOpen === undefined ? current.registrationOpen : Boolean(patch.registrationOpen),
    invitationOnly: patch.invitationOnly === undefined ? current.invitationOnly : Boolean(patch.invitationOnly),
    publicNote: sanitizeText(patch.publicNote ?? current.publicNote, 300),
    privateInfo: String(patch.privateInfo ?? current.privateInfo ?? "").slice(0, 4000),
    contactEmail: normalizeEmail(patch.contactEmail ?? current.contactEmail),
  };
  setSetting(db, "event", next);
  return next;
}

function clampCapacity(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return 100;
  return Math.min(number, 10000);
}

export function ensureOwner(db, email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const existing = db.prepare("SELECT id, role FROM admins WHERE email = ?").get(normalized);
  if (existing) return;
  const now = nowIso();
  db.prepare(
    "INSERT INTO admins (id, email, role, active, created_at, created_by, updated_at) VALUES (?, ?, 'owner', 1, ?, 'system', ?)",
  ).run(randomUUID(), normalized, now, now);
}

export function findAdminByEmail(db, email) {
  return db.prepare("SELECT id, email, role, active, created_at, created_by FROM admins WHERE email = ?").get(normalizeEmail(email));
}

export function listAdmins(db) {
  return db
    .prepare("SELECT id, email, role, active, created_at, created_by, updated_at FROM admins ORDER BY role DESC, email")
    .all()
    .map((row) => ({ ...row, active: Boolean(row.active) }));
}

export function addAdmin(db, email, actorEmail) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, error: "E-Mail fehlt." };
  const existing = findAdminByEmail(db, normalized);
  const now = nowIso();
  if (existing) {
    db.prepare("UPDATE admins SET active = 1, updated_at = ? WHERE id = ?").run(now, existing.id);
    return { ok: true, id: existing.id, reactivated: true };
  }
  const id = randomUUID();
  db.prepare(
    "INSERT INTO admins (id, email, role, active, created_at, created_by, updated_at) VALUES (?, ?, 'admin', 1, ?, ?, ?)",
  ).run(id, normalized, now, normalizeEmail(actorEmail), now);
  return { ok: true, id, reactivated: false };
}

export function deactivateAdmin(db, id, actorEmail) {
  const row = db.prepare("SELECT id, email, role, active FROM admins WHERE id = ?").get(id);
  if (!row) return { ok: false, error: "Admin nicht gefunden." };
  if (row.role === "owner" || row.email === normalizeEmail(actorEmail)) {
    return { ok: false, error: "Der Owner oder der aktuelle Zugang kann nicht entfernt werden." };
  }
  db.prepare("UPDATE admins SET active = 0, updated_at = ? WHERE id = ?").run(nowIso(), id);
  return { ok: true };
}

export function listInvitations(db) {
  return db
    .prepare(
      `SELECT i.id, i.email, i.name, i.code_hint, i.code_issued_at, i.expires_at, i.revoked_at,
              i.created_at, i.updated_at, i.last_login_at,
              r.display_name, r.attendance, r.camping, r.arrival, r.departure, r.notes, r.privacy_accepted_at, r.updated_at AS registration_updated_at
       FROM invitations i
       LEFT JOIN registrations r ON r.invitation_id = i.id
       ORDER BY i.created_at DESC`,
    )
    .all();
}

export function findInvitationByEmail(db, email) {
  return db
    .prepare("SELECT * FROM invitations WHERE email = ?")
    .get(normalizeEmail(email));
}

export function findInvitationById(db, id) {
  return db.prepare("SELECT * FROM invitations WHERE id = ?").get(id);
}

export function createInvitation(db, { email, name = "", codeHash, codeHint = "", expiresAt = null, actorEmail }) {
  const normalized = normalizeEmail(email);
  const now = nowIso();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO invitations
      (id, email, name, code_hash, code_hint, code_issued_at, expires_at, revoked_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(id, normalized, sanitizeText(name, 80), codeHash, codeHint, now, expiresAt, normalizeEmail(actorEmail), now, now);
  db.prepare(
    "INSERT INTO registrations (id, invitation_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(randomUUID(), id, sanitizeText(name, 80), now, now);
  return { id, email: normalized, name: sanitizeText(name, 80) };
}

export function updateInvitationMeta(db, id, { name, expiresAt }) {
  const now = nowIso();
  db.prepare("UPDATE invitations SET name = ?, expires_at = ?, updated_at = ? WHERE id = ?").run(
    sanitizeText(name, 80),
    expiresAt || null,
    now,
    id,
  );
}

export function rotateInvitationCode(db, id, codeHash, codeHint) {
  const now = nowIso();
  db.prepare(
    "UPDATE invitations SET code_hash = ?, code_hint = ?, code_issued_at = ?, updated_at = ? WHERE id = ?",
  ).run(codeHash, codeHint, now, now, id);
  db.prepare("DELETE FROM sessions WHERE invitation_id = ?").run(id);
}

export function revokeInvitation(db, id) {
  const now = nowIso();
  db.prepare("UPDATE invitations SET revoked_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
  db.prepare("DELETE FROM sessions WHERE invitation_id = ?").run(id);
}

export function restoreInvitation(db, id) {
  db.prepare("UPDATE invitations SET revoked_at = NULL, updated_at = ? WHERE id = ?").run(nowIso(), id);
}

export function deleteInvitation(db, id) {
  db.prepare("DELETE FROM invitations WHERE id = ?").run(id);
}

export function getRegistrationByInvitation(db, invitationId) {
  return db.prepare("SELECT * FROM registrations WHERE invitation_id = ?").get(invitationId);
}

export function saveRegistration(db, invitationId, patch) {
  const allowedAttendance = new Set(["noch_offen", "zugesagt", "abgesagt"]);
  const allowedCamping = new Set(["noch_offen", "zelt", "wohnwagen", "camper", "ohne"]);
  const attendance = allowedAttendance.has(patch.attendance) ? patch.attendance : "noch_offen";
  const camping = allowedCamping.has(patch.camping) ? patch.camping : "noch_offen";
  const now = nowIso();
  db.prepare(
    `UPDATE registrations
     SET display_name = ?, attendance = ?, camping = ?, arrival = ?, departure = ?, notes = ?,
         privacy_accepted_at = COALESCE(privacy_accepted_at, ?), updated_at = ?
     WHERE invitation_id = ?`,
  ).run(
    sanitizeText(patch.display_name, 80),
    attendance,
    camping,
    sanitizeText(patch.arrival, 40),
    sanitizeText(patch.departure, 40),
    sanitizeText(patch.notes, 500),
    patch.privacyAccepted ? now : null,
    now,
    invitationId,
  );
  return getRegistrationByInvitation(db, invitationId);
}

export function createSession(db, tokenHash, invitationId, expiresAt) {
  const now = nowIso();
  db.prepare(
    "INSERT INTO sessions (token_hash, invitation_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
  ).run(tokenHash, invitationId, expiresAt, now, now);
}

export function findSession(db, tokenHash) {
  const now = nowIso();
  const row = db
    .prepare(
      `SELECT s.token_hash, s.invitation_id, s.expires_at, s.last_seen_at,
              i.email, i.name, i.revoked_at, i.expires_at AS invitation_expires_at
       FROM sessions s JOIN invitations i ON i.id = s.invitation_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND i.revoked_at IS NULL`,
    )
    .get(tokenHash, now);
  return row || null;
}

export function touchSession(db, tokenHash) {
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(nowIso(), tokenHash);
}

export function deleteSession(db, tokenHash) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
}

export function deleteExpiredSessions(db) {
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso());
}

export function cleanupRateLimits(db) {
  db.prepare("DELETE FROM rate_limits WHERE reset_at <= ?").run(nowIso());
}

export function rateLimitHit(db, bucket, limit, windowMs) {
  const now = Date.now();
  const row = db.prepare("SELECT attempts, reset_at FROM rate_limits WHERE bucket = ?").get(bucket);
  if (!row || new Date(row.reset_at).getTime() <= now) {
    const resetAt = new Date(now + windowMs).toISOString();
    db.prepare(
      "INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET attempts = 1, reset_at = excluded.reset_at",
    ).run(bucket, resetAt);
    return { allowed: true, remaining: limit - 1, retryAfter: 0 };
  }
  const attempts = row.attempts + 1;
  db.prepare("UPDATE rate_limits SET attempts = ? WHERE bucket = ?").run(attempts, bucket);
  const retryAfter = Math.max(1, Math.ceil((new Date(row.reset_at).getTime() - now) / 1000));
  return { allowed: attempts <= limit, remaining: Math.max(0, limit - attempts), retryAfter };
}

export function logAudit(db, actor, action, target = null) {
  db.prepare("INSERT INTO audit_log (actor, action, target, created_at) VALUES (?, ?, ?, ?)").run(
    String(actor || "system"),
    String(action),
    target ? String(target) : null,
    nowIso(),
  );
}

export function listAudit(db, limit = 50) {
  return db
    .prepare("SELECT id, actor, action, target, created_at FROM audit_log ORDER BY id DESC LIMIT ?")
    .all(limit);
}

export function getStats(db) {
  const rows = db
    .prepare("SELECT attendance, camping, COUNT(*) AS count FROM registrations GROUP BY attendance, camping")
    .all();
  const invitations = db
    .prepare("SELECT COUNT(*) AS count, SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked FROM invitations")
    .get();
  const stats = {
    invitations: Number(invitations.count || 0),
    revoked: Number(invitations.revoked || 0),
    accepted: 0,
    declined: 0,
    undecided: 0,
    camping: 0,
    campingTypes: {},
  };
  for (const row of rows) {
    const count = Number(row.count);
    if (row.attendance === "zugesagt") stats.accepted += count;
    else if (row.attendance === "abgesagt") stats.declined += count;
    else stats.undecided += count;
    if (row.camping && !["noch_offen", "ohne"].includes(row.camping)) stats.camping += count;
    stats.campingTypes[row.camping] = (stats.campingTypes[row.camping] || 0) + count;
  }
  const event = getEvent(db);
  stats.capacity = event.capacity;
  stats.spotsLeft = Math.max(0, event.capacity - stats.accepted);
  return stats;
}
