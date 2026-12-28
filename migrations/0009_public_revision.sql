-- Etappe C Nachbesserung: monotone, atomare Public-Revision über Trigger.

CREATE TABLE IF NOT EXISTS public_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO public_revision (id, revision) VALUES (1, 0);

CREATE TRIGGER IF NOT EXISTS trg_public_revision_settings_insert
AFTER INSERT ON settings
WHEN NEW.key IN ('event', 'photo_album')
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_public_revision_settings_update
AFTER UPDATE OF key, value ON settings
WHEN (OLD.key IN ('event', 'photo_album') OR NEW.key IN ('event', 'photo_album'))
  AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value)
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_public_revision_settings_delete
AFTER DELETE ON settings
WHEN OLD.key IN ('event', 'photo_album')
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_public_revision_content_insert
AFTER INSERT ON content_blocks
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_public_revision_content_update
AFTER UPDATE OF value_html ON content_blocks
WHEN OLD.value_html IS NOT NEW.value_html
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_public_revision_content_delete
AFTER DELETE ON content_blocks
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;
