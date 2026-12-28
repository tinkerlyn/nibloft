import { createHash, randomBytes } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { ClockReading } from "../../src/connection/credentials";
import { apiError, ConnectionError } from "../../src/connection/errors";
import type { DeadlineHeaders } from "../../src/policy/deadline";
import { documentDeadlineGuard } from "../../src/policy/document-access";
import { fileDeadlineCheck, offlineUseKnown } from "../../src/policy/file-access";
import { holdEdit, pageDeadlineCheck } from "../../src/policy/pending";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import type { Replica } from "../../src/storage";
import { resetStream } from "../../src/storage/base/cursors";
import { ReplicaManager } from "../../src/storage/manager";
import { recoveryUpdate } from "../../src/document/edit/access";
import { appendDocumentEdit } from "../../src/document/edit/journal";
import { untold } from "../document/edit/record-fixture";
import { saveBody } from "../search/fixtures";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const generation = "a".repeat(32);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const team = { type: "space", id: "team", name: "Team", kind: "shared", icon: null, role: "editor", order: 0 } as const;
const note = {
  type: "page",
  id: "team-note",
  workspaceId: team.id,
  kind: "page",
  pageType: "document",
  title: "Note",
  role: "editor",
  position: 0,
  icon: null,
  parentId: null,
  tree: null,
} as const;
/** Shared on its own, from a space this account isn't in. */
const shared = { ...note, id: "shared-note", workspaceId: "elsewhere" } as const;
const catalog: MobileCatalogEntry[] = [note, shared, team, { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }];

type Offline = "disabled" | "older" | "short" | "guest" | "unsupported" | number;

/** A server, what it says about offline use, and one iPad whose app can be opened again and which can be restarted. */
async function ipad(offline: Offline) {
  const cloud = {
    offline,
    online: true,
    session: "device-session",
    team: true,
    ended: false,
    catalogFails: false,
    /** Runs before the server answers for a workspace's policy. */
    beforeWorkspace: async () => {},
  };
  const start = 1_000 * DAY;
  const clock = { passed: 0, wallMs: start, bootedAt: 0, boot: 1 };
  const headers = (): DeadlineHeaders => {
    if (cloud.offline === "disabled") return { mode: "disabled" };
    if (cloud.offline === "older") return {};
    const now = start + clock.passed;
    // What a server sent before it said whether it wants a limit at all.
    if (cloud.offline === "short") return { serverTime: String(now), authorizedUntil: String(now + 12 * MINUTE) };
    return { mode: "enabled", serverTime: String(now), authorizedUntil: String(now + Number(cloud.offline)) };
  };
  const watermark = () => ({ incarnation: generation, seq: "1", frameCount: catalog.length, proof: "p".repeat(43) });
  const answer =
    <T>(value: () => T) =>
    async (): Promise<T> => {
      if (!cloud.online) throw new ConnectionError("offline", { delivery: "unsent" });
      if (cloud.ended) throw apiError(401, { error: "session_revoked" });
      return value();
    };
  const sent: string[] = [];
  const transport: SyncTransport = {
    session: answer(() => cloud.session),
    snapshot: answer(() => ({ entries: catalog, watermark: watermark(), nextCursor: null })),
    changes: async () => {
      await answer(() => undefined)();
      if (cloud.catalogFails) throw new ConnectionError("offline", { delivery: "unsent" });
      return { changes: [], watermark: watermark(), cursor: { stream: "catalog", generation, position: "1" }, more: false, fingerprintVersion: 1 };
    },
    revisions: answer(() => {
      throw apiError(404, { error: "not_found" });
    }),
    commands: async ({ commands, incarnation }) => {
      await answer(() => undefined)();
      sent.push(...commands.map(({ id }) => id));
      return {
        incarnation,
        outcomes: commands.map(({ id, payload }) => ({
          id,
          outcome: "applied" as const,
          target: { id: (payload as { id: string }).id, revision: "r".repeat(43), fields: {} },
        })),
      };
    },
    clientPolicy: async (_session, workspace, _signal, observe) => {
      await answer(() => undefined)();
      if (cloud.offline === "unsupported") throw apiError(404, { error: "not_found" });
      if (cloud.offline === "guest") throw apiError(403, { error: "guest_forbidden" });
      if (workspace) await cloud.beforeWorkspace();
      if (workspace && !cloud.team) {
        cloud.catalogFails = true;
        throw apiError(404, { error: "not_found" });
      }
      observe?.(headers());
      return { revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: null };
    },
    policyClock: (): ClockReading => ({ elapsedMs: clock.passed - clock.bootedAt, wallMs: clock.wallMs, bootId: "boot " + clock.boot }),
  };
  const root = makeTestTempDir("nibloft-offline-limit-");
  onTestFinished(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  let replica: Replica;
  let engine: SyncEngine;
  const open = async () => {
    replica = await manager.open(testIdentity);
    engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => clock.wallMs,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    await engine.checkPolicyDeadlines();
  };
  await open();
  onTestFinished(() => replica.close());
  expect(await engine!.sync()).toMatchObject({ phase: "idle" });
  return {
    cloud,
    clock,
    sent,
    get replica() {
      return replica;
    },
    get engine() {
      return engine;
    },
    /** Time passes with the app open. */
    async pass(ms: number) {
      clock.passed += ms;
      clock.wallMs += ms;
      await engine.checkPolicyDeadlines();
    },
    /** The app is opened again, `after` some time. */
    async relaunch(after = 0) {
      await replica.close();
      clock.passed += after;
      clock.wallMs += after;
      await open();
    },
    /** The iPad was restarted, and its continuous clock with it. */
    async restart(after = 0) {
      await replica.close();
      clock.boot++;
      clock.bootedAt = clock.passed + after;
      clock.passed += after;
      clock.wallMs += after;
      await open();
    },
    /** Syncs after the app came to the foreground, which reads the policy again. */
    async sync() {
      cloud.online = true;
      engine.invalidatePolicy();
      clock.passed += MINUTE;
      clock.wallMs += MINUTE;
      return engine.sync();
    },
    /** Which kinds of stored content open: every reader asks through one of these. */
    async opens(page: { id: string; workspaceId: string } = note) {
      const { session } = cloud;
      const checks = await Promise.all([
        replica.readSnapshot((tx) => documentDeadlineGuard(tx, replica, page.id, session, false)),
        replica.readSnapshot((tx) => pageDeadlineCheck(tx, replica, page.id, session)),
        replica.readSnapshot((tx) => fileDeadlineCheck(tx, replica, { workspaceId: page.workspaceId, parentId: page.id }, session)),
      ]);
      const [first] = checks.map((check) => check());
      expect(checks.map((check) => check())).toEqual([first, first, first]);
      return first;
    },
    queue: () =>
      engine.enqueue({
        type: "page.create",
        payload: { id: crypto.randomUUID(), workspaceId: team.id, title: "Unsent", parentId: null, linkInParent: false },
        base: {},
        dependsOn: [],
      }),
    pending: () => engine.readPendingPageCommands(),
    /** Stores a page as downloaded, with typing in it that hasn't been sent. */
    type: () =>
      replica.write(function* (tx) {
        yield* saveBody(tx, note.id, recoveryUpdate("From the server"), generation);
        yield* appendDocumentEdit(tx, {
          pageId: note.id,
          operationId: "typed",
          session: cloud.session,
          generation,
          update: recoveryUpdate("Typed"),
          typed: "Typed",
          record: untold("Typed"),
        });
      }),
    /** Whether that typing is locked, and whether the page's body is still stored. */
    typed: async () => ({
      locked: (await replica.read("SELECT 1 FROM document_edit_holds WHERE page_id = ?", [note.id])).length > 0,
      stored: (await replica.read("SELECT 1 FROM download_pages WHERE page_id = ? AND body IS NOT NULL", [note.id])).length > 0,
    }),
    limits: () =>
      replica.read<{ scope: string; cursor: string | null }>(
        "SELECT scope, cursor FROM replica_cursors WHERE stream = 'file-offline-authorization' ORDER BY scope",
      ),
  };
}

it.each(["disabled", "older", "short", "unsupported", "guest"] as const)("sets no limit when the server's answer is: %s", async (offline) => {
  const device = await ipad(offline);
  device.cloud.online = false;
  await device.queue();
  for (const step of [() => device.pass(13 * MINUTE), () => device.relaunch(DAY), () => device.restart(400 * DAY), () => device.pass(DAY)]) {
    await step();
    expect(await device.opens()).toBe(true);
    expect(await device.opens(shared)).toBe(true);
    expect(await device.pending()).toHaveLength(1);
  }
  expect(await device.limits()).toEqual([]);
});

it("keeps a limit through relaunches and restarts, and locks once its time has passed", async () => {
  const device = await ipad(30 * DAY);
  device.cloud.online = false;
  await device.pass(DAY);
  await device.relaunch(9 * DAY);
  await device.queue();
  expect(await device.opens()).toBe(true);
  await device.restart(10 * DAY);
  expect(await device.opens()).toBe(true);
  await device.pass(10 * DAY - 2 * MINUTE);
  expect(await device.opens(shared)).toBe(true);
  expect(await device.pending()).toHaveLength(1);
  await device.pass(2 * MINUTE);
  for (const step of [undefined, () => device.relaunch(), () => device.restart()]) {
    await step?.();
    expect(await device.opens()).toBe(false);
    expect(await device.opens(shared)).toBe(false);
    expect(await device.pending()).toEqual([]);
  }
  // Only the limit had locked it, so the server's next answer opens it, and the edit leaves.
  await device.sync();
  expect(await device.opens()).toBe(true);
  expect(new Set(device.sent).size).toBe(1);
});

it("locks at the relaunch when the limit passed while the app was closed", async () => {
  const device = await ipad(30 * DAY);
  device.cloud.online = false;
  await device.queue();
  await device.relaunch(30 * DAY);
  expect(await device.opens()).toBe(false);
  expect(await device.pending()).toEqual([]);
});

it("never gains time from a clock that is turned back", async () => {
  const device = await ipad(30 * DAY);
  device.cloud.online = false;
  await device.pass(20 * DAY);
  // The clock doesn't count while the iPad stays on.
  device.clock.wallMs -= 25 * DAY;
  await device.relaunch(5 * DAY);
  expect(await device.opens()).toBe(true);
  await device.pass(5 * DAY);
  expect(await device.opens()).toBe(false);
  await device.sync();
  expect(await device.opens()).toBe(true);

  // After a restart it is all there is: earlier than the last reading, it proves nothing.
  device.cloud.online = false;
  device.clock.wallMs -= 1;
  await device.restart();
  expect(await device.opens()).toBe(false);
  device.clock.wallMs += DAY;
  await device.relaunch();
  expect(await device.opens()).toBe(false);
  await device.sync();
  expect(await device.opens()).toBe(true);
});

it("follows the setting when it is switched on or off later", async () => {
  const device = await ipad("disabled");
  await device.queue();
  device.cloud.offline = DAY;
  await device.sync();
  device.cloud.online = false;
  await device.relaunch(DAY);
  expect(await device.opens()).toBe(false);

  for (const later of ["disabled", "older", "short", "unsupported", "guest"] as const) {
    device.cloud.offline = later;
    await device.sync();
    expect(await device.opens(shared), later).toBe(true);
    if (later !== "guest") expect(await device.opens(), later).toBe(true);
    device.cloud.online = false;
    await device.relaunch(400 * DAY);
    expect(await device.opens(shared), later).toBe(true);
    device.cloud.offline = DAY;
    await device.sync();
    device.cloud.online = false;
    await device.pass(DAY);
    expect(await device.opens(), later).toBe(false);
  }
});

it("opens what an unreleased build had marked as limited, and sends the edits it had locked once the server confirms access", async () => {
  const device = await ipad("disabled");
  device.cloud.online = false;
  const edit = await device.queue();
  // That build stored which scopes had a time, not which time, and locked them at the next launch without a connection.
  await device.replica.write(function* (tx) {
    for (const scope of ["", team.id]) yield* resetStream(tx, { stream: "file-offline-authorization", scope: "file-offline-authorization:" + scope });
    yield* holdEdit(tx, "command", edit);
  });
  await device.relaunch(DAY);
  expect(await device.opens()).toBe(true);
  expect(await device.opens(shared)).toBe(true);
  expect(await device.limits()).toEqual([]);
  // An edit that was locked waits for the server, whatever had locked it.
  expect(await device.pending()).toEqual([]);
  await device.sync();
  expect(device.sent).toEqual([edit]);
});

it("keeps a refused space locked after a relaunch, before the catalog could say so, until the server confirms it again", async () => {
  const device = await ipad("disabled");
  device.cloud.team = false;
  await device.sync();
  await device.queue();
  device.cloud.online = false;
  for (const step of [undefined, () => device.relaunch(DAY), () => device.restart()]) {
    await step?.();
    expect(await device.opens()).toBe(false);
    expect(await device.opens(shared)).toBe(true);
    expect(await device.pending()).toEqual([]);
  }
  Object.assign(device.cloud, { team: true, catalogFails: false });
  await device.sync();
  expect(await device.opens()).toBe(true);
  expect(await device.limits()).toEqual([]);
});

it("keeps everything locked after the device session was revoked, also after a relaunch, until a new session is confirmed", async () => {
  const device = await ipad("disabled");
  device.cloud.online = false;
  await device.queue();
  device.cloud.ended = true;
  await device.sync();
  device.cloud.online = false;
  for (const step of [undefined, () => device.relaunch(DAY)]) {
    await step?.();
    expect(await device.opens()).toBe(false);
    expect(await device.opens(shared)).toBe(false);
    expect(await device.pending()).toEqual([]);
  }
  Object.assign(device.cloud, { ended: false, session: "a later session" });
  await device.sync();
  expect(await device.opens()).toBe(true);
  expect(new Set(device.sent).size).toBe(1);
});

it("knows how long content may be used offline once the server has said so, with or without a limit", async () => {
  for (const [offline, known] of [
    ["disabled", true],
    [DAY, true],
    ["unsupported", false],
  ] as const) {
    const device = await ipad(offline);
    expect(offlineUseKnown(device.replica, ["", team.id])).toBe(known);
  }
});

it.each(["disabled", 30 * DAY, "older", "guest"] as const)(
  "locks nothing while the answers of the server are on their way (its answer: %s)",
  async (offline) => {
    const device = await ipad(offline);
    await device.type();
    const seen: unknown[] = [];
    device.cloud.beforeWorkspace = async () => {
      // The account's answer is in, the workspace's isn't.
      await device.engine.checkPolicyDeadlines();
      seen.push(await device.opens(), await device.typed());
    };
    const open = [true, { locked: false, stored: true }];
    // A launch, a new sign-in to the account, a setting switched on in between, and a launch on top of it.
    for (const step of [
      () => device.relaunch(DAY),
      () => {
        device.cloud.session = "a later session";
      },
      () => {
        if (offline !== "guest") device.cloud.offline = 60 * DAY;
      },
      () => device.relaunch(DAY),
    ]) {
      await step();
      expect([await device.opens(), await device.typed()]).toEqual(open);
      await device.sync();
      expect(seen.splice(0)).toEqual(offline === "guest" ? [] : open);
      expect([await device.opens(), await device.typed()]).toEqual(open);
    }
  },
);

it("keeps the stored body when a limit locks a page, hidden until the server confirms access", async () => {
  const device = await ipad(DAY);
  await device.type();
  device.cloud.online = false;
  await device.pass(DAY);
  expect(await device.opens()).toBe(false);
  expect(await device.typed()).toEqual({ locked: true, stored: true });
  await device.sync();
  expect(await device.opens()).toBe(true);
  expect((await device.typed()).stored).toBe(true);
});

it("finds typing that waits to be sent until the limit passes, and not a search later, though nothing had noticed yet", async () => {
  const device = await ipad(30 * DAY);
  device.cloud.online = false;
  await device.type();
  const ids = async (words: string) => (await device.engine.search(words)).map(({ id }) => id);
  expect(await ids("Typed")).toEqual([note.id]);
  expect((await device.typed()).locked).toBe(false);
  // Only time passes: no alarm rings and no other read asks.
  device.clock.passed += 30 * DAY;
  device.clock.wallMs += 30 * DAY;
  expect(await ids("Typed")).toEqual([]);
  expect((await device.typed()).locked).toBe(true);
  expect(await device.replica.read("SELECT 1 FROM replica_search_entries WHERE source <> 'retired' AND original LIKE '%Typed%'")).toEqual([]);
  expect(await device.replica.read("SELECT 1 FROM search_pages WHERE body LIKE '%Typed%'")).toEqual([]);
});
