import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { teamMembers, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { effectivePolicy, patchPolicy, readPolicy, workspaceScope, type PolicyScope } from "../src/policy.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const account = { kind: "account", id: "alice" } satisfies PolicyScope;
const team = { kind: "team", id: "studio" } satisfies PolicyScope;
const empty = { revision: 0, limits: {}, features: {} };

function addOwners(db: Db) {
  db.insert(users)
    .values(["alice", "bob"].map((id) => ({ id, name: id, email: `${id}@example.test`, passwordHash: "unused" })))
    .run();
  db.insert(teams).values({ id: "studio", name: "Studio" }).run();
}

describe("policy", () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(":memory:");
    addOwners(db);
  });
  afterEach(() => db.$client.close());

  it("uses the existing defaults until a policy is set", () => {
    for (const scope of [instance, account, team]) {
      expect(readPolicy(db, scope)).toEqual(empty);
      expect(effectivePolicy(db, scope)).toEqual(empty);
      expect(patchPolicy(db, scope, 0, { limits: {}, reason: "No changes" })).toEqual(empty);
      expect(() => patchPolicy(db, scope, 1, {})).toThrow(expect.objectContaining({ statusCode: 412, data: { revision: 0 } }));
    }
  });

  it("takes the lowest limit and gives a denial precedence at either scope", () => {
    patchPolicy(db, instance, 0, {
      limits: { storageBytes: 100, historyDays: 30, apiCallsPerMinute: 60 },
      features: { api: false, publicLinks: true, mcp: false },
    });
    patchPolicy(db, account, 0, {
      limits: { storageBytes: 500, historyDays: 0, aiRequestsPerDay: 4 },
      features: { api: true, publicLinks: false, plugins: true },
    });
    db.insert(teamMembers).values({ teamId: team.id, userId: account.id, role: "owner" }).run();
    patchPolicy(db, team, 0, { limits: { storageBytes: 80 }, features: { guests: false } });

    expect(effectivePolicy(db, account)).toEqual({
      revision: 1,
      limits: { storageBytes: 100, historyDays: 0, apiCallsPerMinute: 60, aiRequestsPerDay: 4 },
      features: { api: false, publicLinks: false, plugins: true, mcp: false },
    });
    expect(effectivePolicy(db, team)).toEqual({
      revision: 1,
      limits: { storageBytes: 80, historyDays: 30, apiCallsPerMinute: 60 },
      features: { api: false, publicLinks: true, guests: false, mcp: false },
    });
  });

  it("merges partial changes and clears individual fields while retaining the revision", () => {
    patchPolicy(db, instance, 0, { limits: { storageBytes: 100 }, features: { publicLinks: false } });
    patchPolicy(db, account, 0, { limits: { storageBytes: 75, historyDays: 90 }, features: { publicLinks: true } });
    expect(patchPolicy(db, account, 1, { limits: { storageBytes: null }, features: { publicLinks: null }, reason: "Reset quota" })).toEqual({
      revision: 2,
      limits: { historyDays: 90 },
      features: {},
    });
    expect(effectivePolicy(db, account)).toEqual({
      revision: 2,
      limits: { storageBytes: 100, historyDays: 90 },
      features: { publicLinks: false },
    });
    expect(patchPolicy(db, account, 2, { limits: { historyDays: null } })).toEqual({ ...empty, revision: 3 });
    expect(() => patchPolicy(db, account, 0, { features: { ai: true } })).toThrow(expect.objectContaining({ statusCode: 412, data: { revision: 3 } }));
  });

  it("rejects malformed or unknown fields without writing any settings", () => {
    const invalid = [
      null,
      [],
      { limits: null },
      { features: [] },
      { limits: { storageBytes: "50" } },
      { limits: { storageBytes: -1 } },
      { limits: { historyDays: 1.5 } },
      { limits: { apiCallsPerMinute: Infinity } },
      { limits: { mcpCallsPerMinute: Number.MAX_SAFE_INTEGER + 1 } },
      { limits: { aiRequestsPerDay: 8, misspelling: 2 } },
      { features: { api: 1 } },
      { features: { publicLink: false } },
      { features: { ai: true }, extra: null },
      { features: { guests: false }, reason: false },
      JSON.parse('{"features":{"ai":true,"__proto__":{"mcp":false}}}'),
    ];
    for (const patch of invalid) {
      expect(() => patchPolicy(db, instance, 0, patch)).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
    for (const revision of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => patchPolicy(db, instance, revision, { features: { ai: true } })).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
    expect(readPolicy(db, instance)).toEqual(empty);
  });

  it("requires existing targets and deletes scoped settings with their targets", () => {
    patchPolicy(db, account, 0, { features: { ai: false } });
    patchPolicy(db, team, 0, { features: { plugins: false } });
    db.delete(users).where(eq(users.id, account.id)).run();
    db.delete(teams).where(eq(teams.id, team.id)).run();
    for (const scope of [account, team]) {
      for (const operation of [readPolicy, effectivePolicy, (db: Db, scope: PolicyScope) => patchPolicy(db, scope, 0, { limits: { storageBytes: 1 } })]) {
        expect(() => operation(db, scope)).toThrow(expect.objectContaining({ statusCode: 404 }));
      }
    }
    expect(() => workspaceScope(db, "missing")).toThrow(expect.objectContaining({ statusCode: 404 }));
    db.insert(users).values({ id: account.id, name: "Alice", email: "alice@example.test", passwordHash: "unused" }).run();
    db.insert(teams).values({ id: team.id, name: "Studio" }).run();
    expect(readPolicy(db, account)).toEqual(empty);
    expect(readPolicy(db, team)).toEqual(empty);
  });

  it("resolves ownership from a binding or the current direct owners of a legacy space", () => {
    const bob = { kind: "account", id: "bob" };
    db.insert(workspaces).values({ id: "space", name: "Space", kind: "shared", createdBy: account.id }).run();
    db.insert(teamMembers).values({ teamId: team.id, userId: account.id, role: "member" }).run();
    db.insert(workspaceMembers)
      .values([
        { workspaceId: "space", userId: bob.id, role: "owner", createdAt: new Date(1) },
        { workspaceId: "space", userId: account.id, role: "owner", createdAt: new Date(2) },
      ])
      .run();
    expect(workspaceScope(db, "space")).toEqual(account);
    db.update(workspaceMembers).set({ role: "editor" }).where(eq(workspaceMembers.userId, account.id)).run();
    expect(workspaceScope(db, "space")).toEqual(bob);

    db.insert(workspaceOwnership).values({ workspaceId: "space", accountId: account.id }).run();
    expect(workspaceScope(db, "space")).toEqual(account);
    db.update(workspaceOwnership).set({ accountId: null, teamId: team.id }).run();
    expect(workspaceScope(db, "space")).toEqual(team);
    expect(() => db.update(workspaceOwnership).set({ accountId: account.id }).run()).toThrow(/workspace_ownership_one_owner/);
    expect(() => db.update(workspaceOwnership).set({ teamId: "missing" }).run()).toThrow(/FOREIGN KEY/);
    expect(() => db.delete(teams).where(eq(teams.id, team.id)).run()).toThrow(/FOREIGN KEY/);

    db.delete(workspaceOwnership).run();
    db.delete(workspaceMembers).where(eq(workspaceMembers.userId, bob.id)).run();
    expect(workspaceScope(db, "space")).toEqual(instance);
  });

  it("rolls a policy change back with its caller's transaction", () => {
    expect(() =>
      db.transaction(
        (tx) => {
          patchPolicy(tx, account, 0, { features: { publicForms: false } });
          throw new Error("audit write failed");
        },
        { behavior: "immediate" },
      ),
    ).toThrow("audit write failed");
    expect(readPolicy(db, account)).toEqual(empty);
  });
});

it("persists policy and rejects stale revisions from a separate connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  const file = join(dir, "test.db");
  try {
    const writer = openDb(file);
    try {
      addOwners(writer);
      const peer = openDb(file);
      try {
        const { revision } = readPolicy(peer, account);
        patchPolicy(writer, account, revision, { limits: { storageBytes: 41 } });
        expect(() => patchPolicy(peer, account, revision, { limits: { storageBytes: 42 } })).toThrow(
          expect.objectContaining({ statusCode: 412, data: { revision: 1 } }),
        );
      } finally {
        peer.$client.close();
      }
    } finally {
      writer.$client.close();
    }
    const reopened = openDb(file);
    try {
      expect(readPolicy(reopened, account)).toEqual({ revision: 1, limits: { storageBytes: 41 }, features: {} });
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
