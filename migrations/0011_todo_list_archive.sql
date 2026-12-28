-- Etappe A: Listen archivieren statt sofort zu löschen (wiederherstellbar).
ALTER TABLE todo_lists ADD COLUMN archived_at TEXT;
ALTER TABLE todo_lists ADD COLUMN archived_from_position INTEGER;

-- Karten dürfen nur in aktive (nicht archivierte) Listen zeigen.
DROP TRIGGER IF EXISTS trg_todos_list_insert;
CREATE TRIGGER trg_todos_list_insert
BEFORE INSERT ON todos
WHEN NOT EXISTS (SELECT 1 FROM todo_lists WHERE id = NEW.status AND archived_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'todo_list_missing');
END;

DROP TRIGGER IF EXISTS trg_todos_list_update;
CREATE TRIGGER trg_todos_list_update
BEFORE UPDATE OF status ON todos
WHEN NOT EXISTS (SELECT 1 FROM todo_lists WHERE id = NEW.status AND archived_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'todo_list_missing');
END;
