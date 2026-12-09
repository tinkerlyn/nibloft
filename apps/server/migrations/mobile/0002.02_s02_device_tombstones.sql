CREATE TABLE mobile_device_token_tombstones (
  token_hash TEXT PRIMARY KEY NOT NULL,
  error TEXT NOT NULL CHECK (error IN ('session_expired', 'session_revoked')),
  retain_until INTEGER NOT NULL
);
CREATE INDEX mobile_device_token_tombstones_retention ON mobile_device_token_tombstones(retain_until);
