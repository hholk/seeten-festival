-- Etappe D: Public-Revision auch bei Content-Key-Umbenennung und fehlender/ungültiger Row absichern.

DROP TRIGGER IF EXISTS trg_public_revision_content_update;
CREATE TRIGGER trg_public_revision_content_update
AFTER UPDATE OF content_key, value_html ON content_blocks
WHEN OLD.content_key IS NOT NEW.content_key OR OLD.value_html IS NOT NEW.value_html
BEGIN
  UPDATE public_revision SET revision = revision + 1 WHERE id = 1;
END;
