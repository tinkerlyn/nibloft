ALTER TABLE mobile_device_token_tombstones ADD COLUMN reason TEXT CHECK (reason IS NULL OR (reason = 'account_deleted' AND error = 'session_revoked'));
