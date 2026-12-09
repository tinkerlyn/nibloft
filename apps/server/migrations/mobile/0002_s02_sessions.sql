CREATE TABLE mobile_device_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT,
  app_version TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  last_ip TEXT NOT NULL,
  last_user_agent TEXT,
  expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL
);
CREATE INDEX mobile_device_sessions_user ON mobile_device_sessions(user_id);
CREATE INDEX mobile_device_sessions_absolute_expiry ON mobile_device_sessions(absolute_expires_at);

CREATE TABLE mobile_refresh_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES mobile_device_sessions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  rotated_at INTEGER,
  request_id_hash TEXT,
  UNIQUE (session_id, generation)
);

CREATE TABLE mobile_authorization_codes (
  code_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  browser_session_hash TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT,
  app_version TEXT,
  expires_at INTEGER NOT NULL,
  session_id TEXT REFERENCES mobile_device_sessions(id) ON DELETE CASCADE
);
CREATE INDEX mobile_authorization_codes_user ON mobile_authorization_codes(user_id);
CREATE INDEX mobile_authorization_codes_expiry ON mobile_authorization_codes(expires_at) WHERE session_id IS NULL;
CREATE INDEX mobile_authorization_codes_session ON mobile_authorization_codes(session_id);
