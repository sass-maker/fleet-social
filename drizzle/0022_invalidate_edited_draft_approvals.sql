CREATE TRIGGER IF NOT EXISTS draft_variants_approval_insert
AFTER INSERT ON draft_variants BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id = NEW.draft_id;
END;

CREATE TRIGGER IF NOT EXISTS draft_variants_approval_update
AFTER UPDATE ON draft_variants
WHEN OLD.draft_id IS NOT NEW.draft_id OR OLD.platform IS NOT NEW.platform OR
	OLD.body IS NOT NEW.body OR OLD.options_json IS NOT NEW.options_json
BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id IN (OLD.draft_id, NEW.draft_id);
END;

CREATE TRIGGER IF NOT EXISTS draft_variants_approval_delete
AFTER DELETE ON draft_variants BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id = OLD.draft_id;
END;

CREATE TRIGGER IF NOT EXISTS draft_media_approval_insert
AFTER INSERT ON draft_media BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id = NEW.draft_id;
END;

CREATE TRIGGER IF NOT EXISTS draft_media_approval_update
AFTER UPDATE ON draft_media
WHEN OLD.draft_id IS NOT NEW.draft_id OR OLD.storage_key IS NOT NEW.storage_key OR
	OLD.mime IS NOT NEW.mime OR OLD.size IS NOT NEW.size OR OLD.alt_text IS NOT NEW.alt_text OR
	OLD.sort_order IS NOT NEW.sort_order OR OLD.segment_index IS NOT NEW.segment_index
BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id IN (OLD.draft_id, NEW.draft_id);
END;

CREATE TRIGGER IF NOT EXISTS draft_media_approval_delete
AFTER DELETE ON draft_media BEGIN
	UPDATE drafts SET approval_hash = NULL, approved_at = NULL,
		updated_at = MAX(updated_at + 1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
	WHERE id = OLD.draft_id;
END;

UPDATE publish_targets
SET approval_revision = (
	SELECT approval_hash FROM drafts
	WHERE drafts.id = publish_targets.draft_id AND drafts.approved_at IS NOT NULL
)
WHERE approval_revision IS NULL AND EXISTS (
	SELECT 1 FROM drafts
	WHERE drafts.id = publish_targets.draft_id
		AND drafts.approved_at IS NOT NULL AND drafts.approval_hash IS NOT NULL
);

