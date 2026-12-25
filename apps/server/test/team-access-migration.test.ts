import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));

function withMigrationPrefix(lastTag: string, run: (sqlite: Database.Database, upgrade: () => void) => void) {
  const dir = makeTestTempDir("team-access-migration-");
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
    const last = journal.entries.findIndex(({ tag }) => tag === lastTag);
    expect(last).toBeGreaterThanOrEqual(0);
    const entries = journal.entries.slice(0, last + 1);
    fs.mkdirSync(path.join(dir, "meta"));
    fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) fs.symlinkSync(path.join(migrations, `${tag}.sql`), path.join(dir, `${tag}.sql`));

    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: dir });
    run(sqlite, () => migrate(db, { migrationsFolder: migrations }));
  } finally {
    sqlite.close();
    removeTestTempDirSync(dir);
  }
}

it("preserves 0078 grants and requires team membership on newly restricted spaces", () => {
  withMigrationPrefix("0078_team_membership_invitations", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, role) VALUES
        ('member', 'Member', 'member@example.test', 'unused', 'member'),
        ('guest', 'Guest', 'guest@example.test', 'unused', 'guest');
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO workspaces (id, name, kind) VALUES ('legacy', 'Legacy', 'shared'), ('new', 'New', 'shared');
      INSERT INTO workspace_ownership (workspace_id, team_id) VALUES ('legacy', 'team');
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('legacy', 'member', 'owner');
      INSERT INTO pages (id, workspace_id) VALUES ('legacy-page', 'legacy'), ('new-page', 'new');
      INSERT INTO page_permissions (page_id, user_id, role) VALUES ('legacy-page', 'member', 'editor');
    `);
    upgrade();
    expect(sqlite.prepare("SELECT team_grants_only FROM workspace_ownership WHERE workspace_id = 'legacy'").pluck().get()).toBe(0);
    sqlite.exec(`
      INSERT INTO workspace_ownership (workspace_id, team_id, team_grants_only) VALUES ('new', 'team', 1);
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('new', 'member', 'owner'), ('new', 'guest', 'viewer');
      INSERT INTO page_permissions (page_id, user_id, role) VALUES ('new-page', 'member', 'editor'), ('new-page', 'guest', 'viewer');
    `);
    const workspaceGrants = () => sqlite.prepare("SELECT workspace_id FROM effective_workspace_members ORDER BY workspace_id").pluck().all();
    const pageGrants = () => sqlite.prepare("SELECT page_id || ':' || user_id FROM effective_page_permissions ORDER BY page_id, user_id").pluck().all();
    expect(workspaceGrants()).toEqual(["legacy"]);
    expect(pageGrants()).toEqual(["legacy-page:member", "new-page:guest"]);
    sqlite.exec("INSERT INTO team_members (team_id, user_id, role) VALUES ('team', 'member', 'member')");
    expect(workspaceGrants()).toEqual(["legacy", "new"]);
    expect(pageGrants()).toEqual(["legacy-page:member", "new-page:guest", "new-page:member"]);
    sqlite.exec("UPDATE users SET disabled = 1 WHERE id = 'member'");
    expect(workspaceGrants()).toEqual(["legacy"]);
    expect(pageGrants()).toEqual(["legacy-page:member", "new-page:guest"]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("upgrades from 0075, keeping existing grants and enforcing team-scoped group revocation", () => {
  withMigrationPrefix("0075_sso_identity_bindings", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('member', 'Member', 'member@example.test', 'unused');
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO workspaces (id, name, kind) VALUES ('team-space', 'Team', 'shared'), ('independent', 'Independent', 'shared');
      INSERT INTO workspace_ownership (workspace_id, team_id) VALUES ('team-space', 'team');
      INSERT INTO pages (id, workspace_id) VALUES ('team-page', 'team-space'), ('independent-page', 'independent');
      INSERT INTO groups (id, name) VALUES ('group', 'Readers');
      INSERT INTO group_members (group_id, user_id) VALUES ('group', 'member');
      INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES ('team-space', 'group', 'viewer'), ('independent', 'group', 'viewer');
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('team-page', 'group', 'viewer'), ('independent-page', 'group', 'viewer');
    `);
    const rows = () => ({
      workspaces: sqlite.prepare("SELECT workspace_id FROM effective_workspace_members ORDER BY workspace_id").pluck().all(),
      pages: sqlite.prepare("SELECT page_id FROM effective_page_permissions ORDER BY page_id").pluck().all(),
    });
    const before = rows();
    expect(before).toEqual({ workspaces: ["independent", "team-space"], pages: ["independent-page", "team-page"] });
    upgrade();
    expect(rows()).toEqual(before);
    sqlite.exec("INSERT INTO team_access_revocations (team_id, user_id) VALUES ('team', 'member')");
    expect(rows()).toEqual({ workspaces: ["independent"], pages: ["independent-page"] });
    sqlite.exec("INSERT INTO page_permissions (page_id, user_id, role) VALUES ('team-page', 'member', 'editor')");
    expect(rows()).toEqual({ workspaces: ["independent"], pages: ["independent-page", "team-page"] });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("upgrades active accounts and 0076 revocations without inventing draft recovery authorization", () => {
  withMigrationPrefix("0076_team_access_revocations", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES
        ('former', 'Former', 'former@example.test', 'unused'),
        ('current', 'Current', 'current@example.test', 'unused');
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO team_members (team_id, user_id, role) VALUES ('team', 'current', 'member');
      INSERT INTO workspaces (id, name, kind) VALUES ('space', 'Team', 'shared'), ('personal', 'Personal', 'shared');
      INSERT INTO workspace_ownership (workspace_id, team_id) VALUES ('space', 'team');
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'current', 'editor'), ('personal', 'former', 'owner');
      INSERT INTO team_access_revocations VALUES ('team', 'former');
    `);
    upgrade();
    expect(sqlite.prepare("SELECT team_id, user_id, recovery_generation FROM team_access_revocations").all()).toEqual([
      { team_id: "team", user_id: "former", recovery_generation: null },
    ]);
    expect(sqlite.prepare("SELECT * FROM team_draft_recovery_scopes").all()).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM team_draft_recovery_requests").all()).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM effective_workspace_members ORDER BY workspace_id").all()).toEqual([
      { workspace_id: "personal", user_id: "former", role: "owner" },
      { workspace_id: "space", user_id: "current", role: "editor" },
    ]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("backfills live episodes and bounded invitations from 0077 without treating a legacy flag as mailbox proof", () => {
  withMigrationPrefix("0077_team_draft_recovery", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, email_verified) VALUES ('member', 'Member', 'member@example.test', 'unused', 1);
      INSERT INTO teams (id, name) VALUES ('team', 'Team'), ('other', 'Other');
      INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team', 'member', 'member', 1000);
      INSERT INTO team_invitations (id, team_id, email, role, status, created_at) VALUES
        ('old', 'team', 'member@example.test', 'member', 'pending', 1000),
        ('used', 'team', 'member@example.test', 'member', 'accepted', 1000);
      INSERT INTO team_invitations (id, team_id, email, role) VALUES
        ('current', 'team', 'member@example.test', 'member'),
        ('duplicate', 'team', 'MEMBER@example.test', 'admin'),
        ('other-invite', 'other', 'member@example.test', 'admin');
    `);
    upgrade();
    const closedEpisodes = sqlite.prepare("SELECT id, joined_at, removed_at FROM team_membership_episodes WHERE team_id = 'team' ORDER BY removed_at, id");
    const original = closedEpisodes.get() as { id: string; joined_at: number; removed_at: number | null };
    expect(original).toEqual({ id: expect.any(String), joined_at: 1000, removed_at: null });
    const revision = (teamId: string) => sqlite.prepare("SELECT revision FROM team_revisions WHERE team_id = ?").pluck().get(teamId);
    const first = revision("team");
    const other = revision("other");
    expect(first).not.toBe(other);
    expect(sqlite.prepare("SELECT * FROM account_mailboxes").all()).toEqual([]);
    expect(sqlite.prepare("SELECT id, status, expires_at - created_at AS lifetime FROM team_invitations ORDER BY id").all()).toEqual([
      { id: "current", status: "pending", lifetime: 604800000 },
      { id: "duplicate", status: "revoked", lifetime: 604800000 },
      { id: "old", status: "expired", lifetime: 604800000 },
      { id: "other-invite", status: "pending", lifetime: 604800000 },
      { id: "used", status: "accepted", lifetime: 604800000 },
    ]);
    sqlite.exec(`
      DELETE FROM team_members WHERE team_id = 'team' AND user_id = 'member';
      INSERT INTO team_members (team_id, user_id, role, created_at) VALUES ('team', 'member', 'member', 1000);
    `);
    expect(revision("team")).not.toBe(first);
    expect(revision("other")).toBe(other);
    expect(closedEpisodes.all()).toEqual([
      { id: expect.not.stringMatching(original.id), joined_at: 1000, removed_at: null },
      { ...original, removed_at: expect.any(Number) },
    ]);
    sqlite.exec("DELETE FROM users WHERE id = 'member'");
    expect(sqlite.prepare("SELECT count(*) FROM team_membership_episodes WHERE removed_at IS NOT NULL").pluck().get()).toBe(2);
    sqlite.exec("DELETE FROM teams WHERE id = 'team'");
    expect(closedEpisodes.all()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("upgrades 0079 without changing instance group access and drops team assignments when a membership ends", () => {
  withMigrationPrefix("0079_team_workspace_grants", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('member', 'Member', 'member@example.test', 'unused');
      INSERT INTO teams (id, name) VALUES ('a', 'A'), ('b', 'B');
      INSERT INTO team_members (team_id, user_id, role) VALUES ('a', 'member', 'member'), ('b', 'member', 'member');
      INSERT INTO workspaces (id, name, kind) VALUES ('a-space', 'A', 'shared'), ('b-space', 'B', 'shared'), ('personal', 'Personal', 'shared');
      INSERT INTO workspace_ownership (workspace_id, team_id, team_grants_only) VALUES ('a-space', 'a', 1), ('b-space', 'b', 1);
      INSERT INTO pages (id, workspace_id) VALUES ('a-page', 'a-space'), ('b-page', 'b-space'), ('personal-page', 'personal');
      INSERT INTO groups (id, name) VALUES ('legacy', 'Readers');
      INSERT INTO group_members (group_id, user_id) VALUES ('legacy', 'member');
      INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES ('personal', 'legacy', 'viewer'), ('a-space', 'legacy', 'viewer');
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('personal-page', 'legacy', 'viewer'), ('a-page', 'legacy', 'viewer');
    `);
    const workspaces = () => sqlite.prepare("SELECT workspace_id FROM effective_workspace_members ORDER BY workspace_id").pluck().all();
    const pages = () => sqlite.prepare("SELECT page_id FROM effective_page_permissions ORDER BY page_id").pluck().all();
    expect(workspaces()).toEqual(["personal"]);
    expect(pages()).toEqual(["personal-page"]);
    upgrade();
    expect(workspaces()).toEqual(["personal"]);
    expect(pages()).toEqual(["personal-page"]);
    sqlite.exec(`
      INSERT INTO groups (id, name, team_id) VALUES ('a-group', 'Readers', 'a'), ('b-group', 'Readers', 'b');
      INSERT INTO group_members (group_id, user_id) VALUES ('a-group', 'member'), ('b-group', 'member');
      INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES ('a-space', 'a-group', 'viewer'), ('b-space', 'b-group', 'viewer');
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('a-page', 'a-group', 'viewer'), ('b-page', 'b-group', 'viewer');
      INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES ('b-space', 'a-group', 'editor'), ('personal', 'a-group', 'editor');
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('b-page', 'a-group', 'editor'), ('personal-page', 'a-group', 'editor');
    `);
    expect(workspaces()).toEqual(["a-space", "b-space", "personal"]);
    expect(pages()).toEqual(["a-page", "b-page", "personal-page"]);
    sqlite.exec("UPDATE pages SET workspace_id = 'personal' WHERE id = 'a-page'; UPDATE pages SET workspace_id = 'a-space' WHERE id = 'a-page'");
    expect(pages()).toEqual(["b-page", "personal-page"]);
    sqlite.exec("DELETE FROM team_members WHERE team_id = 'a' AND user_id = 'member'");
    expect(() => sqlite.exec("INSERT INTO group_members (group_id, user_id) VALUES ('a-group', 'member')")).toThrow("inactive team group member");
    sqlite.exec("INSERT INTO team_members (team_id, user_id, role) VALUES ('a', 'member', 'member')");
    expect(workspaces()).toEqual(["b-space", "personal"]);
    expect(sqlite.prepare("SELECT group_id FROM group_members ORDER BY group_id").pluck().all()).toEqual(["b-group", "legacy"]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("keeps every member and grant of 0086 without a limit, whatever a policy already holds", () => {
  withMigrationPrefix("0086_storage_allocations", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, role, disabled) VALUES
        ('member', 'Member', 'member@example.test', 'unused', 'member', 0),
        ('away', 'Away', 'away@example.test', 'unused', 'member', 1),
        ('guest', 'Guest', 'guest@example.test', 'unused', 'guest', 0);
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO policies (scope_key, team_id, revision, limits, features) VALUES ('team:team', 'team', 1, '{"historyDays":30}', '{}');
      INSERT INTO team_members (team_id, user_id, role) VALUES ('team', 'member', 'owner'), ('team', 'away', 'member');
      INSERT INTO workspaces (id, name, kind) VALUES ('legacy', 'Legacy', 'shared'), ('new', 'New', 'shared');
      INSERT INTO workspace_ownership (workspace_id, team_id, team_grants_only) VALUES ('legacy', 'team', 0), ('new', 'team', 1);
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES
        ('legacy', 'member', 'owner'), ('legacy', 'away', 'viewer'), ('legacy', 'guest', 'viewer'),
        ('new', 'member', 'owner'), ('new', 'away', 'viewer'), ('new', 'guest', 'viewer');
      INSERT INTO pages (id, workspace_id) VALUES ('old-page', 'legacy'), ('new-page', 'new');
      INSERT INTO page_permissions (page_id, user_id, role) VALUES
        ('old-page', 'guest', 'full'), ('new-page', 'guest', 'full'), ('new-page', 'member', 'full'), ('new-page', 'away', 'editor');
      INSERT INTO groups (id, name, team_id) VALUES ('ours', 'Ours', 'team'), ('company', 'Company', NULL);
      INSERT INTO group_members (group_id, user_id) VALUES ('ours', 'member'), ('company', 'member'), ('company', 'guest');
      INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES
        ('legacy', 'ours', 'viewer'), ('legacy', 'company', 'viewer'), ('new', 'ours', 'editor'), ('new', 'company', 'viewer');
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('new-page', 'ours', 'viewer'), ('old-page', 'company', 'viewer');
    `);
    const grants = () => ({
      spaces: sqlite.prepare("SELECT * FROM effective_workspace_members ORDER BY workspace_id, user_id, role").all(),
      pages: sqlite.prepare("SELECT * FROM effective_page_permissions ORDER BY page_id, user_id, role, local_only").all(),
    });
    const before = grants();
    expect(before.spaces).toHaveLength(8);
    upgrade();
    expect(grants()).toEqual(before);
    expect(sqlite.prepare("SELECT * FROM team_places").all()).toEqual([{ team_id: "team", member_limit: null, active_members: 1 }]);
    sqlite.exec("UPDATE users SET disabled = 0 WHERE id = 'away'");
    expect(sqlite.prepare("SELECT active_members FROM team_places").pluck().get()).toBe(2);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("keeps the members, waits and limits of 0087 where no approval is asked for", () => {
  withMigrationPrefix("0087_team_member_limit", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, role, disabled) VALUES
        ('member', 'Member', 'member@example.test', 'unused', 'member', 0),
        ('away', 'Away', 'away@example.test', 'unused', 'member', 1);
      INSERT INTO teams (id, name) VALUES ('full', 'Full'), ('open', 'Open');
      INSERT INTO policies (scope_key, team_id, revision, limits, features) VALUES ('team:full', 'full', 1, '{"activeMembers":1}', '{"guests":false}');
      INSERT INTO team_members (team_id, user_id, role) VALUES ('full', 'member', 'owner'), ('full', 'away', 'member'), ('open', 'away', 'member');
      INSERT INTO team_invitations (id, team_id, email, role, waiting_id, waiting_since) VALUES ('offer', 'full', 'x@example.test', 'member', 'wait', 1);
    `);
    const state = () => sqlite.prepare("SELECT team_id, user_id, role, waiting_id FROM team_members ORDER BY team_id, user_id").all();
    const revisions = () => sqlite.prepare("SELECT * FROM team_revisions ORDER BY team_id").all();
    const before = [state(), revisions()];
    upgrade();
    expect([state(), revisions()]).toEqual(before);
    expect(sqlite.prepare("SELECT waiting_id, waiting_account_id FROM team_invitations").get()).toEqual({ waiting_id: "wait", waiting_account_id: null });
    sqlite.exec("UPDATE users SET disabled = 0 WHERE id = 'away'");
    expect(sqlite.prepare("SELECT team_id FROM team_members WHERE waiting_id IS NOT NULL").pluck().all()).toEqual(["full"]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("keeps the approvals of 0088, and ends a receipt with its approval however that is removed", () => {
  withMigrationPrefix("0088_team_member_approval", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO teams (id, name) VALUES ('team', 'Team'), ('other', 'Other');
      INSERT INTO policies (scope_key, team_id, revision, limits, features) VALUES ('team:team', 'team', 1, '{}', '{"memberApproval":true}');
      INSERT INTO team_member_approvals (id, team_id, kind, waiting_id, account_id, role, incarnation, approved_at, expires_at, activated_at, episode_id) VALUES
        ('open', 'team', 'addition', 'a', 'one', 'member', 'now', 1, 9, NULL, NULL), ('used', 'team', 'addition', 'b', 'two', 'member', 'now', 1, 9, 2, 'x');
    `);
    const approvals = () => sqlite.prepare("SELECT * FROM team_member_approvals ORDER BY id").all();
    const revisions = () => sqlite.prepare("SELECT revision FROM team_revisions ORDER BY team_id").pluck().all();
    const before = [approvals(), revisions()];
    upgrade();
    expect([approvals(), revisions()]).toEqual(before);
    expect(sqlite.prepare("SELECT * FROM team_approval_receipts").all()).toEqual([]);

    sqlite.exec(`
      INSERT INTO team_approval_receipts (approval_id, team_id, writer_id, reference_hash, request_hash, incarnation, approved_at)
      VALUES ('open', 'team', 'key', '1', 'x', 'now', 1), ('used', 'team', 'key', '2', 'x', 'now', 1);
      UPDATE policies SET features = '{}' WHERE team_id = 'team';
    `);
    const receipts = () => sqlite.prepare("SELECT approval_id, end_reason, ended_at > 0 AS ended FROM team_approval_receipts ORDER BY approval_id").all();
    expect(receipts()).toEqual([
      { approval_id: "open", end_reason: "ended", ended: 1 },
      { approval_id: "used", end_reason: null, ended: null },
    ]);

    const [first, second] = revisions();
    sqlite.exec("UPDATE sync_instance SET incarnation = incarnation");
    expect(revisions()).toEqual([first, second]);
    sqlite.exec("UPDATE sync_instance SET incarnation = 'restored'");
    expect(new Set([first, second, ...revisions()]).size).toBe(4);
    sqlite.exec("DELETE FROM teams WHERE id = 'team'");
    expect(receipts()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("keeps the pending e-mail links of 0089, and ends only links that confirm the current address when it changes", () => {
  withMigrationPrefix("0089_team_approval_receipts", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('old', 'Old', 'old@example.test', 'unused'), ('a', 'A', 'a@example.test', 'unused'),
        ('b', 'B', 'b@example.test', 'unused'), ('c', 'C', 'c@example.test', 'unused');
      INSERT INTO email_changes (user_id, email, token_hash, expires_at) VALUES ('old', 'next@example.test', 'old', 9);
    `);
    upgrade();
    expect(sqlite.prepare("SELECT * FROM email_changes").all()).toEqual([
      { user_id: "old", email: "next@example.test", token_hash: "old", expires_at: 9, confirm_only: 0 },
    ]);
    const pending = () => sqlite.prepare("SELECT user_id FROM email_changes ORDER BY user_id").pluck().all();
    sqlite.exec(`
      INSERT INTO email_changes (user_id, email, token_hash, expires_at, confirm_only)
      SELECT id, email, id, 9, 1 FROM users WHERE id <> 'old';
      UPDATE users SET name = 'Renamed', email = email, email_verified = 1, disabled = 0;
    `);
    expect(pending()).toEqual(["a", "b", "c", "old"]);
    sqlite.exec("UPDATE users SET email = 'moved@example.test' WHERE id = 'a'; UPDATE users SET disabled = 1 WHERE id IN ('b', 'old')");
    expect(pending()).toEqual(["c", "old"]);
    sqlite.exec("DELETE FROM users WHERE id = 'c'");
    expect(pending()).toEqual(["old"]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("ends the open invitations of proven members from 0090, and nobody else's", () => {
  withMigrationPrefix("0090_email_confirm_only", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, email_verified) VALUES
        ('proven', 'Proven', 'Proven@example.test', 'unused', 1),
        ('off', 'Off', 'off@example.test', 'unused', 1),
        ('flag', 'Flag', 'flag@example.test', 'unused', 1),
        ('unconfirmed', 'Unconfirmed', 'unconfirmed@example.test', 'unused', 0),
        ('outside', 'Outside', 'outside@example.test', 'unused', 1);
      UPDATE users SET disabled = 1 WHERE id = 'off';
      INSERT INTO account_mailboxes (user_id, email) VALUES
        ('proven', 'proven@example.test'), ('off', 'off@example.test'), ('outside', 'outside@example.test');
      INSERT INTO teams (id, name) VALUES ('team', 'Team'), ('other', 'Other'), ('quiet', 'Quiet');
      INSERT INTO team_members (team_id, user_id, role) VALUES
        ('team', 'proven', 'member'), ('team', 'off', 'member'), ('team', 'flag', 'member'), ('team', 'unconfirmed', 'member'), ('quiet', 'proven', 'member');
      INSERT INTO team_invitations (id, team_id, email, role) VALUES
        ('a-proven', 'team', 'proven@EXAMPLE.test', 'admin'), ('b-off', 'team', 'off@example.test', 'member'),
        ('c-flag', 'team', 'flag@example.test', 'member'), ('d-unconfirmed', 'team', 'unconfirmed@example.test', 'member'),
        ('e-outside', 'team', 'outside@example.test', 'member'), ('f-other', 'other', 'proven@example.test', 'member');
      INSERT INTO team_invitations (id, team_id, email, role, created_at, expires_at) VALUES
        ('g-over', 'quiet', 'proven@example.test', 'member', 1000, 2000);
    `);
    const revisions = () => Object.fromEntries(sqlite.prepare("SELECT team_id, revision FROM team_revisions").raw().all() as [string, string][]);
    const members = sqlite.prepare("SELECT * FROM team_members ORDER BY team_id, user_id");
    const statuses = () => Object.fromEntries(sqlite.prepare("SELECT id, status FROM team_invitations ORDER BY id").raw().all() as [string, string][]);
    const [before, people] = [revisions(), members.all()];
    upgrade();
    const open = { "c-flag": "pending", "d-unconfirmed": "pending", "e-outside": "pending", "f-other": "pending" };
    // One that ran out is closed as expired by the next read, as before.
    expect(statuses()).toEqual({ "a-proven": "revoked", "b-off": "revoked", ...open, "g-over": "pending" });
    expect(members.all()).toEqual(people);
    const after = revisions();
    expect(after.team).not.toBe(before.team);
    expect({ ...after, team: "" }).toEqual({ ...before, team: "" });

    // From now on they end by themselves.
    sqlite.exec("INSERT INTO team_members (team_id, user_id, role) VALUES ('team', 'outside', 'member')");
    sqlite.exec("INSERT INTO account_mailboxes (user_id, email) VALUES ('flag', 'flag@example.test'), ('unconfirmed', 'unconfirmed@example.test')");
    expect(statuses()).toMatchObject({ "c-flag": "revoked", "d-unconfirmed": "pending", "e-outside": "revoked", "f-other": "pending" });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("gives memberships and policies from 0091 their own AI revision at the first change, and drops it with them", () => {
  withMigrationPrefix("0091_joined_team_invitations", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('a', 'A', 'a@example.test', 'unused'), ('b', 'B', 'b@example.test', 'unused');
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO team_members (team_id, user_id, role) VALUES ('team', 'a', 'member'), ('team', 'b', 'member');
      INSERT INTO policies (scope_key, team_id, revision, limits, features) VALUES ('team:team', 'team', 1, '{}', '{"ai":false}');
    `);
    upgrade();
    const revisions = () => sqlite.prepare("SELECT kind, resource_id AS id, revision FROM ai_resource_revisions ORDER BY kind").all() as { kind: string }[];
    expect(revisions()).toEqual([]);
    const episode = sqlite.prepare("SELECT id FROM team_membership_episodes WHERE account_id = 'a'").pluck().get();
    sqlite.exec("UPDATE team_members SET role = 'member'; UPDATE policies SET features = '{\"ai\":false,\"api\":false}', revision = 2");
    expect(revisions()).toEqual([]);
    sqlite.exec("UPDATE team_members SET role = 'admin' WHERE user_id = 'a'; UPDATE policies SET features = '{\"plugins\":false}', revision = 3");
    const first = revisions();
    const any = expect.stringMatching(/^[0-9a-f]{32}$/);
    expect(first).toEqual([
      { kind: "membership", id: episode, revision: any },
      { kind: "plugins", id: "team:team", revision: any },
      { kind: "policy", id: "team:team", revision: any },
    ]);
    // Back to what it was isn't back to the same revision.
    sqlite.exec("UPDATE team_members SET role = 'member' WHERE user_id = 'a'");
    expect(revisions()[0]).not.toEqual(first[0]);
    expect(revisions().slice(1)).toEqual(first.slice(1));
    sqlite.exec("DELETE FROM team_members WHERE user_id = 'a'");
    expect(revisions().map(({ kind }) => kind)).toEqual(["plugins", "policy"]);
    sqlite.exec("UPDATE team_members SET role = 'admin' WHERE user_id = 'b'; DELETE FROM teams");
    expect(revisions()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

it("upgrades from 0092 with every machine key, answer and team, and makes no team manageable by a key", () => {
  withMigrationPrefix("0092_ai_grant_revisions", (sqlite, upgrade) => {
    sqlite.exec(`
      INSERT INTO teams (id, name) VALUES ('team', 'Team');
      INSERT INTO machine_keys (id, name, token_hash, prefix, scope_kind, scope_id, actions, instance_id, created_by, rotated_from) VALUES
        ('first', 'Console', 'hash-1', 'nmk_aaaaaa', 'instance', NULL, '["teams:write"]', 'instance', 'admin', NULL),
        ('second', 'Console', 'hash-2', 'nmk_bbbbbb', 'instance', NULL, '["teams:write"]', 'instance', 'admin', 'first'),
        ('team-key', 'Team', 'hash-3', 'nmk_cccccc', 'team', 'team', '["members:read"]', 'instance', 'admin', NULL);
      INSERT INTO machine_idempotency (key_id, idempotency_key, request_hash, state) VALUES ('first', 'ref', 'hash', 'done');
      INSERT INTO machine_audit (id, key_id, key_name, scope_kind, event, method, route, status, target_type, target_id)
        VALUES ('line', 'first', 'Console', 'instance', 'team.created', 'POST', '/teams', 201, 'team', 'team');
    `);
    const read = (table: string) => sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    const tables = ["teams", "machine_keys", "machine_idempotency", "machine_audit"];
    const before = tables.map(read);
    upgrade();
    const [teams, keys, ...others] = tables.map(read);
    expect([teams, ...others]).toEqual([before[0], ...before.slice(2)]);
    expect(keys).toEqual(before[1]!.map((key) => ({ ...key, issued_by: null })));
    expect(read("machine_teams")).toEqual([]);
  });
});

it("gives the newest migration a later time than all before it, or it would be skipped", () => {
  const { entries } = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { when: number; tag: string }[] };
  const last = entries.at(-1)!;
  expect(last.when).toBeGreaterThan(Math.max(...entries.slice(0, -1).map(({ when }) => when)));
});
