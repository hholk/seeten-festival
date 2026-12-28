import { normalizeEmail } from "./web-security.mjs";
import { nowIso, runStatements } from "./store-runtime.mjs";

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

