-- Etappe B: Idempotenzschlüssel für MCP-Schreibwerkzeuge (nur Hashes, kein Inhalt).
CREATE TABLE IF NOT EXISTS mcp_idempotency (
  actor TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  tool TEXT NOT NULL,
  target_id TEXT NOT NULL,
  intent_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_mcp_idempotency_created ON mcp_idempotency(created_at);
