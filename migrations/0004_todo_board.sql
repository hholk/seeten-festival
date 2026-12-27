-- Trello-ähnliches Todo-Board: frei definierbare Listen, Reihenfolge, Labels und Checklisten.
-- Bestehende Karten bleiben erhalten; der alte status-CHECK wird durch einen Tabellen-Rebuild entfernt.

CREATE TABLE IF NOT EXISTS todo_lists (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_todo_lists_position ON todo_lists(position, created_at);

INSERT OR IGNORE INTO todo_lists (id, title, position, created_at, updated_at)
VALUES
  ('open', 'Offen', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('doing', 'In Arbeit', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('done', 'Erledigt', 2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE todos_new (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  assignee TEXT NOT NULL DEFAULT '',
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  details TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  labels TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO todos_new (id, title, assignee, due_date, status, details, priority, labels, position, created_by, created_at, updated_at)
SELECT id, title, assignee, due_date, status, details, priority, '[]', 0, created_by, created_at, updated_at
FROM todos;

UPDATE todos_new
SET position = (
  SELECT COUNT(*)
  FROM todos_new AS earlier
  WHERE earlier.status = todos_new.status
    AND (
      earlier.created_at < todos_new.created_at
      OR (earlier.created_at = todos_new.created_at AND earlier.id < todos_new.id)
    )
);

DROP TABLE todos;
ALTER TABLE todos_new RENAME TO todos;

CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status, position, due_date);
CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date);

CREATE TABLE IF NOT EXISTS todo_checklist_items (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_todo_checklist_todo ON todo_checklist_items(todo_id, position, created_at);
