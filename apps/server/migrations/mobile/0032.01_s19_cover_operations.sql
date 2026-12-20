-- A device may name a cover preparation with an operation ID. A retry with the same ID and input from the same
-- device session returns the saved result instead of a second pending upload. The record is part of the draft
-- row, so it goes when the draft is attached, deleted or expires.
ALTER TABLE mobile_cover_drafts ADD COLUMN operation_id TEXT;
ALTER TABLE mobile_cover_drafts ADD COLUMN operation_hash TEXT;
ALTER TABLE mobile_cover_drafts ADD COLUMN operation_result TEXT;
CREATE UNIQUE INDEX mobile_cover_drafts_operation ON mobile_cover_drafts(session_id, operation_id) WHERE operation_id IS NOT NULL;
