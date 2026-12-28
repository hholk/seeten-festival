import { normalizeEmail, sanitizeText } from "./web-security.mjs";

export const DEFAULT_EVENT = {
  name: "Seeten-Festival",
  claim: "Ein Wochenende in und vor der Halle. Zelt aufbauen, Musik an, bleiben.",
  description:
    "Ein privates Wochenende unter Freunden. Gefeiert wird drinnen, der linke, nördliche Hallenteil ist unsere wetterfeste Party-Location.",
  dates: "Freitag, 30. Juli – Sonntag, 1. August 2027",
  location: "Remseder Straße 21, 49196 Bad Laer",
  locationDetail: "Linker Teil der Halle (nördlich) · Party-Location",
  registrationOpen: true,
  invitationOnly: false,
  publicNote: "Eine private Feier unter Freunden. Kein Eintritt, kein Ticketverkauf.",
  privateInfo: "Wir feiern im linken Teil der Halle an der Remseder Straße 21 (links, wenn man davorsteht, auf der Karte nördlich).",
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
  delete merged.capacity;
  return merged;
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

export async function createLoginCode(db, { email, codeHash, expiresAt }, nowMs = Date.now()) {
  const normalized = normalizeEmail(email);
  const now = nowIso(nowMs);
  const id = crypto.randomUUID();
  // Atomar in einer D1-Batch-Transaktion: alte Codes aufräumen, übrige
  // entwerten und den neuen Code anlegen, damit parallele Anfragen niemals
  // zwei gleichzeitig aktive Codes hinterlassen.
  await runStatements(db, [
    db
      .prepare("DELETE FROM login_codes WHERE email = ? AND (expires_at <= ? OR consumed_at IS NOT NULL)")
      .bind(normalized, now),
    db.prepare("UPDATE login_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL").bind(now, normalized),
    db
      .prepare("INSERT INTO login_codes (id, email, code_hash, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
      .bind(id, normalized, codeHash, expiresAt, now),
  ]);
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
  const result = await db
    .prepare("UPDATE login_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(nowIso(nowMs), id)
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

  const attendance = allowedAttendance.has(patch.attendance) ? patch.attendance : "noch_offen";
  const camping = allowedCamping.has(patch.camping) ? patch.camping : "noch_offen";
  const foodPreference = allowedFood.has(patch.food_preference) ? patch.food_preference : "noch_offen";
  const clampInt = (value, min, max) => Math.max(min, Math.min(max, Number.parseInt(value, 10) || min));
  const adults = clampInt(patch.adults ?? patch.guests_count ?? 1, 1, 10);
  const children = clampInt(patch.children ?? 0, 0, 10);
  const now = nowIso(nowMs);

  await db
    .prepare(
      `UPDATE registrations
       SET display_name = ?, attendance = ?, camping = ?, food_preference = ?, food_notes = ?,
           arrival = ?, departure = ?, guests_count = ?, adults = ?, children = ?, notes = ?,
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
      adults + children,
      adults,
      children,
      sanitizeText(patch.notes, 500),
      patch.privacyAccepted === true ? now : null,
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

export class RateLimitUnavailableError extends Error {
  constructor() {
    super("rate_limit_store_unavailable");
    this.name = "RateLimitUnavailableError";
  }
}

export async function rateLimitHit(db, bucket, limit, windowMs, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const nextReset = nowIso(nowMs + windowMs);
  // Ein einziges atomares UPSERT: parallele Requests können weder
  // denselben Zählerstand lesen noch das Fenster doppelt zurücksetzen.
  // first() führt das UPSERT aus und liefert die geschriebene Zeile zurück.
  let row;
  try {
    row = await db
      .prepare(
        `INSERT INTO rate_limits (bucket, attempts, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(bucket) DO UPDATE SET
           attempts = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.attempts + 1 END,
           reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
         RETURNING attempts, reset_at`,
      )
      .bind(bucket, nextReset, now, now)
      .first();
  } catch {
    throw new RateLimitUnavailableError();
  }
  // Fail closed: eine fehlende oder unplausible Zeile darf niemals Zugriff erlauben.
  const attempts = row?.attempts;
  const resetAt = row?.reset_at;
  const resetAtMs = typeof resetAt === "string" ? new Date(resetAt).getTime() : NaN;
  const valid =
    row !== null &&
    typeof row === "object" &&
    Number.isSafeInteger(attempts) &&
    attempts >= 1 &&
    Number.isFinite(resetAtMs) &&
    resetAtMs > nowMs &&
    new Date(resetAtMs).toISOString() === resetAt;
  if (!valid) throw new RateLimitUnavailableError();
  const retryAfter = Math.max(0, Math.ceil((resetAtMs - nowMs) / 1000));
  return {
    allowed: attempts <= limit,
    remaining: Math.max(0, limit - attempts),
    retryAfter: attempts > limit ? Math.max(1, retryAfter) : retryAfter,
  };
}

export async function getPublicRevision(db) {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COALESCE(MAX(updated_at), '') FROM settings WHERE key IN ('event', 'photo_album')) AS settings_rev,
         (SELECT COALESCE(MAX(updated_at), '') FROM content_blocks) AS content_rev`,
    )
    .first();
  return `${row?.settings_rev || ""}|${row?.content_rev || ""}`;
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

export const NEWSLETTER_CLAIM_STALE_MS = 10 * 60 * 1000;

export async function createNewsletterCampaign(
  db,
  { id, actor, subject, text, html, eventName, audience, recipients },
  nowMs = Date.now(),
) {
  const now = nowIso(nowMs);
  if (!recipients.length) return { ok: false, conflict: false };
  // Atomarer Batch: Kampagne (initializing), kompletter Empfänger-Snapshot und
  // Freigabe (ready) in einer Transaktion. Vor dem Commit ist nichts sichtbar.
  const statements = [
    db
      .prepare(
        `INSERT INTO newsletter_campaigns
          (id, actor, subject, body_text, body_html, event_name, audience, total, state, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'initializing', ?, ?, NULL)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(id, normalizeEmail(actor), subject, text, html, eventName, audience, recipients.length, now, now),
  ];
  for (let offset = 0; offset < recipients.length; offset += 20) {
    const chunk = recipients.slice(offset, offset + 20);
    const placeholders = chunk.map(() => "(?, ?, ?, 'pending')").join(",");
    const params = [];
    chunk.forEach((recipient, index) => params.push(id, recipient.invitation_id, offset + index));
    statements.push(
      db
        .prepare(
          `INSERT INTO newsletter_campaign_recipients (campaign_id, invitation_id, position, status) VALUES ${placeholders}
           ON CONFLICT(campaign_id, invitation_id) DO NOTHING`,
        )
        .bind(...params),
    );
  }
  statements.push(
    db.prepare("UPDATE newsletter_campaigns SET state = 'ready', updated_at = ? WHERE id = ? AND state = 'initializing'").bind(now, id),
  );
  const results = await runStatements(db, statements);
  const created = Number(results?.[0]?.meta?.changes || 0) === 1;
  if (!created) return { ok: false, conflict: true };
  return { ok: true, campaign: await findNewsletterCampaign(db, id) };
}

export async function findNewsletterCampaign(db, id) {
  return db
    .prepare(
      `SELECT id, actor, subject, body_text, body_html, event_name, audience, total, state, created_at, updated_at, completed_at
       FROM newsletter_campaigns WHERE id = ? AND state = 'ready'`,
    )
    .bind(id)
    .first();
}

export async function getNewsletterCampaignCounts(db, campaignId) {
  const { results } = await db
    .prepare(
      "SELECT status, COUNT(*) AS count FROM newsletter_campaign_recipients WHERE campaign_id = ? GROUP BY status",
    )
    .bind(campaignId)
    .all();
  const counts = { pending: 0, claimed: 0, sent: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const row of results || []) {
    if (row.status in counts) counts[row.status] = Number(row.count || 0);
  }
  return counts;
}

export async function getNewsletterCampaignState(db, id) {
  const campaign = await findNewsletterCampaign(db, id);
  if (!campaign) return null;
  const counts = await getNewsletterCampaignCounts(db, id);
  const processed = counts.sent + counts.failed + counts.unknown + counts.skipped;
  return {
    id: campaign.id,
    subject: campaign.subject,
    audience: campaign.audience,
    createdAt: campaign.created_at,
    updatedAt: campaign.updated_at,
    completedAt: campaign.completed_at,
    total: Number(campaign.total || 0),
    counts,
    processed,
    remaining: counts.pending,
    done: counts.pending === 0 && counts.claimed === 0,
  };
}

export async function listNewsletterCampaigns(db, actor, limit = 10) {
  const { results } = await db
    .prepare(
      `SELECT id, subject, audience, total, created_at, updated_at, completed_at
       FROM newsletter_campaigns WHERE actor = ? AND state = 'ready' ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(normalizeEmail(actor), limit)
    .all();
  const campaigns = results || [];
  if (!campaigns.length) return [];
  const ids = campaigns.map((c) => c.id);
  const placeholders = ids.map(() => "?").join(",");
  const { results: countRows } = await db
    .prepare(
      `SELECT campaign_id, status, COUNT(*) AS count FROM newsletter_campaign_recipients
       WHERE campaign_id IN (${placeholders}) GROUP BY campaign_id, status`,
    )
    .bind(...ids)
    .all();
  const byCampaign = new Map(ids.map((id) => [id, { pending: 0, claimed: 0, sent: 0, failed: 0, unknown: 0, skipped: 0 }]));
  for (const row of countRows || []) {
    const counts = byCampaign.get(row.campaign_id);
    if (counts && row.status in counts) counts[row.status] = Number(row.count || 0);
  }
  return campaigns.map((campaign) => {
    const counts = byCampaign.get(campaign.id);
    const processed = counts.sent + counts.failed + counts.unknown + counts.skipped;
    return {
      id: campaign.id,
      subject: campaign.subject,
      audience: campaign.audience,
      total: Number(campaign.total || 0),
      createdAt: campaign.created_at,
      updatedAt: campaign.updated_at,
      completedAt: campaign.completed_at,
      counts,
      processed,
      remaining: counts.pending,
      done: counts.pending === 0 && counts.claimed === 0,
    };
  });
}

export async function claimNewsletterRecipients(db, campaignId, limit, claimId, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const staleBefore = nowIso(nowMs - NEWSLETTER_CLAIM_STALE_MS);
  // Gelöschte Einladungen bleiben als skipped im Snapshot nachvollziehbar (total bleibt konsistent).
  await db
    .prepare(
      `UPDATE newsletter_campaign_recipients
       SET status = 'skipped', error = 'invitation_deleted', claim_id = NULL
       WHERE campaign_id = ? AND status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM invitations WHERE invitations.id = newsletter_campaign_recipients.invitation_id)`,
    )
    .bind(campaignId)
    .run();
  // Verwaiste Claims (Prozessabbruch) werden als unbekannt markiert und nie blind wiederholt.
  await db
    .prepare(
      `UPDATE newsletter_campaign_recipients
       SET status = 'unknown', error = 'claim_expired', claim_id = NULL
       WHERE campaign_id = ? AND status = 'claimed' AND claimed_at <= ?`,
    )
    .bind(campaignId, staleBefore)
    .run();
  const { results } = await db
    .prepare(
      `UPDATE newsletter_campaign_recipients
       SET status = 'claimed', claim_id = ?, claimed_at = ?, error = NULL
       WHERE campaign_id = ? AND status = 'pending' AND invitation_id IN (
         SELECT invitation_id FROM newsletter_campaign_recipients
         WHERE campaign_id = ? AND status = 'pending' ORDER BY position ASC LIMIT ?
       )
       RETURNING invitation_id, position`,
    )
    .bind(claimId, now, campaignId, campaignId, limit)
    .all();
  const claimed = (results || []).sort((a, b) => Number(a.position) - Number(b.position));
  if (!claimed.length) return [];
  const ids = claimed.map((row) => row.invitation_id);
  const placeholders = ids.map(() => "?").join(",");
  const { results: recipientRows } = await db
    .prepare(
      `SELECT cr.invitation_id, cr.position, i.email, i.name AS invitation_name, i.newsletter, i.revoked_at,
              COALESCE(NULLIF(r.display_name, ''), i.name, '') AS name
       FROM newsletter_campaign_recipients cr
       LEFT JOIN invitations i ON i.id = cr.invitation_id
       LEFT JOIN registrations r ON r.invitation_id = cr.invitation_id
       WHERE cr.campaign_id = ? AND cr.claim_id = ? AND cr.status = 'claimed'
         AND cr.invitation_id IN (${placeholders})
       ORDER BY cr.position ASC`,
    )
    .bind(campaignId, claimId, ...ids)
    .all();
  return recipientRows || [];
}

export async function getNewsletterSendAuthorization(
  db,
  campaignId,
  invitationId,
  claimId,
  actor,
  nowMs = Date.now(),
  expectedEmail = null,
) {
  const row = await db
    .prepare(
      `SELECT cr.status, cr.claim_id, cr.claimed_at, i.id AS invitation_exists, i.email, i.newsletter, i.revoked_at,
              COALESCE(NULLIF(r.display_name, ''), i.name, '') AS name,
              c.state AS campaign_state, c.actor AS campaign_actor
       FROM newsletter_campaign_recipients cr
       LEFT JOIN invitations i ON i.id = cr.invitation_id
       LEFT JOIN registrations r ON r.invitation_id = cr.invitation_id
       LEFT JOIN newsletter_campaigns c ON c.id = cr.campaign_id
       WHERE cr.campaign_id = ? AND cr.invitation_id = ?`,
    )
    .bind(campaignId, invitationId)
    .first();
  if (!row) return { status: "lost" };
  if (row.campaign_state !== "ready" || normalizeEmail(row.campaign_actor || "") !== normalizeEmail(actor)) {
    return { status: "lost" };
  }
  if (row.status !== "claimed" || row.claim_id !== claimId) return { status: "lost" };
  const claimedAtMs = row.claimed_at ? new Date(row.claimed_at).getTime() : NaN;
  if (!Number.isFinite(claimedAtMs) || claimedAtMs <= nowMs - NEWSLETTER_CLAIM_STALE_MS) return { status: "lost" };
  if (!row.invitation_exists) return { status: "ineligible", reason: "invitation_deleted" };
  if (row.revoked_at) return { status: "ineligible", reason: "revoked" };
  if (row.newsletter !== "on") return { status: "ineligible", reason: "not_subscribed" };
  const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
  if (!email) return { status: "ineligible", reason: "email_missing" };
  if (expectedEmail !== null && normalizeEmail(expectedEmail) !== normalizeEmail(email)) {
    // Kein E-Mail-Wechsel-Pfad vorgesehen: geänderte Adresse konservativ überspringen,
    // damit keine Zustellung an eine nicht bestätigte Adresse erfolgt.
    return { status: "ineligible", reason: "email_changed" };
  }
  // Frische, aktuell autorisierte Adresse/Name – nicht der beim Claim gecachte Stand.
  return { status: "eligible", email, name: row.name || "" };
}

export async function markNewsletterRecipients(db, campaignId, claimId, updates, nowMs = Date.now()) {
  if (!updates.length) return [];
  const now = nowIso(nowMs);
  const statements = updates.map((entry) =>
    db
      .prepare(
        `UPDATE newsletter_campaign_recipients
         SET status = ?, error = ?, sent_at = ?, claim_id = NULL
         WHERE campaign_id = ? AND invitation_id = ? AND status = 'claimed' AND claim_id = ?`,
      )
      .bind(
        entry.status,
        entry.error ? String(entry.error).slice(0, 240) : null,
        entry.status === "sent" ? now : null,
        campaignId,
        entry.invitation_id,
        claimId,
      ),
  );
  statements.push(
    db.prepare("UPDATE newsletter_campaigns SET updated_at = ? WHERE id = ?").bind(now, campaignId),
  );
  return (await runStatements(db, statements)) || [];
}

// Bounded, indexgestützter TTL-Cleanup. Budget gilt pro Tabelle und Aufruf.
export const MAINTENANCE_BUDGET = { sessions: 25, loginCodes: 25, rateLimits: 25 };
export const MAINTENANCE_INTERVAL_MS = 60 * 1000;

export async function runMaintenance(db, nowMs = Date.now(), budget = MAINTENANCE_BUDGET) {
  const now = nowIso(nowMs);
  const deleted = {};
  const statements = [];
  // Jede Löschung ist per Index + LIMIT-Subquery begrenzt (kein globaler Scan).
  statements.push({
    name: "sessions",
    statement: db
      .prepare(
        `DELETE FROM sessions WHERE token_hash IN (
           SELECT token_hash FROM sessions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.sessions),
  });
  statements.push({
    name: "loginCodes",
    statement: db
      .prepare(
        `DELETE FROM login_codes WHERE id IN (
           SELECT id FROM login_codes WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.loginCodes),
  });
  statements.push({
    name: "rateLimits",
    statement: db
      .prepare(
        `DELETE FROM rate_limits WHERE bucket IN (
           SELECT bucket FROM rate_limits WHERE reset_at <= ? ORDER BY reset_at ASC LIMIT ?
         )`,
      )
      .bind(now, budget.rateLimits),
  });
  for (const entry of statements) {
    try {
      const result = await entry.statement.run();
      deleted[entry.name] = Number(result?.meta?.changes || 0);
    } catch {
      // Cleanup darf Auth/Requests nie beeinträchtigen.
      deleted[entry.name] = 0;
    }
  }
  return deleted;
}

export async function createNewsletterRequest(db, idempotencyKey, campaignId, kind, actor, requestHash, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const inserted = await db
    .prepare(
      `INSERT INTO newsletter_campaign_requests
        (idempotency_key, campaign_id, kind, actor, request_hash, status, response_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'in_progress', NULL, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    )
    .bind(idempotencyKey, campaignId, kind, normalizeEmail(actor), requestHash, now, now)
    .run();
  const row = await db
    .prepare(
      `SELECT idempotency_key, campaign_id, kind, actor, request_hash, status, response_json, created_at, updated_at
       FROM newsletter_campaign_requests WHERE idempotency_key = ?`,
    )
    .bind(idempotencyKey)
    .first();
  return { created: Number(inserted?.meta?.changes || 0) === 1, row };
}

export async function completeNewsletterRequest(db, idempotencyKey, response, nowMs = Date.now()) {
  await db
    .prepare("UPDATE newsletter_campaign_requests SET status = 'done', response_json = ?, updated_at = ? WHERE idempotency_key = ?")
    .bind(JSON.stringify(response), nowIso(nowMs), idempotencyKey)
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
              r.food_notes, r.arrival, r.departure, r.guests_count, r.adults, r.children, r.notes, r.privacy_accepted_at,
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
    adults: Number(row.adults || 1),
    children: Number(row.children || 0),
    notes: row.notes || "",
    privacyAcceptedAt: row.privacy_accepted_at || null,
    createdAt: row.registration_created_at || null,
    updatedAt: row.registration_updated_at || null,
  }));
}

export const TODO_PRIORITIES = ["low", "medium", "high", "urgent"];
export const TODO_LABELS = ["important", "logistics", "food", "music", "helpers", "budget"];
const TODO_PRIORITY_SET = new Set(TODO_PRIORITIES);
const TODO_LABEL_SET = new Set(TODO_LABELS);
const TODO_MAX_LISTS = 20;
const TODO_MAX_CHECKLIST = 100;

async function runStatements(db, statements) {
  if (!statements.length) return [];
  if (typeof db.batch === "function") {
    return (await db.batch(statements)) || [];
  }
  const results = [];
  for (const statement of statements) results.push(await statement.run());
  return results;
}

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
      "SELECT id, title, position, revision, created_at, updated_at FROM todo_lists ORDER BY position ASC, created_at ASC, id ASC",
    )
    .all();
  return (results || []).map((row) => ({ ...row, position: Number(row.position || 0), revision: Number(row.revision || 1) }));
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
  return Boolean(await db.prepare("SELECT 1 FROM todo_lists WHERE id = ?").bind(id).first());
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

export async function createTodo(db, patch, actorEmail, nowMs = Date.now()) {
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
  const statements = [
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
  ];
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
    if (String(error?.message || "").includes("todo_list_missing")) {
      return { ok: false, error: "Liste nicht gefunden." };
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

export async function createTodoList(db, patch, nowMs = Date.now()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Listendaten." };
  }
  const title = sanitizeText(patch.title, 60);
  if (!title) return { ok: false, error: "Listenname fehlt." };
  const existing = await listTodoLists(db);
  if (existing.length >= TODO_MAX_LISTS) return { ok: false, error: "Zu viele Listen." };
  const id = `list-${crypto.randomUUID()}`;
  const now = nowIso(nowMs);
  let position = existing.length;
  if (patch.position !== undefined) {
    const parsed = Number(patch.position);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > TODO_MAX_LISTS) {
      return { ok: false, error: "Ungültige Listenposition." };
    }
    position = Math.min(parsed, existing.length);
  }
  const order = existing.map((list) => list.id);
  order.splice(position, 0, id);
  await runStatements(db, [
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
  ]);
  return { ok: true, list: (await listTodoLists(db)).find((list) => list.id === id) };
}

export async function updateTodoList(db, id, patch, nowMs = Date.now()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "Ungültige Listendaten." };
  }
  const lists = await listTodoLists(db);
  const current = lists.find((list) => list.id === id);
  if (!current) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
  let title = current.title;
  if (patch.title !== undefined) {
    title = sanitizeText(patch.title, 60);
    if (!title) return { ok: false, error: "Listenname fehlt." };
  }
  let position = current.position;
  let reorder = false;
  if (patch.position !== undefined) {
    const parsed = Number(patch.position);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed >= lists.length) {
      return { ok: false, error: "Ungültige Listenposition." };
    }
    position = parsed;
    reorder = position !== current.position;
  }
  const expectedRevision = patch.expectedRevision ?? patch.revision ?? current.revision;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { ok: false, error: "Ungültige Revision." };
  }
  const now = nowIso(nowMs);
  const token = crypto.randomUUID();
  const statements = [
    db
      .prepare(
        `UPDATE todo_lists
         SET title = ?, position = ?, revision = revision + 1, mutation_token = ?, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .bind(title, position, token, now, id, expectedRevision),
  ];
  if (reorder) {
    const order = lists.map((list) => list.id).filter((listId) => listId !== id);
    order.splice(position, 0, id);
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
    const current = (await listTodoLists(db)).find((list) => list.id === id) || null;
    if (!current) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
    return {
      ok: false,
      conflict: true,
      list: current,
      error: "Liste wurde zwischenzeitlich geändert. Bitte neu laden.",
    };
  }
  return { ok: true, list: (await listTodoLists(db)).find((list) => list.id === id) };
}

export async function deleteTodoList(db, id, nowMs = Date.now()) {
  const lists = await listTodoLists(db);
  const current = lists.find((list) => list.id === id);
  if (!current) return { ok: false, notFound: true, error: "Liste nicht gefunden." };
  if (lists.length <= 1) return { ok: false, error: "Mindestens eine Liste muss bestehen bleiben." };
  const now = nowIso(nowMs);
  // Ziel wird innerhalb des Batches live gewählt; Trigger erzwingen zusätzlich,
  // dass weder Karten in gelöschten Listen noch eine leere Listenmenge entstehen.
  const targetSubquery = "(SELECT id FROM todo_lists WHERE id != ? ORDER BY position ASC, created_at ASC, id ASC LIMIT 1)";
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
  return { ok: true, movedCards, targetListId: remaining[0]?.id ?? null };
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
