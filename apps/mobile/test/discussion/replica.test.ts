import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { canChangeComment, knownReactions, projectDiscussion, queueDiscussion } from "../../src/discussion/model";
import { apiError, ConnectionError } from "../../src/connection/errors";
import {
  MOBILE_PERSONAL_FRAME_MAX,
  mobilePersonalPageSchema,
  type MobilePersonalFrame,
  type MobilePersonalOperation,
  type MobilePersonalPage,
} from "../../src/reuse/personal";
import { appendDocumentUpdate, compactDocument, type Replica } from "../../src/storage";
import { replicaMigrations } from "../../src/storage/migrations";

import { documentEdit } from "../storage/yjs-fixture";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type CommandDraft, type SyncTransport } from "../../src/sync";
import { applyChanges, base64url, markReset, readCatalogState, readFrames, replaceCatalog } from "../../src/sync/catalog";
import { mobilePersonalCommentPageResult } from "../../src/reuse/personal";
import { acknowledge, pendingSyncWork, planBatch, restoreRejectedDispatch, type Entry } from "../../src/sync/outbox";
import type { PageFrame, SpaceFrame } from "../../src/sync/types";
import { DiscussionCancelled, discussionCheck } from "../../src/sync/personal/foreground";
import { readDiscussion } from "../../src/sync/personal/discussion";
import {
  assertPersonalContext,
  hasCommentHead,
  pageUnavailable,
  readPersonalState,
  removePersonalPage,
  replaceCommentPage,
} from "../../src/sync/personal/store";
import { personalTransport, type PersonalThread, type PersonalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const generation = "a".repeat(32);
const nextGeneration = "b".repeat(32);
const sequence = "s".repeat(22);
const session = "device-session";
const pageId = "page-a";
const cursor = (position: string, gen = generation) => ({ stream: "personal" as const, generation: gen, position });
const page = (position: string, changes: MobilePersonalOperation[] = [], more = false, gen = generation): MobilePersonalPage => ({
  cursor: cursor(position, gen),
  more,
  changes,
  limited: [],
});
const fingerprint = (n: number) => base64url(new Uint8Array(32).fill(n));
const event = (id: string, n: number, pageId = "page-a"): MobilePersonalFrame => ({
  kind: "event",
  id,
  pageId,
  fingerprint: fingerprint(n),
  value: { id, threadId: "thread", kind: "mention", commentId: "comment", createdAt: "2026-12-10" },
});
const up = (frame: MobilePersonalFrame): MobilePersonalOperation => ({ op: "upsert", frame });
const comment = (id: string) => ({
  id,
  authorId: "author",
  authorName: "Ada",
  authorAvatarUrl: null,
  body: id,
  createdAt: "2026-12-10",
  editedAt: null,
});
const thread = (...comments: string[]): PersonalThread => ({
  id: "thread",
  pageId,
  comments: comments.map(comment),
  anchor: null,
  quote: "",
  resolvedAt: null,
  resolvedByName: null,
  target: null,
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture(writes = false) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-personal-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  let gen = generation;
  let now = Date.now();
  let currentSession = session;
  const support = { stream: true, pages: true, comments: true, commentWrites: writes, commentReactions: writes, commentFormats: writes };
  const personal = {
    support: (): ReturnType<PersonalTransport["support"]> => support,
    snapshot: vi.fn<PersonalTransport["snapshot"]>().mockResolvedValue(page("initial", [up(event("old", 1))])),
    changes: vi.fn<PersonalTransport["changes"]>().mockResolvedValue(page("same")),
    heads: vi.fn<PersonalTransport["heads"]>().mockImplementation(async ({ incarnation, pages }) => ({
      incarnation,
      changed: pages.filter((page) => page.sequence !== sequence).map(({ id }) => ({ id, sequence })),
      unavailable: [],
    })),
    page: vi.fn<PersonalTransport["page"]>().mockImplementation(async ({ incarnation, id }) => ({
      id,
      incarnation,
      sequence,
      cursor: null,
      threads: [thread("one")],
    })),
    commands: vi.fn<PersonalTransport["commands"]>(),
  };
  const catalog: (PageFrame | SpaceFrame)[] = [];
  const network = { available: true };
  const watermark = () => ({ incarnation: gen, frameCount: 1 + catalog.length, seq: "1", proof: "a".repeat(43) });
  const transport: SyncTransport = {
    personal,
    session: async () => currentSession,
    snapshot: async () => ({
      watermark: watermark(),
      nextCursor: null,
      entries: [...catalog, { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
    }),
    changes: async () => ({
      cursor: { stream: "catalog", generation: gen, position: "done" },
      watermark: watermark(),
      more: false,
      changes: [],
      fingerprintVersion: 1,
    }),
    commands: vi.fn<SyncTransport["commands"]>(),
    revisions: vi.fn(),
  };
  let failCursor = false;
  let afterRun: ((sql: string) => void) | undefined;
  const manager = new ReplicaManager(
    {
      ...nodeSql,
      async open(directory) {
        const connection = await nodeSql.open(directory);
        return {
          ...connection,
          async run(sql, args) {
            if (failCursor && sql.startsWith("INSERT OR REPLACE INTO personal_sync")) throw new Error("Injected cursor write failure");
            const result = await connection.run(sql, args);
            afterRun?.(sql);
            return result;
          },
        };
      },
    },
    files,
  );
  async function open(identity = testIdentity) {
    const replica = await manager.open(identity);
    cleanup.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      discussionNetwork: () => network,
      now: () => now,
      jitter: () => 0.5,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    const read = () => engine.personal!.readFrames("event");
    const state = () => replica.readSnapshot(readPersonalState);
    return { replica, engine, read, state };
  }
  return {
    personal,
    catalog,
    network,
    transport,
    support,
    open,
    manager,
    afterWrite(prefix: string, change: () => void) {
      afterRun = (sql) => {
        if (!sql.startsWith(prefix)) return;
        afterRun = undefined;
        change();
      };
    },
    failCursor: () => {
      failCursor = true;
    },
    now: () => now,
    advance: (ms = 60_000) => {
      now += ms;
    },
    generation: (value: string) => {
      gen = value;
    },
    session: (value: string) => {
      currentSession = value;
    },
  };
}

it("stages snapshot pages and applies the removal mask in fixed kind/id baseline order", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  const a = event("a", 1);
  const z = event("z", 2);
  f.personal.snapshot.mockResolvedValueOnce(page("partial", [up(z)], true)).mockImplementationOnce(async () => {
    expect(await read()).toEqual([]);
    expect(await state()).toBeUndefined();
    return page("completed", [up(a)]);
  });
  const changed = vi.fn();
  const stop = engine.personal!.subscribe(changed);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  stop();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(f.personal.snapshot.mock.calls).toEqual([
    [{}, session],
    [{ cursor: cursor("partial") }, session],
  ]);
  expect(await read()).toEqual([a, z]);
  f.personal.changes
    .mockResolvedValueOnce(page("delta-partial", [{ op: "remove", mask: "AQ" }], true))
    .mockResolvedValueOnce(page("delta-done", [up(event("a", 3))]));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.changes.mock.calls).toEqual([
    [{ cursor: cursor("completed"), baseline: base64url(Uint8Array.from([...new Uint8Array(32).fill(1), ...new Uint8Array(32).fill(2)])) }, session],
    [{ cursor: cursor("delta-partial") }, session],
  ]);
  expect(await read()).toEqual([event("a", 3), z]);
  expect((await state())?.cursor).toEqual(cursor("delta-done"));
});

it("recovers a lost final response and a restart between pages from the last committed cursor", async () => {
  const f = await fixture();
  let opened = await f.open();
  await opened.engine.sync();
  let release: (() => void) | undefined;
  f.personal.changes.mockResolvedValueOnce(page("partial", [{ op: "remove", mask: "AQ" }], true)).mockImplementationOnce(async () => {
    await new Promise<void>((resume) => {
      release = resume;
    });
    throw new ConnectionError("timeout");
  });
  const pending = opened.engine.sync();
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(await opened.read()).toEqual([event("old", 1)]);
  expect((await opened.state())?.cursor).toEqual(cursor("initial"));
  await opened.replica.close();
  opened = await f.open();
  expect((await opened.state())?.cursor).toEqual(cursor("initial"));
  release!();
  expect(await pending).toMatchObject({ phase: "retry", reason: "timeout" });
  f.personal.changes.mockResolvedValueOnce(page("restarted", [{ op: "remove", mask: "AQ" }, up(event("new", 2))]));
  expect(await opened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.changes.mock.calls[2]![0]).toEqual({ cursor: cursor("initial"), baseline: fingerprint(1) });
  expect(await opened.read()).toEqual([event("new", 2)]);
});

it.each(["access_changed", "batch_unavailable"])("discards a partial delta after personal_reset %s and reapplies from the committed cursor", async (reason) => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  f.personal.changes
    .mockResolvedValueOnce(page("partial", [up(event("uncommitted", 2))], true))
    .mockRejectedValueOnce(apiError(409, { error: "personal_reset", reason }))
    .mockResolvedValueOnce(page("completed", [{ op: "remove", mask: "AQ" }]));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.changes.mock.calls[2]).toEqual(f.personal.changes.mock.calls[0]);
  expect(await read()).toEqual([]);
  expect((await state())?.cursor).toEqual(cursor("completed"));
});

it("clears the old generation after a personal reset and snapshots before applying new data", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
  f.personal.changes.mockRejectedValueOnce(apiError(409, { error: "personal_reset", reason: "generation_changed" }));
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(await read()).toEqual([]);
  expect(await state()).toBeUndefined();
  expect((await engine.readDiscussion(pageId)).threads).toEqual([]);
  f.generation(nextGeneration);
  f.advance();
  f.personal.snapshot.mockResolvedValueOnce(page("restored", [up(event("restored", 3))], false, nextGeneration));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await state())?.cursor).toEqual(cursor("restored", nextGeneration));
  expect(await read()).toEqual([event("restored", 3)]);
});

it("starts a fresh snapshot after an invalid completed baseline and stores projection limits with the new cutoff", async () => {
  const f = await fixture();
  const { engine, read } = await f.open();
  await engine.sync();
  const limited = [{ category: "comments", reason: "projection_limit" }] as const;
  f.personal.changes.mockRejectedValueOnce(apiError(400, { error: "invalid_input" }));
  f.personal.snapshot.mockResolvedValueOnce({ ...page("limited", [up(event("kept", 5))]), limited: [...limited] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.personal!.readLimits()).toEqual(limited);
  expect(await read()).toEqual([event("kept", 5)]);
  f.personal.changes.mockResolvedValueOnce(page("lifted"));
  await engine.sync();
  expect(await engine.personal!.readLimits()).toEqual([]);
});

it.each([429, 503])("honors Retry-After on HTTP %s without replacing the committed snapshot", async (status) => {
  const f = await fixture();
  const { engine, read } = await f.open();
  await engine.sync();
  f.personal.changes.mockRejectedValueOnce(apiError(status, { error: status === 429 ? "too_many_requests" : "personal_checkpoint_unavailable" }, 45_000));
  expect(await engine.sync()).toMatchObject({ phase: "retry", retryAt: f.now() + 45_000 });
  await engine.sync();
  expect(f.personal.changes).toHaveBeenCalledTimes(1);
  expect(await read()).toEqual([event("old", 1)]);
  f.advance(45_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
});

it("keeps no partial batch when the session is revoked and rebinds a new session through a snapshot", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  f.personal.changes
    .mockResolvedValueOnce(page("partial", [up(event("uncommitted", 2))], true))
    .mockRejectedValueOnce(apiError(401, { error: "session_revoked" }));
  expect(await engine.sync()).toEqual({ phase: "paused", reason: "session_revoked" });
  expect((await state())?.cursor).toEqual(cursor("initial"));
  expect(await read()).toEqual([event("old", 1)]);
  f.session("new-session");
  f.personal.snapshot.mockResolvedValueOnce(page("other-session", [up(event("other", 3))]));
  expect(await engine.signedIn()).toEqual({ phase: "idle" });
  expect(await read()).toEqual([event("other", 3)]);
  expect((await state())?.session).toBe("new-session");
});

it("keeps the threads in the order the server sends them, whatever their ids", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  engine.personal!.watchPage(pageId);
  const send = (...ids: string[]) =>
    f.personal.page.mockResolvedValueOnce({ id: pageId, incarnation: generation, sequence, cursor: null, threads: ids.map((id) => ({ ...thread(id), id })) });
  const order = async () => (await engine.readDiscussion(pageId)).threads.map(({ id }) => id);
  send("m", "z", "a");
  await engine.sync();
  expect(await order()).toEqual(["m", "z", "a"]);
  f.personal.heads.mockResolvedValueOnce({ incarnation: generation, changed: [{ id: pageId, sequence: "2" }], unavailable: [] });
  send("m", "z", "a", "b");
  await engine.sync();
  expect(await order()).toEqual(["m", "z", "a", "b"]);
});

it("restarts comment page paging on a changed head, merges fragments, and reprobes an unavailable retained page without its old sequence", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  engine.personal!.watchPage(pageId);
  const fragment = (cursor: string | null, ...ids: string[]) => ({ id: pageId, incarnation: generation, sequence, cursor, threads: [thread(...ids)] });
  f.personal.page
    .mockResolvedValueOnce(fragment("old", "obsolete"))
    .mockRejectedValueOnce(apiError(409, { error: "personal_comments_changed" }))
    .mockResolvedValueOnce(fragment("next", "one"))
    .mockResolvedValueOnce(fragment(null, "one", "two"));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.page.mock.calls.map(([input]) => input.cursor)).toEqual([undefined, "old", undefined, "next"]);
  expect((await engine.readDiscussion(pageId)).threads[0]!.comments.map(({ id }) => id)).toEqual(["one", "two"]);
  f.personal.heads.mockResolvedValueOnce({ incarnation: generation, changed: [], unavailable: [pageId] });
  await engine.sync();
  expect(await engine.readDiscussion(pageId)).toMatchObject({ status: "unavailable", threads: [] });
  expect(f.personal.heads.mock.calls[1]![0].pages).toEqual([{ id: pageId, sequence }]);
  await engine.sync();
  expect(f.personal.heads.mock.calls[2]![0].pages).toEqual([{ id: pageId }]);
  expect((await engine.readDiscussion(pageId)).threads[0]!.comments).toHaveLength(1);
});

it.each([
  ["empty removal", [{ op: "remove", mask: "AA" }]],
  ["mask high bits", [{ op: "remove", mask: "gA" }]],
  ["mask after upsert", [up(event("new", 2)), { op: "remove", mask: "AQ" }]],
  ["existing key without removal", [up(event("old", 2))]],
] as const)("rejects an invalid delta with %s without touching the old cursor", async (_label, changes) => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  f.personal.changes.mockResolvedValueOnce(page("invalid", [...changes]));
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  expect(await read()).toEqual([event("old", 1)]);
  expect((await state())?.cursor).toEqual(cursor("initial"));
});

it("purges the personal cursor, frames and retained conversations with only their account", async () => {
  const f = await fixture();
  const first = await f.open();
  const another = { ...testIdentity, accountId: "another" };
  const second = await f.open(another);
  await first.engine.personal!.setPageRetained(pageId, true);
  await second.engine.personal!.setPageRetained(pageId, true);
  await first.engine.sync();
  await second.engine.sync();
  expect(f.personal.heads).not.toHaveBeenCalled();
  await first.engine.refreshDiscussion(pageId);
  await second.engine.refreshDiscussion(pageId);
  await f.manager.delete(testIdentity, { discardUnsent: true });
  const clean = await f.open();
  expect(await clean.state()).toBeUndefined();
  expect(await clean.read()).toEqual([]);
  expect((await clean.engine.readDiscussion(pageId)).threads).toEqual([]);
  expect((await second.engine.readDiscussion(pageId)).threads).toHaveLength(1);
  expect(await second.read()).toEqual([event("old", 1)]);
});

it("rolls back the frame changes when SQLite fails to write the completed cursor", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  f.failCursor();
  f.personal.changes.mockResolvedValueOnce(page("lost", [{ op: "remove", mask: "AQ" }, up(event("new", 2))]));
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(await read()).toEqual([event("old", 1)]);
  expect((await state())?.cursor).toEqual(cursor("initial"));
});

it("fences stale personal commands on commands_reset and keeps their authored reply for review", async () => {
  const f = await fixture();
  const { engine, read } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  const id = await engine.enqueue(
    {
      type: "comment.reply",
      base: {},
      dependsOn: [],
      payload: { id: "thread", body: "Offline reply" },
    },
    { personal: { pageId, authorName: "Ada" } },
  );
  f.personal.commands.mockImplementationOnce(async () => {
    f.generation(nextGeneration);
    throw apiError(409, { error: "commands_reset", reason: "incarnation_changed" });
  });
  f.personal.snapshot.mockResolvedValueOnce(page("new", [up(event("new", 2))], false, nextGeneration));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await read()).toEqual([event("new", 2)]);
  expect(f.personal.commands).toHaveBeenCalledTimes(1);
  expect(await engine.readNotSent()).toEqual([
    expect.objectContaining({
      reason: "edit_base_requires_review",
      command: expect.objectContaining({ id, payload: { id: "thread", body: "Offline reply" } }),
    }),
  ]);
});

it("fences an in-flight batch when account recovery starts", async () => {
  const f = await fixture();
  const { engine, state } = await f.open();
  await engine.sync();
  let deliver: ((reply: MobilePersonalPage) => void) | undefined;
  f.personal.changes.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const sync = engine.sync();
  await vi.waitFor(() => expect(deliver).toBeDefined());
  engine.freeze();
  deliver!(page("late", [up(event("late", 2))]));
  await sync;
  expect((await state())?.cursor).toEqual(cursor("initial"));
  expect(await engine.personal!.readFrames("event")).toEqual([]);
});

it("never keeps unrequested heads or cross-page thread fragments", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  engine.personal!.watchPage(pageId);
  f.personal.heads.mockResolvedValueOnce({
    incarnation: generation,
    changed: [
      { id: pageId, sequence },
      { id: "another-page", sequence },
    ],
    unavailable: [],
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  expect(f.personal.page).not.toHaveBeenCalled();
  f.advance();
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    sequence,
    cursor: null,
    threads: [{ ...thread("foreign"), pageId: "another-page" }],
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  expect((await engine.readDiscussion(pageId)).threads).toEqual([]);
});

it("keeps snapshots, offline blob holds and passive markers readable without probing them after restart", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  const ids = [pageId, "held", "retained"];
  f.catalog.push(...ids.map((id) => ({ ...writablePage, id })));
  await engine.personal!.setPageRetained("retained", true);
  const bytes = Uint8Array.of(42);
  const stage = await replica.createStaging({ authored: false });
  await replica.appendStaging(stage, bytes);
  await replica.publishBlob(stage, {
    hash: createHash("sha256").update(bytes).digest("hex"),
    size: 1,
    owner: "held",
    hold: { kind: "page", id: "held", reason: "offline_pin" },
  });
  await replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId, operationId: "download", bytes: documentEdit("Saved"), origin: "remote" });
    yield* compactDocument(tx, pageId);
    for (const id of ids) yield* replaceCommentPage(tx, id, sequence, observation, [{ ...thread("local"), pageId: id }]);
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await replica.close();
  const reopened = await f.open();
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.changes).toHaveBeenCalled();
  expect(f.personal.heads).not.toHaveBeenCalled();
  expect(f.personal.page).not.toHaveBeenCalled();
  for (const id of ids) expect((await reopened.engine.readDiscussion(id)).threads).toHaveLength(1);
});

it.each([
  ["a repeated cursor", page("partial", [up(event("later", 3))])],
  [
    "different limits within the same cutoff",
    { ...page("complete", [up(event("later", 3))]), limited: [{ category: "comments", reason: "projection_limit" }] as MobilePersonalPage["limited"] },
  ],
  ["a duplicate frame", page("complete", [up(event("first", 2))])],
  ["a noncanonical fingerprint", page("complete", [up({ ...event("later", 3), fingerprint: "a".repeat(43) })])],
] as const)("rejects %s in personal paging and preserves the previous cutoff", async (_label, final) => {
  const f = await fixture();
  const { engine, state } = await f.open();
  await engine.sync();
  f.personal.changes.mockResolvedValueOnce(page("partial", [up(event("first", 2))], true)).mockResolvedValueOnce(final);
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  expect((await state())?.cursor).toEqual(cursor("initial"));
});

it("validates and stores all six projection kinds by kind and ID", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  const id = "shared-id";
  const { comments: _comments, target, ...threadValue } = { ...thread(), id };
  const pageLabel = { pageId, pageTitle: "Saved document", pageIcon: null };
  const common = { id, pageId };
  const projections: MobilePersonalFrame[] = [
    { ...common, kind: "thread", fingerprint: fingerprint(1), value: threadValue, target },
    { ...common, kind: "comment", fingerprint: fingerprint(2), value: { ...comment(id), threadId: id }, target: null },
    event(id, 3),
    {
      ...common,
      kind: "task",
      fingerprint: fingerprint(4),
      target,
      value: {
        ...pageLabel,
        workspaceId: "space",
        key: "b:task",
        text: "Check notes",
        checked: false,
        date: null,
        mentionsMe: false,
        repeat: null,
        checkedAt: null,
        canEdit: true,
      },
    },
    {
      ...common,
      kind: "reminder",
      fingerprint: fingerprint(5),
      target,
      value: {
        ...pageLabel,
        id,
        date: "2026-12-10",
        text: "Check notes",
        remindAt: "2026-12-10T12:00:00Z",
        due: true,
      },
    },
    {
      ...common,
      kind: "notification",
      fingerprint: fingerprint(6),
      target,
      value: {
        ...pageLabel,
        id,
        kind: "mention",
        threadId: id,
        actorName: "Ada",
        excerpt: "Check notes",
        createdAt: "2026-12-10T12:00:00Z",
        read: false,
      },
    },
  ];
  f.personal.snapshot.mockResolvedValueOnce(mobilePersonalPageSchema.parse(page("all-kinds", projections.map(up))));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  for (const frame of projections) expect(await engine.personal!.readFrames(frame.kind, pageId)).toEqual([frame]);
  expect(await engine.personal!.readFrames("task", "elsewhere")).toEqual([]);
});

const space: SpaceFrame = { type: "space", id: "space", name: "Team", order: 0, icon: null, role: "owner", kind: "shared" };

async function pinSpace(f: Awaited<ReturnType<typeof fixture>>, replica: Replica, count: number) {
  f.catalog.push(space);
  for (let i = 0; i < count; i++) f.catalog.push({ ...writablePage, id: "saved-" + String(i).padStart(5, "0") });
  await replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('space','space')"));
}

it("resumes only a live page pin in its own account and requires server reachability independently of the personal stream", async () => {
  const f = await fixture();
  f.catalog.push(writablePage, { ...writablePage, id: "expired" }, { ...writablePage, id: "sibling" });
  const first = await f.open();
  await first.replica.write((tx) =>
    tx.run(
      { table: "download_pins" },
      "INSERT INTO download_pins VALUES ('page', ?, NULL), ('page', 'missing', NULL), ('page', 'expired', 0), ('space', 'space', NULL)",
      [pageId],
    ),
  );
  f.network.available = false;
  await first.replica.write((tx) => replaceCommentPage(tx, "sibling", sequence, observation, []));
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  expect(await first.read()).toEqual([event("old", 1)]);
  expect(await first.replica.read("SELECT page_id FROM personal_comment_pages")).toEqual([]);
  await first.replica.close();
  const other = await f.open({ ...testIdentity, accountId: "other" });
  f.network.available = true;
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).not.toHaveBeenCalled();
  const { engine } = await f.open();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads.mock.calls.map(([input]) => input.pages)).toEqual([[{ id: pageId }]]);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
});

it("requires a row pin and discards a late response from an earlier projection grant", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push({ ...writablePage, id: "db", kind: "database", workspaceId: "other" });
  await replica.write(function* (tx) {
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [pageId]);
    yield* tx.run(
      { table: "database_selections" },
      "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('source', 'db', ?, ?, '{}')",
      [session, generation],
    );
    for (const id of [pageId, "another"])
      yield* tx.run({ table: "database_frames" }, "INSERT INTO database_frames VALUES ('source', ?, 'row', ?, 'db', NULL, '{}', 0)", [id, id]);
  });
  f.personal.page.mockImplementationOnce(async () => {
    await replica.write((tx) => tx.run({ table: "database_selections" }, "UPDATE database_selections SET fence = fence + 1"));
    return { id: pageId, incarnation: generation, sequence, cursor: null, threads: [thread("stale")] };
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads.mock.calls[0]?.[0].pages).toEqual([{ id: pageId }]);
  expect((await engine.readDiscussion(pageId)).threads).toEqual([]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readDiscussion(pageId)).threads[0]?.comments[0]?.id).toBe("one");
});

it.each(["unpin", "move", "move with page pin", "offline", "regrant"])("rechecks a space pin between fragments after %s", async (change) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push(writablePage);
  await pinSpace(f, replica, 0);
  await engine.personal!.setPageRetained(pageId, true);
  if (change === "move with page pin")
    await replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [pageId]));
  f.personal.page.mockImplementationOnce(async () => {
    if (change === "unpin") await replica.write((tx) => tx.run({ table: "download_pins" }, "DELETE FROM download_pins"));
    else if (change === "offline") f.network.available = false;
    else if (change === "regrant") {
      const { watermark } = (await replica.readSnapshot(readCatalogState))!;
      const frames = await replica.readSnapshot(readFrames);
      await replaceCatalog(
        replica,
        session,
        { ...watermark, frameCount: frames.length - 1 },
        frames.filter((frame) => frame.type !== "page"),
        f.now(),
      );
      await replaceCatalog(replica, session, watermark, frames, f.now());
    } else
      await replica.write((tx) =>
        tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.workspaceId', 'away') WHERE key = ?", ["page:" + pageId]),
      );
    return { id: pageId, incarnation: generation, sequence, cursor: "more", threads: [thread("partial")] };
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const kept = change === "move with page pin";
  expect(f.personal.page).toHaveBeenCalledTimes(kept ? 2 : 1);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(kept ? 1 : 0);
  if (change === "offline" || change === "regrant") {
    f.network.available = true;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.personal.page.mock.calls[1]?.[0]).toEqual({ id: pageId, incarnation: generation });
    expect((await engine.readDiscussion(pageId)).threads[0]?.comments.map(({ id }) => id)).toEqual(["one"]);
  }
});

it.each(["heads", "retry", "publication"])("drops a stale result after an unpin during %s", async (stage) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push(writablePage);
  await engine.personal!.setPageRetained(pageId, true);
  await replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [pageId]));
  const unpin = () => replica.write((tx) => tx.run({ table: "download_pins" }, "DELETE FROM download_pins"));
  if (stage === "heads")
    f.personal.heads.mockImplementationOnce(async () => {
      await unpin();
      return { incarnation: generation, changed: [{ id: pageId, sequence }], unavailable: [] };
    });
  else
    f.personal.page.mockImplementationOnce(async (_input, _session, beforeSend) => {
      await unpin();
      if (stage === "retry") {
        await beforeSend!();
        throw new Error("A second transport attempt escaped the unpin");
      }
      return { id: pageId, incarnation: generation, sequence, cursor: null, threads: [thread("stale")] };
    });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.page).toHaveBeenCalledTimes(stage === "heads" ? 0 : 1);
  expect((await engine.readDiscussion(pageId)).threads).toEqual([]);
});

it.each(["offline", "freeze"])("rolls back a pinned discussion when %s interrupts the first of 20 thread inserts", async (change) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push(writablePage);
  await replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [pageId]));
  await engine.sync();
  const cached = await replica.read("SELECT * FROM personal_comment_threads");
  expect(cached).toHaveLength(1);
  const next = "t".repeat(22);
  const threads = Array.from({ length: 20 }, (_, i) => ({ ...thread("new-" + i), id: "thread-" + i }));
  f.personal.heads.mockResolvedValue({ incarnation: generation, changed: [{ id: pageId, sequence: next }], unavailable: [] });
  f.personal.page.mockResolvedValue({ id: pageId, incarnation: generation, sequence: next, cursor: null, threads });
  const interrupt = vi.fn(() => {
    if (change === "freeze") engine.freeze();
    else f.network.available = false;
  });
  f.afterWrite("INSERT INTO personal_comment_threads", interrupt);
  f.advance(900_000);
  await engine.sync();
  expect(interrupt).toHaveBeenCalledOnce();
  expect(await replica.read("SELECT sequence, (SELECT count(*) FROM personal_comment_threads) AS count FROM personal_comment_pages")).toEqual([
    { sequence, count: 1 },
  ]);
  expect(await replica.read("SELECT * FROM personal_comment_threads")).toEqual(cached);

  f.network.available = true;
  if (change === "freeze") await replica.close();
  const retry = change === "freeze" ? await f.open() : { engine, replica };
  expect(await retry.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads.mock.calls.at(-1)![0].pages).toEqual([{ id: pageId, sequence }]);
  expect(await retry.replica.read("SELECT sequence FROM personal_comment_pages")).toEqual([{ sequence: next }]);
  expect((await retry.engine.readDiscussion(pageId)).threads).toHaveLength(20);
});

it.each(["matching head", "unavailable head", "gone page"])("rolls back a pinned %s when connectivity drops during the write", async (result) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push(writablePage);
  await replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [pageId]));
  await engine.sync();
  const cached = await replica.read("SELECT * FROM personal_comment_threads");
  expect(cached).toHaveLength(1);
  const interrupt = () => {
    f.network.available = false;
  };
  if (result === "matching head") {
    // A receipt arriving after the sweep began was not in the priority batch.
    f.personal.heads.mockImplementationOnce(async ({ incarnation }) => {
      const id = await engine.enqueue(replyDraft, effect, observation);
      await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied' WHERE id = ?", [id]));
      f.afterWrite("DELETE FROM sync_outbox WHERE state = 'applied'", interrupt);
      return { incarnation, changed: [], unavailable: [] };
    });
  } else if (result === "unavailable head") {
    f.personal.heads.mockResolvedValueOnce({ incarnation: generation, changed: [], unavailable: [pageId] });
  } else {
    f.personal.heads.mockResolvedValueOnce({ incarnation: generation, changed: [{ id: pageId, sequence: "t".repeat(22) }], unavailable: [] });
    f.personal.page.mockRejectedValueOnce(apiError(404, { error: "not_found" }));
  }
  if (result !== "matching head") f.afterWrite("DELETE FROM personal_comment_threads", interrupt);
  f.advance(900_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.network.available).toBe(false);
  if (result === "matching head") expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "applied" }]);
  expect(await replica.read("SELECT sequence, unavailable FROM personal_comment_pages")).toEqual([{ sequence, unavailable: 0 }]);
  expect(await replica.read("SELECT * FROM personal_comment_threads")).toEqual(cached);
});

it("rebuilds the second batch from the current space membership", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 66);
  f.personal.heads.mockImplementationOnce(async ({ incarnation, pages }) => {
    await replica.write((tx) =>
      tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.workspaceId', 'away') WHERE key = 'page:saved-00064'"),
    );
    return { incarnation, changed: [], unavailable: pages.map(({ id }) => id) };
  });
  f.personal.page.mockImplementation(async ({ id, incarnation }) => ({ id, incarnation, sequence, cursor: null, threads: [] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads.mock.calls[0]?.[0].pages).toHaveLength(64);
  expect(f.personal.heads.mock.calls[1]?.[0].pages).toEqual([{ id: "saved-00065" }]);
});

it("limits background comment requests with 5,000 space-pinned pages and probes only the opened page on demand", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 5_000);
  f.personal.page.mockImplementation(async ({ incarnation, id }) => ({ id, incarnation, sequence, cursor: null, threads: [] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  expect(f.personal.page).toHaveBeenCalledTimes(20);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  expect(f.personal.page).toHaveBeenCalledTimes(40);
  f.personal.heads.mockClear();
  f.personal.page.mockClear();
  f.personal.changes.mockClear();
  await engine.refreshDiscussion("saved-04999");
  expect(f.personal.heads.mock.calls).toEqual([[{ incarnation: generation, pages: [{ id: "saved-04999" }] }, session, undefined, undefined]]);
  expect(f.personal.page).toHaveBeenCalledTimes(1);
  expect(f.personal.changes).not.toHaveBeenCalled();
});

it("resumes a page and continues the sweep across passes, then waits 15 minutes", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 65);
  f.personal.page.mockImplementation(async ({ incarnation, id, cursor }) => {
    const next = cursor ? Number(cursor) + 1 : 1;
    const manyFragments = id === "saved-00000";
    return {
      id,
      incarnation,
      sequence,
      cursor: manyFragments && next <= 21 ? String(next) : null,
      threads: manyFragments ? [{ ...thread("fragment-" + next), pageId: id }] : [],
    };
  });
  const size = async () => (await replica.read<{ n: number }>("SELECT count(*) AS n FROM personal_comment_pages WHERE sequence IS NOT NULL"))[0]!.n;
  await engine.sync();
  expect(f.personal.page).toHaveBeenCalledTimes(20);
  expect(await size()).toBe(0);
  await engine.sync();
  expect(f.personal.page.mock.calls[20]?.[0].cursor).toBe("20");
  expect((await engine.readDiscussion("saved-00000")).threads[0]?.comments).toHaveLength(22);
  for (let i = 0; i < 4; i++) await engine.sync();
  expect(await size()).toBe(65);
  expect(f.personal.heads).toHaveBeenCalledTimes(2);
  expect(f.personal.page).toHaveBeenCalledTimes(86);
  f.advance(899_999);
  await engine.sync();
  expect(f.personal.heads).toHaveBeenCalledTimes(2);
  f.advance(1);
  await engine.sync();
  expect(f.personal.heads).toHaveBeenCalledTimes(4);
  expect(f.personal.page).toHaveBeenCalledTimes(86);
});

it("honors backfill Retry-After while catalog and comment commands continue", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 1);
  engine.personal!.watchPage(pageId);
  f.personal.page.mockImplementation(async ({ incarnation, id }) => {
    if (id !== pageId) throw apiError(429, { error: "too_many_requests" }, 80_000);
    return { id, incarnation, cursor: null, sequence, threads: [thread("one")] };
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const changes = vi.spyOn(f.transport, "changes");
  const replyId = await engine.enqueue(
    { type: "comment.reply", payload: { id: "thread", body: "Continues" }, base: {}, dependsOn: [] },
    { personal: { pageId, authorName: "Ada" } },
  );
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  f.personal.commands.mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id: replyId, outcome: "applied", target: { id: "thread", revision, fields: { commentId: { revision, value: "received" } } } }],
  });
  f.advance(79_999);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(changes).toHaveBeenCalled();
  expect(f.personal.commands).toHaveBeenCalledTimes(1);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(f.personal.page.mock.calls.filter(([{ id }]) => id !== pageId)).toHaveLength(1);
  f.advance(1);
  await engine.sync();
  expect(f.personal.page.mock.calls.filter(([{ id }]) => id !== pageId)).toHaveLength(2);
});

it("refreshes comment pages and clears committed reply receipts despite a stream error", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  const id = await engine.enqueue(
    { type: "comment.reply", payload: { id: "thread", body: "My reply" }, base: {}, dependsOn: [] },
    { personal: { pageId, authorName: "Ada" } },
  );
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  f.personal.commands.mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id, outcome: "applied", target: { id: "thread", revision, fields: { commentId: { revision, value: "remote" } } } }],
  });
  f.personal.changes.mockRejectedValueOnce(new ConnectionError("timeout"));
  let beforeHead: unknown;
  f.personal.heads.mockImplementationOnce(async ({ incarnation }) => {
    beforeHead = await replica.read("SELECT id, state FROM sync_outbox");
    return { incarnation, changed: [], unavailable: [] };
  });
  // A matching head must retire the applied receipt as well as a changed head.
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(beforeHead).toEqual([{ id, state: "applied" }]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(f.personal.heads).toHaveBeenCalledTimes(2);
});

it.each(["matching head", "unavailable head", "gone page", "replacement"])("keeps replies and receipts on freeze during %s publication", async (result) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  const stop = engine.personal!.watchPage(pageId);
  await engine.sync();
  stop();
  const id = await engine.enqueue(replyDraft, effect, observation);
  f.personal.commands.mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id, outcome: "applied", target: { id: "thread", revision, fields: { commentId: { revision, value: "received" } } } }],
  });
  const journal = () => replica.read("SELECT id, state, command, receipt, receipt_visible FROM sync_outbox ORDER BY state");
  let before: Awaited<ReturnType<typeof journal>> = [];
  f.personal.heads.mockImplementationOnce(async ({ incarnation }) => {
    await engine.enqueue(replyDraft, effect, observation);
    before = await journal();
    f.afterWrite("DELETE FROM sync_outbox WHERE state = 'applied'", () => engine.freeze());
    const changed = result === "gone page" || result === "replacement" ? [{ id: pageId, sequence }] : [];
    return { incarnation, changed, unavailable: result === "unavailable head" ? [pageId] : [] };
  });
  if (result === "gone page") f.personal.page.mockRejectedValueOnce(apiError(404, { error: "not_found" }));
  else f.personal.page.mockResolvedValueOnce({ id: pageId, incarnation: generation, sequence, cursor: null, threads: [] });
  await engine.sync();
  expect(engine.personalDataAvailable()).toBe(false);
  expect(before).toMatchObject([{ id, state: "applied" }, { state: "queued" }]);
  expect(await journal()).toEqual(before);
  expect(await replica.read("SELECT sequence, unavailable FROM personal_comment_pages")).toEqual([{ sequence, unavailable: 0 }]);
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([{ id: "thread" }]);
});

it("hides personal rows and limits behind a persisted recovery lock as well as an engine freeze", async () => {
  const f = await fixture();
  const { engine, replica, read } = await f.open();
  engine.personal!.watchPage(pageId);
  const limited = [{ category: "comments", reason: "projection_limit" }] as MobilePersonalPage["limited"];
  f.personal.snapshot.mockResolvedValueOnce({ ...page("first", [up(event("private", 1))]), limited });
  await engine.sync();
  expect(await read()).toHaveLength(1);
  expect(await engine.personal!.readLimits()).toEqual(limited);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
  expect((await readDiscussion(replica, pageId, () => false)).threads).toEqual([]);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'session_revoked', 'choice')");
  });
  expect(await read()).toEqual([]);
  expect(await engine.personal!.readLimits()).toEqual([]);
  expect((await engine.readDiscussion(pageId)).threads).toEqual([]);
  expect(await replica.read("SELECT id FROM personal_frames")).toEqual([{ id: "private" }]);
});

it("evicts physical threads and page frames and invalidates their committed fingerprint baseline", async () => {
  const f = await fixture();
  const { engine, state, replica } = await f.open();
  engine.personal!.watchPage(pageId);
  f.personal.snapshot.mockResolvedValueOnce(page("with-two", [up(event("secret", 1)), up(event("public", 2, "other"))]));
  await engine.sync();
  await replica.write((tx) => removePersonalPage(tx, pageId));
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([]);
  expect(await replica.read("SELECT id FROM personal_frames")).toEqual([{ id: "public" }]);
  expect(await state()).toBeUndefined();
  expect((await engine.readDiscussion(pageId)).status).toBe("unavailable");
});

it("rejects a stale write against a reset catalog even when the session and generation match", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const context = { session, generation };
  await expect(replica.readSnapshot((tx) => assertPersonalContext(tx, context, () => false))).rejects.toMatchObject({ code: "cancelled" });
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await expect(replica.readSnapshot((tx) => assertPersonalContext(tx, context, () => true))).rejects.toMatchObject({ code: "cancelled" });
});

const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const writablePage: PageFrame = {
  type: "page",
  id: pageId,
  workspaceId: "space",
  title: "Field notes",
  icon: null,
  parentId: null,
  pageType: null,
  role: "full",
  kind: "page",
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
};
const observation = { session, generation };
const replyDraft = { type: "comment.reply", payload: { id: "thread", body: "My reply" }, base: {}, dependsOn: [] } satisfies CommandDraft;
const renameDraft = { type: "page.rename", payload: { id: pageId, title: "Renamed" }, base: { title: revision }, dependsOn: [] } satisfies CommandDraft;
const effect = { personal: { pageId, authorName: "Ada" } };
const threadTarget = { id: "thread", revision, fields: { resolved: { revision, value: false } } };
const threadObservation = { ...observation, target: threadTarget };

async function includePage(replica: Replica, frame = writablePage) {
  const snapshot = (await replica.readSnapshot(readCatalogState))!;
  const entries = [...(await replica.readSnapshot(readFrames)), frame];
  await replaceCatalog(replica, snapshot.session, { ...snapshot.watermark, frameCount: entries.length }, entries, Date.now());
}

it("dispatches a queued rename, reply and resolve by route and acknowledges all three against their own request", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  const commands = vi.mocked(f.transport.commands);
  const oldChanges = f.transport.changes;
  f.transport.changes = async (...args) => {
    const delta = await oldChanges(...args);
    return { ...delta, watermark: { ...delta.watermark!, frameCount: 2 } };
  };
  await includePage(replica);
  const rename = await engine.enqueue(renameDraft, {}, observation);
  const reply = await engine.enqueue(replyDraft, effect, observation);
  const resolve = await engine.enqueue(
    {
      type: "comment.resolve",
      payload: { id: "thread", resolved: true },
      base: { resolved: { commandId: reply } },
      dependsOn: [reply],
    },
    { ...effect, fields: { resolved: true } },
    threadObservation,
  );
  const replyTarget = { ...threadTarget, fields: { ...threadTarget.fields, commentId: { revision, value: "received" } } };
  const resolvedTarget = { ...threadTarget, fields: { resolved: { revision, value: true } } };
  commands.mockResolvedValueOnce({ incarnation: generation, outcomes: [{ id: rename, outcome: "applied", target: { id: pageId, revision, fields: {} } }] });
  f.personal.commands.mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [
      { id: reply, outcome: "applied", target: replyTarget },
      { id: resolve, outcome: "applied", target: resolvedTarget },
    ],
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(commands.mock.calls).toEqual([[{ incarnation: generation, commands: [{ ...renameDraft, id: rename }] }, session]]);
  expect(f.personal.commands.mock.calls).toEqual([
    [
      {
        incarnation: generation,
        commands: [
          { ...replyDraft, id: reply },
          { type: "comment.resolve", id: resolve, payload: { id: "thread", resolved: true }, base: { resolved: { commandId: reply } }, dependsOn: [reply] },
        ],
      },
      session,
    ],
  ]);
  expect(await replica.read("SELECT id, target_id FROM sync_command_proofs ORDER BY target_id, id")).toEqual([
    { id: rename, target_id: pageId },
    { id: reply, target_id: "received" },
    { id: resolve, target_id: "thread" },
  ]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("holds an unsupported queued reply and still sends Timer and rename commands by their own routes", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const oldChanges = f.transport.changes;
  f.transport.changes = async (...args) => {
    const delta = await oldChanges(...args);
    return { ...delta, watermark: { ...delta.watermark!, frameCount: 2 } };
  };
  await includePage(replica);
  const reply = await engine.enqueue(replyDraft, effect, observation);
  const timer = await engine.enqueue(
    {
      type: "timer.start",
      payload: { id: "00000000-0000-7000-8000-000000000001", input: {} },
      base: {},
      dependsOn: [],
    },
    {},
    observation,
  );
  const sendTimer = vi.fn<NonNullable<SyncTransport["timerCommand"]>>().mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id: timer, outcome: "applied", target: { id: timer, revision, fields: {} } }],
  });
  f.transport.timerCommand = sendTimer;
  const rename = await engine.enqueue(renameDraft, {}, observation);
  f.personal.support = () => ({ stream: true, pages: true, comments: false });
  vi.mocked(f.transport.commands).mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id: rename, outcome: "applied", target: { id: pageId, revision, fields: {} } }],
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.commands).not.toHaveBeenCalled();
  expect(sendTimer).toHaveBeenCalledExactlyOnceWith(
    {
      incarnation: generation,
      command: { type: "timer.start", id: timer, payload: { id: timer, input: {} }, base: {}, dependsOn: [] },
    },
    session,
  );
  expect(f.transport.commands).toHaveBeenCalledWith({ incarnation: generation, commands: [{ ...renameDraft, id: rename }] }, session);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: reply }, personal: effect.personal, reason: "comments_unavailable" }]);
});

it("requires a page scope before journaling a comment", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  await expect(engine.enqueue(replyDraft, {}, observation)).rejects.toThrow("local scope");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("leaves an existing catalog intact when a non-send request reports commands_reset", async () => {
  const f = await fixture();
  const { engine, replica, read } = await f.open();
  await engine.sync();
  f.transport.changes = vi.fn().mockRejectedValueOnce(apiError(409, { error: "commands_reset", reason: "incarnation_changed" }));
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect((await replica.readSnapshot(readCatalogState))?.reset).toBeNull();
  expect(await read()).toHaveLength(1);
});

it("validates the signed command response for its thread and the returned reply identity", async () => {
  const target = { ...threadTarget, fields: { ...threadTarget.fields, commentId: { revision, value: "new-comment" } } };
  const command = { ...replyDraft, id: "018ef472-27f0-7000-8000-000000000001" };
  const request = vi.fn();
  const wire = personalTransport(request, () => ({ stream: true, pages: true, comments: true }));
  for (const invalid of [{ ...target, id: "other-thread" }, threadTarget]) {
    request.mockResolvedValueOnce({ incarnation: generation, outcomes: [{ id: command.id, outcome: "applied", target: invalid }] });
    await expect(wire.commands({ incarnation: generation, commands: [command] }, session)).rejects.toMatchObject({ code: "malformed" });
  }
});

it("rejects a head from the wrong incarnation and a reply that omits an uncached page", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  await engine.sync();
  for (const result of [
    { incarnation: nextGeneration, changed: [{ id: pageId, sequence }], unavailable: [] },
    { incarnation: generation, changed: [], unavailable: [] },
  ]) {
    f.personal.heads.mockResolvedValueOnce(result);
    await expect(engine.refreshDiscussion(pageId)).rejects.toMatchObject({ code: "malformed" });
  }
  expect(f.personal.page).not.toHaveBeenCalled();
});

it.each(["wrong page", "wrong sequence", "wrong target", "empty continuation", "repeated continuation"])(
  "rejects a comment page with %s and leaves the previous complete page readable",
  async (fault) => {
    const f = await fixture();
    const { engine } = await f.open();
    engine.personal!.watchPage(pageId);
    await engine.sync();
    const fragment = { id: pageId, incarnation: generation, sequence, cursor: "next", threads: [thread("partial")] };
    f.personal.heads.mockResolvedValueOnce({ incarnation: generation, unavailable: [], changed: [{ id: pageId, sequence }] });
    f.personal.page.mockResolvedValueOnce(fragment);
    f.personal.page.mockResolvedValueOnce({
      ...fragment,
      cursor: fault === "repeated continuation" ? "next" : fault === "empty continuation" ? "extra" : null,
      id: fault === "wrong page" ? "other" : fragment.id,
      sequence: fault === "wrong sequence" ? "changed" : sequence,
      threads:
        fault === "empty continuation" ? [] : fault === "wrong target" ? [{ ...thread("bad"), target: { ...threadTarget, id: "other" } }] : fragment.threads,
    });
    await expect(engine.refreshDiscussion(pageId)).rejects.toMatchObject({ code: "malformed" });
    expect((await engine.readDiscussion(pageId)).threads[0]!.comments.map(({ id }) => id)).toEqual(["one"]);
  },
);

it("rejects unexpected stream incarnation, empty continuation, and a retained frame upsert", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  for (const response of [page("partial", [], true), page("duplicate", [up(event("old", 2))])]) {
    f.personal.changes.mockResolvedValueOnce(response);
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
    expect((await state())?.cursor).toEqual(cursor("initial"));
    f.advance();
  }
  f.personal.changes.mockResolvedValueOnce(page("wrong-generation", [], false, nextGeneration));
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "api_error" });
  expect(await read()).toEqual([]);
  expect(await state()).toBeUndefined();
});

it("rejects a personal batch exceeding the frame budget before installing any rows", async () => {
  const f = await fixture();
  const { engine, state } = await f.open();
  f.personal.snapshot.mockResolvedValueOnce(
    page(
      "too-large",
      Array.from({ length: MOBILE_PERSONAL_FRAME_MAX + 1 }, (_, index) => up(event("id-" + index, 1))),
    ),
  );
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
  expect(await state()).toBeUndefined();
  expect(f.personal.snapshot).toHaveBeenCalledTimes(1);
});

it("does not reuse a comment sequence from another session or generation", () => {
  const head = { page_id: pageId, unavailable: 0, sequence, session, generation };
  expect(hasCommentHead(head, observation)).toBe(true);
  expect(hasCommentHead(head, { session: "elsewhere", generation })).toBe(false);
  expect(hasCommentHead(head, { session, generation: nextGeneration })).toBe(false);
  expect(hasCommentHead({ ...head, sequence: null }, observation)).toBe(false);
});

it("purges old personal rows on catalog snapshot and delta session changes before pulling the next personal stream", async () => {
  const f = await fixture();
  const { engine, replica, read } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  const frames = await replica.readSnapshot(readFrames);
  const catalog = (await replica.readSnapshot(readCatalogState))!;
  await applyChanges(
    replica,
    "another-session",
    frames,
    {
      changes: [],
      watermark: catalog.watermark,
      cursor: { stream: "catalog", generation, position: "done" },
    },
    f.now(),
  );
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([]);
  expect(await read()).toEqual([]);
  f.session("another-session");
  await engine.sync();
  expect(await read()).toHaveLength(1);
  await replaceCatalog(replica, "third-session", catalog.watermark, frames, f.now());
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([]);
  expect(await read()).toEqual([]);
});

it("erases the old receipt and its base and review values when a page becomes unavailable", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const id = await engine.enqueue(replyDraft, effect, observation);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET receipt = '{}', receipt_visible = 1, base_values = ?, review_values = ? WHERE id = ?", [
      '{"body":"old"}',
      '{"body":"secret"}',
      id,
    ]);
    yield* pageUnavailable(tx, pageId);
  });
  expect(await replica.read("SELECT receipt, receipt_visible, base_values, review_values FROM sync_outbox WHERE id = ?", [id])).toEqual([
    { receipt: null, receipt_visible: 0, base_values: "{}", review_values: "{}" },
  ]);
});

it.each(["viewer", "unavailable"] as const)("holds pending comments when local cache already says %s", async (why) => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const id = await engine.enqueue(replyDraft, effect, observation);
  if (why === "viewer") {
    const mutate = f.transport.changes;
    f.transport.changes = async (...args) => {
      const delta = await mutate(...args);
      return { ...delta, watermark: { ...delta.watermark!, frameCount: 2 } };
    };
    await includePage(replica, { ...writablePage, role: "viewer" });
  } else {
    await replica.write((tx) => pageUnavailable(tx, pageId));
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.commands).not.toHaveBeenCalled();
  if (why === "viewer") {
    expect(await engine.readNotSent()).toEqual([]);
    expect(await engine.discardNotSent(id)).toBe(false);
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
  } else expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "access_changed" }]);
});

it("rejects resolution retry on stale catalog session, obsolete catalog, and changed resolution", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const id = await engine.enqueue(
    { type: "comment.resolve", payload: { id: "thread", resolved: true }, base: { resolved: revision }, dependsOn: [] },
    { ...effect, fields: { resolved: true } },
    threadObservation,
  );
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted' WHERE id = ?", [id]);
  });
  f.session("another-session");
  await expect(engine.resubmitNotSent(id)).rejects.toThrow("Refresh the account");
  expect(f.personal.page).not.toHaveBeenCalled();
  f.session(session);
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    sequence,
    cursor: null,
    threads: [{ ...thread("one"), target: { ...threadTarget, fields: { resolved: { revision, value: true } } } }],
  });
  await expect(engine.resubmitNotSent(id, { overwrite: true, expectedResolved: false })).rejects.toThrow("thread changed again");
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await expect(engine.resubmitNotSent(id)).rejects.toThrow("Refresh the account");
  expect(f.personal.page).toHaveBeenCalledTimes(1);
});

it("does not commit late stream writes after recovery starts on an unfrozen engine", async () => {
  const f = await fixture();
  const { engine, replica, state } = await f.open();
  await engine.sync();
  f.personal.changes.mockImplementationOnce(async () => {
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_revoked', 'purge')");
    });
    return page("late", [up(event("late", 2))]);
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "cancelled" });
  expect(await state()).toMatchObject({ cursor: cursor("initial") });
  expect(await replica.read("SELECT id FROM personal_frames")).toEqual([{ id: "old" }]);
});

it("vacates an unretained page when a sweep has no more candidates", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  const unwatch = engine.personal!.watchPage(pageId);
  await engine.sync();
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([{ id: "thread" }]);
  unwatch();
  f.advance(900_000);
  await engine.sync();
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([]);
});

it("publishes discussion changes only for the discussion, outbox, catalog or recovery", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  const notice = vi.fn();
  const stop = engine.subscribeDiscussion(notice);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET theme = 'dark'");
  });
  expect(notice).not.toHaveBeenCalled();
  await engine.enqueue(replyDraft, effect, observation);
  expect(notice).toHaveBeenCalledTimes(1);
  engine.freeze();
  expect(notice).toHaveBeenCalledTimes(2);
  stop();
});

it("updates a limited report at the same cursor", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  await engine.sync();
  const limited = [{ category: "comments", reason: "projection_limit" }] as MobilePersonalPage["limited"];
  f.personal.changes.mockResolvedValueOnce({ ...page("initial"), limited });
  await engine.sync();
  expect(await engine.personal!.readLimits()).toEqual(limited);
});

it.each([200, 1100])("migrates a replica through migration %s with queued commands intact", async (migrationId) => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-personal-upgrade-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const version = replicaMigrations.findIndex((migration) => migration.id === migrationId) + 1;
  expect(version).toBeGreaterThan(0);
  const old = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, version)).open(testIdentity);
  expect(await old.read("SELECT max(version) AS version FROM replica_migrations")).toEqual([{ version }]);
  await old.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state, base_values) VALUES (?, ?, ?, ?, ?, 'queued', '{}')",
      ["rename", JSON.stringify({ ...renameDraft, id: "rename" }), JSON.stringify({ fields: { title: "Renamed" } }), generation, session],
    );
  });
  await old.close();
  const current = await new ReplicaManager(nodeSql, files).open(testIdentity);
  cleanup.push(() => current.close());
  expect(await current.read("SELECT max(version) AS version FROM replica_migrations")).toEqual([{ version: replicaMigrations.length }]);
  expect(await current.read("SELECT id, state, command FROM sync_outbox")).toEqual([
    { id: "rename", state: "queued", command: JSON.stringify({ ...renameDraft, id: "rename" }) },
  ]);
});

it("generates the complete ordered fingerprint baseline for 12,000 review frames", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  const frames = Array.from({ length: 12_000 }, (_, i) => event("event-" + String(i).padStart(6, "0"), i % 251));
  for (let i = 0; i < frames.length; i += 200) {
    f.personal.snapshot.mockResolvedValueOnce(page("p-" + i, frames.slice(i, i + 200).map(up), i + 200 < frames.length));
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const expected = new Uint8Array(frames.length * 32);
  for (let i = 0; i < frames.length; i++) expected.fill(i % 251, i * 32, (i + 1) * 32);
  expect(f.personal.changes).toHaveBeenLastCalledWith({ cursor: cursor("p-11800"), baseline: base64url(expected) }, session);
}, 60_000);

it("hides discussions awaiting catalog verification after a backup restore", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
  Object.defineProperty(replica, "restoredFromBackup", { configurable: true, value: true });
  expect(await engine.readDiscussion(pageId)).toMatchObject({ status: "unavailable", threads: [], entries: [] });
});

it("replays an unsent reply after a same-generation session change without rebasing its text or ID", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  await engine.sync();
  const id = await engine.enqueue(replyDraft, effect, observation);
  f.session("another-session");
  f.personal.commands.mockResolvedValueOnce({
    incarnation: generation,
    outcomes: [{ id, outcome: "applied", target: { ...threadTarget, fields: { commentId: { revision, value: "received" } } } }],
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.commands).toHaveBeenCalledWith({ incarnation: generation, commands: [{ ...replyDraft, id }] }, "another-session");
});

it("refuses to queue an optimistic reply when a previously writable thread is now read-only", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  engine.personal!.watchPage(pageId);
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    cursor: null,
    sequence,
    threads: [{ ...thread("one"), target: threadTarget }],
  });
  await engine.sync();
  await includePage(replica, { ...writablePage, role: "viewer" });
  expect(await engine.readDiscussion(pageId)).toMatchObject({ canComment: false, threads: [{ target: threadTarget }] });
  await expect(queueDiscussion(engine, pageId, "thread", "Ada", { type: "comment.reply", body: "Blocked" })).rejects.toThrow("unavailable");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("treats a comment-page generation refusal as a fence for the personal replica", async () => {
  const f = await fixture();
  const { engine, read, state } = await f.open();
  await engine.sync();
  f.personal.heads.mockRejectedValueOnce(apiError(409, { error: "commands_reset", reason: "incarnation_changed" }));
  await expect(engine.refreshDiscussion(pageId)).rejects.toMatchObject({ details: { serverCode: "personal_reset", reason: "generation_changed" } });
  expect(await state()).toBeUndefined();
  expect(await read()).toEqual([]);
});

it("purges revoked page threads and personal frames within the catalog commit itself", async () => {
  const f = await fixture();
  const { engine, replica, read, state } = await f.open();
  engine.personal!.watchPage(pageId);
  await engine.sync();
  await includePage(replica);
  const old = await replica.readSnapshot(readFrames);
  expect(old.map(({ type }) => type)).toEqual(["page", "sidebar"]);
  expect(await read()).toHaveLength(1);
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([{ id: "thread" }]);
  const catalog = (await replica.readSnapshot(readCatalogState))!;
  await applyChanges(
    replica,
    session,
    old,
    {
      changes: [{ type: "remove", mask: "AQ" }],
      watermark: { ...catalog.watermark, frameCount: 1 },
      cursor: { stream: "catalog", generation, position: "revoked" },
    },
    f.now(),
  );
  expect(await read()).toEqual([]);
  expect(await state()).toBeUndefined();
  expect(await replica.read("SELECT id FROM personal_comment_threads")).toEqual([]);
});

it("fills a rendered mention name from a cached personal comment on another page", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  engine.personal!.watchPage(pageId);
  f.personal.snapshot.mockResolvedValueOnce(
    page("with-author", [
      up({
        kind: "comment",
        id: "c1",
        fingerprint: fingerprint(1),
        target: null,
        pageId: "other-page",
        value: { ...comment("c1"), threadId: "other-thread", authorId: "luca", authorName: "Luca Rossi" },
      }),
    ]),
  );
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    cursor: null,
    sequence,
    threads: [thread("Could <@luca> and <@absent> check the notes?")],
  });
  await engine.sync();
  expect((await engine.readDiscussion(pageId)).names).toEqual({ luca: "Luca Rossi" });
});

it("starts a fresh background sweep when its session changes during the 15 minute pause", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 1);
  f.personal.page.mockImplementation(async ({ incarnation, id }) => ({ id, incarnation, sequence, cursor: null, threads: [] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  f.session("second-session");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenLastCalledWith(
    { incarnation: generation, pages: [{ id: "saved-00000" }] },
    "second-session",
    expect.any(Function),
    undefined,
  );
});

it("leaves an unpinned cached body alone until a foreground read", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  f.catalog.push(writablePage);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, body) VALUES (?, 'document', ?, ?)", [
      pageId,
      generation,
      Uint8Array.of(1),
    ]);
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation) VALUES ('queued-only', 'document', ?)", [generation]);
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).not.toHaveBeenCalled();
  expect(f.personal.page).not.toHaveBeenCalled();
  await engine.refreshDiscussion(pageId);
  expect(f.personal.heads).toHaveBeenCalledExactlyOnceWith({ incarnation: generation, pages: [{ id: pageId }] }, session, undefined, undefined);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
});

it("rolls back pruning if a passive panel opens during the delete, without probing the page", async () => {
  const f = await fixture();
  f.catalog.push(writablePage);
  const { engine, replica } = await f.open();
  await engine.sync();
  await replica.write((tx) => replaceCommentPage(tx, pageId, sequence, observation, [thread("cached")]));
  let close: (() => void) | undefined;
  f.afterWrite("DELETE FROM personal_comment_pages", () => {
    close = engine.subscribeDiscussion(() => {}, pageId);
  });
  f.advance(900_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readDiscussion(pageId)).threads).toEqual([thread("cached")]);
  close!();
  await engine.sync();
  expect((await engine.readDiscussion(pageId)).status).toBe("loading");
  expect(f.personal.heads).not.toHaveBeenCalled();
});

it("keeps a passive panel through pruning and rolls back a replacement cancelled during thread insertion", async () => {
  const f = await fixture();
  f.catalog.push(writablePage);
  const { engine, replica } = await f.open();
  await engine.sync();
  const close = engine.subscribeDiscussion(() => {}, pageId);
  const access = (await engine.readDiscussion(pageId, true)).access!;
  const check = (signal: AbortSignal) => discussionCheck(pageId, access, signal, () => true);
  await engine.refreshDiscussion(pageId, check(new AbortController().signal));
  const cached = await engine.readDiscussion(pageId);
  expect(cached.threads).toEqual([thread("one")]);
  f.advance(900_000);
  await engine.sync();
  expect(f.personal.heads).toHaveBeenCalledOnce();
  expect(await engine.readDiscussion(pageId)).toEqual(cached);

  const next = "t".repeat(22);
  const attempt = new AbortController();
  f.personal.heads.mockResolvedValue({ incarnation: generation, changed: [{ id: pageId, sequence: next }], unavailable: [] });
  f.personal.page.mockResolvedValue({ id: pageId, incarnation: generation, sequence: next, cursor: null, threads: [thread("replacement")] });
  f.afterWrite("INSERT INTO personal_comment_threads", () => attempt.abort());
  await expect(engine.refreshDiscussion(pageId, check(attempt.signal))).rejects.toBeInstanceOf(DiscussionCancelled);
  expect(await engine.readDiscussion(pageId)).toEqual(cached);
  await engine.refreshDiscussion(pageId, check(new AbortController().signal));
  expect(f.personal.heads.mock.lastCall![0].pages).toEqual([{ id: pageId, sequence }]);
  expect((await engine.readDiscussion(pageId)).threads).toEqual([thread("replacement")]);

  close();
  f.advance(900_000);
  await engine.sync();
  expect((await engine.readDiscussion(pageId)).status).toBe("loading");
  expect(f.personal.heads).toHaveBeenCalledTimes(3);
  expect(await replica.read("SELECT * FROM download_pins")).toEqual([]);
});

it("asks for at most two batches of comment heads in one background pass", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await pinSpace(f, replica, 5_000);
  f.personal.heads.mockImplementation(async ({ incarnation, pages }) => ({ incarnation, changed: [], unavailable: pages.map(({ id }) => id) }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(2);
  expect(f.personal.page).not.toHaveBeenCalled();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(4);
});

it("does not refresh an open page while one of its replies may still have reached the server", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await engine.sync();
  await engine.enqueue(replyDraft, effect, observation);
  f.personal.commands.mockRejectedValueOnce(new ConnectionError("timeout"));
  await engine.sync();
  expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "sent" }]);
  f.personal.heads.mockClear();
  f.personal.page.mockClear();
  await engine.refreshDiscussion(pageId);
  expect(f.personal.heads).not.toHaveBeenCalled();
  expect(f.personal.page).not.toHaveBeenCalled();
});

const commentTarget = { id: "one", revision, fields: { body: { revision, value: "one" } } };
async function writeFixture() {
  const f = await fixture(true);
  f.personal.page.mockImplementation(async ({ incarnation, id }) => ({
    id,
    incarnation,
    sequence,
    cursor: null,
    threads: [{ ...thread("one"), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget }] }],
  }));
  const db = await f.open();
  db.engine.personal!.watchPage(pageId);
  await db.engine.sync();
  return { ...f, ...db };
}

function discussionWrite(engine: SyncEngine, action: Parameters<typeof queueDiscussion>[4], threadId = "thread") {
  return queueDiscussion(engine, pageId, threadId, "Ada", action, "author");
}

it("confirms an unpinned edit after restart, then stops probing the retained page", async () => {
  const f = await writeFixture();
  await f.engine.personal!.setPageRetained(pageId, true);
  const id = await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", body: "Offline edit" });
  await f.replica.close();
  const { engine, replica } = await f.open();
  f.network.available = false;
  f.personal.heads.mockClear();
  f.personal.page.mockClear();
  const target = { ...commentTarget, fields: { body: { revision, value: "Offline edit" } } };
  f.personal.commands.mockResolvedValueOnce({ incarnation: generation, outcomes: [{ id, outcome: "applied", target }] });
  f.personal.heads.mockImplementationOnce(async () => {
    expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "applied" }]);
    return { incarnation: generation, changed: [{ id: pageId, sequence }], unavailable: [] };
  });
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    sequence,
    cursor: null,
    threads: [{ ...thread(), comments: [{ ...comment("one"), body: "Offline edit", target }] }],
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect((await engine.readDiscussion(pageId)).threads[0]?.comments[0]?.body).toBe("Offline edit");
  f.advance(900_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  expect(f.personal.page).toHaveBeenCalledTimes(1);
});

it("recovers a locally authored thread and its folded edit after closing and reopening the replica", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.create", body: "Original" });
  const first = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find((thread) => thread.id === id)!.comments[0]!;
  await discussionWrite(f.engine, { type: "comment.edit", commentId: first.id, body: "Changed offline" }, id);
  await f.replica.close();
  const { engine } = await f.open();
  const cache = await engine.readDiscussion(pageId);
  expect(cache.entries).toMatchObject([
    { state: "queued", command: { type: "comment.create", payload: { id, commentId: first.id, body: "Changed offline" } } },
  ]);
  expect(projectDiscussion(cache, "author").threads.find(({ id: threadId }) => threadId === id)?.comments).toMatchObject([
    { pending: true, body: "Changed offline" },
  ]);
});

it("folds a queued reply edit and rebinds resolve if that reply is deleted before it was sent", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.reply", body: "Original" });
  await discussionWrite(f.engine, { type: "comment.edit", commentId: id, body: "Edited" });
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([{ id, command: { payload: { body: "Edited" } } }]);
  await discussionWrite(f.engine, { type: "comment.resolve", resolved: true });
  await discussionWrite(f.engine, { type: "comment.delete", commentId: id });
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([
    {
      command: { type: "comment.resolve", base: { resolved: revision }, dependsOn: [] },
    },
  ]);
});

it.each(["sent", "applied", "not_sent", "clock_skew", "queued_with_wire"] as const)("never folds into a %s reply", async (status) => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.reply", body: "Wire text" });
  const state = status === "clock_skew" ? "sent" : status === "queued_with_wire" ? "queued" : status;
  const reason = status === "clock_skew" ? "clock_skew" : status === "not_sent" ? "no_permission" : null;
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = ?, reason = ?, wire_command = command WHERE id = ?", [state, reason, id]);
  });
  const queue = () => discussionWrite(f.engine, { type: "comment.edit", commentId: id, body: "Do not fold" });
  if (status === "clock_skew" || status === "not_sent") await expect(queue()).rejects.toThrow("unavailable");
  else await queue();
  const entries = (await f.engine.readDiscussion(pageId)).entries;
  expect(entries[0]).toMatchObject({ command: { payload: { body: "Wire text" } }, wire_command: { payload: { body: "Wire text" } } });
  if (status === "clock_skew" || status === "not_sent") expect(entries).toHaveLength(1);
  else expect(entries[1]).toMatchObject({ command: { type: "comment.edit", dependsOn: [id] } });
});

it.each(["viewer", "page gone", "not cached", "generation", "capability"] as const)("holds a queued create when the %s fence changes", async (condition) => {
  const f = await writeFixture();
  const threadId = await discussionWrite(f.engine, { type: "comment.create", body: "Recover this draft" });
  let expected: string;
  switch (condition) {
    case "viewer": {
      const changes = f.transport.changes;
      f.transport.changes = async (...args) => {
        const response = await changes(...args);
        return { ...response, watermark: { ...response.watermark!, frameCount: 2 } };
      };
      await includePage(f.replica, { ...writablePage, role: "viewer" });
      expected = "access_changed";
      break;
    }
    case "page gone":
      await f.replica.write((tx) => pageUnavailable(tx, pageId));
      expected = "comment_page_gone";
      break;
    case "not cached":
      await f.replica.write(function* (tx) {
        yield* tx.run({ table: "personal_comment_pages" }, "DELETE FROM personal_comment_pages WHERE page_id = ?", [pageId]);
      });
      expected = "comment_not_cached";
      break;
    case "generation":
      f.generation(nextGeneration);
      f.personal.snapshot.mockResolvedValueOnce(page("reset", [], false, nextGeneration));
      await f.replica.write((tx) => markReset(tx, "generation_changed"));
      expected = "comment_generation_changed";
      break;
    case "capability":
      f.support.commentWrites = false;
      expected = "comments_unavailable";
      break;
  }
  expect(await f.engine.sync()).toMatchObject({ phase: "idle" });
  expect(f.personal.commands).not.toHaveBeenCalled();
  if (condition === "viewer" || condition === "page gone") {
    expect(await f.engine.readNotSent()).toEqual([]);
    expect(await f.replica.read("SELECT command->>'$.payload.body' AS body FROM sync_outbox")).toEqual([{ body: "Recover this draft" }]);
  } else expect(await f.engine.readNotSent()).toMatchObject([{ reason: expected, command: { payload: { id: threadId, body: "Recover this draft" } } }]);
});

it("rejects compose on an uncached page and rejects malformed, foreign, or missing comment targets", async () => {
  const f = await writeFixture();
  await expect(queueDiscussion(f.engine, "uncached", "", "Ada", { type: "comment.create", body: "Text" }, "author")).rejects.toThrow("unavailable");
  await expect(discussionWrite(f.engine, { type: "comment.create", body: "  " })).rejects.toThrow();
  await expect(queueDiscussion(f.engine, pageId, "thread", "Visitor", { type: "comment.delete", commentId: "one" }, "stranger")).rejects.toThrow("unavailable");
  await expect(discussionWrite(f.engine, { type: "comment.edit", commentId: "missing", body: "Text" })).rejects.toThrow("unavailable");
  expect((await f.engine.readDiscussion(pageId)).entries).toEqual([]);
  f.personal.page.mockResolvedValueOnce({
    id: pageId,
    incarnation: generation,
    sequence,
    cursor: null,
    threads: [{ ...thread("one"), comments: [{ ...comment("one"), target: { ...commentTarget, id: "wrong" } }] }],
  });
  await expect(f.engine.personal!.currentTarget("one", pageId, observation)).rejects.toMatchObject({ code: "malformed" });
});

it.each(["edit", "delete"] as const)("drops stale dispatch decisions when a concurrent fold wins: %s", async (action) => {
  const f = await writeFixture();
  const threadId = await discussionWrite(f.engine, { type: "comment.create", body: "Stale plan" });
  const commentId = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find(({ id }) => id === threadId)!.comments[0]!.id;
  const readSnapshot = f.replica.readSnapshot.bind(f.replica);
  vi.spyOn(f.replica, "readSnapshot").mockImplementationOnce(async (read, options) => {
    const value = await readSnapshot(read, options);
    await discussionWrite(
      f.engine,
      action === "edit" ? { type: "comment.edit", commentId, body: "Fold wins" } : { type: "comment.delete", commentId },
      threadId,
    );
    return value;
  });
  const services = { randomBytes, now: f.now };
  const batch = await planBatch(
    f.replica,
    observation,
    async () => false,
    new Set(),
    services,
    async () => undefined,
    50,
    f.personal.support(),
  );
  expect(batch.map(({ command }) => command.payload)).toEqual(action === "edit" ? [expect.objectContaining({ body: "Fold wins" })] : []);
});

it("requires a create receipt to confirm both client-chosen identities", async () => {
  const request = vi.fn();
  const wire = personalTransport(request, () => ({ stream: true, pages: true, comments: true }));
  const command = {
    type: "comment.create" as const,
    id: "018ef472-27f0-7000-8000-000000000001",
    payload: { id: "018ef472-27f0-7000-8000-000000000002", commentId: "018ef472-27f0-7000-8000-000000000003", pageId, body: "New" },
    base: {},
    dependsOn: [],
  };
  request.mockResolvedValue({
    incarnation: generation,
    outcomes: [
      {
        id: command.id,
        outcome: "applied",
        target: {
          id: command.payload.id,
          revision,
          fields: {
            commentId: { revision, value: "different-id" },
          },
        },
      },
    ],
  });
  await expect(wire.commands({ incarnation: generation, commands: [command] }, session)).rejects.toMatchObject({ code: "malformed" });
});

const writePlanner = (
  f: Awaited<ReturnType<typeof writeFixture>>,
  observe: (entry: Entry) => Promise<typeof commentTarget | undefined> = async () => undefined,
) =>
  planBatch(
    f.replica,
    observation,
    async () => false,
    new Set(),
    { randomBytes, now: f.now },
    observe,
    50,
    f.personal.support(),
  );

it("retains a provisional edit's observed body for comparison and chains after a restored dispatch", async () => {
  const f = await writeFixture();
  const replyId = await discussionWrite(f.engine, { type: "comment.reply", body: "Original reply" });
  const replyDispatch = await writePlanner(f);
  const edit = await discussionWrite(f.engine, { type: "comment.edit", commentId: replyId, body: "First edit" });
  await restoreRejectedDispatch(f.replica, replyDispatch);
  const next = await discussionWrite(f.engine, { type: "comment.edit", commentId: replyId, body: "Second edit" });
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([
    { id: replyId, state: "queued", wire_command: null, command: { payload: { body: "Original reply" } } },
    { id: edit, base_values: { body: "Original reply" }, command: { payload: { body: "First edit" }, dependsOn: [replyId] } },
    { id: next, command: { payload: { body: "Second edit" }, base: { body: { commandId: edit } }, dependsOn: [edit] } },
  ]);
});

it("folds away only the deleted offline thread and its own queued changes", async () => {
  const f = await writeFixture();
  const discarded = await discussionWrite(f.engine, { type: "comment.create", body: "Discard this thread" });
  const retained = await discussionWrite(f.engine, { type: "comment.create", body: "Keep this thread" });
  const reply = await discussionWrite(f.engine, { type: "comment.reply", body: "Keep this reply" }, retained);
  await discussionWrite(f.engine, { type: "comment.resolve", resolved: true }, discarded);
  const first = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find(({ id }) => id === discarded)!.comments[0]!;
  await discussionWrite(f.engine, { type: "comment.delete", commentId: first.id }, discarded);
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([
    { command: { type: "comment.create", payload: { id: retained } } },
    { id: reply, command: { type: "comment.reply", payload: { id: retained } } },
  ]);
});

it("preserves an existing opening delete envelope when the last queued reply folds away", async () => {
  const f = await writeFixture();
  const threadId = await discussionWrite(f.engine, { type: "comment.create", body: "Original" });
  const first = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find(({ id }) => id === threadId)!.comments[0]!;
  const replyId = await discussionWrite(f.engine, { type: "comment.reply", body: "Queued reply" }, threadId);
  const deleteId = await discussionWrite(f.engine, { type: "comment.delete", commentId: first.id }, threadId);
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET wire_command = command WHERE id = ?", [deleteId]);
  });
  await discussionWrite(f.engine, { type: "comment.delete", commentId: replyId }, threadId);
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([
    { command: { type: "comment.create", payload: { id: threadId } } },
    { id: deleteId, wire_command: { type: "comment.delete", payload: { id: first.id } } },
  ]);
});

it("refuses a resolution without a revision or a prior command and does not fabricate a base after folding", async () => {
  const f = await writeFixture();
  await f.replica.write((tx) => replaceCommentPage(tx, pageId, sequence, observation, [{ ...thread("one"), target: { ...threadTarget, fields: {} } }]));
  const resolve = () => discussionWrite(f.engine, { type: "comment.resolve", resolved: true });
  await expect(resolve()).rejects.toThrow("unavailable");
  const reply = await discussionWrite(f.engine, { type: "comment.reply", body: "Only source of a base" });
  const resolution = await resolve();
  await discussionWrite(f.engine, { type: "comment.delete", commentId: reply });
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([
    { id: resolution, command: { base: { resolved: { commandId: reply } }, dependsOn: [reply] } },
  ]);
  expect(await writePlanner(f)).toEqual([]);
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "dependency_failed", command: { id: resolution } }]);
});

it.each(["frozen", "restored"] as const)("refuses to fold a comment draft while its replica is %s", async (condition) => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.create", body: "Original" });
  const first = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find((thread) => thread.id === id)!.comments[0]!;
  if (condition === "frozen") f.engine.freeze();
  else vi.spyOn(f.replica, "restoredFromBackup", "get").mockReturnValue(true);
  await expect(discussionWrite(f.engine, { type: "comment.edit", commentId: first.id, body: "Cannot fold" }, id)).rejects.toThrow("account recovery");
  expect(await f.replica.read("SELECT json_extract(command, '$.payload.body') AS body FROM sync_outbox")).toEqual([{ body: "Original" }]);
});

it("refreshes the saved comment page before retrying a cache-miss refusal", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.create", body: "Retry after caching" });
  const [created] = (await f.engine.readDiscussion(pageId)).entries;
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "personal_comment_pages" }, "DELETE FROM personal_comment_pages WHERE page_id = ?", [pageId]);
  });
  expect(await writePlanner(f)).toEqual([]);
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "comment_not_cached" }]);
  const retry = await f.engine.resubmitNotSent(created!.id);
  expect(retry).toBeTruthy();
  expect(await writePlanner(f)).toMatchObject([{ command: { type: "comment.create", payload: { id, body: "Retry after caching" } } }]);
});

it.each(["matching body", "different body", "old session", "old generation"] as const)("checks a retried create with %s", async (condition) => {
  const f = await writeFixture();
  const body = "Original draft";
  const id = await discussionWrite(f.engine, { type: "comment.create", body });
  const cache = await f.engine.readDiscussion(pageId);
  const [created] = cache.entries;
  const first = projectDiscussion(cache, "author").threads.find((thread) => thread.id === id)!.comments[0]!;
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      "UPDATE sync_outbox SET state = 'not_sent', reason = 'delivery_unconfirmed_after_reset', wire_command = command, session = ?, generation = ? WHERE id = ?",
      [condition === "old session" ? "first-session" : session, condition === "old generation" ? nextGeneration : generation, created!.id],
    );
  });
  if (condition === "matching body" || condition === "different body") {
    f.personal.page.mockResolvedValueOnce({
      id: pageId,
      incarnation: generation,
      sequence,
      cursor: null,
      threads: [{ ...thread(), id, comments: [{ ...comment(first.id), body: condition === "matching body" ? body : "A different server body" }] }],
    });
  }
  if (condition === "matching body") {
    await expect(f.engine.resubmitNotSent(created!.id)).resolves.toBeNull();
    expect(await f.engine.readNotSent()).toEqual([]);
  } else {
    await expect(f.engine.resubmitNotSent(created!.id)).rejects.toThrow("original delivery");
    expect(await f.engine.readNotSent()).toMatchObject([{ command: { payload: { id, body } } }]);
  }
});

it("rebinds undispatched creates and deletes after sign-in and parks queued edits", async () => {
  const f = await writeFixture();
  const another = { ...comment("two"), target: { ...commentTarget, id: "two", fields: { body: { revision, value: "two" } } } };
  await f.replica.write((tx) =>
    replaceCommentPage(tx, pageId, sequence, observation, [
      { ...thread(), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget }, another] },
    ]),
  );
  const created = await discussionWrite(f.engine, { type: "comment.create", body: "New thread" });
  const deleted = await discussionWrite(f.engine, { type: "comment.delete", commentId: "one" });
  const edited = await discussionWrite(f.engine, { type: "comment.edit", commentId: "two", body: "Original base" });
  f.session("second-session");
  f.personal.commands.mockRejectedValueOnce(new ConnectionError("timeout"));
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(f.personal.commands).toHaveBeenCalledWith(
    {
      incarnation: generation,
      commands: [
        expect.objectContaining({ type: "comment.create", payload: expect.objectContaining({ id: created }), base: {} }),
        expect.objectContaining({ type: "comment.delete", id: deleted, base: {} }),
      ],
    },
    "second-session",
  );
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "comment_session_changed", command: { id: edited } }]);
});

it.each(["sent", "queued with wire"] as const)("keeps an uncertain create from crossing a sign-in session when %s", async (condition) => {
  const f = await writeFixture();
  const created = await discussionWrite(f.engine, { type: "comment.create", body: "May already have arrived" });
  f.personal.commands.mockRejectedValueOnce(new ConnectionError("timeout"));
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  if (condition === "queued with wire") {
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'queued'");
    });
  }
  f.advance();
  f.session("second-session");
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.commands).toHaveBeenCalledTimes(1);
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "delivery_unconfirmed_after_reset", command: { payload: { id: created } } }]);
});

it("requires a retained page marker to rebind an undispatched create after sign-in", async () => {
  const f = await writeFixture();
  await discussionWrite(f.engine, { type: "comment.create", body: "Original cached draft" });
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "personal_comment_pages" }, "DELETE FROM personal_comment_pages WHERE page_id = ?", [pageId]);
  });
  f.session("second-session");
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.commands).not.toHaveBeenCalled();
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "comment_not_cached" }]);
});

it("deletes a newly confirmed comment without retaining a create dependency", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.create", body: "Confirmed" });
  const [created] = await writePlanner(f);
  const { id: commentId } = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads.find((thread) => thread.id === id)!.comments[0]!;
  await acknowledge(
    f.replica,
    [created!],
    observation,
    { incarnation: generation, outcomes: [{ id: created!.command.id, outcome: "applied", target: { ...threadTarget, id } }] },
    new Set(),
    f.now(),
  );
  await discussionWrite(f.engine, { type: "comment.delete", commentId }, id);
  expect((await f.engine.readDiscussion(pageId)).entries.at(-1)?.command).toMatchObject({
    type: "comment.delete",
    payload: { id: commentId },
    dependsOn: [],
    base: {},
  });
});

it("removes a held edit with a wire envelope when its independent delete receives target_deleted", async () => {
  const f = await writeFixture();
  const edit = await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", body: "Keep the drafted text" });
  await writePlanner(f);
  const deletion = await discussionWrite(f.engine, { type: "comment.delete", commentId: "one" });
  f.personal.commands.mockImplementationOnce(async ({ commands, incarnation }) => {
    expect(commands.map(({ type }) => type)).toEqual(["comment.edit", "comment.delete"]);
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET review_values = ? WHERE id = ?", ['{"body":"Previously reviewed text"}', edit]);
    });
    return {
      incarnation,
      outcomes: [
        { id: commands[0]!.id, outcome: "conflicted", current: { ...commentTarget, fields: { body: { revision, value: "Current text" } } } },
        { id: commands[1]!.id, outcome: "refused", reason: "target_deleted", message: "The comment is gone." },
      ],
    };
  });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.replica.read("SELECT id FROM sync_outbox WHERE id IN (?, ?)", [edit, deletion])).toEqual([]);
  expect(await f.engine.readNotSent()).toEqual([]);
});

it("keeps held edits of other comments when deleting one comment", async () => {
  const f = await writeFixture();
  const another = { ...comment("two"), target: { ...commentTarget, id: "two", fields: { body: { revision, value: "two" } } } };
  await f.replica.write((tx) =>
    replaceCommentPage(tx, pageId, sequence, observation, [
      { ...thread(), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget }, another] },
    ]),
  );
  const keep = await discussionWrite(f.engine, { type: "comment.edit", commentId: "two", expectedBody: "Old two", body: "Keep my edit" });
  await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", expectedBody: "Old one", body: "Remove my edit" });
  await discussionWrite(f.engine, { type: "comment.delete", commentId: "one" });
  expect(await f.engine.readNotSent()).toMatchObject([{ command: { id: keep, payload: { id: "two", body: "Keep my edit" } } }]);
});

async function queueWaitingEdit(f: Awaited<ReturnType<typeof writeFixture>>) {
  return f.engine.enqueue(
    { type: "comment.edit", payload: { id: "one", body: "New body" }, base: {}, dependsOn: [] },
    { personal: { ...effect.personal!, awaitBody: "one" } },
    observation,
  );
}

it("replans if a page revocation scrubs a body base before the page is downloaded again", async () => {
  const f = await writeFixture();
  const id = await queueWaitingEdit(f);
  const current = { ...commentTarget, fields: { body: { revision, value: "Downloaded again" } } };
  let observations = 0;
  const batch = await writePlanner(f, async () => {
    if (++observations > 1) return current;
    await f.replica.write(function* (tx) {
      yield* pageUnavailable(tx, pageId);
      yield* replaceCommentPage(tx, pageId, sequence, observation, [
        { ...thread(), target: threadTarget, comments: [{ ...comment("one"), body: "Downloaded again", target: current }] },
      ]);
    });
    return commentTarget;
  });
  expect(batch).toEqual([]);
  expect(observations).toBe(2);
  expect(await f.replica.read("SELECT id, state, reason, base_values, review_values FROM sync_outbox")).toEqual([
    { id, state: "not_sent", reason: "conflicted", base_values: "{}", review_values: '{"body":"Downloaded again"}' },
  ]);
});

it("reevaluates access during dispatch even if the unavailable page cleared an already-empty base", async () => {
  const f = await writeFixture();
  const id = await queueWaitingEdit(f);
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET base_values = '{}' WHERE id = ?", [id]);
  });
  const batch = await writePlanner(f, async () => {
    await f.replica.write((tx) => pageUnavailable(tx, pageId));
    return commentTarget;
  });
  expect(batch).toEqual([]);
  expect(await f.replica.read("SELECT id, state, reason, base_values FROM sync_outbox")).toEqual([
    { id, state: "not_sent", reason: "comment_page_gone", base_values: "{}" },
  ]);
});

it("limits dispatch replans while local edits keep invalidating the snapshot", async () => {
  const f = await writeFixture();
  const id = await queueWaitingEdit(f);
  let observations = 0;
  const batch = writePlanner(f, async () => {
    if (++observations <= 4) {
      await f.replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = json_set(command, '$.payload.body', ?) WHERE id = ?", [
          "Locally changed " + observations,
          id,
        ]);
      });
    }
    return commentTarget;
  });
  await expect(batch).rejects.toThrow("changed while preparing commands");
  expect(observations).toBe(4);
  expect(await f.replica.read("SELECT state, wire_command FROM sync_outbox WHERE id = ?", [id])).toEqual([{ state: "queued", wire_command: null }]);
});

it("scrubs the body base when a signed edit is queued after its page became unavailable", async () => {
  const f = await writeFixture();
  await f.replica.write((tx) => pageUnavailable(tx, pageId));
  const id = await queueWaitingEdit(f);
  expect(await writePlanner(f)).toEqual([]);
  expect(await f.replica.read("SELECT id, reason, base_values FROM sync_outbox")).toEqual([{ id, reason: "comment_page_gone", base_values: "{}" }]);
});

it("retains a newly verified signed body as the base after the local page was scrubbed and downloaded again", async () => {
  const f = await writeFixture();
  const id = await queueWaitingEdit(f);
  await f.replica.write(function* (tx) {
    yield* pageUnavailable(tx, pageId);
    yield* replaceCommentPage(tx, pageId, sequence, observation, [
      { ...thread(), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget }] },
    ]);
  });
  expect(await writePlanner(f, async () => commentTarget)).toMatchObject([{ entry: { id }, command: { base: { body: revision } } }]);
  expect(await f.replica.read("SELECT id, state, base_values FROM sync_outbox")).toEqual([{ id, state: "sent", base_values: '{"body":"one"}' }]);
});

it("keeps the existing held draft when comment writes capability is withdrawn before retry", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", expectedBody: "Previously read", body: "Keep my edit" });
  const [before] = await f.engine.readNotSent();
  f.support.commentWrites = false;
  await expect(f.engine.resubmitNotSent(id, { overwrite: true })).rejects.toThrow("advertise comment writing");
  expect(await f.engine.readNotSent()).toEqual([before]);
  expect((await f.engine.readDiscussion(pageId)).entries).toHaveLength(1);
});

it.each(["session", "generation"] as const)("does not fold a write into a source with a different %s", async (lineage) => {
  const f = await writeFixture();
  const replyId = await discussionWrite(f.engine, { type: "comment.reply", body: "Original draft" });
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET session = ?, generation = ? WHERE id = ?", [
      lineage === "session" ? "previous-session" : session,
      lineage === "generation" ? nextGeneration : generation,
      replyId,
    ]);
  });
  await expect(discussionWrite(f.engine, { type: "comment.edit", commentId: replyId, body: "Must not fold" })).rejects.toThrow("prerequisite");
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([{ id: replyId, command: { payload: { body: "Original draft" } } }]);
});

it("requires a target for the selected thread even when another thread is writable", async () => {
  const f = await writeFixture();
  await f.replica.write((tx) =>
    replaceCommentPage(tx, pageId, sequence, observation, [
      { ...thread("one"), target: threadTarget },
      { ...thread("old"), id: "read-only-thread" },
    ]),
  );
  await expect(discussionWrite(f.engine, { type: "comment.reply", body: "Can't reply" }, "read-only-thread")).rejects.toThrow("unavailable");
});

it("requires an owned comment's signed target even on a writable thread", async () => {
  const f = await writeFixture();
  await f.replica.write((tx) => replaceCommentPage(tx, pageId, sequence, observation, [{ ...thread("one"), target: threadTarget }]));
  await expect(discussionWrite(f.engine, { type: "comment.delete", commentId: "one" })).rejects.toThrow("unavailable");
});

it("requires a sign-out decision and blocks replica deletion for a held conflicted comment edit", async () => {
  const f = await writeFixture();
  f.manager.registerUnsentWork(pendingSyncWork);
  const draft = await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", expectedBody: "Previously read", body: "Keep my edit" });
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "conflicted", command: { id: draft } }]);
  await expect(f.manager.delete(testIdentity)).rejects.toMatchObject({ code: "pending-work" });
  let saved: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(f.manager, testIdentity, {
    load: async () => saved,
    save: async (intent) => {
      saved = intent;
    },
    remove: async () => {
      saved = null;
    },
  });
  await recovery.begin("sign_out", f.replica);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
});

const thumb = { type: "comment.react", commentId: "one", sign: "thumbs_up" } as const;
const signs = async (engine: SyncEngine, commentId = "one") =>
  projectDiscussion(await engine.readDiscussion(pageId), "author")
    .threads.flatMap(({ comments }) => comments)
    .find(({ id }) => id === commentId)?.reactions;
const withReactions = (reactions?: PersonalThread["comments"][number]["reactions"]) =>
  async ({ incarnation, id }: { incarnation: string; id: string }) => ({
    id,
    incarnation,
    sequence,
    cursor: null,
    threads: [{ ...thread("one"), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget, ...(reactions && { reactions }) }] }],
  });

it("shows a reaction given offline at once, and takes it back without sending anything", async () => {
  const f = await writeFixture();
  await discussionWrite(f.engine, { ...thumb, given: true });
  await discussionWrite(f.engine, { ...thumb, sign: "heart", given: true });
  // Asked for twice, it is one all the same.
  await discussionWrite(f.engine, { ...thumb, given: true });
  expect(await signs(f.engine)).toEqual([
    { sign: "thumbs_up", people: [{ id: "author", name: "Ada" }] },
    { sign: "heart", people: [{ id: "author", name: "Ada" }] },
  ]);
  await f.replica.close();
  const { engine } = await f.open();
  expect(await signs(engine)).toHaveLength(2);
  await discussionWrite(engine, { ...thumb, given: false });
  await discussionWrite(engine, { ...thumb, sign: "heart", given: false });
  expect(await signs(engine)).toBeUndefined();
  expect((await engine.readDiscussion(pageId)).entries).toEqual([]);
});

it("takes back one's own sign only, and leaves the others'", async () => {
  const f = await writeFixture();
  const people = [{ id: "grace", name: "Grace" }, { id: "author", name: "Ada" }];
  await f.replica.write((tx) => replaceCommentPage(tx, pageId, sequence, observation, [
    { ...thread("one"), target: threadTarget, comments: [{ ...comment("one"), reactions: [{ sign: "thumbs_up", people }] }] },
  ]));
  await discussionWrite(f.engine, { ...thumb, given: false });
  expect(await signs(f.engine)).toEqual([{ sign: "thumbs_up", people: [people[0]] }]);
  // Given again before it went out: as it was, so there is nothing to send.
  await discussionWrite(f.engine, { ...thumb, given: true });
  expect(await signs(f.engine)).toEqual([{ sign: "thumbs_up", people }]);
  expect((await f.engine.readDiscussion(pageId)).entries).toEqual([]);
});

it("keeps a sign and a format that only a later version knows, with the comment, and changes neither", async () => {
  const later = [{ sign: "sparkles", people: [{ id: "grace", name: "Grace" }] }];
  const parsed = mobilePersonalCommentPageResult.parse({
    id: pageId,
    incarnation: generation,
    sequence,
    cursor: null,
    threads: [{ ...thread("one"), target: threadTarget, comments: [{ ...comment("one"), target: commentTarget, format: "rich", reactions: later }] }],
  }) as { threads: PersonalThread[] };
  const f = await writeFixture();
  await f.replica.write((tx) => replaceCommentPage(tx, pageId, sequence, observation, parsed.threads));
  expect(await signs(f.engine)).toEqual(later);
  const [shown] = projectDiscussion(await f.engine.readDiscussion(pageId), "author").threads[0]!.comments;
  expect(shown).toMatchObject({ format: "rich" });
  expect(knownReactions(shown!)).toEqual([]);
  expect(canChangeComment({ ...shown!, authorId: "author" }, "author")).toBe(false);
  await discussionWrite(f.engine, { ...thumb, given: true });
  expect(await signs(f.engine)).toEqual([{ sign: "thumbs_up", people: [{ id: "author", name: "Ada" }] }, ...later]);
});

it("sends the same reaction again after a lost answer, also after another sign-in", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { ...thumb, given: true });
  f.personal.commands.mockRejectedValueOnce(new ConnectionError("timeout"));
  await f.engine.sync();
  expect(await f.replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "sent" }]);
  // Taken back meanwhile: that comes after the first, which may have arrived.
  const back = await discussionWrite(f.engine, { ...thumb, given: false });
  expect(await signs(f.engine)).toBeUndefined();
  f.session("another-session");
  f.personal.page.mockImplementation(withReactions());
  f.personal.commands.mockImplementation(async ({ commands }) => ({
    incarnation: generation,
    outcomes: commands.map(({ id }) => ({ id, outcome: "applied" as const, target: { id: "one", revision, fields: {} } })),
  }));
  f.advance();
  await f.engine.sync();
  await f.engine.sync();
  expect(f.personal.commands.mock.calls.slice(1).flatMap(([{ commands }]) => commands.map(({ id, payload }) => [id, payload]))).toEqual([
    [id, { id: "one", sign: "thumbs_up", given: true }],
    [back, { id: "one", sign: "thumbs_up", given: false }],
  ]);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(await f.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("reacts to a reply of one's own that isn't sent yet, and drops the reaction with it", async () => {
  const f = await writeFixture();
  const reply = await discussionWrite(f.engine, { type: "comment.reply", body: "Offline" });
  await discussionWrite(f.engine, { ...thumb, commentId: reply, given: true });
  expect(await signs(f.engine, reply)).toEqual([{ sign: "thumbs_up", people: [{ id: "author", name: "Ada" }] }]);
  await discussionWrite(f.engine, { type: "comment.delete", commentId: reply });
  expect((await f.engine.readDiscussion(pageId)).entries).toEqual([]);

  const kept = await discussionWrite(f.engine, { type: "comment.reply", body: "Offline" });
  const reaction = await discussionWrite(f.engine, { ...thumb, commentId: kept, given: true });
  f.personal.commands.mockImplementation(async ({ commands }) => ({
    incarnation: generation,
    outcomes: commands.map(({ id, type }) => ({
      id,
      outcome: "applied" as const,
      target: {
        id: type === "comment.reply" ? "thread" : "from-server",
        revision,
        fields: (type === "comment.reply" ? { commentId: { revision, value: "from-server" } } : {}) as Record<string, { revision: string; value: string }>,
      },
    })),
  }));
  await f.engine.sync();
  await f.engine.sync();
  expect(f.personal.commands.mock.calls.flatMap(([{ commands }]) => commands.map(({ id, payload }) => [id, payload]))).toEqual([
    [kept, { id: "thread", body: "Offline" }],
    [reaction, { id: "from-server", sign: "thumbs_up", given: true }],
  ]);
});

it("keeps a refused reaction for Changes not sent, and lets the next one take its place", async () => {
  const f = await writeFixture();
  const id = await discussionWrite(f.engine, { ...thumb, given: true });
  f.personal.commands.mockResolvedValueOnce({ incarnation: generation, outcomes: [{ id, outcome: "refused", reason: "no_permission", message: "No" }] });
  await f.engine.sync();
  expect(await signs(f.engine)).toBeUndefined();
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "reaction_refused", command: { type: "comment.react" } }]);
  const next = await discussionWrite(f.engine, { ...thumb, given: true });
  expect(await f.engine.readNotSent()).toEqual([]);
  expect((await f.engine.readDiscussion(pageId)).entries).toMatchObject([{ id: next, state: "queued" }]);
});

it("doesn't offer a reaction where the server or the page's role doesn't allow it", async () => {
  const f = await writeFixture();
  f.support.commentReactions = false;
  await expect(discussionWrite(f.engine, { ...thumb, given: true })).rejects.toThrow("unavailable");
  f.support.commentReactions = true;
  await expect(discussionWrite(f.engine, { ...thumb, commentId: "missing", given: true })).rejects.toThrow("unavailable");
  await includePage(f.replica, { ...writablePage, role: "viewer" });
  await expect(discussionWrite(f.engine, { ...thumb, given: true })).rejects.toThrow("unavailable");
});

const lastComment = async (engine: SyncEngine) => projectDiscussion(await engine.readDiscussion(pageId), "author").threads.flatMap(({ comments }) => comments).at(-1)!;

it("keeps the formatting of what is written offline: shown at once, after a restart, and with what it is changed to before it is sent", async () => {
  const f = await writeFixture();
  const reply = await discussionWrite(f.engine, { type: "comment.reply", body: "**One**", format: "markdown" });
  expect(await lastComment(f.engine)).toMatchObject({ id: reply, body: "**One**", format: "markdown", pending: true });
  await f.replica.close();
  const { engine } = await f.open();
  expect(await lastComment(engine)).toMatchObject({ body: "**One**", format: "markdown" });
  // Without its formatting it is plain again: "*" is a sign then.
  await discussionWrite(engine, { type: "comment.edit", commentId: reply, body: "One * two", format: "plain" });
  expect(await lastComment(engine)).toMatchObject({ body: "One * two", format: "plain" });
  await discussionWrite(engine, { type: "comment.edit", commentId: "one", body: "- a", format: "markdown" });
  expect((await engine.readDiscussion(pageId)).entries.map(({ command }) => command)).toMatchObject([
    { type: "comment.reply", payload: { body: "One * two", format: "plain" } },
    { type: "comment.edit", payload: { id: "one", body: "- a", format: "markdown" } },
  ]);
});

it("sends no format to a server that doesn't know it", async () => {
  const f = await writeFixture();
  f.support.commentFormats = false;
  await discussionWrite(f.engine, { type: "comment.reply", body: "One", format: "plain" });
  await discussionWrite(f.engine, { type: "comment.edit", commentId: "one", body: "**a**", format: "markdown" });
  for (const { command } of (await f.engine.readDiscussion(pageId)).entries) expect(command.payload).not.toHaveProperty("format");
});
