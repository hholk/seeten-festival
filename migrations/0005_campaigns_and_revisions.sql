-- Etappe B: Revisionsbasierter CAS-Vertrag für Todos/Listen und unveränderliche Newsletter-Kampagnen.

ALTER TABLE todos ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE todo_lists ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

-- Unveränderlicher Inhalt + Empfänger-Snapshot (nur IDs, keine zusätzliche PII).
CREATE TABLE IF NOT EXISTS newsletter_campaigns (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT NOT NULL,
  event_name TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('all','registered','accepted')),
  total INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('initializing','ready')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS newsletter_campaign_recipients (
  campaign_id TEXT NOT NULL REFERENCES newsletter_campaigns(id) ON DELETE CASCADE,
  -- Bewusst ohne FK-Cascade: gelöschte Einladungen bleiben als skipped im Snapshot nachvollziehbar.
  invitation_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','sent','failed','unknown','skipped')),
  claim_id TEXT,
  claimed_at TEXT,
  sent_at TEXT,
  error TEXT,
  PRIMARY KEY (campaign_id, invitation_id)
);

CREATE INDEX IF NOT EXISTS idx_newsletter_recipients_status
  ON newsletter_campaign_recipients(campaign_id, status, position);
CREATE INDEX IF NOT EXISTS idx_newsletter_recipients_invitation
  ON newsletter_campaign_recipients(invitation_id);

CREATE TABLE IF NOT EXISTS newsletter_campaign_requests (
  idempotency_key TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start','continue')),
  actor TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress','done')),
  response_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_newsletter_campaigns_actor
  ON newsletter_campaigns(actor, created_at DESC);
