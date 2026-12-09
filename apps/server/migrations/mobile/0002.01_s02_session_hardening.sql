ALTER TABLE mobile_device_sessions ADD COLUMN sso_issuer TEXT;
ALTER TABLE mobile_device_sessions ADD COLUMN sso_authenticated_at INTEGER;
ALTER TABLE mobile_refresh_tokens ADD COLUMN recovery_deadline INTEGER;
UPDATE mobile_refresh_tokens SET recovery_deadline = rotated_at + 30000 WHERE rotated_at IS NOT NULL;

-- Before provenance was recorded, a linked account's session could have come from SSO.
-- Require a fresh sign-in for those prerelease sessions.
UPDATE mobile_device_sessions
SET absolute_expires_at = min(absolute_expires_at, unixepoch() * 1000)
WHERE user_id IN (SELECT id FROM users WHERE sso_subject IS NOT NULL);
