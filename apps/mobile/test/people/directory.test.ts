import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { personChoices, personName } from "../../src/database/cells/advanced/people";
import { clearDatabaseProjections, clearSelection } from "../../src/database/model/purge";
import { describeDatabaseFailure } from "../../src/database/notSent";
import { forgetDirectories, keepDirectory, personDirectoryMigration, readKeptDirectory } from "../../src/people/store";
import { tIn, type DatabaseProperty } from "../../src/reuse/database";
import { purgePageData, purgeReplicaDerivedData, type Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { assigneeDirectories } from "../../src/tasks/assignees";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { withPersonDirectories } from "./migrations";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const identity = { canonicalOrigin: "https://people.example.test", instanceId: "c".repeat(32), accountId: "account-1" };
const ada = { id: "ada", name: "Ada Editor" };
const bo = { id: "bo", name: "Bo Builder" };
const directory = { revision: "r1", users: [ada, bo] };

async function replica(migrations = withPersonDirectories()): Promise<Replica> {
  const path = await mkdtemp(join(tmpdir(), "nibloft-people-"));
  cleanup.push(() => removeTestTempDir(path));
  const store = await new ReplicaManager(nodeSql, nodeFiles(path), migrations).open(identity);
  cleanup.push(() => store.close());
  return store;
}
const kept = (store: Replica, kind: "database" | "row" | "task", pageId: string) => store.readSnapshot((tx) => readKeptDirectory(tx, kind, pageId));

describe("the kept directory", () => {
  it("is kept per kind and page, replaced by a newer read and removed with the page, a grant reset and recovery", async () => {
    const store = await replica();
    await store.write(function* (tx) {
      yield* keepDirectory(tx, "database", "db", directory, 1);
      yield* keepDirectory(tx, "row", "row", { revision: "r2", users: [ada] }, 1);
      yield* keepDirectory(tx, "task", "doc", { revision: "r3", users: [bo], groups: [{ id: "g", name: "Crew" }] }, 1);
    });
    expect(await kept(store, "database", "db")).toEqual({ revision: "r1", users: [ada, bo], groups: [], readAt: 1 });
    expect(await kept(store, "task", "doc")).toMatchObject({ groups: [{ id: "g", name: "Crew" }] });
    expect(await kept(store, "row", "db")).toBeUndefined();
    await store.write((tx) => keepDirectory(tx, "database", "db", { revision: "r4", users: [bo] }, 2));
    expect(await kept(store, "database", "db")).toMatchObject({ revision: "r4", users: [bo] });

    // The catalog's purge when access to a page ends.
    await store.write((tx) => purgePageData(tx, "db", false, 3, false));
    expect(await kept(store, "database", "db")).toBeUndefined();
    expect(await kept(store, "row", "row")).toBeDefined();
    // A denied row selection.
    await store.write((tx) => clearSelection(tx, JSON.stringify(["db", "row", null, null])));
    expect(await kept(store, "row", "row")).toBeUndefined();
    // A grant reset names no page: everything goes.
    await store.write((tx) => clearDatabaseProjections(tx));
    expect(await kept(store, "task", "doc")).toBeUndefined();

    await store.write((tx) => keepDirectory(tx, "task", "doc", directory, 4));
    await store.write((tx) => purgeReplicaDerivedData(tx));
    expect(await kept(store, "task", "doc")).toBeUndefined();
    await store.write((tx) => keepDirectory(tx, "task", "doc", directory, 5));
    await store.write((tx) => forgetDirectories(tx, "doc", "task"));
    expect(await kept(store, "task", "doc")).toBeUndefined();
  });

  it("leaves nothing on the device once the account signs out", async () => {
    const path = await mkdtemp(join(tmpdir(), "nibloft-people-signout-"));
    cleanup.push(() => removeTestTempDir(path));
    const manager = new ReplicaManager(nodeSql, nodeFiles(path), withPersonDirectories());
    const store = await manager.open(identity);
    await store.write((tx) => keepDirectory(tx, "database", "db", directory, 1));
    await store.close();
    await manager.delete(identity);
    const fresh = await manager.open(identity);
    cleanup.push(() => fresh.close());
    expect(await fresh.read("SELECT * FROM person_directories")).toEqual([]);
  });

  it("does nothing on a replica without the table, so purges keep working there", async () => {
    // The ledger of a build from before migration D02 504.
    const store = await replica(replicaMigrations.slice(0, replicaMigrations.indexOf(personDirectoryMigration)));
    expect(await store.write((tx) => keepDirectory(tx, "database", "db", directory, 1))).toBe(false);
    expect(await kept(store, "database", "db")).toBeUndefined();
    await store.write((tx) => purgePageData(tx, "db", false, 1, false));
    await store.write((tx) => clearDatabaseProjections(tx));
    await store.write((tx) => purgeReplicaDerivedData(tx));
  });
});

describe("the person picker's choices", () => {
  const account = { identity: { issuer: "https://people.example.test", instanceId: "c".repeat(32), userId: "me" }, displayName: "Jo" };
  it("offer the directory's people not chosen yet, filtered by the search, in the server's order", () => {
    const people = { gone: "Departed" };
    expect(personChoices({ users: [ada, bo] }, account, people, [], "")).toEqual([ada, bo]);
    expect(personChoices({ users: [ada, bo] }, account, people, ["ada"], "")).toEqual([bo]);
    expect(personChoices({ users: [ada, bo] }, account, people, [], "build")).toEqual([bo]);
    expect(personChoices({ users: [{ id: "é", name: "Émile" }] }, account, people, [], "emi")).toEqual([{ id: "é", name: "Émile" }]);
    // A disabled or departed person isn't offered, even when a cell elsewhere names them.
    expect(personChoices({ users: [ada] }, account, people, [], "dep")).toEqual([]);
    expect(personName("gone", account, people, { users: [ada] })).toBe("Departed");
    expect(personName("ada", account, {}, { users: [ada] })).toBe("Ada Editor");
    expect(personName("unknown", account, {}, { users: [ada] })).toBeUndefined();
  });

  it("offer only the signed-in account against a server without the directory, and nobody while it is unread offline", () => {
    expect(personChoices(undefined, account, {}, [], "")).toEqual([{ id: "me", name: "Jo" }]);
    expect(personChoices(undefined, account, {}, ["me"], "")).toEqual([]);
    expect(personChoices(null, account, {}, [], "")).toEqual([]);
  });
});

describe("Changes not sent", () => {
  const person = { id: "owner", name: "Owner", type: "person", config: {} } as unknown as DatabaseProperty;
  const text = { id: "notes", name: "Notes", type: "text", config: {} } as unknown as DatabaseProperty;
  const t = (key: string, params?: Record<string, string | number>) => tIn("en", key as never, params);
  const failure = (property: DatabaseProperty, cell = true) =>
    ({
      command: { id: "c", type: "row.setCells", payload: { id: "row", databaseId: "db", values: { [property.id]: ["ada"] } } },
      reason: "validation",
      outcome: { id: "c", outcome: "refused", reason: "validation", message: "x", ...(cell && { cell: { rowId: "row", propertyId: property.id } }) },
      values: { ["p:" + property.id]: { intent: ["ada"] } },
      properties: { ["p:" + property.id]: property },
      propertyNames: { ["p:" + property.id]: property.name },
      rowTitle: "Shared row",
    }) as never;

  it("names the row and the person property and says why the server refused the person", () => {
    const shown = describeDatabaseFailure(failure(person), undefined, t);
    expect(shown).toMatchObject({ title: "Shared row", label: "Owner", message: tIn("en", "mobileDatabase.personUnavailable") });
    expect(describeDatabaseFailure(failure(text), undefined, t)?.message).toBe(tIn("en", "mobileSidebar.notAccepted"));
    expect(describeDatabaseFailure(failure(person, false), undefined, t)?.message).toBe(tIn("en", "mobileSidebar.notAccepted"));
  });
});

describe("the task assignee directory", () => {
  it("survives a relaunch offline through the kept copy, and a refusal of the page removes it", async () => {
    const store = await replica();
    const task = { revision: "t1", users: [ada], groups: [{ id: "g", name: "Crew" }] };
    let answer: () => Promise<typeof task> = async () => task;
    const read = vi.fn((_pageId: string) => answer());
    await assigneeDirectories(read, 64, () => store).load("doc");
    // A new app session: nothing in memory, the server unreachable.
    answer = async () => {
      throw new ConnectionError("offline");
    };
    const relaunched = assigneeDirectories(read, 64, () => store);
    expect(relaunched.cached("doc")).toBeUndefined();
    await expect(relaunched.load("doc")).resolves.toEqual(task);
    answer = async () => {
      throw new ConnectionError("api_error", { status: 404 });
    };
    await expect(relaunched.load("doc")).rejects.toThrow();
    expect(await kept(store, "task", "doc")).toBeUndefined();
    expect(relaunched.cached("doc")).toBeUndefined();
  });

  it("is that of the page's comments, too, whose people have no groups: those for tasks stay", async () => {
    const store = await replica();
    const crew = [{ id: "g", name: "Crew" }];
    await assigneeDirectories(async () => ({ revision: "t1", users: [ada], groups: crew }), 64, () => store).load("doc");
    await assigneeDirectories(async () => ({ revision: "c1", users: [ada, bo], groups: [] }), 64, () => store, true).load("doc");
    expect(await kept(store, "task", "doc")).toMatchObject({ revision: "c1", users: [ada, bo], groups: crew });
    // Offline "@" still offers them, in a comment and for a task.
    const offline = async () => Promise.reject(new ConnectionError("offline"));
    await expect(assigneeDirectories(offline, 64, () => store, true).load("doc")).resolves.toMatchObject({ users: [ada, bo] });
    // Who may no longer write there is told nobody.
    const refused = async () => Promise.reject(new ConnectionError("api_error", { status: 404 }));
    await expect(assigneeDirectories(refused, 64, () => store, true).load("doc")).rejects.toThrow();
    expect(await kept(store, "task", "doc")).toBeUndefined();
  });
});
