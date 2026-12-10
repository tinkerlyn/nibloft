-- SQLite indexes existing revocations in one pass over the audit log.
CREATE INDEX mobile_device_revocation_session_idx ON audit_events (target_id)
WHERE target_type = 'session' AND action IN ('account.device_session_revoked', 'account.device_refresh_reused');
