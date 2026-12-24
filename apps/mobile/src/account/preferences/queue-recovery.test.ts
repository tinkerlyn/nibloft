import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeFiles, nodeSql } from "../../../test/storage/node-driver";
import { ConnectionError } from "../../connection/errors";
import type { Replica } from "../../storage";
import { ReplicaManager } from "../../storage/manager";
import { defaults, fields, type ObservedPreferences, type PreferenceCommand } from "./model";
import { SqlitePreferences } from "./queue";
import { PreferenceRetry } from "./retry";
import { preferenceApi, preferenceCommandId, PreferenceRetryNeeded, PreferenceSync, type AccountRequest } from "./sync";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const revision = (clock = 0) => `1.${clock}.${"a".repeat(64)}.${"b".repeat(64)}`;
const id = () => preferenceCommandId(Date.now(), randomBytes(16));
const observed = (): ObservedPreferences => ({
  lineage: "device-1",
  incarnation: "a".repeat(32),
  target: {
    id: "preferences",
    revision: revision(),
    fields: Object.fromEntries(fields.map((field) => [field, { revision: revision(), value: defaults[field] }])),
  },
});

function remote() {
  const state = observed();
  const batches: PreferenceCommand[][] = [];
  const applied = (command: PreferenceCommand) => {
    const { id: _id, email, ...direct } = command.payload;
    const values = { ...direct, ...Object.fromEntries(Object.entries(email ?? {}).map(([kind, value]) => [`email.${kind}`, value])) };
    const fields = Object.fromEntries(Object.entries(values).map(([field, value]) => [field, { revision: revision(1), value }]));
    Object.assign(state.target.fields, fields);
    return { id: command.id, outcome: "applied", target: { id: "preferences", revision: revision(1), fields } };
  };
  const server = {
    state,
    batches,
    applied,
    reply: (commands: PreferenceCommand[]): unknown => commands.map(applied),
  };
  const request: AccountRequest = async (path, options) => {
    if (path.endsWith("/sessions/current")) return { status: 200, notModified: false, data: { session: { id: state.lineage } } };
    if (path.endsWith("/account/preferences")) {
      return { status: 200, notModified: false, data: { ...structuredClone(state.target), incarnation: state.incarnation } };
    }
    const { commands } = options!.body as { commands: PreferenceCommand[] };
    batches.push(commands);
    return { status: 200, notModified: false, data: { incarnation: state.incarnation, outcomes: await server.reply(commands) } };
  };
  return {
    ...server,
    setReply: (reply: typeof server.reply) => {
      server.reply = reply;
    },
    api: preferenceApi(request),
  };
}

describe("preference queue recovery", () => {
  let directory: string;
  let replica: Replica;
  let store: SqlitePreferences;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "nibloft-preference-recovery-"));
    const manager = new ReplicaManager(nodeSql, nodeFiles(directory));
    replica = await manager.open({ canonicalOrigin: "https://nibloft.example", instanceId: "a".repeat(32), accountId: "u" });
    store = new SqlitePreferences(replica, id);
    await store.observe(observed());
  });
  afterEach(async () => {
    await replica.close();
    await removeTestTempDir(directory);
  });

  it.each(["HTTP 400", "unreadable reply"])("isolates a batch rejected by %s and parks only the failing command", async (failure) => {
    const server = remote();
    server.setReply((commands) => {
      if (commands.some((command) => command.payload.locale)) {
        if (failure === "HTTP 400") throw new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" });
        return "unexpected response";
      }
      return commands.map(server.applied);
    });
    const sync = new PreferenceSync(store, server.api);
    const first = id();
    const second = id();
    await store.enqueue(first, { field: "locale", value: "it" });
    await store.enqueue(second, { field: "email.mentions", value: false });
    await sync.run(undefined, "app1-server1");
    expect(server.batches.map((batch) => batch.map((command) => command.id))).toEqual([[first, second], [first], [second]]);
    expect(await store.pending()).toMatchObject([{ parked_version: "app1-server1", command: { id: first } }]);
    expect(await store.snapshot()).toMatchObject({ notices: { locale: "parked" }, values: { locale: "it", "email.mentions": false } });
    await sync.run(undefined, "app1-server1");
    expect(server.batches).toHaveLength(3);
    await sync.run(undefined, "app2-server1");
    await sync.run(undefined, "app2-server1");
    await sync.run(undefined, "app2-server2");
    expect(server.batches.slice(3).map((batch) => batch[0]?.id)).toEqual([first, first]);
    server.setReply((commands) => commands.map(server.applied));
    await store.retryField("locale");
    await sync.run(undefined, "app2-server2");
    expect(server.batches.at(-1)?.[0]?.id).toBe(first);
    expect(await store.snapshot()).toMatchObject({ notices: {}, pending: 0, values: { locale: "it" } });
  });

  const stoppingFailures = [
    ["session_expired", 401],
    ["session_revoked", 401],
    ["credential_rejected", 401],
    ["unauthorized", 401],
    ["needs_sign_in", 400],
    ["forbidden", 403],
    ["upgrade_required", 426],
  ] as const;

  it.each(stoppingFailures)("stops replay after %s without splitting or parking", async (code, status) => {
    const server = remote();
    const failure = new ConnectionError(code, { status });
    server.setReply(() => {
      throw failure;
    });
    await store.enqueue(id(), { field: "locale", value: "it" });
    await store.enqueue(id(), { field: "email.mentions", value: false });
    const queued = await store.pending();
    await expect(new PreferenceSync(store, server.api).run()).rejects.toBe(failure);
    expect(server.batches).toEqual([queued.map(({ command }) => command)]);
    expect(await store.pending()).toEqual(queued);
    expect(await store.snapshot()).toMatchObject({ notices: {}, pending: 2 });
  });

  it.each([400, 409, 413, 422])("stops on an unknown HTTP %s code without parking", async (status) => {
    const server = remote();
    const failure = new ConnectionError("api_error", { status, serverCode: "future_policy_failure" });
    server.setReply(() => {
      throw failure;
    });
    await store.enqueue(id(), { field: "locale", value: "it" });
    await store.enqueue(id(), { field: "email.mentions", value: false });
    const queued = await store.pending();
    const sync = new PreferenceSync(store, server.api);
    await expect(sync.run()).rejects.toBe(failure);
    expect(server.batches).toHaveLength(1);
    expect(await store.pending()).toEqual(queued);
    expect(await store.snapshot()).toMatchObject({ notices: {}, pending: 2 });
    server.setReply((commands) => commands.map(server.applied));
    await sync.run();
    expect(server.batches).toEqual([queued.map(({ command }) => command), queued.map(({ command }) => command)]);
    expect(await store.pending()).toHaveLength(0);
  });

  it.each([
    [409, "conflict"],
    [413, "payload_too_large"],
    [422, "validation"],
  ] as const)("isolates explicit command errors with status %s", async (status, serverCode) => {
    const server = remote();
    server.setReply((commands) => {
      if (commands.some((command) => command.payload.locale)) throw new ConnectionError("api_error", { status, serverCode });
      return commands.map(server.applied);
    });
    await store.enqueue(id(), { field: "locale", value: "it" });
    await store.enqueue(id(), { field: "email.mentions", value: false });
    await new PreferenceSync(store, server.api).run();
    expect(server.batches.map((batch) => batch.length)).toEqual([2, 1, 1]);
    expect(await store.snapshot()).toMatchObject({ notices: { locale: "parked" }, values: { "email.mentions": false } });
  });

  it("releases a parked command after a new sign-in on the same server version", async () => {
    const server = remote();
    const sync = new PreferenceSync(store, server.api);
    server.setReply(() => {
      throw new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" });
    });
    const original = id();
    await store.enqueue(original, { field: "locale", value: "fr" });
    await sync.run(undefined, "same-app-and-server");
    expect(await store.pending()).toMatchObject([{ parked_version: "same-app-and-server", command: { id: original } }]);
    server.state.lineage = "new-device-session";
    let retried = false;
    server.setReply((commands) => {
      retried = true;
      expect(commands[0]?.id).not.toBe(original);
      expect(commands[0]?.payload.locale).toBe("fr");
      return commands.map(server.applied);
    });
    await sync.run(undefined, "same-app-and-server");
    expect(retried).toBe(true);
    expect(server.state.target.fields.locale?.value).toBe("fr");
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: {}, values: { locale: "fr" } });
  });

  it("keeps a dependency_missing command while unrelated edits in the batch complete", async () => {
    const server = remote();
    server.setReply((commands) =>
      commands.map((command) =>
        command.payload.locale ? { id: command.id, outcome: "blocked", reason: "dependency_missing", dependencyId: id() } : server.applied(command),
      ),
    );
    const first = id();
    await store.enqueue(first, { field: "locale", value: "de" });
    await store.enqueue(id(), { field: "email.replies", value: false });
    await expect(new PreferenceSync(store, server.api).run()).rejects.toBeInstanceOf(PreferenceRetryNeeded);
    expect(await store.pending()).toMatchObject([{ command: { id: first } }]);
    expect(await store.snapshot()).toMatchObject({ pending: 1, notices: {}, values: { locale: "de", "email.replies": false } });
  });

  it("keeps a clock-skew refusal unchanged, then clears its notice on success", async () => {
    const server = remote();
    server.setReply((commands) => commands.map(({ id }) => ({ id, outcome: "refused", reason: "clock_skew", message: "Clock" })));
    const sync = new PreferenceSync(store, server.api);
    await store.enqueue(id(), { field: "locale", value: "de" });
    const [queued] = await store.pending();
    await expect(sync.run()).rejects.toBeInstanceOf(PreferenceRetryNeeded);
    expect(await store.snapshot()).toMatchObject({ pending: 1, notices: { locale: "clock" }, values: { locale: "de" } });
    server.setReply((commands) => commands.map(server.applied));
    await sync.run();
    expect(server.batches.map((batch) => batch[0])).toEqual([queued?.command, queued?.command]);
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: {}, values: { locale: "de" } });
  });

  it("rebases an edit queued during a conflict against the winning receipt", async () => {
    const server = remote();
    let release!: () => void;
    let began!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const winning = { revision: revision(9), value: "it" };
    server.setReply(async (commands) => {
      const [command] = commands;
      if (command!.payload.locale === "de") {
        began();
        await gate;
        return [{ id: command!.id, outcome: "conflicted", current: { ...server.state.target, fields: { locale: winning } } }];
      }
      expect(command?.base.locale).toBe(winning.revision);
      expect(command?.dependsOn).toEqual([]);
      expect((await store.snapshot()).values.locale).toBe("fr");
      return commands.map(server.applied);
    });
    await store.enqueue(id(), { field: "locale", value: "de" });
    const running = new PreferenceSync(store, server.api).run();
    await started;
    const later = id();
    await store.enqueue(later, { field: "locale", value: "fr" });
    release();
    await running;
    expect(server.batches[1]?.[0]?.id).not.toBe(later);
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: { locale: "conflict" }, values: { locale: "fr" } });
  });

  it("sends a later edit to the same field even when the predecessor is parked", async () => {
    const server = remote();
    server.setReply((commands) => {
      if (commands[0]?.payload.locale === "de") throw new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" });
      return commands.map(server.applied);
    });
    await store.enqueue(id(), { field: "locale", value: "de" });
    await store.enqueue(id(), { field: "locale", value: "it" });
    const sync = new PreferenceSync(store, server.api);
    await sync.run();
    expect(server.batches.map(([command]) => command?.payload.locale)).toEqual(["de", "it"]);
    expect(await store.pending()).toHaveLength(0);
    expect(await store.snapshot()).toMatchObject({ notices: {}, values: { locale: "it" } });
  });

  it("names the field on a final refusal and removes only that intent", async () => {
    const server = remote();
    server.setReply((commands) =>
      commands.map((command) =>
        command.payload.locale ? { id: command.id, outcome: "refused", reason: "validation", message: "No" } : server.applied(command),
      ),
    );
    await store.enqueue(id(), { field: "locale", value: "fr" });
    await new PreferenceSync(store, server.api).run();
    expect(await store.pending()).toHaveLength(0);
    expect(await store.snapshot()).toMatchObject({ notices: { locale: "refused" }, values: { locale: "en" } });
  });

  it("keeps unfamiliar values and reads the remaining fields even if a field is malformed", async () => {
    const server = remote();
    server.state.target.fields.sidebarHidden = { revision: revision(), value: ["calendar", "graph"] };
    server.state.target.fields.locale = { revision: revision(), value: "nl" };
    server.state.target.fields.dateOrder = { revision: "bad-revision", value: "dmy" };
    await replica.write((tx) => tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET theme = 'future'"));
    const sync = new PreferenceSync(store, server.api);
    await sync.run();
    expect(await store.snapshot()).toMatchObject({ ready: true, unknown: ["locale", "theme"], values: { sidebarHidden: ["calendar", "graph"] } });
    expect(JSON.parse((await replica.read<{ observed: string; theme: string }>("SELECT observed, theme FROM account_preferences"))[0]!.observed)).toMatchObject(
      { target: { fields: { locale: { value: "nl" } } } },
    );
    await store.setSidebar(id(), "graph", true);
    await store.enqueue(id(), { field: "locale", value: "fr" });
    await sync.run();
    expect(server.batches.flat().find(({ payload }) => payload.sidebarHidden)?.payload.sidebarHidden).toEqual(["calendar"]);
    expect(await store.snapshot()).toMatchObject({ ready: true, unknown: ["theme"], values: { locale: "fr", sidebarHidden: ["calendar"] } });
  });

  it("retries the same command after a temporary whole-batch failure", async () => {
    const server = remote();
    const offline = new ConnectionError("server_error", { status: 503 });
    server.setReply(() => {
      throw offline;
    });
    const sync = new PreferenceSync(store, server.api);
    await store.enqueue(id(), { field: "locale", value: "de" });
    await store.enqueue(id(), { field: "email.mentions", value: false });
    await expect(sync.run()).rejects.toBe(offline);
    server.setReply((commands) => commands.map(server.applied));
    await sync.run();
    expect(server.batches[0]).toEqual(server.batches[1]);
  });

  it("keeps the signed sidebar receipt through a late read, then accepts a newer web choice", async () => {
    const server = remote();
    const field = (clock: number, value: string[]) => ({ revision: `${clock}.1.${"a".repeat(64)}.${"b".repeat(64)}`, value });
    server.state.target.fields.sidebarHidden = field(2, ["graph", "library"]);
    const sync = new PreferenceSync(store, server.api);
    await sync.run();
    await store.setSidebar(id(), "library", true);
    server.setReply(([command]) => [
      { id: command!.id, outcome: "applied", target: { ...server.state.target, fields: { sidebarHidden: field(3, ["graph"]) } } },
    ]);
    // The follow-up GET still contains the old field, alongside an unrelated change.
    server.state.target.fields.locale = { value: "fr", revision: revision(1) };
    await sync.run();
    expect(await store.snapshot()).toMatchObject({ pending: 0, values: { sidebarHidden: ["graph"], locale: "fr" } });
    server.state.target.fields.sidebarHidden = field(4, ["graph", "library", "trash"]);
    await sync.run();
    expect((await store.snapshot()).values.sidebarHidden).toEqual(["graph", "library", "trash"]);
  });

  it("keeps the signed head and its dependents intact if the read resolving a replay fails", async () => {
    const server = remote();
    await store.setSidebar(id(), "library", false);
    await store.setSidebar(id(), "library", true);
    const queued = await store.pending();
    server.state.target.fields.sidebarHidden = { revision: revision(2), value: ["trash"] };
    const malformed = new ConnectionError("malformed");
    let posted = false;
    server.setReply(([command]) => {
      posted = true;
      const current = { ...server.state.target, fields: { sidebarHidden: { revision: revision(1), value: ["graph"] } } };
      return [{ id: command!.id, outcome: "conflicted", current }];
    });
    const sync = new PreferenceSync(store, {
      ...server.api,
      async read() {
        if (posted) throw malformed;
        return server.api.read();
      },
    });
    await expect(sync.run()).rejects.toBe(malformed);
    expect(await store.pending()).toEqual(queued);
    expect(await store.snapshot()).toMatchObject({ pending: 2, values: { sidebarHidden: ["trash"] } });
  });
});

it("backs off from 30 seconds to 15 minutes, honours Retry-After, and resets", () => {
  const retry = new PreferenceRetry();
  const timeout = new ConnectionError("timeout");
  expect(retry.failure(new ConnectionError("offline"))).toBe(30_000);
  expect(retry.failure(timeout)).toBe(60_000);
  expect(retry.failure(new ConnectionError("throttled", { status: 429, retryAfterMs: 200_000 }))).toBe(200_000);
  expect(retry.failure(new ConnectionError("server_error", { status: 503 }))).toBe(240_000);
  expect(retry.failure(new PreferenceRetryNeeded())).toBe(480_000);
  expect(retry.failure(timeout)).toBe(900_000);
  expect(retry.failure(timeout)).toBe(900_000);
  expect(retry.failure(new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" }))).toBeUndefined();
  retry.reset();
  expect(retry.failure(timeout)).toBe(30_000);
});
