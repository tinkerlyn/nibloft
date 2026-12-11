import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { queueDiscussion } from "../../src/discussion/model";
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
import { storageTransaction } from "../../src/storage/transaction";

import { documentEdit } from "../storage/yjs-fixture";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type CommandDraft, type SyncTransport } from "../../src/sync";
import { applyChanges, base64url, markReset, readCatalogState, readFrames, replaceCatalog } from "../../src/sync/catalog";
import type { PageFrame } from "../../src/sync/types";
import { readDiscussion } from "../../src/sync/personal/discussion";
import { assertPersonalContext, hasCommentHead, pageUnavailable, readPersonalState, removePersonalPage } from "../../src/sync/personal/store";
import { personalTransport, type PersonalThread, type PersonalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-personal-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const files = nodeFiles(root);
  let gen = generation;
  let now = Date.now();
  let currentSession = session;
  const personal = {
    support: () => ({ stream: true, pages: true, comments: true }),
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
  const watermark = () => ({ incarnation: gen, frameCount: 1, seq: "1", proof: "a".repeat(43) });
  const transport: SyncTransport = {
    personal,
    session: async () => currentSession,
    snapshot: async () => ({
      watermark: watermark(),
      nextCursor: null,
      entries: [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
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
  const manager = new ReplicaManager(
    {
      ...nodeSql,
      async open(directory) {
        const connection = await nodeSql.open(directory);
        return {
          ...connection,
          async run(sql, args) {
            if (failCursor && sql.startsWith("INSERT OR REPLACE INTO personal_sync")) throw new Error("Injected cursor write failure");
            return connection.run(sql, args);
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
    transport,
    open,
    manager,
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

it("automatically probes retained documents even when no panel is open", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId, operationId: "download", bytes: documentEdit("Saved"), origin: "remote" });
    yield* compactDocument(tx, pageId);
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads.mock.calls[0]![0].pages).toEqual([{ id: pageId }]);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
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

async function saveDownloaded(replica: Replica, count: number) {
  await replica.write(function* (tx) {
    for (let i = 0; i < count; i++) {
      const id = "saved-" + String(i).padStart(5, "0");
      yield* storageTransaction(tx).runInternal({ table: "document_snapshots", key: id }, "INSERT INTO document_snapshots VALUES (?, ?, ?, 0)", [
        id,
        new Uint8Array([0]),
        new Uint8Array([0]),
      ]);
    }
  });
}

it("limits background comment requests with 5,000 downloaded pages and probes only the opened page on demand", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await saveDownloaded(replica, 5_000);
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
  expect(f.personal.heads.mock.calls).toEqual([[{ incarnation: generation, pages: [{ id: "saved-04999" }] }, session]]);
  expect(f.personal.page).toHaveBeenCalledTimes(1);
  expect(f.personal.changes).not.toHaveBeenCalled();
});

it("resumes a page and continues the sweep across passes, then waits 15 minutes", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await saveDownloaded(replica, 65);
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
  await saveDownloaded(replica, 1);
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
    ...[reply, resolve].sort().map((id) => ({ id, target_id: "thread" })),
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
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "access_changed" }]);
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
  cleanup.push(() => rm(root, { recursive: true, force: true }));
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
  await saveDownloaded(replica, 1);
  f.personal.page.mockImplementation(async ({ incarnation, id }) => ({ id, incarnation, sequence, cursor: null, threads: [] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledTimes(1);
  f.session("second-session");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenLastCalledWith({ incarnation: generation, pages: [{ id: "saved-00000" }] }, "second-session");
});

it("backfills comments for an R04 page once its offline body is stored", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, body) VALUES (?, 'document', ?, ?)", [
      pageId,
      generation,
      Uint8Array.of(1),
    ]);
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation) VALUES ('queued-only', 'document', ?)", [generation]);
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.personal.heads).toHaveBeenCalledExactlyOnceWith({ incarnation: generation, pages: [{ id: pageId }] }, session);
  expect((await engine.readDiscussion(pageId)).threads).toHaveLength(1);
});

it("asks for at most two batches of comment heads in one background pass", async () => {
  const f = await fixture();
  const { engine, replica } = await f.open();
  await saveDownloaded(replica, 5_000);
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
