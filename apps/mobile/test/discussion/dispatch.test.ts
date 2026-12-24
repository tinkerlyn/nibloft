import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionClient, mobileApiPrefix, type RequestOptions } from "../../src/connection/client";
import type { WireTransport } from "../../src/connection/http";
import type { ServerProfile } from "../../src/connection/types";
import { DatabaseReplica } from "../../src/database/model/replica";
import { putSearchEntry, type Binding, type Row } from "../../src/storage";
import { DiscussionCancelled, discussionAccess, discussionCheck } from "../../src/sync/personal/foreground";
import { PersonalReplica } from "../../src/sync/personal/replica";
import { personalTransport } from "../../src/sync/personal/wire";
import { catalog, fixture, generation, identity, now, page, space } from "../downloads/fixtures";
import { nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const context = { session: "session", generation };
const id = "target";
const pin = { kind: "page" as const, id };
const sequence = "s".repeat(22);
const reply = (status: number, body: unknown) => ({ status, body: JSON.stringify(body), headers: {} });

async function pinAccount(wire: WireTransport) {
  const account = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId };
  const profile = {
    ...account,
    contractVersion: 1,
    descriptor: {
      ...account,
      contractVersion: 1,
      minContractVersion: 1,
      version: "test",
      sourceCodeUrl: "https://example.test/source",
      oauthMetadataUrl: account.issuer + "/.well-known/oauth-authorization-server",
      oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
      branding: { name: "Notes", logoUrl: null },
      operations: { sessions: { signIn: true, refresh: true, revoke: true } },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    },
  } as ServerProfile;
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => ({ accounts: [{ identity: account, status: "active" }], profiles: [{ profile, retired: false }] }),
      read: async () => ({ accessToken: "access", refreshToken: "refresh", tokenUrl: account.issuer + "/api/oauth/token" }),
      saveCatalog: async () => {},
      write: async () => {},
      remove: async () => {},
      loadRevocations: async () => [],
      saveRevocations: async () => {},
    },
    transport: async (request) => {
      if (request.url.endsWith("/api/mobile/discovery")) return reply(200, profile.descriptor);
      if (request.url.endsWith("/api/plugins")) return reply(404, {});
      return wire(request);
    },
    crypto: { randomToken: () => "0".repeat(43), pkceChallenge: async () => "" },
    clock: () => ({ elapsedMs: 1000, wallMs: now, bootId: "boot" }),
    delay: async () => {},
  });
  return client.pinAccount(account);
}

async function connect(wire: WireTransport, afterCheck?: (route: string) => Promise<void>) {
  const pinned = await pinAccount(wire);
  return personalTransport(
    async (_session, route, options) => {
      const check = options?.beforeSend;
      const result = await pinned.request(mobileApiPrefix + route, {
        ...options,
        beforeSend:
          check && afterCheck
            ? async () => {
                const dispatch = await check();
                await afterCheck(route);
                return dispatch;
              }
            : check,
      });
      if (!result.notModified) return result.data;
    },
    () => ({ stream: false, pages: true, comments: true }),
  );
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup() {
  const root = makeTestTempDir("nibloft-discussion-dispatch-");
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  await catalog(f.replica, [space(), page(id), page("other", "away")]);
  return f;
}

describe("with an open database", () => {
  let f: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    f = await setup();
  });

  it("rechecks the database pin after the discussion dispatch guard resumes a 503 retry", async () => {
    const { replica, queue } = f;
    await catalog(replica, [space(), { ...page(id), kind: "database" }, page("other")], "2");
    const database = new DatabaseReplica(replica, { session: vi.fn(), page: vi.fn() });
    await database.follow({ databaseId: id });
    await queue.pin(pin, true);
    await queue.pin({ kind: "page", id: "other" }, true);
    await queue.settled();
    const send = vi.fn(async () => reply(503, {}));
    const account = await pinAccount(send);
    const checked: string[][] = [];
    for await (const { guard } of database.periodicRefreshes(
      () => true,
      () => now,
    )) {
      const periodic: NonNullable<RequestOptions["beforeSend"]> = guard.beforeSend;
      const beforeSend = Object.assign(
        async () => {
          await periodic();
          const dispatch = await replica.prepareDispatch(function* (tx) {
            const pins = yield* tx.all<{ id: string }>("SELECT id FROM download_pins ORDER BY id");
            return () => checked.push(pins.map(({ id }) => id));
          });
          if (send.mock.calls.length) await queue.pin(pin, false);
          return dispatch;
        },
        { checkAtDispatch: periodic.checkAtDispatch },
      );
      await expect(account.request(mobileApiPrefix + "/database/changes", { beforeSend })).rejects.toMatchObject({ code: "cancelled" });
    }
    expect(checked).toEqual([["other", id], ["other"]]);
    expect(send).toHaveBeenCalledOnce();
  });
});

it.each(["acknowledged unpin", "pending unpin", "pending search", "panel unpin"])("checks a 503 retry with a concurrent %s in its snapshot", async (change) => {
  let duringRead: (() => Promise<void>) | undefined;
  let committed: (() => void) | undefined;
  let write: Promise<void> | undefined;
  const open = nodeSql.open;
  vi.spyOn(nodeSql, "open").mockImplementation(async (directory) => {
    const db = await open(directory);
    const exec = db.exec;
    db.exec = async (sql) => {
      await exec(sql);
      if (sql === "COMMIT" && committed) {
        committed();
        committed = undefined;
        // SQLite is already durable while the native promise is still pending.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const all = db.all;
    db.all = async <T extends Row>(sql: string, args?: readonly Binding[]) => {
      const rows = await all<T>(sql, args);
      if (duringRead && sql.includes("FROM download_pins p")) {
        const run = duringRead;
        duringRead = undefined;
        await run();
      }
      return rows;
    };
    return db;
  });
  const f = await setup();
  await f.queue.pin(pin, true);
  await f.queue.settled();
  const requests: string[] = [];
  let attempt = new AbortController();
  const transport = await connect(async ({ url, signal }) => {
    if (change === "panel unpin") expect(signal).toBe(attempt.signal);
    if (url.endsWith("/comments/pages")) return reply(200, { incarnation: generation, changed: [{ id, sequence }], unavailable: [] });
    requests.push(new URL(url).searchParams.get("id")!);
    if (requests.length === 1) {
      duringRead = async () => {
        if (change === "acknowledged unpin") return f.queue.pin(pin, false);
        const durable = new Promise<void>((resolve) => {
          committed = resolve;
        });
        write = change === "pending search" ? f.replica.write((tx) => putSearchEntry(tx, id, "title", "Unrelated")) : f.queue.pin(pin, false);
        await durable;
      };
      return reply(503, {});
    }
    if (change === "pending search") expect(f.replica.isCommitting(new Set(["replica_search_entries"]))).toBe(true);
    return reply(200, { id, incarnation: generation, sequence, cursor: null, threads: [] });
  });
  const personal = new PersonalReplica(
    f.replica,
    transport,
    () => true,
    () => now,
    undefined,
    () => ({ available: true }),
  );
  if (change === "panel unpin") {
    const refresh = async () => {
      const access = await f.replica.readSnapshot((tx) => discussionAccess(tx, id, now));
      expect(access?.pinned).toBe(1);
      return personal.refreshPage(
        id,
        context,
        discussionCheck(id, access!, attempt.signal, () => true),
      );
    };
    await expect(refresh()).rejects.toBeInstanceOf(DiscussionCancelled);
    await write;
    expect(requests).toEqual([id]);
    expect(await f.replica.read("SELECT sequence FROM personal_comment_pages WHERE sequence IS NOT NULL")).toEqual([]);
    attempt.abort();
    attempt = new AbortController();
    await f.queue.pin(pin, true);
    await f.queue.settled();
    await refresh();
    expect(requests).toEqual([id, id]);
    expect(await f.replica.read("SELECT sequence FROM personal_comment_pages")).toEqual([{ sequence }]);
    return;
  }
  await personal.pull(context);
  await write;
  const kept = change === "pending search";
  expect(await f.replica.read("SELECT id FROM download_pins")).toEqual(kept ? [{ id }] : []);
  expect(requests).toEqual(kept ? [id, id] : [id]);
});

it.each(["head unpin", "retry unpin", "move", "grant loss", "offline", "rollback", "other pin"] as const)(
  "checks the selection at transport dispatch after the asynchronous guard with %s",
  async (change) => {
    const { replica, queue } = await setup();
    const network = { available: true };
    await queue.pin(change === "move" ? { kind: "space", id: "w" } : pin, true);
    await queue.settled();
    const requests: string[] = [];
    let injected = false;
    const transport = await connect(
      async ({ url }) => {
        if (url.endsWith("/comments/pages")) {
          requests.push("heads");
          return reply(200, { incarnation: generation, changed: [{ id, sequence }], unavailable: [] });
        }
        requests.push("page");
        if (requests.length === 2) return reply(503, {});
        // A dispatch racing an unrelated commit must still allow writes during I/O.
        await queue.recordOpen(id);
        return reply(200, { id, incarnation: generation, sequence, cursor: null, threads: [] });
      },
      async (route) => {
        if (injected || (change === "head unpin" ? !route.endsWith("/pages") : requests.length !== 2)) return;
        injected = true;
        switch (change) {
          case "head unpin":
          case "retry unpin":
            await queue.pin(pin, false);
            break;
          case "move":
            await catalog(replica, [space(), space("away"), page(id, "away"), page("other", "away")], "2");
            break;
          case "grant loss":
            await catalog(replica, [space(), page("other", "away")], "2");
            break;
          case "offline":
            network.available = false;
            break;
          case "rollback":
            await expect(
              replica.write(function* (tx) {
                yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins");
                throw new Error("rollback");
              }),
            ).rejects.toThrow("rollback");
            break;
          case "other pin":
            await queue.pin({ kind: "page", id: "other" }, true);
            break;
        }
      },
    );
    const personal = new PersonalReplica(
      replica,
      transport,
      () => true,
      () => now,
      undefined,
      () => network,
    );
    await personal.pull(context);
    expect(injected).toBe(true);
    const kept = change === "other pin" || change === "rollback";
    expect(requests).toEqual(change === "head unpin" ? [] : kept ? ["heads", "page", "page"] : ["heads", "page"]);
    expect(await replica.read("SELECT sequence FROM personal_comment_pages WHERE page_id = ? AND sequence IS NOT NULL", [id])).toEqual(
      kept ? [{ sequence }] : [],
    );
  },
);

it("drops a withdrawn fragment at dispatch and continues the rest of the same head batch", async () => {
  const { replica, queue } = await setup();
  await queue.pin(pin, true);
  await queue.pin({ kind: "page", id: "other" }, true);
  await queue.settled();
  const requests: string[] = [];
  const transport = await connect(
    async ({ url }) => {
      if (url.endsWith("/comments/pages"))
        return reply(200, {
          incarnation: generation,
          changed: [
            { id, sequence },
            { id: "other", sequence },
          ],
          unavailable: [],
        });
      const pageId = new URL(url).searchParams.get("id")!;
      requests.push(pageId);
      const thread = { id: "partial", pageId, comments: [], anchor: null, quote: "", resolvedAt: null, resolvedByName: null, target: null };
      return reply(200, { id: pageId, incarnation: generation, sequence, cursor: pageId === id ? "next" : null, threads: [thread] });
    },
    async (route) => {
      if (route.includes("cursor=next")) await queue.pin(pin, false);
    },
  );
  const personal = new PersonalReplica(
    replica,
    transport,
    () => true,
    () => now,
    undefined,
    () => ({ available: true }),
  );
  await personal.pull(context);
  expect(requests).toEqual([id, "other"]);
  expect(await replica.read("SELECT page_id FROM personal_comment_pages WHERE sequence IS NOT NULL")).toEqual([{ page_id: "other" }]);
});
