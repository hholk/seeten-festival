-- Etappe C: TTL-Cleanup-Indexe, robuste Null-Listen-Reparatur und Listen-Löschschutz.

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_expires ON login_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

-- Falls Altfehler alle Listen entfernt haben: sichere Standardliste anlegen und
-- verwaiste Todos verlustfrei umhängen, bevor der Löschschutz greift.
INSERT INTO todo_lists (id, title, position, revision, created_at, updated_at)
SELECT 'open', 'Offen', 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM todo_lists);

UPDATE todos
SET status = (SELECT id FROM todo_lists ORDER BY position ASC, created_at ASC, id ASC LIMIT 1)
WHERE NOT EXISTS (SELECT 1 FROM todo_lists l WHERE l.id = todos.status);

-- Direktes Löschen einer nichtleeren Liste ist verboten; der API-Batch verschiebt
-- Karten zuerst und darf danach löschen.
DROP TRIGGER IF EXISTS trg_todo_lists_delete_block_nonempty;
CREATE TRIGGER trg_todo_lists_delete_block_nonempty
BEFORE DELETE ON todo_lists
WHEN EXISTS (SELECT 1 FROM todos WHERE status = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'todo_list_not_empty');
END;
