import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../src/connection/errors";
import type { UploadTransport } from "../../src/database/files/staged";
import { CommentFiles } from "../../src/discussion/files";
import { projectDiscussion, queueDiscussion } from "../../src/discussion/model";
import { dropDraftFiles, keepCommentFiles, type PickedCommentFile } from "../../src/discussion/uploads";
import { commentFileIdOf, commentFileSeed, type CommentFile } from "../../src/reuse/personal";
import { mobileAssetStageInput, type MobileAssetStageInput } from "../../src/reuse/contracts";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { finishFilePurges } from "../../src/sync/catalog";
import { uuid7 } from "../../src/sync/outbox";
import { pageUnavailable, removePersonalPage, scrubPersonal } from "../../src/sync/personal/store";
import type { PersonalThread, PersonalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 60_000 });

const generation = "a".repeat(32);
const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const pageId = "page-a";
const DAY = 86_400_000;
const me = testIdentity.accountId;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest();

type Step = "start" | "status" | "chunk" | "finalize" | "command";
type Stored = { id: string; threadId: string; body: string; files: string[] };
type Outcome = Awaited<ReturnType<PersonalTransport["commands"]>>["outcomes"][number];

/** The server, as far as comments and their files go: each request has its answer once, and files that wait for a comment go after a day. */
class Server {
  readonly steps: Step[] = [];
  readonly comments: Stored[] = [];
  readonly files = new Map<string, { bytes: Buffer; name: string; at: number; comment?: string }>();
  private readonly stages = new Map<string, { input: MobileAssetStageInput; bytes: Buffer }>();
  private readonly answers = new Map<string, unknown>();
  private sequence = 0;
  /** What goes wrong at a step, before the server does it, or after: then its answer is lost. */
  fault?: { at: number; lost: boolean; error?: Error };
  refuse?: (step: Step, name?: string) => Error | undefined;
  support = { stream: true, pages: true, comments: true, commentWrites: true, commentReactions: true, commentFormats: true, commentFileWrites: true };
  readable = true;
  /** Whether this person may comment: asked for with each comment. */
  open = true;

  constructor(readonly now: () => number) {}

  private async step<Result>(step: Step, run: () => Result, name?: string): Promise<Result> {
    const index = this.steps.push(step) - 1;
    const refused = this.refuse?.(step, name);
    if (refused) throw refused;
    const fault = this.fault?.at === index ? this.fault : undefined;
    const error = () => fault!.error ?? new ConnectionError("timeout", { delivery: "unknown" });
    if (fault && !fault.lost) throw error();
    const result = run();
    if (fault) throw error();
    return result;
  }

  /** What the server does by itself once a day. */
  sweep() {
    for (const [id, { at, comment }] of this.files) if (!comment && at < this.now() - DAY) this.files.delete(id);
    this.stages.clear();
  }

  readonly uploads: UploadTransport = {
    start: (input) =>
      this.step(
        "start",
        () => {
          mobileAssetStageInput.parse(input);
          const known = this.answers.get(input.requestId);
          if (known) return known as never;
          const stageId = randomUUID();
          this.stages.set(stageId, { input, bytes: Buffer.alloc(0) });
          const answer = { stageId, offset: 0, size: input.size, expiresAt: this.now() + DAY, maxChunkBytes: 4 };
          this.answers.set(input.requestId, answer);
          return answer;
        },
        input.filename,
      ),
    status: ({ stageId }) =>
      this.step("status", () => {
        const stage = this.stages.get(stageId);
        if (!stage) throw apiError(404, { error: "not_found" });
        return { stageId, offset: stage.bytes.length, size: stage.input.size, expiresAt: this.now() + DAY, maxChunkBytes: 4 };
      }),
    chunk: async ({ stageId, offset }, source) => {
      const bytes = (await readFile(source.path)).subarray(source.offset, source.offset + source.length);
      return this.step("chunk", () => {
        const stage = this.stages.get(stageId);
        if (!stage) throw apiError(409, { error: "asset_stage_unavailable" });
        if (offset !== stage.bytes.length) throw apiError(409, { error: "asset_upload_offset" });
        stage.bytes = Buffer.concat([stage.bytes, bytes]);
        return { stageId, offset: stage.bytes.length, size: stage.input.size, expiresAt: this.now() + DAY, maxChunkBytes: 4 };
      });
    },
    finalize: ({ stageId, requestId }) =>
      this.step("finalize", () => {
        const { input, bytes } = this.stages.get(stageId)!;
        if (input.target.kind !== "commentFile") throw new Error("Not a file of a comment");
        expect(sha(bytes).toString("hex")).toBe(input.sha256);
        const id = commentFileIdOf(sha(commentFileSeed(me, input.target.key)).toString("hex"));
        const there = this.files.get(id);
        if (!there) this.files.set(id, { bytes, name: input.filename, at: this.now() });
        this.stages.delete(stageId);
        const result = { pageId, commentFile: { id } };
        this.answers.set(input.requestId, { status: "complete", result });
        return result;
      }, requestId),
  };

  readonly commands: PersonalTransport["commands"] = ({ commands }) =>
    this.step("command", () => ({
      incarnation: generation,
      outcomes: commands.map((command): Outcome => {
        const known = this.answers.get(command.id) as Outcome | undefined;
        if (known) return known;
        const outcome = this.apply(command as never);
        this.answers.set(command.id, outcome);
        return outcome;
      }),
    }));

  private apply({ id, type, payload }: { id: string; type: string; payload: { id: string; commentId?: string; body: string; files?: string[] } }): Outcome {
    if (!this.open) return { id, outcome: "refused", reason: "no_permission" } as Outcome;
    const files = payload.files ?? [];
    const edited = type === "comment.edit" ? this.comments.find((comment) => comment.id === payload.id) : undefined;
    if (files.some((file) => !this.files.has(file) || ![undefined, edited?.id].includes(this.files.get(file)!.comment)))
      return { id, outcome: "refused", reason: "comment_file_missing" } as Outcome;
    const comment = edited ?? { id: payload.commentId ?? `reply-${++this.sequence}`, threadId: payload.id, body: "", files: [] };
    if (!edited) this.comments.push(comment);
    Object.assign(comment, { body: payload.body, files });
    for (const file of files) this.files.get(file)!.comment = comment.id;
    this.sequence++;
    const value = { revision, value: edited ? payload.body : comment.id };
    return { id, outcome: "applied", target: { id: payload.id, revision, fields: edited ? { body: value } : { commentId: value } } } as Outcome;
  }

  get token() {
    return createHash("sha256").update(JSON.stringify(this.comments)).digest("base64url").slice(0, 22);
  }
  threads(): PersonalThread[] {
    return [...new Set(this.comments.map(({ threadId }) => threadId))].map((id) => ({
      id,
      pageId,
      comments: this.comments
        .filter(({ threadId }) => threadId === id)
        .map(({ id, body, files }) => ({
          id,
          authorId: me,
          authorName: "Ada",
          authorAvatarUrl: null,
          body,
          format: "markdown" as const,
          createdAt: "2026-12-10",
          editedAt: null,
          files: files.map((id) => ({ ...info, id, filename: this.files.get(id)!.name, size: this.files.get(id)!.bytes.length, url: `/api/comments/files/${id}` })),
          target: { kind: "comment" as const, id, revision, fields: { body: { revision, value: body } } },
        })),
      anchor: null,
      quote: "",
      resolvedAt: null,
      resolvedByName: null,
      target: { kind: "comment" as const, id, revision, fields: { resolved: { revision, value: false } } },
    }));
  }
}
const info = { mimeType: "image/png", width: null, height: null };

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-comment-uploads-"));
  cleanup.push(() => removeTestTempDir(root));
  let now = Date.UTC(2026, 11, 31);
  let online = true;
  const server = new Server(() => now);
  server.comments.push({ id: "first", threadId: "thread", body: "Hello", files: [] });
  const connected = <Input extends unknown[], Output>(run: (...input: Input) => Output) =>
    (async (...input: Input) => {
      if (!online) throw new ConnectionError("offline", { delivery: "unsent" });
      return run(...input);
    }) as (...input: Input) => Promise<Awaited<Output>>;
  const cursor = { stream: "personal" as const, generation, position: "p" };
  const empty = { cursor, more: false, changes: [], limited: [] };
  const personal: PersonalTransport = {
    support: () => server.support,
    snapshot: connected(() => empty),
    changes: connected(() => empty),
    heads: connected(({ incarnation, pages }) => ({
      incarnation,
      changed: server.readable ? pages.filter(({ sequence }) => sequence !== server.token).map(({ id }) => ({ id, sequence: server.token })) : [],
      unavailable: server.readable ? [] : pages.map(({ id }) => id),
    })),
    page: connected(({ incarnation, id }) => ({ id, incarnation, sequence: server.token, cursor: null, threads: server.threads() })),
    commands: connected(server.commands),
  };
  const watermark = { incarnation: generation, frameCount: 2, seq: "1", proof: "a".repeat(43) };
  const page = { type: "page", id: pageId, workspaceId: "space", parentId: null, title: "Page", icon: null, position: "a", isDatabase: false, role: "editor", revision: { value: revision, fields: {} } };
  const transport: SyncTransport = {
    personal,
    session: connected(async () => "session"),
    snapshot: connected(async () => ({
      watermark,
      nextCursor: null,
      entries: [page as never, { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
    })),
    changes: connected(async () => ({ cursor: { stream: "catalog", generation, position: "done" }, watermark, more: false, changes: [], fingerprintVersion: 1 as const })),
    commands: vi.fn<SyncTransport["commands"]>(),
    revisions: vi.fn(),
  };
  const uploads = Object.fromEntries(Object.entries(server.uploads).map(([name, run]) => [name, connected(run as never)])) as UploadTransport;
  let replica!: Replica;
  let engine!: SyncEngine;
  /** The app starts, after it was ended wherever it was. */
  async function start() {
    await engine?.drainCoverPreparation();
    await replica?.close();
    replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
    engine = SyncEngine.open(replica, { transport, commentUploads: uploads, randomBytes, now: () => now, jitter: () => 0.5, digest: async (value) => sha(value) });
    engine.personal!.watchPage(pageId);
  }
  cleanup.push(() => replica.close());
  await start();
  await engine.sync();
  const pick = async (...contents: string[]): Promise<CommentFile[]> => {
    const files: PickedCommentFile[] = [];
    for (const [index, content] of contents.entries()) {
      const { id: stageId, path } = await replica.createAuthoredFile();
      await writeFile(path, content);
      files.push({ stageId, filename: `${content}-${index}.png`, contentType: "image/png", size: content.length, hash: sha(content).toString("hex") });
    }
    return keepCommentFiles(replica, pageId, files, { userId: me, digest: async (text) => sha(text), newKey: randomUUID, requestId: () => uuid7(randomBytes(16), now), now: () => now });
  };
  const bodyOf = (text: string, files: readonly CommentFile[]) => text + files.map(({ id }) => `![@](/api/comments/files/${id})`).join("");
  return {
    server,
    start,
    pick,
    get replica() {
      return replica;
    },
    get engine() {
      return engine;
    },
    online: (value: boolean) => void (online = value),
    later: (ms: number) => void (now += ms),
    write: (text: string, files: readonly CommentFile[], threadId?: string) =>
      queueDiscussion(
        engine,
        pageId,
        threadId ?? "",
        "Ada",
        { type: threadId ? "comment.reply" : "comment.create", body: bodyOf(text, files), format: "markdown", files: files.map(({ id }) => id) },
        me,
      ),
    bodyOf,
    /** Until nothing is left to send, with the pauses that the app makes. */
    async settle() {
      for (let round = 0; round < 25; round++) {
        await engine.sync();
        await engine.drainCoverPreparation();
        await engine.sync();
        if (!(await replica.read("SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent')")).length) return;
        now += 11 * 60_000;
      }
      throw new Error("Something is never sent");
    },
    shown: async () => projectDiscussion(await engine.readDiscussion(pageId), me),
    kept: async () => ({
      uploads: (await replica.read("SELECT id FROM comment_uploads")).length,
      files: (await replica.read<{ id: string }>("SELECT id FROM comment_files WHERE width = 0 ORDER BY id")).map(({ id }) => id),
      blobs: (await replica.read("SELECT hash FROM replica_blobs")).length,
      holds: (await replica.read("SELECT 1 FROM replica_blob_holds")).length,
    }),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const mine = ({ server }: Fixture) => server.comments.filter(({ id }) => id !== "first");
const sorted = (files: readonly CommentFile[]) => files.map(({ id }) => id).sort();

it("shows a comment with its pictures at once without a connection, and sends the pictures before it when there is one", async () => {
  const f = await fixture();
  f.online(false);
  const files = await f.pick("first picture", "second");
  await f.write("Look", files);
  await f.engine.sync();
  await f.engine.drainCoverPreparation();
  const [comment] = (await f.shown()).threads.find(({ id }) => id !== "thread")!.comments;
  expect(comment).toMatchObject({ pending: true, files: files.map(({ id, filename }) => ({ id, filename })) });
  const local = new CommentFiles(f.replica, { read: () => Promise.reject(new Error("asked")) });
  expect(await readFile((await local.picture(pageId, files[0]!)).path, "utf8")).toBe("first picture");
  expect(f.server.steps).toEqual([]);

  f.online(true);
  f.later(DAY);
  await f.settle();
  expect(mine(f)).toEqual([{ id: expect.any(String), threadId: expect.any(String), body: f.bodyOf("Look", files), files: files.map(({ id }) => id) }]);
  expect(f.server.steps.at(-1)).toBe("command");
  expect(files.map(({ id }) => f.server.files.get(id)!.bytes.toString())).toEqual(["first picture", "second"]);
  // The bytes stay here as those of the comment, and nothing has to be fetched to show it.
  expect(await f.kept()).toEqual({ uploads: 0, files: sorted(files), blobs: 2, holds: 0 });
  expect(await readFile((await local.original(pageId, files[1]!)).path, "utf8")).toBe("second");
});

it("arrives exactly once with its own pictures, whichever answer is lost and wherever the app ends", { timeout: 600_000 }, async () => {
  const whole = await fixture();
  await whole.write("Look", await whole.pick("one", "two two"));
  await whole.settle();
  const { length } = whole.server.steps;
  expect(length).toBeGreaterThan(7);
  for (let at = 0; at < length; at++)
    for (const lost of [false, true])
      for (const ends of [false, true]) {
        const f = await fixture();
        f.server.fault = { at, lost };
        const files = await f.pick("one", "two two");
        await f.write("Look", files);
        const other = await f.pick("of another");
        await f.write("Another", other);
        await f.engine.sync();
        await f.engine.drainCoverPreparation();
        if (ends) await f.start();
        await f.settle();
        const step = `${whole.server.steps[at]} ${at}, answer lost: ${lost}, app ended: ${ends}`;
        // Comments of their own don't wait for each other.
        const [another, look] = mine(f).toSorted((a, b) => a.body.localeCompare(b.body));
        expect(mine(f), step).toHaveLength(2);
        expect(look, step).toMatchObject({ body: f.bodyOf("Look", files), files: files.map(({ id }) => id) });
        expect(another, step).toMatchObject({ body: f.bodyOf("Another", other), files: other.map(({ id }) => id) });
        expect(Object.fromEntries([...f.server.files.values()].map(({ bytes, comment }) => [bytes.toString(), comment])), step).toEqual({
          one: look!.id,
          "two two": look!.id,
          "of another": another!.id,
        });
        expect(await f.kept(), step).toEqual({ uploads: 0, files: sorted([...files, ...other]), blobs: 3, holds: 0 });
        await cleanup.pop()!();
        await cleanup.pop()!();
      }
});

it("sends the pictures again when the server let go of them before the comment came", async () => {
  const f = await fixture();
  const files = await f.pick("photo");
  await f.write("Written two days ago", files);
  // The picture arrives, and then the connection is gone for two days.
  f.server.refuse = (step) => (step === "command" ? new ConnectionError("offline", { delivery: "unsent" }) : undefined);
  await f.engine.sync();
  await f.engine.drainCoverPreparation();
  await f.engine.sync();
  expect(f.server.files.size).toBe(1);
  f.later(2 * DAY);
  f.server.sweep();
  expect(f.server.files.size).toBe(0);
  f.server.refuse = undefined;
  await f.start();
  await f.settle();
  expect(mine(f)).toMatchObject([{ body: f.bodyOf("Written two days ago", files), files: files.map(({ id }) => id) }]);
  expect(f.server.files.get(files[0]!.id)!.bytes.toString()).toBe("photo");
  expect((await f.shown()).held).toEqual([]);
});

it("gives up after some rounds with a server that never keeps the pictures, and keeps the comment", async () => {
  const f = await fixture();
  const files = await f.pick("photo");
  await f.write("Text", files);
  f.server.refuse = (step) => {
    if (step === "command") f.server.files.clear();
    return undefined;
  };
  await f.settle();
  const [held] = (await f.shown()).held;
  expect(held).toMatchObject({ reason: "comment_file_missing", command: { payload: { body: f.bodyOf("Text", files) } } });
  expect(f.server.steps.filter((step) => step === "command")).toHaveLength(4);
  // Tried again by hand, it goes with its picture.
  f.server.refuse = undefined;
  await f.engine.resubmitNotSent(held!.id);
  await f.settle();
  expect(mine(f)).toMatchObject([{ files: files.map(({ id }) => id) }]);
  expect(f.server.files.size).toBe(1);
});

it.each([
  ["comment_file_too_large", apiError(413, { error: "file_too_large", maxBytes: 3 })],
  ["storage_limit:member_allocation", apiError(413, { error: "storage_limit", reason: "member_allocation" })],
  ["comment_file_refused", apiError(400, { error: "invalid_input" })],
])("keeps the text and the pictures of a comment whose picture the server refuses: %s", async (reason, error) => {
  const f = await fixture();
  const files = await f.pick("fits", "large");
  await f.write("Text", files);
  await f.write("After it, on its own", []);
  f.server.refuse = (step, name) => (step === "start" && name === files[1]!.filename ? error : undefined);
  await f.settle();
  expect(mine(f)).toMatchObject([{ body: "After it, on its own" }]);
  const { held } = await f.shown();
  expect(held).toMatchObject([{ reason, command: { type: "comment.create", payload: { body: f.bodyOf("Text", files) } } }]);
  expect((await f.kept()).uploads).toBe(2);
  // Discarded, nothing of it stays.
  await f.engine.discardNotSent(held[0]!.id);
  expect(await f.kept()).toEqual({ uploads: 0, files: [], blobs: 0, holds: 0 });
});

it("asks anew when too many files wait on the server: that answer stays the one to its request", async () => {
  const f = await fixture();
  const files = await f.pick("photo");
  await f.write("Text", files);
  let first: string | undefined;
  f.server.refuse = (step, request) =>
    step === "finalize" && request === (first ??= request) ? apiError(409, { error: "too_many_files" }) : undefined;
  await f.settle();
  expect(first).toBeDefined();
  expect(mine(f)).toMatchObject([{ files: files.map(({ id }) => id) }]);
});

it("says that a copy here is damaged", async () => {
  const f = await fixture();
  const files = await f.pick("photo");
  await f.write("Text", files);
  f.server.refuse = (step) => (step === "finalize" ? apiError(422, { error: "asset_upload_mismatch" }) : undefined);
  await f.settle();
  expect((await f.shown()).held).toMatchObject([{ reason: "comment_file_damaged" }]);
});

it.each([
  ["is not there for this person", 404],
  ["may only be read", 403],
])("answers for the comment by itself when the page %s", async (_case, status) => {
  const f = await fixture();
  await f.write("Text", await f.pick("photo"));
  f.server.refuse = (step) => (step === "start" ? apiError(status, { error: status === 404 ? "not_found" : "forbidden" }) : undefined);
  f.server.open = false;
  await f.settle();
  expect(f.server.steps).toEqual(["start", "command"]);
  expect(mine(f)).toEqual([]);
  // Shown once the page is known to be this person's to read.
  f.later(DAY);
  await f.engine.sync();
  expect((await f.shown()).held).toMatchObject([{ reason: "no_permission", command: { payload: { body: expect.stringMatching(/^Text!/) } } }]);
});

it("keeps answers of one thread in their order while the first one's picture is on its way", async () => {
  const f = await fixture();
  const files = await f.pick("photo");
  await f.write("First", files, "thread");
  await f.write("Second", [], "thread");
  f.server.fault = { at: 1, lost: false };
  await f.settle();
  expect(mine(f).map(({ body }) => body)).toEqual([f.bodyOf("First", files), "Second"]);
});

it("changes a comment that waits: a picture is added, another one taken out", async () => {
  const f = await fixture();
  f.online(false);
  const [first, second] = await f.pick("one", "two");
  await f.write("Text", [first!, second!]);
  const { id: threadId, comments } = (await f.shown()).threads.find(({ id }) => id !== "thread")!;
  const [third] = await f.pick("three");
  const files = [second!, third!];
  await queueDiscussion(
    f.engine,
    pageId,
    threadId,
    "Ada",
    { type: "comment.edit", commentId: comments[0]!.id, expectedBody: comments[0]!.body, body: f.bodyOf("Changed", files), format: "markdown", files: files.map(({ id }) => id) },
    me,
  );
  expect((await f.shown()).threads.find(({ id }) => id !== "thread")!.comments).toMatchObject([{ body: f.bodyOf("Changed", files), files: files.map(({ id }) => ({ id })) }]);
  f.online(true);
  f.later(DAY);
  await f.settle();
  expect(mine(f)).toMatchObject([{ body: f.bodyOf("Changed", files), files: files.map(({ id }) => id) }]);
  expect([...f.server.files.keys()].sort()).toEqual(sorted(files));
  expect(await f.kept()).toEqual({ uploads: 0, files: sorted(files), blobs: 2, holds: 0 });
});

it("sends nothing of a comment that is deleted before it went out, and keeps nothing of it", async () => {
  const f = await fixture();
  f.online(false);
  await f.write("Text", await f.pick("one"));
  const { id: threadId, comments } = (await f.shown()).threads.find(({ id }) => id !== "thread")!;
  await queueDiscussion(f.engine, pageId, threadId, "Ada", { type: "comment.delete", commentId: comments[0]!.id }, me);
  await finishFilePurges(f.replica);
  f.online(true);
  f.later(DAY);
  await f.settle();
  expect(f.server.steps).toEqual([]);
  expect(await f.kept()).toEqual({ uploads: 0, files: [], blobs: 0, holds: 0 });
});

it("sends no comment with pictures to a server that takes none, and says so", async () => {
  const f = await fixture();
  f.online(false);
  await f.write("Text", await f.pick("one"));
  f.server.support = { ...f.server.support, commentFileWrites: false };
  f.online(true);
  f.later(DAY);
  await f.settle();
  expect(f.server.steps).toEqual([]);
  expect((await f.shown()).held).toMatchObject([{ reason: "comments_unavailable" }]);
  await expect(f.write("Another", await f.pick("two"))).rejects.toThrow();
});

it("takes only files that were picked for this page, and each for one comment", async () => {
  const f = await fixture();
  f.online(false);
  const files = await f.pick("one");
  await f.write("Text", files);
  await expect(f.write("Again", files)).rejects.toThrow("missing");
  await expect(f.write("Stranger", [{ ...files[0]!, id: randomUUID() }])).rejects.toThrow("missing");
  expect((await f.shown()).threads).toHaveLength(2);
});

it("forgets what was picked for a comment that is never written: taken back, or left when the app ended", async () => {
  const f = await fixture();
  const [first] = await f.pick("one", "two");
  await f.replica.write((tx) => dropDraftFiles(tx, [first!.id]));
  await finishFilePurges(f.replica);
  expect(await f.kept()).toMatchObject({ uploads: 1, blobs: 1, holds: 1 });
  f.later(1);
  await f.start();
  const [now] = await f.pick("three");
  await f.engine.sync();
  expect(await f.kept()).toEqual({ uploads: 1, files: [], blobs: 1, holds: 1 });
  await f.write("Text", [now!]);
  await f.settle();
  expect(mine(f)).toHaveLength(1);
});

it("lets go of what was picked when the page may not be read any more, and of everything when personal data goes", async () => {
  const f = await fixture();
  for (const end of [
    (tx: Parameters<typeof removePersonalPage>[0]) => pageUnavailable(tx, pageId),
    (tx: Parameters<typeof removePersonalPage>[0]) => removePersonalPage(tx, pageId),
    (tx: Parameters<typeof removePersonalPage>[0]) => scrubPersonal(tx),
  ]) {
    await f.pick("one");
    expect(await f.kept()).toMatchObject({ uploads: 1, blobs: 1 });
    await f.replica.write(end);
    await finishFilePurges(f.replica);
    expect(await f.kept()).toEqual({ uploads: 0, files: [], blobs: 0, holds: 0 });
    await f.engine.sync();
  }
});
