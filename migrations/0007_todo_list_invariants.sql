-- Etappe B Nachbesserung: DB-erzwungene Listen-Invariante (keine Orphan-Todos, nie null Listen).

-- Alt-Daten ohne gültige Liste reparieren, bevor die Trigger aktiv werden.
UPDATE todos
SET status = (SELECT id FROM todo_lists ORDER BY position ASC, created_at ASC, id ASC LIMIT 1)
WHERE NOT EXISTS (SELECT 1 FROM todo_lists l WHERE l.id = todos.status)
  AND EXISTS (SELECT 1 FROM todo_lists);

CREATE TRIGGER IF NOT EXISTS trg_todos_list_insert
BEFORE INSERT ON todos
WHEN NOT EXISTS (SELECT 1 FROM todo_lists WHERE id = NEW.status)
BEGIN
  SELECT RAISE(ABORT, 'todo_list_missing');
END;

CREATE TRIGGER IF NOT EXISTS trg_todos_list_update
BEFORE UPDATE OF status ON todos
WHEN NOT EXISTS (SELECT 1 FROM todo_lists WHERE id = NEW.status)
BEGIN
  SELECT RAISE(ABORT, 'todo_list_missing');
END;

CREATE TRIGGER IF NOT EXISTS trg_todo_lists_last_delete
BEFORE DELETE ON todo_lists
WHEN (SELECT COUNT(*) FROM todo_lists) <= 1
BEGIN
  SELECT RAISE(ABORT, 'last_todo_list');
END;
