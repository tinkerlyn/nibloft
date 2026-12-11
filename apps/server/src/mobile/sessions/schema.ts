import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "../../db/schema.js";

export const deviceSessions = sqliteTable("mobile_device_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull(),
  ssoIssuer: text("sso_issuer"),
  ssoAuthenticatedAt: integer("sso_authenticated_at"),
  deviceName: text("device_name").notNull(),
  platform: text("platform"),
  appVersion: text("app_version"),
  createdAt: integer("created_at").notNull(),
  lastUsedAt: integer("last_used_at").notNull(),
  lastIp: text("last_ip").notNull(),
  lastUserAgent: text("last_user_agent"),
  expiresAt: integer("expires_at").notNull(),
  absoluteExpiresAt: integer("absolute_expires_at").notNull(),
  revokedAt: integer("revoked_at"),
  revokeReason: text("revoke_reason").$type<DeviceRevokeReason>(),
  generation: integer("generation").notNull().default(0),
  accessHash: text("access_hash").notNull(),
  accessExpiresAt: integer("access_expires_at").notNull(),
});

export type DeviceRevokeReason =
  | "user_revoked"
  | "oauth_revoked"
  | "password_changed"
  | "password_reset"
  | "account_disabled"
  | "account_deleted"
  | "guests_disabled"
  | "signed_out_everywhere"
  | "admin_revoked_all"
  | "code_reused"
  | "refresh_reused"
  | "refresh_recovery_unavailable";

export const deviceRefreshTokens = sqliteTable("mobile_refresh_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => deviceSessions.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  rotatedAt: integer("rotated_at"),
  recoveryDeadline: integer("recovery_deadline"),
  requestIdHash: text("request_id_hash"),
});

export const deviceTokenTombstones = sqliteTable("mobile_device_token_tombstones", {
  tokenHash: text("token_hash").primaryKey(),
  error: text("error", { enum: ["session_expired", "session_revoked"] }).notNull(),
  retainUntil: integer("retain_until").notNull(),
  reason: text("reason", { enum: ["account_deleted"] }),
});

export type DeviceTerminalError = typeof deviceTokenTombstones.$inferSelect.error;

export const deviceAuthorizationCodes = sqliteTable("mobile_authorization_codes", {
  codeHash: text("code_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  browserSessionHash: text("browser_session_hash").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  deviceName: text("device_name").notNull(),
  platform: text("platform"),
  appVersion: text("app_version"),
  expiresAt: integer("expires_at").notNull(),
  sessionId: text("session_id").references(() => deviceSessions.id, { onDelete: "cascade" }),
});
