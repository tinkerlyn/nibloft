import { sql } from "drizzle-orm";
import {
  blob,
  check,
  foreignKey,
  index,
  type AnySQLiteColumn,
  integer,
  primaryKey,
  real,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { CoverCredit, FeatureNoticePrefs, Locale, ReactionSign, WatchNoticeKind, WatchPrefs, WatchReason } from "@nibloft/shared";
import type { GitHubProblem } from "@nibloft/shared/github";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import type { EndedBy, TrackerMeaning } from "@nibloft/shared/trackers";
import type { SetupKind, SetupStepName, SetupStepState } from "@nibloft/shared/tracker-setup";
import type { ProseMirrorNode } from "../collab.js";
import type { GitHubReading } from "../github.js";
import type { HistoryRetentionPreview } from "../history-retention.js";
import type { NoticeContent } from "../notices.js";
import type { PolicyFeatures, PolicyLimits } from "../policy.js";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    // "guest": someone from outside, who only sees the pages shared with them (see guests.ts).
    role: text("role", { enum: ["admin", "member", "guest"] })
      .notNull()
      .default("member"),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    // Machine provisioning only. A successful activation remains replayable until an administrative change.
    provisioningState: text("provisioning_state", { enum: ["staged", "activated", "revoked"] }),
    // File name of the profile picture in <data>/avatars, or null.
    avatar: text("avatar"),
    avatarBytes: integer("avatar_bytes"),
    // Interface language ("en", "fr"…).
    locale: text("locale").notNull().default("en"),
    // Order of day and month in typed and written dates ("dmy", "mdy"); null follows the language.
    dateOrder: text("date_order", { enum: ["dmy", "mdy"] }),
    // The user's home page (a page of their personal workspace), created on first visit.
    homePageId: text("home_page_id"),
    // The page quick notes land in (in their personal workspace), created on first capture.
    // Legacy startup migration pointer. Older mobile migration triggers still reference this column.
    inboxPageId: text("inbox_page_id"),
    // Quick capture destination and row presets. Null until a destination is chosen.
    captureTarget: text("capture_target", { mode: "json" }).$type<{ pageId: string; values: Record<string, string> }>(),
    // Items of the sidebar the user hid (SidebarItem).
    sidebarHidden: text("sidebar_hidden", { mode: "json" }).$type<string[]>().notNull().default([]),
    // E-mails the user turned off, by kind (EmailPrefs); missing kinds are on.
    emailPrefs: text("email_prefs", { mode: "json" }).$type<Record<string, boolean>>().notNull().default({}),
    // What the user doesn't want to watch by itself (WatchReason: false); missing reasons are on. See watching.ts.
    watchPrefs: text("watch_prefs", { mode: "json" }).$type<Partial<WatchPrefs>>().notNull().default({}),
    /** Notices of features for spaces, by kind: what somebody chose for it. */
    featureNoticePrefs: text("feature_notice_prefs", { mode: "json" }).$type<Record<string, Partial<FeatureNoticePrefs>>>().notNull().default({}),
    // Legacy SSO subject without provider provenance. Current bindings are in sso_identities.
    ssoSubject: text("sso_subject").unique(),
    // The provider's id for the account, given over SCIM.
    scimExternalId: text("scim_external_id"),
    // The newest release this administrator said not to be told about again.
    dismissedUpdate: text("dismissed_update"),
    // The release whose "What's new" this user last closed; "" for a new account, null for one from before 3.4.
    seenVersion: text("seen_version").default(""),
    // The guided tour of what Nibloft can do is still to be shown: true for a new account, false for one from before 3.7.
    tourPending: integer("tour_pending", { mode: "boolean" }).notNull().default(true),
    // The user's order of their spaces in the sidebar (ids); spaces not in it come after, oldest first.
    spaceOrder: text("space_order", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Settings of the file reader (ReaderSettings, without the defaults), shared by the user's devices.
    readerSettings: text("reader_settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    // Two-factor sign-in: the authenticator app's secret (encrypted with APP_SECRET), null while it is off.
    totpSecret: text("totp_secret"),
    // A secret shown to the user but not confirmed with a code yet.
    totpPending: text("totp_pending"),
    // The last 30-second step a code was accepted for: a code works only once.
    totpLastStep: integer("totp_last_step"),
    // SHA-256 of the unused recovery codes.
    recoveryCodes: text("recovery_codes", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_unique").on(t.email)],
);

/** Proof that the account confirmed a message delivered to its current address. */
export const accountMailboxes = sqliteTable("account_mailboxes", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
});

/** A password checked, waiting for the second factor: the cookie that finishes the sign-in. */
export const loginChallenges = sqliteTable("login_challenges", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // Wrong codes typed for it: past a few, the password has to be typed again.
  attempts: integer("attempts").notNull().default(0),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: createdAt(),
});

/** A passkey: a key pair kept by the person's device (or password manager), which signs them in on its own. */
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The credential id the authenticator gave, in base64url.
    credentialId: text("credential_id").notNull(),
    // The public key, COSE-encoded: the private key never leaves the device.
    publicKey: blob("public_key", { mode: "buffer" }).notNull(),
    // The authenticator's signature counter (0 for most synced passkeys).
    counter: integer("counter").notNull().default(0),
    transports: text("transports", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Synced to the person's other devices (a password manager, the phone's keychain).
    backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("passkeys_credential_unique").on(t.credentialId), index("passkeys_user_idx").on(t.userId)],
);

/** A WebAuthn challenge waiting for the device's answer: adding a passkey (user known) or signing in (user not known yet). */
export const passkeyChallenges = sqliteTable("passkey_challenges", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: ["register", "login"] }).notNull(),
  challenge: text("challenge").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: createdAt(),
});

export const sessions = sqliteTable(
  "sessions",
  {
    // SHA-256 of the cookie token: a leaked database does not leak live sessions.
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // "local" or the verified OIDC issuer. Older sessions have unknown provenance.
    authSource: text("auth_source"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const invitations = sqliteTable("invitations", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  // The inviter sees the copyable link. Only the separate token sent to the mailbox proves ownership.
  emailTokenHash: text("email_token_hash").unique(),
  email: text("email"),
  role: text("role", { enum: ["admin", "member", "guest"] })
    .notNull()
    .default("member"),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // A guest's invitation: the page shared with them, and how, once their account exists.
  pageId: text("page_id").references((): AnySQLiteColumn => pages.id, { onDelete: "cascade" }),
  pageRole: text("page_role", { enum: ["viewer", "commenter", "editor"] }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }),
  usedBy: text("used_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // "shared": an ordinary space, listed, shared and managed by its owners (personal spaces became ordinary in
  // migration 0067). "account": the hidden space of one account, holding its home page (own-space.ts).
  kind: text("kind", { enum: ["shared", "account"] }).notNull(),
  // An emoji, or "custom:<id>" for an uploaded image, shown before the space's name in the sidebar.
  icon: text("icon"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "editor", "commenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index("workspace_members_user_idx").on(t.userId)],
);

export const teams = sqliteTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const teamRevisions = sqliteTable("team_revisions", {
  teamId: text("team_id").primaryKey().references(() => teams.id, { onDelete: "cascade" }),
  revision: text("revision").notNull().default(sql`(lower(hex(randomblob(16))))`),
});

export const teamMembers = sqliteTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "admin", "member"] }).notNull(),
    createdAt: createdAt(),
    // Set together while the member waits for a place (team-places.ts). The membership then gives no role or access.
    waitingId: text("waiting_id"),
    waitingSince: integer("waiting_since", { mode: "timestamp_ms" }),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("team_members_user_idx").on(t.userId),
    check("team_members_role", sql`${t.role} IN ('owner', 'admin', 'member')`),
  ],
);

/** The current and closed membership episodes, maintained by the membership triggers. */
export const teamMembershipEpisodes = sqliteTable(
  "team_membership_episodes",
  {
    id: text("id").primaryKey().default(sql`(lower(hex(randomblob(16))))`),
    teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    // Keep an opaque account reference when account deletion closes the episode.
    accountId: text("account_id").notNull(),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("team_membership_episode_open_idx").on(t.teamId, t.accountId).where(sql`${t.removedAt} IS NULL`),
    index("team_membership_episode_removals_idx").on(t.teamId, t.removedAt, t.id),
  ],
);

export const teamInvitations = sqliteTable(
  "team_invitations",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    status: text("status", { enum: ["pending", "accepted", "revoked", "expired"] }).notNull().default("pending"),
    revision: integer("revision").notNull().default(0),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull().default(sql`(unixepoch('subsec') * 1000 + 604800000)`),
    // Set together when the person accepted while the team was full. A changed or closed offer clears them.
    waitingId: text("waiting_id"),
    waitingSince: integer("waiting_since", { mode: "timestamp_ms" }),
    // Whose acceptance waits. It only means something together with waitingId.
    waitingAccountId: text("waiting_account_id"),
  },
  (t) => [
    index("team_invitations_team_idx").on(t.teamId),
    uniqueIndex("team_invitation_pending_address_idx").on(sql`lower(${t.email})`, t.teamId).where(sql`${t.status} = 'pending'`),
    check("team_invitations_role", sql`${t.role} IN ('admin', 'member')`),
    check("team_invitations_status", sql`${t.status} IN ('pending', 'accepted', 'revoked', 'expired')`),
  ],
);

/**
 * Accounts an integration tried to add to a full team. They aren't members: a row only records what was asked, until a
 * place is given to them, the request is withdrawn or it expires. A changed role makes it another request with a new ID.
 */
export const teamMemberRequests = sqliteTable(
  "team_member_requests",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("team_member_requests_account_idx").on(t.teamId, t.accountId),
    index("team_member_requests_user_idx").on(t.accountId),
    check("team_member_requests_role", sql`${t.role} IN ('admin', 'member')`),
  ],
);

/**
 * Approvals of waiting requests, in teams whose policy asks for them (team-places.ts). Each lets exactly one request through
 * until it expires. A used one stays as the record of who became active when, without references, so it outlives the account.
 */
export const teamMemberApprovals = sqliteTable(
  "team_member_approvals",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["addition", "membership", "invitation"] }).notNull(),
    waitingId: text("waiting_id").notNull(),
    accountId: text("account_id").notNull(),
    invitationId: text("invitation_id"),
    role: text("role", { enum: ["owner", "admin", "member"] }).notNull(),
    // The sync incarnation it was given in: a restored copy of the database starts another one, where it doesn't count.
    incarnation: text("incarnation").notNull(),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    // Set together when it is used. The episode is the membership that became active.
    activatedAt: integer("activated_at", { mode: "timestamp_ms" }),
    episodeId: text("episode_id"),
  },
  (t) => [
    uniqueIndex("team_member_approvals_waiting_idx").on(t.waitingId),
    index("team_member_approvals_unused_idx")
      .on(t.teamId)
      .where(sql`${t.activatedAt} IS NULL`),
    check("team_member_approvals_kind", sql`${t.kind} IN ('addition', 'membership', 'invitation')`),
    check("team_member_approvals_role", sql`${t.role} IN ('owner', 'admin', 'member')`),
  ],
);

/**
 * Lets whoever gave an approval find out what became of it by their own reference, when the answer with its ID got lost
 * (team-places.ts). Holds hashes, opaque IDs and times only. An approval that ends unused is deleted, so nothing can use it
 * anymore, and its receipt gets the end. One without an end is open or was used: the approval itself says which.
 */
export const teamApprovalReceipts = sqliteTable(
  "team_approval_receipts",
  {
    approvalId: text("approval_id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    // The first key of the rotations that led to the one it was given with.
    writerId: text("writer_id").notNull(),
    // SHA-256 of the Idempotency-Key and of what was asked for with it.
    referenceHash: text("reference_hash").notNull(),
    requestHash: text("request_hash").notNull(),
    // As in the approval: a restored copy can't tell what happened after it was made.
    incarnation: text("incarnation").notNull(),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    endReason: text("end_reason", { enum: ["expired", "revoked", "superseded", "ended"] }),
  },
  (t) => [
    uniqueIndex("team_approval_receipts_reference_idx").on(t.teamId, t.writerId, t.referenceHash),
    check("team_approval_receipts_end", sql`(${t.endedAt} IS NULL) = (${t.endReason} IS NULL)`),
  ],
);

/** Explicit policy owner of a workspace. Teams must transfer their workspaces before deletion. */
export const workspaceOwnership = sqliteTable(
  "workspace_ownership",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    teamId: text("team_id").references(() => teams.id, { onDelete: "restrict" }),
    accountId: text("account_id").references(() => users.id, { onDelete: "cascade" }),
    // Spaces created through the team API require team-scoped grants. Keep pre-existing grants on upgrade.
    teamGrantsOnly: integer("team_grants_only", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("workspace_ownership_team_idx").on(t.teamId),
    index("workspace_ownership_account_idx").on(t.accountId),
    check("workspace_ownership_one_owner", sql`(${t.teamId} IS NULL) <> (${t.accountId} IS NULL)`),
  ],
);

/** A removed member's instance-wide groups and foreign shares cannot confer access back into this team. */
export const teamAccessRevocations = sqliteTable(
  "team_access_revocations",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Older revocations have no generation or evidence of prior edit access.
    recoveryGeneration: text("recovery_generation"),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index("team_access_revocations_user_idx").on(t.userId)],
);

export const teamDraftRecoveryScopes = sqliteTable(
  "team_draft_recovery_scopes",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    instanceId: text("instance_id").notNull(),
    incarnation: text("incarnation").notNull(),
    // Set during member removal, while the same transaction can still confirm the previous edit grant.
    revocationGeneration: text("revocation_generation"),
  },
  (t) => [
    uniqueIndex("team_draft_recovery_scope_tuple_idx").on(t.teamId, t.userId, t.workspaceId),
    index("team_draft_recovery_scope_user_idx").on(t.userId),
    index("team_draft_recovery_scope_workspace_idx").on(t.workspaceId),
  ],
);

export const teamDraftRecoveryRequests = sqliteTable(
  "team_draft_recovery_requests",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull().references(() => teamDraftRecoveryScopes.id, { onDelete: "cascade" }),
    draftRefHash: text("draft_ref_hash").notNull(),
    state: text("state", { enum: ["pending", "approved", "denied", "invalidated"] }).notNull().default("pending"),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("team_draft_recovery_request_tuple_idx").on(t.scopeId, t.draftRefHash),
    index("team_draft_recovery_request_decider_idx").on(t.decidedBy),
    check("team_draft_recovery_request_state", sql`${t.state} IN ('pending', 'approved', 'denied', 'invalidated')`),
  ],
);

export const policies = sqliteTable(
  "policies",
  {
    scopeKey: text("scope_key").primaryKey(),
    accountId: text("account_id")
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .unique()
      .references(() => teams.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    limits: text("limits", { mode: "json" }).$type<PolicyLimits>().notNull(),
    features: text("features", { mode: "json" }).$type<PolicyFeatures>().notNull(),
    pluginAllowlist: text("plugin_allowlist", { mode: "json" }).$type<string[]>(),
  },
  (t) => [
    check("policies_scope", sql`
      (${t.scopeKey} = 'instance' AND ${t.accountId} IS NULL AND ${t.teamId} IS NULL)
      OR (${t.accountId} IS NOT NULL AND ${t.teamId} IS NULL AND ${t.scopeKey} = 'account:' || ${t.accountId})
      OR (${t.teamId} IS NOT NULL AND ${t.accountId} IS NULL AND ${t.scopeKey} = 'team:' || ${t.teamId})
    `),
    check("policies_revision", sql`typeof(${t.revision}) = 'integer' AND ${t.revision} BETWEEN 1 AND 9007199254740991`),
  ],
);

export const pages = sqliteTable(
  "pages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    // "database": the page is a database (its rows are its children). "row": a database row. "block": the content of a
    // synced block, under the page where it was made (synced-blocks.ts).
    kind: text("kind", { enum: ["page", "database", "row", "block"] })
      .notNull()
      .default("page"),
    pageType: text("page_type"),
    title: text("title").notNull().default(""),
    icon: text("icon"),
    // Databases only: a few lines shown under the title (a database page has rows, not free text).
    description: text("description").notNull().default(""),
    fullWidth: integer("full_width", { mode: "boolean" }).notNull().default(false),
    /** Rows only: which of the row's properties show under its title — all, only those with a value, or none. */
    propertiesView: text("properties_view", { enum: ["all", "filled", "hidden"] })
      .notNull()
      .default("all"),
    /** Banner at the top of the page: an attachment, an image link or a built-in gradient (see coverSchema). */
    cover: text("cover"),
    /** Vertical position of the cover image, from 0 (top) to 100 (bottom). */
    coverPosition: integer("cover_position").notNull().default(50),
    /** The photographer of a cover found in a photo library (CoverCredit); null otherwise. */
    coverCredit: text("cover_credit", { mode: "json" }).$type<CoverCredit>(),
    // Fractional-free ordering: siblings are sorted by position, then creation time.
    position: integer("position").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    // Who changed the page (title, content, cells) last; null until someone does, or for changes made on another device.
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    // Set on the page that was moved to the trash; its descendants are trashed through it.
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    deletedBy: text("deleted_by").references(() => users.id, { onDelete: "set null" }),
    // Collaborative document (Yjs update encoding). Source of truth for the content.
    contentState: blob("content_state", { mode: "buffer" }),
    // Derived from contentState on every save: ProseMirror JSON (exports, public pages) and plain text (search).
    contentJson: text("content_json", { mode: "json" }),
    contentText: text("content_text"),
    // Rows only: their cell values as plain text ("Customer: Dupont · Status: Paid"), for search (search-index.ts).
    cellsText: text("cells_text"),
    // Rows only: cell values by property id.
    props: text("props", { mode: "json" }).$type<Record<string, unknown>>(),
    // Stamped by SQLite triggers (migration 0034): when the page last changed (ms), and when each of its fields did, by
    // column name, or "p:<property id>" for a cell. Read by the iPad's commands (mobile/commands/revisions.ts) and the
    // database caches (databases.ts).
    syncClock: integer("sync_clock").notNull().default(0),
    fieldClock: text("field_clock", { mode: "json" }).$type<Record<string, number>>(),
    // A page template (offered when starting an empty page), or a row template of its database (hidden from its rows).
    template: integer("template", { mode: "boolean" }).notNull().default(false),
    // Databases only: the row template new rows start from, if any.
    defaultTemplateId: text("default_template_id"),
    // Locked: the content (and, for a database, its columns and views) can't be changed until someone unlocks it.
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("pages_workspace_idx").on(t.workspaceId),
    // Children of a page; with the clocks, so that a database's version is read from the index alone (databaseVersion).
    index("pages_parent_clock_idx").on(t.parentId, t.syncClock, t.updatedAt),
    // The pages and databases of a space, and all databases, without reading the rows. SQLite only uses it for a query
    // that repeats this condition as it is written here: see treeKinds (pages.ts).
    index("pages_tree_idx").on(t.kind, t.workspaceId).where(sql`${t.kind} IN ('page', 'database')`),
  ],
);

/** Pages a user starred, in the order shown at the top of their sidebar. */
export const favorites = sqliteTable(
  "favorites",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.pageId] })],
);

export const pagePermissions = sqliteTable(
  "page_permissions",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.userId] }), index("page_permissions_user_idx").on(t.userId)],
);

/**
 * Groups of people, made by administrators (or by the company's directory through SCIM). A space or a page is shared
 * with a group as with a person: everyone in it gets that access, and permissions.ts takes the best of the person's
 * own access and that of their groups. Guests are never in a group.
 */
export const groups = sqliteTable(
  "groups",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    // Null identifies an instance group, including those managed by instance SCIM.
    teamId: text("team_id").references(() => teams.id, { onDelete: "cascade" }),
    scimExternalId: text("scim_external_id"),
    scim: integer("scim", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("groups_team_name_idx").on(t.teamId, sql`lower(${t.name})`).where(sql`${t.teamId} IS NOT NULL`)],
);

export const groupMembers = sqliteTable(
  "group_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("group_members_user_idx").on(t.userId)],
);

/** A shared space opened to a group. Never "owner": the people who manage a space are named one by one. */
export const workspaceGroupMembers = sqliteTable(
  "workspace_group_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["editor", "commenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.groupId] }), index("workspace_group_members_group_idx").on(t.groupId)],
);

/** A page shared with a group (and its subpages, as for a person). */
export const pageGroupPermissions = sqliteTable(
  "page_group_permissions",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.groupId] }), index("page_group_permissions_group_idx").on(t.groupId)],
);

/**
 * Who is in a space, and who a page is shared with, counting groups: one row per person and way in (someone in a space
 * directly and through a group has two rows; take the best role). The views are managed by migrations.
 */
export const effectiveWorkspaceMembers = sqliteView("effective_workspace_members", {
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["owner", "editor", "commenter", "viewer"] }).notNull(),
}).existing();

/** Each team's limit on active members, if any, and how many it has now. Also managed by migrations. */
export const teamPlaces = sqliteView("team_places", {
  teamId: text("team_id").notNull(),
  memberLimit: integer("member_limit"),
  activeMembers: integer("active_members").notNull(),
}).existing();

export const effectivePagePermissions = sqliteView("effective_page_permissions", {
  pageId: text("page_id").notNull(),
  localOnly: integer("local_only", { mode: "boolean" }).notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
}).existing();

/**
 * The same, and who reaches a row through its access column (`accessColumns`): the role somebody has on the row it points
 * to. Rights are read from here (permissions.ts); the view above only says what is shared itself.
 */
export const effectivePageAccess = sqliteView("effective_page_access", {
  pageId: text("page_id").notNull(),
  localOnly: integer("local_only", { mode: "boolean" }).notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
}).existing();

export const publicLinks = sqliteTable("public_links", {
  // One public link per page; the token is random and unguessable.
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  includeSubpages: integer("include_subpages", { mode: "boolean" }).notNull().default(true),
  /** Publishes every row and column of the databases reached, instead of what their published views show. */
  wholeDatabases: integer("whole_databases", { mode: "boolean" }).notNull().default(false),
  /** Views published, by database id. A database left out publishes all its own views. */
  views: text("views", { mode: "json" }).$type<Record<string, string[]>>().notNull().default({}),
  // Optional protection: visitors type the password first (argon2 hash), and the link stops working after the date.
  passwordHash: text("password_hash"),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    // Text read from the file (PDF text, OCR of images and scans), for search.
    text: text("text"),
    textStatus: text("text_status", { enum: ["pending", "done", "unsupported", "failed"] })
      .notNull()
      .default("pending"),
    // SHA-256 of the content (hex): set at upload, or the first time it is asked for (files brought by imports, copies…).
    sha256: text("sha256"),
    // Pages of a PDF, counted the first time the reader asks; null until then or when it can't be counted.
    pageCount: integer("page_count"),
  },
  (t) => [
    index("attachments_page_idx").on(t.pageId),
    index("attachments_author_idx").on(t.createdBy),
    // The queue of files whose text is still to be read (extract.ts).
    index("attachments_pending_text_idx").on(t.createdAt).where(sql`${t.textStatus} = 'pending'`),
  ],
);

export const filePageBodies = sqliteTable("file_page_bodies", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  attachmentId: text("attachment_id")
    .notNull()
    .unique()
    .references(() => attachments.id),
});

export const pageCreationKeys = sqliteTable(
  "page_creation_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    // Keep a receipt after permanent deletion, so a replay cannot resurrect a deleted page.
    pageId: text("page_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] }), index("page_creation_keys_created_idx").on(table.createdAt)],
);

/**
 * A change of many rows at once (row-operations.ts), so that sending it again changes nothing twice. `id` is the operation of its lines
 * in the change record. Written with the first row that it decides about.
 */
export const rowOperations = sqliteTable(
  "row_operations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The id that the sender gave it. */
    key: text("key").notNull(),
    /** Not a reference: deleting pages would have to look for it here. */
    databaseId: text("database_id").notNull(),
    /** Of the database and the values: the same id can't stand for another change. */
    fingerprint: text("fingerprint").notNull(),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex("row_operations_key").on(table.userId, table.key), index("row_operations_created").on(table.createdAt)],
);

/** What it did to each row. One that wasn't found has no line: the next try looks for it again. */
export const rowOperationRows = sqliteTable(
  "row_operation_rows",
  {
    operationId: text("operation_id")
      .notNull()
      .references(() => rowOperations.id, { onDelete: "cascade" }),
    /** Not a reference, as above. */
    rowId: text("row_id").notNull(),
    /** Its line in the change record, which can be gone before this is. Null: nothing changed. */
    changeId: integer("change_id"),
    /** Why it was refused: the code of the error. */
    refused: text("refused"),
    /** What the person was told then. */
    message: text("message"),
    /** The automations that the change set off, as they were, until they ran: a stop of the server loses none. */
    automations: text("automations", { mode: "json" }).$type<{ id: string; configuration: string }[]>(),
  },
  (table) => [
    primaryKey({ columns: [table.operationId, table.rowId] }),
    index("row_operation_rows_automations").on(table.operationId).where(sql`${table.automations} IS NOT NULL`),
  ],
);

export const databaseProperties = sqliteTable(
  "database_properties",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull(),
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
    /** When it last changed (ms), for sync. */
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("database_properties_db_idx").on(t.databaseId)],
);

/**
 * The relation column of a database that decides who may read its rows besides the people of the whole database: whoever
 * the row it points to is shared with. At most one. Not a setting of the column, which a copy or an import would bring
 * along. Written by `setAccessColumn` (access-columns.ts) alone.
 */
export const accessColumns = sqliteTable("access_columns", {
  databaseId: text("database_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  propertyId: text("property_id")
    .notNull()
    .unique()
    .references(() => databaseProperties.id, { onDelete: "cascade" }),
  /** The database the column points to. */
  scopeDatabaseId: text("scope_database_id")
    .notNull()
    .references(() => pages.id, { onDelete: "cascade" }),
});

/** Where each row of such a database points now, if to exactly one row. Kept by triggers (db/row-scopes.ts), never written by hand. */
export const rowScopes = sqliteTable(
  "row_scopes",
  {
    rowId: text("row_id")
      .primaryKey()
      .references(() => pages.id, { onDelete: "cascade" }),
    databaseId: text("database_id").notNull(),
    scopeRowId: text("scope_row_id").notNull(),
    scopeDatabaseId: text("scope_database_id").notNull(),
    /** Since when (ms); 0: from its beginning. Whoever reads the row through this alone may see its past from here on. */
    since: integer("since").notNull(),
  },
  // Not on the database alone: SQLite would then read all its rows to find those of one person.
  (t) => [index("row_scopes_scope_idx").on(t.scopeRowId, t.databaseId)],
);

/** Where a row pointed before, from `since` to `until` (ms). It gives no access: it only tells where the past of a reader begins. */
export const rowScopePast = sqliteTable(
  "row_scope_past",
  {
    rowId: text("row_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    until: integer("until").notNull(),
    since: integer("since").notNull(),
    scopeRowId: text("scope_row_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.rowId, t.until] })],
);

/** Private file-cell preparations and their replay receipts. Only committed files enter attachments. */
export const fileCellUploads = sqliteTable(
  "file_cell_uploads",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    rowId: text("row_id").notNull().references(() => pages.id, { onDelete: "cascade" }),
    propertyId: text("property_id").notNull().references(() => databaseProperties.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id").notNull().unique(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    expiresAt: integer("expires_at").notNull(),
    committed: integer("committed", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.requestId] }),
    index("file_cell_uploads_expiry_idx").on(table.expiresAt),
    index("file_cell_uploads_row_idx").on(table.rowId),
    index("file_cell_uploads_property_idx").on(table.propertyId),
    index("file_cell_uploads_workspace_idx").on(table.workspaceId, table.committed, table.expiresAt),
  ],
);

/**
 * The next number of each ID column, only ever raised: a number stays used after its row is deleted for good. A column
 * has one counter per prefix of its keys; the one with the empty prefix numbers the whole column. Written by item-keys.ts.
 */
export const idCounters = sqliteTable(
  "id_counters",
  {
    propertyId: text("property_id")
      .notNull()
      .references(() => databaseProperties.id, { onDelete: "cascade" }),
    prefix: text("prefix").notNull().default(""),
    /** The row of a related database whose items are counted (a project), if any. */
    projectId: text("project_id").references(() => pages.id, { onDelete: "set null" }),
    next: integer("next").notNull(),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.prefix] }), index("id_counters_project_idx").on(t.projectId).where(sql`${t.projectId} IS NOT NULL`)],
);

/**
 * Every key an ID column has given out, now and earlier. When its row is deleted for good the key stays, pointing to
 * nothing, so that it is never given to another row. A key says that a row exists: nothing here may be shown to someone
 * without checking first that they can read the page it points to.
 */
export const itemKeys = sqliteTable(
  "item_keys",
  {
    propertyId: text("property_id")
      .notNull()
      .references(() => databaseProperties.id, { onDelete: "cascade" }),
    /** In capital letters. The number alone in a column numbered as a whole, whose prefix is only a way to show it. */
    key: text("key").notNull(),
    number: integer("number").notNull(),
    projectId: text("project_id").references(() => pages.id, { onDelete: "set null" }),
    pageId: text("page_id").references(() => pages.id, { onDelete: "set null" }),
    /** The key the row shows, not one it had before. */
    current: integer("current", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.propertyId, t.key] }),
    uniqueIndex("item_keys_current_idx").on(t.pageId, t.propertyId).where(sql`${t.current} = 1`),
    index("item_keys_page_idx").on(t.pageId, t.propertyId, t.projectId),
    index("item_keys_project_idx").on(t.projectId).where(sql`${t.projectId} IS NOT NULL`),
  ],
);

/**
 * What was changed in the rows of databases: one line per changed row and operation (row-changes.ts; the shape is in
 * docs/TRACKER_CONTRACTS.md). `operation` is a UUID as 16 bytes, `kind` and `source` are positions in the lists of
 * @nibloft/shared/row-events, `cells` is `{ column: [before, after, labels?] }`. Nobody may be shown a line without a
 * check of their access to its row.
 */
export const rowChanges = sqliteTable(
  "row_changes",
  {
    /** Never given again, so that "since line N" misses nothing when the newest line is deleted. */
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at").notNull(),
    operation: blob("operation", { mode: "buffer" }).notNull(),
    kind: integer("kind").notNull(),
    source: integer("source").notNull(),
    depth: integer("depth").notNull(),
    cause: integer("cause"),
    /** Null when nobody is known, and once the account is deleted. */
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    executor: text("executor"),
    databaseId: text("database_id").notNull(),
    rowId: text("row_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    cells: text("cells"),
  },
  (t) => [index("row_changes_row").on(t.rowId, t.id), index("row_changes_database").on(t.databaseId, t.id)],
);

/**
 * From when on the lines of a database are complete: since it was added here, since the record began, or since its old
 * lines were deleted. Written by a trigger (row-changes.ts). Its own date says less: an import can bring an old one.
 */
export const rowChangeStarts = sqliteTable("row_change_starts", {
  databaseId: text("database_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  since: integer("since").notNull(),
});

/**
 * New rows that no handler of events has been asked about yet, because the operation that added them still fills them (the
 * Notion import). Written with the row, and gone with the question (row-changes.ts). What a stop of the server left here is
 * asked about at the next start.
 */
export const unannouncedRows = sqliteTable("unannounced_rows", {
  /** The line of the record that says the row was made: who, when, by which way. */
  changeId: integer("change_id")
    .primaryKey()
    .references(() => rowChanges.id, { onDelete: "cascade" }),
  rowId: text("row_id")
    .notNull()
    .unique()
    .references(() => pages.id, { onDelete: "cascade" }),
  /** It came back with a backup: what reaches outside may have been told of it since. */
  restored: integer("restored", { mode: "boolean" }).notNull().default(false),
});

/**
 * What happened, for the handlers that wanted to know of it when it was written (event-handlers.ts). Not every change has
 * one, and it goes soon after. It holds values of cells, long texts in full: nobody is sent it as it is.
 */
export const events = sqliteTable(
  "events",
  {
    /** Never given again: with the handler's name it is the key of what the handler did. */
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at").notNull(),
    /** `row.changed` and the like (row-events.ts), or a name of its own for what isn't a change of a row. */
    kind: text("kind").notNull(),
    /** The row or page it is about, if there is one. Deleted for good, it takes its events with it. */
    pageId: text("page_id").references(() => pages.id, { onDelete: "cascade" }),
    /** The space of what is about no page, if it belongs to one. Of a page it is that of the page, which can move: null here. */
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    /** 0: a person's action. What a handler writes has one more. */
    depth: integer("depth").notNull(),
    /** The line of the change record, if there is one. It may be gone before the event is. */
    changeId: integer("change_id"),
    /** JSON: the rest of a change of a row, or what the kind says. */
    content: text("content").notNull(),
  },
  (t) => [index("events_page").on(t.pageId), index("events_workspace").on(t.workspaceId).where(sql`${t.workspaceId} IS NOT NULL`)],
);

/** One line for each event and handler that wanted it (event-delivery.ts). */
export const eventDeliveries = sqliteTable(
  "event_deliveries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    handler: text("handler").notNull(),
    /** Lines of one handler with the same text here are delivered one after the other: the id of the row. */
    stream: text("stream").notNull(),
    /** Of a feature for spaces: the space it was in when it was written. Each space has its own turn, so that none holds up another. */
    space: text("space"),
    /** Whether the handler reaches outside Nibloft, where nothing prevents a second time. */
    outside: integer("outside", { mode: "boolean" }).notNull(),
    state: text("state", { enum: ["waiting", "done", "given_up"] })
      .notNull()
      .default("waiting"),
    /** While it waits, from when on it may be taken: at once, after a failure, or when the time of the attempt under way is over. */
    nextAt: integer("next_at").notNull(),
    /** How often it was taken. */
    attempts: integer("attempts").notNull().default(0),
    /** JSON: what the handler decided when the event was written. */
    decision: text("decision").notNull(),
    /** JSON: the columns it asked for, of those in the event's snapshot. */
    columns: text("columns"),
    /** JSON: what it has already done in Nibloft, by name, with a few ids it gave. Each stored together with the change itself. */
    effects: text("effects").notNull().default("{}"),
    /** Why the last attempt failed, in words that hold nothing of a cell. */
    error: text("error"),
    /** When it was done or given up. */
    finishedAt: integer("finished_at"),
  },
  (t) => [
    uniqueIndex("event_deliveries_event").on(t.eventId, t.handler),
    index("event_deliveries_due").on(t.handler, t.nextAt).where(sql`${t.state} = 'waiting'`),
    index("event_deliveries_stream").on(t.handler, t.stream, t.eventId).where(sql`${t.state} = 'waiting'`),
    index("event_deliveries_space").on(t.handler, t.space, t.nextAt).where(sql`${t.state} = 'waiting' AND ${t.space} IS NOT NULL`),
    index("event_deliveries_finished").on(t.state, t.finishedAt).where(sql`${t.state} <> 'waiting'`),
  ],
);

export const databaseViews = sqliteTable(
  "database_views",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull().default("table"),
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
    /** When it last changed (ms), for sync. */
    syncClock: integer("sync_clock").notNull().default(0),
    /**
     * Views of a linked view: the page showing the database and the id of its block there (`linkId`). Views without
     * an owner are those of the database itself.
     */
    ownerPageId: text("owner_page_id").references(() => pages.id, { onDelete: "cascade" }),
    ownerBlockId: text("owner_block_id"),
    /** Since when the block is no longer in its page (ms): its views go after a while, so that undo can bring them back. */
    orphanedAt: integer("orphaned_at"),
  },
  (t) => [index("database_views_db_idx").on(t.databaseId), index("database_views_owner_idx").on(t.ownerPageId, t.ownerBlockId)],
);

/**
 * How the pages of a database's rows are arranged: one document per database, saved as a whole. `document` null: back to the
 * standard page; the line stays, so that version numbers never begin again. Read and written by presentations.ts.
 */
export const databasePresentations = sqliteTable("database_presentations", {
  databaseId: text("database_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  /** One more with each save, from 1. */
  version: integer("version").notNull(),
  document: text("document", { mode: "json" }).$type<PresentationDocument>(),
  changedBy: text("changed_by").references(() => users.id, { onDelete: "set null" }),
  changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
});

export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  /** Setting values by key; passwords are encrypted. */
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Features of Nibloft that the owner of a space switches on there (space-features.ts). Off keeps the line with its settings. */
export const spaceFeatures = sqliteTable(
  "space_features",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Its id, as in the manifest. */
    feature: text("feature").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    /** Setting values by key; passwords are encrypted. */
    settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.feature] })],
);

/** When each timer of a feature is due next in each space (feature-work.ts). Kept while the feature is off. */
export const featureTimers = sqliteTable(
  "feature_timers",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The name of the timer. */
    timer: text("timer").notNull(),
    nextAt: integer("next_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.timer] })],
);

/** Trackers of the feature "Product management" (trackers.ts). A space can have several. */
export const trackers = sqliteTable(
  "trackers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index("trackers_workspace_idx").on(t.workspaceId)],
);

/** The databases of each tracker. A database is in one tracker at most, and is taken out when it is deleted for good. */
export const trackerDatabases = sqliteTable(
  "tracker_databases",
  {
    databaseId: text("database_id")
      .primaryKey()
      .references(() => pages.id, { onDelete: "cascade" }),
    trackerId: text("tracker_id")
      .notNull()
      .references(() => trackers.id, { onDelete: "cascade" }),
    part: text("part", { enum: ["items", "projects", "sprints", "initiatives", "releases"] }).notNull(),
    /** By meaning: the column that had it until it was deleted or got another type. Only to say so. */
    ended: text("ended", { mode: "json" }).$type<Partial<Record<TrackerMeaning, { name: string; by: EndedBy }>>>().notNull().default({}),
  },
  (t) => [uniqueIndex("tracker_databases_part_idx").on(t.trackerId, t.part)],
);

/** Setups of trackers, with what each has done so far (tracker-setup.ts): what was interrupted goes on from there. */
export const trackerSetups = sqliteTable(
  "tracker_setups",
  {
    /** Made by whoever starts it. The ids of everything it creates follow from it. */
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Which plan of steps it follows. */
    kind: text("kind").$type<SetupKind>().notNull(),
    /** As that plan understands them. */
    answers: text("answers", { mode: "json" }).$type<unknown>().notNull(),
    /** The language of who started it: what it creates is named in it, whoever continues. */
    locale: text("locale").$type<Locale>().notNull(),
    steps: text("steps", { mode: "json" }).$type<{ name: SetupStepName; state: SetupStepState }[]>().notNull(),
    failed: text("failed", { mode: "json" }).$type<{ step: SetupStepName; message: string }>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index("tracker_setups_workspace_idx").on(t.workspaceId)],
);

/** GitHub repositories connected with a space by a token (github.ts). Without a line in `github_tokens` one rests, and its links keep their state. */
export const githubConnections = sqliteTable(
  "github_connections",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** GitHub's number for it, which stays when it is renamed. */
    repositoryId: integer("repository_id").notNull(),
    /** "acme/website", and the names it had here before, in lower case. */
    name: text("name").notNull(),
    formerNames: text("former_names", { mode: "json" }).$type<string[]>().notNull().default([]),
    defaultBranch: text("default_branch").notNull(),
    private: integer("private", { mode: "boolean" }).notNull(),
    /** False: links show number and state only. */
    titles: integer("titles", { mode: "boolean" }).notNull(),
    /** Every change of a pull request up to this moment of GitHub's was read. Null: the first look isn't over. */
    readUntil: integer("read_until", { mode: "timestamp_ms" }),
    /** Of the first page of the list as it was then. */
    etag: text("etag"),
    /** What is half read: where to go on after a stop. */
    reading: text("reading", { mode: "json" }).$type<GitHubReading>().notNull().default({}),
    /** When all open ones were last looked at. */
    openCheckedAt: integer("open_checked_at", { mode: "timestamp_ms" }),
    askedAt: integer("asked_at", { mode: "timestamp_ms" }),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
    problem: text("problem").$type<GitHubProblem>(),
    /** In a row. */
    failures: integer("failures").notNull().default(0),
    /** Nothing is asked before. */
    pausedUntil: integer("paused_until", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("github_connections_repository_idx").on(t.workspaceId, t.repositoryId)],
);

/** The secret of each connection. It belongs to who entered it, and goes with their account. */
export const githubTokens = sqliteTable(
  "github_tokens",
  {
    connectionId: text("connection_id")
      .primaryKey()
      .references(() => githubConnections.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Encrypted (secrets.ts). */
    token: text("token").notNull(),
    /** Null: GitHub didn't say. */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    /** Which end of it the owners were told of beforehand. */
    warnedOf: integer("warned_of", { mode: "timestamp_ms" }),
  },
  (t) => [index("github_tokens_user_idx").on(t.userId)],
);

/** What GitHub said of pull requests, and of issues that a link leads to. Titles and descriptions are here whatever `titles` says: nothing sends them. */
export const githubItems = sqliteTable(
  "github_items",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => githubConnections.id, { onDelete: "cascade" }),
    /** Pull requests and issues of a repository are counted together. */
    number: integer("number").notNull(),
    kind: text("kind", { enum: ["pull", "issue"] }).notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    open: integer("open", { mode: "boolean" }).notNull(),
    /** Of a closed issue: "completed", "not_planned"… */
    reason: text("reason"),
    // Of pull requests only. `fork`: its branch is in another repository.
    draft: integer("draft", { mode: "boolean" }).notNull().default(false),
    branch: text("branch"),
    base: text("base"),
    fork: integer("fork", { mode: "boolean" }).notNull().default(false),
    // Times of GitHub's.
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    mergedAt: integer("merged_at", { mode: "timestamp_ms" }),
    /** When it was last seen in an answer, and the ETag of an answer about it alone. */
    seenAt: integer("seen_at", { mode: "timestamp_ms" }).notNull(),
    etag: text("etag"),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.number] }), index("github_items_open_idx").on(t.connectionId, t.open)],
);

/**
 * Projects whose keys are recognised in the pull requests of a repository, each with what its items are set to when one is opened and when it
 * is merged: options of their status, perhaps deleted since (github-items.ts). Without a line, "UTF-8" in a title is nothing.
 */
export const githubProjects = sqliteTable(
  "github_projects",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => githubConnections.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    opened: text("opened"),
    merged: text("merged"),
    /** What was stored before this project was added has been gone through for its keys. */
    looked: integer("looked", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.projectId] }), index("github_projects_project_idx").on(t.projectId)],
);

/** What a plugin keeps for one user (e.g. their account on another service), encrypted. */
export const pluginUserData = sqliteTable(
  "plugin_user_data",
  {
    pluginId: text("plugin_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    value: text("value").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.userId] })],
);

/** JSON a plugin keeps for one user. */
export const pluginUserStore = sqliteTable(
  "plugin_user_store",
  {
    pluginId: text("plugin_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.userId, t.key] })],
);

/** Notion workspace imported into a Nibloft space: its integration token, for importing again. */
export const notionConnections = sqliteTable("notion_connections", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  // Encrypted with APP_SECRET.
  token: text("token").notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  lastImportAt: integer("last_import_at", { mode: "timestamp_ms" }),
});

/** Which Nibloft page each imported Notion page, database or row became: a new import updates them. */
export const notionLinks = sqliteTable(
  "notion_links",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    notionId: text("notion_id").notNull(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Notion's last_edited_time when it was imported: unchanged pages are skipped next time.
    notionEditedAt: text("notion_edited_at"),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.notionId] }), index("notion_links_page_idx").on(t.pageId)],
);

/** Which Nibloft column each imported Notion database property became. */
export const notionPropertyLinks = sqliteTable(
  "notion_property_links",
  {
    propertyId: text("property_id")
      .primaryKey()
      .references(() => databaseProperties.id, { onDelete: "cascade" }),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    notionPropertyId: text("notion_property_id").notNull(),
  },
  (t) => [uniqueIndex("notion_property_links_unique").on(t.databaseId, t.notionPropertyId)],
);

/** Private iCal links: a user's read-only feed of the dates shown by one calendar block. */
export const calendarFeeds = sqliteTable(
  "calendar_feeds",
  {
    // Random and unguessable; calendar apps keep the whole link, so it is stored as is, like public links.
    token: text("token").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The block's id attribute, in the page content.
    blockId: text("block_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("calendar_feeds_block_unique").on(t.userId, t.pageId, t.blockId)],
);

/** Last time each user opened each page, for "Recently visited". */
export const pageVisits = sqliteTable(
  "page_visits",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    visitedAt: integer("visited_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.pageId] }), index("page_visits_recent_idx").on(t.userId, t.visitedAt)],
);

/** Versions of a page's content kept over time, for its history. */
export const pageSnapshots = sqliteTable(
  "page_snapshots",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // ProseMirror JSON of the content at that time.
    content: text("content", { mode: "json" }).notNull(),
    // Who edited the page since the previous version.
    authors: text("authors", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Set on the version a restore produced: when the restored version was made.
    restoredFrom: integer("restored_from", { mode: "timestamp_ms" }),
    // Set on a version written by an app or AI agent through the API: its token's name.
    agent: text("agent"),
    createdAt: createdAt(),
  },
  (t) => [index("page_snapshots_page_idx").on(t.pageId, t.createdAt)],
);

/** Only owner-initiated reviews are stored. A new review replaces the workspace's previous policy and preview. */
export const historyRetentionReviews = sqliteTable("history_retention_reviews", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  policyKey: text("policy_key").notNull(),
  startedAt: integer("started_at").notNull(),
  eligibleAt: integer("eligible_at").notNull(),
  preview: text("preview", { mode: "json" }).$type<HistoryRetentionPreview>(),
});

/** Reminders set on dates written in pages: one per date and per page, for the user who set it. */
export const reminders = sqliteTable(
  "reminders",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The date's id in the page content.
    mentionId: text("mention_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The date as written: "2026-11-15" or "2026-11-15T09:00".
    date: text("date").notNull(),
    remindAt: integer("remind_at", { mode: "timestamp_ms" }).notNull(),
    // The line of text the date is in.
    text: text("text").notNull().default(""),
    // Sent to the user's devices.
    notifiedAt: integer("notified_at", { mode: "timestamp_ms" }),
    // Marked as done by the user.
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
    // "Remind me later", in the inbox (inbox.ts).
    laterUntil: integer("later_until", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("reminders_mention_unique").on(t.pageId, t.mentionId),
    index("reminders_user_idx").on(t.userId, t.remindAt),
    // The reminders still to be sent (reminders.ts).
    index("reminders_unsent_idx").on(t.remindAt).where(sql`${t.notifiedAt} IS NULL AND ${t.dismissedAt} IS NULL`),
  ],
);

/** Devices that receive notifications (Web Push), one per browser or installed app. */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    endpoint: text("endpoint").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("push_subscriptions_user_idx").on(t.userId)],
);

/** Personal API tokens: each one acts as its user, limited to some spaces, and possibly to reading. */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // SHA-256 of the token: it is shown once, at creation.
    tokenHash: text("token_hash").notNull(),
    // Its first characters, to tell tokens apart in the list.
    prefix: text("prefix").notNull(),
    workspaceIds: text("workspace_ids", { mode: "json" }).$type<string[]>().notNull(),
    readOnly: integer("read_only", { mode: "boolean" }).notNull().default(true),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    // Tokens given to an app connected with OAuth: the app, and the token that renews the access when it expires.
    clientId: text("client_id").references(() => oauthClients.id, { onDelete: "cascade" }),
    refreshHash: text("refresh_hash"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("api_tokens_hash_unique").on(t.tokenHash),
    uniqueIndex("api_tokens_refresh_unique").on(t.refreshHash),
    index("api_tokens_user_idx").on(t.userId),
  ],
);

/** Apps that registered themselves to connect with OAuth (such as Claude's connectors). */
export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
  createdAt: createdAt(),
});

/** Codes given to an app once the user allowed it, exchanged within minutes for its token. */
export const oauthCodes = sqliteTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  // PKCE: the S256 hash of the secret the app proves it holds.
  codeChallenge: text("code_challenge").notNull(),
  workspaceIds: text("workspace_ids", { mode: "json" }).$type<string[]>().notNull(),
  readOnly: integer("read_only", { mode: "boolean" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

/** What apps and agents changed with a user's tokens, for "My account". */
export const agentActivity = sqliteTable(
  "agent_activity",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The token's name when it was used: kept after the token is revoked.
    agent: text("agent").notNull(),
    // What was done, e.g. "page.create", "content.replace", "row.update".
    action: text("action").notNull(),
    pageId: text("page_id"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_activity_user_idx").on(t.userId, t.createdAt)],
);

/**
 * Addresses on the web in the section "Links" of an item (web-links.ts). They go with the page and into no copy of it. `address` is
 * what an address is known by (`webLinkAddress`): one line for each on a page. A provider (link-providers.ts) finds the links it knows by
 * `reference`, its own name for the thing, whatever way the address was written.
 */
export const externalLinks = sqliteTable(
  "external_links",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    address: text("address").notNull(),
    // What the page it leads to says, and the name that somebody gave the link instead. Null: none.
    title: text("title"),
    name: text("name"),
    // Whether who added it was a member of the space the page is in: only then a provider whose titles may be private looks at it.
    byMember: integer("by_member", { mode: "boolean" }).notNull().default(false),
    // The provider that knows the address, if one does, and what it says of it.
    provider: text("provider"),
    reference: text("reference"),
    kind: text("kind"),
    state: text("state"),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>(),
    // When the page was last read, or the provider last answered: the date of the state.
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
    // When the provider is to be asked again.
    refreshAt: integer("refresh_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("external_links_page_address").on(t.pageId, t.address),
    index("external_links_address").on(t.address),
    index("external_links_reference").on(t.provider, t.reference),
    index("external_links_refresh").on(t.provider, t.refreshAt),
  ],
);

/**
 * Pages in the section "Links" of a page (added-links.ts), beside the links in its text, which come and go with the words.
 * `page_id` is the page that has the link there, `target_id` the one it leads to; a pair is in it once, whichever way round.
 * They go with either page, and into no copy of one.
 */
export const pageLinks = sqliteTable(
  "page_links",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    targetId: text("target_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.targetId] }),
    index("page_links_target").on(t.targetId),
    check("page_links_two_pages", sql`${t.pageId} <> ${t.targetId}`),
  ],
);

/** What is left of a link when its provider may say nothing more of it: the address, and the name that somebody gave it. */
export const PLAIN_LINK = { provider: null, reference: null, title: null, kind: null, state: null, data: null, checkedAt: null, refreshAt: null };

/** Links to a button's form, for people without an account: their answers run the button's steps as its author. */
export const publicForms = sqliteTable(
  "public_forms",
  {
    token: text("token").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    blockId: text("block_id").notNull(),
    // Who made the link: the steps run with their rights.
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The configuration the author published. Existing links need the author to confirm it once.
    configHash: text("config_hash"),
    // Same protection as public links: a password (argon2 hash) and an end date, both optional.
    passwordHash: text("password_hash"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("public_forms_block_unique").on(t.pageId, t.blockId)],
);

/** A discussion on a page: about a passage (anchor) or the whole page. Its messages are in `comments`. */
export const commentThreads = sqliteTable(
  "comment_threads",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Encoded Yjs relative positions (base64) of the passage's start and end; null for the whole page.
    anchorStart: text("anchor_start"),
    anchorEnd: text("anchor_end"),
    quote: text("quote").notNull().default(""),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    resolvedBy: text("resolved_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    // When it last changed (ms), stamped by SQLite triggers (migration 0035).
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("comment_threads_page_idx").on(t.pageId)],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => commentThreads.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Text; `<@userId>` mentions someone. "markdown": with the marks of `@nibloft/shared/comment-format`.
    body: text("body").notNull(),
    format: text("format", { enum: ["plain", "markdown"] }).notNull().default("plain"),
    editedAt: integer("edited_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    // When it last changed (ms), stamped by SQLite triggers (migration 0035). The iPad's comment targets use it.
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("comments_thread_idx").on(t.threadId)],
);

/** The pages that comments link to, for their backlinks. A target may be gone. */
export const commentLinks = sqliteTable(
  "comment_links",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => comments.id, { onDelete: "cascade" }),
    targetId: text("target_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.targetId] }), index("comment_links_target_idx").on(t.targetId)],
);

/**
 * The pictures and files of comments (comment-files.ts). They are the comment's, never the page's: nothing that lists, copies
 * or publishes `attachments` finds them here. Without a comment, one waits for the comment that is being written; it is its
 * writer's alone and goes after a day. Their bytes are kept by id beside those of attachments, and counted by triggers
 * (migration 0107). A row doesn't change but for its comment and its place in it.
 */
export const commentAttachments = sqliteTable(
  "comment_attachments",
  {
    id: text("id").primaryKey(),
    /** That of its comment, also while it waits for one. */
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    commentId: text("comment_id").references(() => comments.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    /** Of a picture, as it is shown. */
    width: integer("width"),
    height: integer("height"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("comment_attachments_comment_idx").on(t.commentId, t.position),
    index("comment_attachments_page_idx").on(t.pageId),
    index("comment_attachments_author_idx").on(t.createdBy),
  ],
);

/** The signs that people gave a comment (comment-reactions.ts), each once by each of them. They go with it. */
export const commentReactions = sqliteTable(
  "comment_reactions",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => comments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sign: text("sign").$type<ReactionSign>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.userId, t.sign] }), index("comment_reactions_user_idx").on(t.userId)],
);

/** Someone was mentioned in a comment, or a thread they take part in got a reply. */
export const commentNotifications = sqliteTable(
  "comment_notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    commentId: text("comment_id")
      .notNull()
      .references(() => comments.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["mention", "reply"] }).notNull(),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    // "Remind me later", in the inbox (inbox.ts).
    laterUntil: integer("later_until", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("comment_notifications_user_idx").on(t.userId, t.createdAt), uniqueIndex("comment_notifications_unique").on(t.userId, t.commentId)],
);

/**
 * Who watches a page or a row (watching.ts). A line with `watching` off is somebody who stopped: what makes others watch by
 * itself leaves it alone. It says nothing about access: whoever tells somebody of the page, or shows who watches it, asks.
 */
export const pageWatches = sqliteTable(
  "page_watches",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    watching: integer("watching", { mode: "boolean" }).notNull(),
    reason: text("reason").$type<WatchReason>().notNull(),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.userId] }), index("page_watches_user").on(t.userId)],
);

/**
 * Who watches a saved view (view-watching.ts). Nobody does by itself, so who stops has no line any more. It says nothing about
 * access either.
 */
export const viewWatches = sqliteTable(
  "view_watches",
  {
    viewId: text("view_id")
      .notNull()
      .references(() => databaseViews.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.viewId, t.userId] }), index("view_watches_user").on(t.userId)],
);

/**
 * Notices of assignments, of reactions to somebody's comments, and of changes and comments of what somebody watches (notices.ts). Mentions and replies have
 * tables of their own, `comment_notifications` and `page_mentions`; the inbox shows all of them (inbox.ts).
 */
export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The strongest of what it tells of. */
    kind: text("kind").$type<WatchNoticeKind>().notNull(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    /** Null when nobody did it: an automation, a form, an account that is gone. */
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    /** Ids and values, no titles and no names (NoticeContent): shown with the rights of the moment. */
    content: text("content", { mode: "json" }).$type<NoticeContent>().notNull(),
    /** While it waits, what else the same person does to the same page joins the line with the same text here. */
    groupKey: text("group_key").notNull(),
    /** When the first change was made. */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** From when on it may be given. */
    readyAt: integer("ready_at", { mode: "timestamp_ms" }).notNull(),
    /** When it was given, after a last look at the rights. Null: it still waits, and nobody is shown it. */
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    laterUntil: integer("later_until", { mode: "timestamp_ms" }),
    doneAt: integer("done_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("notifications_waiting").on(t.userId, t.groupKey).where(sql`${t.deliveredAt} IS NULL`),
    index("notifications_ready").on(t.readyAt).where(sql`${t.deliveredAt} IS NULL`),
    index("notifications_user").on(t.userId, t.deliveredAt),
    index("notifications_page").on(t.pageId),
  ],
);

/** "When this happens to a row of the database, run these steps" (see automations.ts). */
export const automations = sqliteTable(
  "automations",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull().default(""),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    trigger: text("trigger", { mode: "json" }).notNull(),
    steps: text("steps", { mode: "json" }).notNull(),
    // The steps run as this person, with their rights.
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [index("automations_database_idx").on(t.databaseId)],
);

export const automationRuns = sqliteTable(
  "automation_runs",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    rowId: text("row_id"),
    // For dates reached: "<row>:<date>", so that each date sets it off once.
    key: text("key"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("automation_runs_idx").on(t.automationId, t.createdAt), uniqueIndex("automation_runs_key_unique").on(t.automationId, t.key)],
);

export const rowCreationEvents = sqliteTable("row_creation_events", {
  rowId: text("row_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  databaseId: text("database_id")
    .notNull()
    .references(() => pages.id, { onDelete: "cascade" }),
  automationIds: text("automation_ids", { mode: "json" }).$type<string[]>().notNull(),
});

/** A template that makes a new page or row on a schedule (see recurrences.ts). */
export const recurrences = sqliteTable("recurrences", {
  templateId: text("template_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  rule: text("rule", { mode: "json" }).notNull(),
  nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  // New pages are made as this person, with their rights.
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
});

/** People mentioned in page content ("@Name"): one row per mention, which is also their notification. */
export const pageMentions = sqliteTable(
  "page_mentions",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The id of the mention in the content.
    mentionId: text("mention_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    // Older rows kept only the rendered excerpt, without the page ids needed for access checks.
    excerpt: text("excerpt").notNull().default(""),
    excerptSource: text("excerpt_source", { mode: "json" }).$type<ProseMirrorNode>(),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    // As for comments.
    laterUntil: integer("later_until", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("page_mentions_user_idx").on(t.userId, t.createdAt), uniqueIndex("page_mentions_unique").on(t.pageId, t.mentionId, t.userId)],
);

/** The schedule of automatic backups (one row, "default"), and how the last one went. */
export const backupSchedules = sqliteTable("backup_schedules", {
  id: text("id").primaryKey(),
  // BackupScheduleInput, without the WebDAV password.
  config: text("config", { mode: "json" }).notNull(),
  // The WebDAV password, encrypted with APP_SECRET.
  secret: text("secret"),
  nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  lastName: text("last_name"),
  lastSize: integer("last_size"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Images people uploaded to use as page icons, shared by everyone on the server. Pages refer to one as "icon:<id>". */
export const customIcons = sqliteTable("custom_icons", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // The file's name in the "icons" folder of the data folder.
  file: text("file").notNull(),
  bytes: integer("bytes"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

/** How the server sends e-mail (one row, "default"): SMTP or Resend. */
/** Searching photo libraries for page covers (one row, "default"). */
export const coverSearchSettings = sqliteTable("cover_search_settings", {
  id: text("id").primaryKey(),
  // { openverse, allowNonCommercial }.
  config: text("config", { mode: "json" }).notNull(),
  // API keys of Unsplash and Pexels, encrypted with APP_SECRET.
  unsplashKey: text("unsplash_key"),
  pexelsKey: text("pexels_key"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const mailSettings = sqliteTable("mail_settings", {
  id: text("id").primaryKey(),
  // MailSettingsInput, without the password or key.
  config: text("config", { mode: "json" }).notNull(),
  // The SMTP password or the Resend key, encrypted with APP_SECRET.
  secret: text("secret"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Links sent by "Forgot password", valid for an hour and once. */
export const passwordResets = sqliteTable(
  "password_resets",
  {
    // SHA-256 of the token in the link.
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("password_resets_user_idx").on(t.userId)],
);

/**
 * One pending link per account, sent to `email`. `confirmOnly`: requested through single sign-on to prove the mailbox of
 * the address the account already has. It never changes the address, and a trigger removes it when the address changes
 * or the account is disabled.
 */
export const emailChanges = sqliteTable("email_changes", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  confirmOnly: integer("confirm_only", { mode: "boolean" }).notNull().default(false),
});

export const ssoSettings = sqliteTable("sso_settings", {
  id: text("id").primaryKey(),
  // SsoSettingsInput, without the client secret.
  config: text("config", { mode: "json" }).notNull(),
  // The client secret, encrypted with APP_SECRET.
  secret: text("secret"),
  // SHA-256 of the SCIM token, or null when SCIM is off.
  scimTokenHash: text("scim_token_hash"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Choices administrators make for the whole server (one row, "default"): see InstanceSettings. */
export const instanceSettings = sqliteTable("instance_settings", {
  id: text("id").primaryKey(),
  config: text("config", { mode: "json" }).notNull(),
  logoBytes: integer("logo_bytes"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * A journal of changes to pages, columns, views, attachments, comment threads and comments, in order. Filled by SQLite
 * triggers (migration 0034 and later), so every way of changing data is recorded. Read today by the iPad's comment
 * commands (an id deleted once is never reused) and once by mobile migration 0034. `origin` comes from sync_state and
 * is null for every new row.
 */
export const syncChanges = sqliteTable(
  "sync_changes",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    entity: text("entity", { enum: ["page", "property", "view", "attachment", "thread", "comment"] }).notNull(),
    entityId: text("entity_id").notNull(),
    workspaceId: text("workspace_id"),
    deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
    origin: text("origin"),
    at: integer("at").notNull(),
  },
  (t) => [index("sync_changes_ws_idx").on(t.workspaceId, t.seq), index("sync_changes_entity_idx").on(t.entityId)],
);

/**
 * Read by SQLite triggers: `applying` gives sync_changes rows their `origin` and keeps the clocks as written,
 * `evicting_page` keeps a deleted page's id from being retired. No code writes these keys, so the triggers see them empty
 * (migration 0068 clears an `applying` left set by an interrupted push of the old desktop sync).
 */
export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: text("value"),
});

/**
 * Retired: a space of the old desktop app kept in sync with a Nibloft server. No code reads or writes it any more. It is
 * kept here so that `db:generate` doesn't drop it by accident; a migration in a later release can drop the table.
 */
export const syncLinks = sqliteTable("sync_links", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  serverUrl: text("server_url").notNull(),
  clientId: text("client_id").notNull(),
  /** Encrypted with APP_SECRET (secrets.ts). */
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  accessExpiresAt: integer("access_expires_at", { mode: "timestamp_ms" }).notNull(),
  /** This peer's id, sent with each push so its own changes aren't sent back. */
  peerId: text("peer_id").notNull(),
  /** The account here that made the link, and its account on the server: the same person (authors of comments…). */
  userId: text("user_id"),
  remoteUserId: text("remote_user_id"),
  /** Last change of the server already pulled, and last local change already pushed. */
  pulledSeq: integer("pulled_seq").notNull().default(0),
  pushedSeq: integer("pushed_seq").notNull().default(0),
  lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  createdAt: createdAt(),
});

/** Rows whose cells_text must be computed again (their cells or their database's columns changed): filled by triggers. */
export const searchStale = sqliteTable("search_stale", {
  pageId: text("page_id").primaryKey(),
});

/** A search with its filters, saved under a name by a user. */
export const savedSearches = sqliteTable(
  "saved_searches",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    query: text("query").notNull().default(""),
    filters: text("filters", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("saved_searches_user_idx").on(t.userId)],
);

/**
 * The to-dos written in pages, one row per to-do in the order of its page ("Tasks"). Derived from the content: rebuilt
 * for a page each time its content changes (see tasks.ts), except `checkedAt`, carried over from the previous rows.
 */
export const pageTasks = sqliteTable(
  "page_tasks",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Its rank among the to-dos of the page.
    position: integer("position").notNull(),
    blockId: text("block_id"),
    // Its line, without its date.
    text: text("text").notNull().default(""),
    checked: integer("checked", { mode: "boolean" }).notNull().default(false),
    // The first date written in its line.
    date: text("date"),
    // The people it mentions.
    mentions: text("mentions", { mode: "json" }).$type<string[]>().notNull().default([]),
    repeat: text("repeat"),
    // When it was seen checked (null when it was already checked when first seen).
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.position] }), index("page_tasks_checked_idx").on(t.checked, t.checkedAt)],
);

/**
 * Pages whose stored links may still hold the title of the page they lead to, as versions up to 0.4 wrote them. Filled
 * once by the migration, emptied by page-links.ts.
 */
export const pageLinkWork = sqliteTable("page_link_work", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
});

/** Pages whose to-dos must be read again (their content changed): filled by triggers. */
export const pageTasksStale = sqliteTable("page_tasks_stale", {
  pageId: text("page_id").primaryKey(),
});

/**
 * The databases used as a task list with somebody responsible (docs/TRACKER_CONTRACTS.md, "Task databases"), and the columns
 * and options that `row_tasks` was read with. Derived, like the table below (row-tasks.ts).
 */
export const rowTaskLists = sqliteTable("row_task_lists", {
  databaseId: text("database_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  columns: text("columns").notNull(),
});

/**
 * Who is responsible for which row of a task list, one line for each person, without the cancelled rows. It says nothing
 * about who may read a row: whoever reads this checks the rights on each of them.
 */
export const rowTasks = sqliteTable(
  "row_tasks",
  {
    rowId: text("row_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    done: integer("done", { mode: "boolean" }).notNull(),
    /** As the cell has it: a day, or a day with a time. Of a period, its end. */
    due: text("due"),
    /** When it was set to done. Null for one that was made or imported so. */
    doneAt: integer("done_at"),
  },
  (t) => [primaryKey({ columns: [t.rowId, t.userId] }), index("row_tasks_user_idx").on(t.userId, t.done, t.doneAt)],
);

/** Rows, and databases with all their rows, to be read again for `row_tasks`: filled by triggers. */
export const rowTasksStale = sqliteTable("row_tasks_stale", {
  pageId: text("page_id").primaryKey(),
});

/**
 * The activity log for administrators (audit.ts): who signed in, shared, published, exported, deleted, or changed a
 * role or a setting. Only ever added to, and emptied by age. The person's name and the target's label are copied so
 * that a line still reads after they are gone; no page content is kept.
 */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    createdAt: createdAt(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name"),
    actorEmail: text("actor_email"),
    // What was done, e.g. "auth.login", "page.shared", "settings.changed" (AUDIT_ACTIONS).
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    targetLabel: text("target_label"),
    details: text("details", { mode: "json" }).$type<Record<string, unknown>>(),
    ip: text("ip"),
  },
  (t) => [
    index("audit_events_created_idx").on(t.createdAt),
    index("audit_events_actor_idx").on(t.actorId, t.createdAt),
    index("audit_events_action_idx").on(t.action, t.createdAt),
  ],
);

/**
 * Annotations on attached files (annotations.ts, docs/READER.md). Ids are made by clients, so that a device offline can
 * create them. A deleted one stays as a tombstone (deletedAt) for a while, so that devices that sync hear of it.
 */
export const fileAnnotations = sqliteTable(
  "file_annotations",
  {
    id: text("id").primaryKey(),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    // highlight, underline, strike, note, region, ink (ANNOTATION_KINDS); free text so that new kinds need no migration.
    kind: text("kind").notNull(),
    color: text("color").notNull(),
    // The first page it is on, from 0.
    page: integer("page").notNull(),
    // Versioned JSON (v: 1), coordinates as fractions of the page: see packages/shared/src/annotations.ts.
    anchor: text("anchor", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    // The quoted text of a text annotation, copied out of the anchor for search.
    quote: text("quote"),
    comment: text("comment"),
    // SHA-256 of the file the anchor was made on, to place it again if the file is replaced.
    fileSha: text("file_sha"),
    // Grows by one on each change; clients send the one they saw to detect conflicts.
    rev: integer("rev").notNull().default(1),
    // When it last changed, from the "annotations" counter: the cursor of GET …/annotations?since=.
    seq: integer("seq").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("file_annotations_page_idx").on(t.attachmentId, t.page), index("file_annotations_seq_idx").on(t.attachmentId, t.seq)],
);

/** Numbers that only grow (by name), such as the sequence of annotation changes. */
export const counters = sqliteTable("counters", {
  name: text("name").primaryKey(),
  value: integer("value").notNull().default(0),
});

/** Where each user stopped reading a file, so that another device opens it there. */
export const readingStates = sqliteTable(
  "reading_states",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    page: integer("page").notNull(),
    // How far down the page, 0..1.
    offset: real("offset").notNull(),
    // "fit-width", "fit-page" or a number; null for the reader's default.
    zoom: text("zoom", { mode: "json" }).$type<string | number>(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.attachmentId] })],
);

/**
 * Passages of files quoted in pages (fileQuote blocks), for "Quoted in" in the reader. Derived from the content: rebuilt
 * for a page when its content changes (annotations.ts), like page_tasks.
 */
export const annotationReferences = sqliteTable(
  "annotation_references",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Its rank among the quotes of the page.
    position: integer("position").notNull(),
    // No foreign keys: a quote stays in the page when its file or its annotation goes.
    attachmentId: text("attachment_id").notNull(),
    annotationId: text("annotation_id"),
    blockId: text("block_id"),
    page: integer("page").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.position] }), index("annotation_references_file_idx").on(t.attachmentId)],
);

/** Pages whose quotes must be read again (their content changed): filled by triggers. */
export const annotationReferencesStale = sqliteTable("annotation_references_stale", {
  pageId: text("page_id").primaryKey(),
});

export const syncInstance = sqliteTable(
  "sync_instance",
  {
    id: integer("id").primaryKey(),
    incarnation: text("incarnation").notNull(),
    rotateOnStart: integer("rotate_on_start", { mode: "boolean" }).notNull().default(false),
    rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [check("sync_instance_singleton", sql`${t.id} = 1`)],
);

export const surfaceHeads = sqliteTable(
  "surface_heads",
  {
    pk: integer("pk").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .unique()
      .references(() => pages.id, { onDelete: "cascade" }),
    pageType: text("page_type", { enum: ["notebook", "whiteboard"] }).notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    generation: integer("generation").notNull().default(1),
    seq: integer("seq").notNull().default(0),
    lowWater: integer("low_water").notNull().default(0),
    liveScopes: integer("live_scopes").notNull().default(0),
    liveItems: integer("live_items").notNull().default(0),
    retainedBytes: integer("retained_bytes").notNull().default(0),
    retainedScopes: integer("retained_scopes").notNull().default(0),
    issuedItems: integer("issued_items").notNull().default(0),
    issuedScopes: integer("issued_scopes").notNull().default(0),
    receiptCount: integer("receipt_count").notNull().default(0),
    textDirty: integer("text_dirty", { mode: "boolean" }).notNull().default(false),
    textIndexedAt: integer("text_indexed_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("surface_heads_dirty")
      .on(t.pk)
      .where(sql`text_dirty = 1`),
    check("surface_heads_page_type", sql`${t.pageType} IN ('notebook', 'whiteboard')`),
    check("surface_heads_generation", sql`${t.generation} BETWEEN 1 AND 9007199254740991`),
    check("surface_heads_seq", sql`${t.seq} BETWEEN 0 AND 9007199254740991`),
    check("surface_heads_low_water", sql`${t.lowWater} BETWEEN 0 AND ${t.seq}`),
  ],
);

export const surfaceScopes = sqliteTable(
  "surface_scopes",
  {
    pk: integer("pk").primaryKey(),
    head: integer("head")
      .notNull()
      .references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kind: text("kind", { enum: ["sheet", "board"] }).notNull(),
    orderKey: text("order_key").notNull(),
    height: real("height"),
    paper: text("paper", { mode: "json" }).$type<Record<string, unknown>>(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    itemSeq: integer("item_seq").notNull().default(0),
    restoredSeq: integer("restored_seq").notNull().default(0),
    liveItems: integer("live_items").notNull().default(0),
    liveBytes: integer("live_bytes").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("surface_scopes_id").on(t.head, t.id),
    uniqueIndex("surface_scopes_head_pk").on(t.head, t.pk),
    index("surface_scopes_tombstones")
      .on(t.deletedAt)
      .where(sql`deleted_at IS NOT NULL`),
    index("surface_scopes_author").on(t.createdBy),
    check("surface_scopes_kind", sql`${t.kind} IN ('sheet', 'board')`),
  ],
);

export const surfaceItems = sqliteTable(
  "surface_items",
  {
    head: integer("head").notNull(),
    scope: integer("scope").notNull(),
    id: blob("id", { mode: "buffer" }).notNull(),
    type: text("type").notNull(),
    orderKey: text("order_key").notNull(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>(),
    data: blob("data", { mode: "buffer" }),
    minX: integer("min_x"),
    minY: integer("min_y"),
    maxX: integer("max_x"),
    maxY: integer("max_y"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    foreignKey({ columns: [t.head, t.scope], foreignColumns: [surfaceScopes.head, surfaceScopes.pk] }).onDelete("cascade"),
    uniqueIndex("surface_items_id").on(t.head, t.id),
    index("surface_items_scope_seq").on(t.head, t.scope, t.seq),
    index("surface_items_tombstones")
      .on(t.deletedAt)
      .where(sql`deleted_at IS NOT NULL`),
    index("surface_items_author").on(t.createdBy),
    // Live typed text of a sheet: the search projection, and whether moving or hiding a sheet changes it.
    index("surface_items_live_text")
      .on(t.head, t.scope)
      .where(sql`deleted_at IS NULL AND type IN ('text', 'sticky')`),
  ],
);

export const surfaceReceipts = sqliteTable(
  "surface_receipts",
  {
    head: integer("head")
      .notNull()
      .references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    opId: blob("op_id", { mode: "buffer" }).notNull(),
    actor: text("actor").notNull(),
    hash: blob("hash", { mode: "buffer" }).notNull(),
    seq: integer("seq").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    duplicateCount: integer("duplicate_count"),
  },
  (t) => [
    uniqueIndex("surface_receipts_op").on(t.head, t.opId),
    index("surface_receipts_age").on(t.createdAt),
    index("surface_receipts_head_age").on(t.head, t.createdAt),
  ],
);

// SQLite's WITHOUT ROWID option and the triggers are declared by the SQL migration.
export const surfaceRetiredItems = sqliteTable(
  "surface_retired_items",
  {
    head: integer("head")
      .notNull()
      .references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    id: blob("id", { mode: "buffer" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.head, t.id] })],
);

export const surfaceRetiredScopes = sqliteTable(
  "surface_retired_scopes",
  {
    head: integer("head")
      .notNull()
      .references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    id: text("id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.head, t.id] })],
);

// Shared by every page kind. The mobile migration keeps the original table name.
// If a migration rebuilds pages, recreate surface_retire_page_id and surface_reserved_page_id
// from 0034_s19_retired_page_ids.sql after the rebuild.
export const retiredPageIds = sqliteTable("surface_retired_pages", {
  id: text("id").primaryKey(),
});

export const surfaceCreateKeys = sqliteTable(
  "surface_create_keys",
  {
    actor: text("actor").notNull(),
    opId: blob("op_id", { mode: "buffer" }).notNull(),
    hash: blob("hash", { mode: "buffer" }).notNull(),
    pageId: text("page_id").notNull().unique(),
  },
  (t) => [primaryKey({ columns: [t.actor, t.opId] })],
);

export * from "./machine-schema.js";
export * from "./backup-job-schema.js";
export * from "./storage-schema.js";
export * from "./sso-schema.js";
export * from "./usage-schema.js";
export * from "./ai-schema.js";
