-- Existing receipts have no verified workspace of origin. Preserve them for legacy clients.
ALTER TABLE mobile_personal_timer_logs ADD COLUMN workspace_id TEXT;
ALTER TABLE mobile_personal_timer_logs ADD COLUMN tracker_id TEXT;
ALTER TABLE mobile_personal_timer_logs ADD COLUMN destination_bound INTEGER NOT NULL DEFAULT 0;
