-- Etappe B: Zweck-Trennung für E-Mail-Einmalcodes (Gast-Login vs. Admin-MCP).
-- Bestehende Codes gelten weiterhin ausschließlich als Gast-Codes.
ALTER TABLE login_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'guest';
CREATE INDEX IF NOT EXISTS idx_login_codes_purpose ON login_codes(email, purpose, created_at DESC);
