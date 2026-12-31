import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { CommentFileGone, CommentFiles, LIST_WIDTH, type CommentFileRemote } from "../../src/discussion/files";
import type { CommentFile } from "../../src/reuse/personal";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { finishFilePurges } from "../../src/sync/catalog";
import { fencePersonal, pageUnavailable, replaceCommentPage, scrubPersonal } from "../../src/sync/personal/store";
import type { PersonalThread } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 });

const context = { session: "session", generation: "a".repeat(32) };
const large = randomBytes(5 * 1024 * 1024);
const file = (id: string, filename: string, mimeType: string, size: number): CommentFile => ({
  id,
  filename,
  mimeType,
  size,
  url: `/api/comments/files/${id}`,
  width: null,
  height: null,
});
const picture = file("picture", "photo.png", "image/png", large.length);
const plan = file("plan", "plan.pdf", "application/pdf", 3);
const thread = (...files: CommentFile[]): PersonalThread => ({
  id: "thread",
  pageId: "page",
  comments: [{ id: "one", authorId: "author", authorName: "Ada", authorAvatarUrl: null, body: "Text", createdAt: "2026-12-10", editedAt: null, files }],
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

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
/** Answers as the server does: the bytes of an id are what the test says, and the smaller copy is another one. */
function remote() {
  const bytes: Record<string, Buffer> = { picture: large, plan: Buffer.from("pdf") };
  return {
    bytes,
    read: vi.fn<CommentFileRemote["read"]>(async (id, part) => {
      if ("width" in part) return { status: 200, data: { base64: base64(Buffer.from("small " + id)), contentType: "image/webp" } };
      const { start, end } = part;
      return {
        status: 206,
        data: { base64: base64(bytes[id]!.subarray(start, end + 1)), contentType: "image/png", contentRange: `bytes ${start}-${end}/${bytes[id]!.length}` },
      };
    }),
  };
}

async function fixture(budget?: number) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-comment-files-"));
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const replica = await manager.open(testIdentity);
  cleanup.push(() => replica.close());
  let now = Date.UTC(2026, 11, 31);
  const server = remote();
  const files = new CommentFiles(replica, server, () => now, budget);
  const show = (...shown: CommentFile[]) => replica.write((tx) => replaceCommentPage(tx, "page", "s".repeat(22), context, [thread(...shown)]));
  await show(picture, plan);
  return { replica, server, files, show, later: (ms: number) => void (now += ms) };
}
const blobs = (replica: Replica) => replica.read<{ hash: string }>("SELECT hash FROM replica_blobs");

it("keeps a picture once it was shown, and opens the file itself in parts", async () => {
  const f = await fixture();
  const small = await f.files.picture("page", picture);
  expect(small.mediaType).toBe("image/webp");
  expect(await readFile(small.path, "utf8")).toBe("small picture");
  await f.files.picture("page", picture);
  expect(f.server.read.mock.calls.map(([id, part]) => [id, part])).toEqual([["picture", { width: LIST_WIDTH }]]);

  const whole = await f.files.original("page", picture);
  expect(whole.mediaType).toBe("image/png");
  expect(
    createHash("sha256")
      .update(await readFile(whole.path))
      .digest("hex"),
  ).toBe(createHash("sha256").update(large).digest("hex"));
  expect(f.server.read).toHaveBeenCalledTimes(4);

  // Without a connection both are still there.
  f.server.read.mockRejectedValue(new ConnectionError("offline"));
  expect(await f.files.original("page", picture)).toEqual(whole);
  expect(await f.files.picture("page", picture)).toEqual(small);
  await expect(f.files.original("page", plan)).rejects.toMatchObject({ code: "offline" });
});

it("asks for the same file once, however many show it", async () => {
  const f = await fixture();
  const [one, two] = await Promise.all([f.files.original("page", plan), f.files.original("page", plan)]);
  expect(one).toEqual(two);
  expect(f.server.read).toHaveBeenCalledTimes(1);
});

it("takes the file itself where a picture has no smaller copy that fits", async () => {
  const f = await fixture();
  f.server.read.mockRejectedValueOnce(new ConnectionError("response_too_large"));
  expect((await f.files.picture("page", picture)).mediaType).toBe("image/png");
  await f.files.picture("page", picture);
  expect(f.server.read).toHaveBeenCalledTimes(4);
});

it.each([
  ["another part", { status: 206, data: { base64: base64(Buffer.from("pdf")), contentType: "x/y", contentRange: "bytes 1-3/4" } }],
  ["other bytes", { status: 206, data: { base64: base64(Buffer.from("pd")), contentType: "x/y", contentRange: "bytes 0-2/3" } }],
  ["nothing", { status: 200 }],
])("keeps nothing of an answer with %s", async (_, answer) => {
  const f = await fixture();
  f.server.read.mockResolvedValueOnce(answer);
  await expect(f.files.original("page", plan)).rejects.toMatchObject({ code: "malformed" });
  expect(await blobs(f.replica)).toEqual([]);
  expect(await f.files.kept("plan")).toBeUndefined();
});

it("shows nothing as a picture that isn't one", async () => {
  const f = await fixture();
  f.server.read.mockResolvedValueOnce({ status: 200, data: { base64: base64(Buffer.from("<html>")), contentType: "text/html" } });
  await expect(f.files.picture("page", picture)).rejects.toMatchObject({ code: "malformed" });
});

it("waits as long as the server says before it asks for more pictures", async () => {
  const f = await fixture();
  f.server.read.mockRejectedValueOnce(new ConnectionError("api_error", { status: 429, retryAfterMs: 5_000 }));
  await expect(f.files.picture("page", picture)).rejects.toBeInstanceOf(ConnectionError);
  await expect(f.files.picture("page", picture)).rejects.toBeInstanceOf(ConnectionError);
  expect(f.server.read).toHaveBeenCalledTimes(1);
  f.later(5_000);
  await f.files.picture("page", picture);
});

it("keeps nothing that arrives after the comment, or access to it, has gone", async () => {
  const f = await fixture();
  const answer = f.server.read.getMockImplementation()!;
  f.server.read.mockImplementationOnce(async (...args) => {
    await f.replica.write((tx) => pageUnavailable(tx, "page"));
    return answer(...args);
  });
  await expect(f.files.original("page", plan)).rejects.toBeInstanceOf(CommentFileGone);
  expect(await f.replica.read("SELECT * FROM comment_files")).toEqual([]);
  expect(await blobs(f.replica)).toEqual([]);
});

it.each([
  ["access to the page ends", pageUnavailable],
  ["somebody signs in again", fencePersonal],
  ["the account leaves this iPad", scrubPersonal],
] as const)("lets the bytes go when %s", async (_, work) => {
  const f = await fixture();
  const { path } = await f.files.picture("page", picture);
  await f.files.original("page", plan);
  expect(await blobs(f.replica)).toHaveLength(2);
  await f.replica.write((tx) => work(tx, "page"));
  await finishFilePurges(f.replica);
  expect(await f.replica.read("SELECT * FROM comment_files")).toEqual([]);
  expect(await f.replica.read("SELECT * FROM replica_blob_owners")).toEqual([]);
  expect(await blobs(f.replica)).toEqual([]);
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("lets the bytes of a deleted comment go, and keeps those of the others", async () => {
  const f = await fixture();
  await f.files.picture("page", picture);
  const { path } = await f.files.original("page", plan);
  await f.show(plan);
  await finishFilePurges(f.replica);
  expect(await f.files.kept("picture", LIST_WIDTH)).toBeUndefined();
  expect(await f.files.kept("plan")).toEqual({ path, mediaType: "application/pdf" });
  expect(await blobs(f.replica)).toHaveLength(1);
});

it("drops what was not seen for longest once there is too much", async () => {
  const f = await fixture(large.length + 5);
  await f.files.original("page", plan);
  f.later(1000);
  await f.files.picture("page", picture);
  f.later(1000);
  await f.files.original("page", picture);
  expect(await f.replica.read("SELECT id, width FROM comment_files ORDER BY width")).toEqual([
    { id: "picture", width: 0 },
    { id: "picture", width: LIST_WIDTH },
  ]);
  expect(await blobs(f.replica)).toHaveLength(2);
});

it("reads the comments again that an older version kept, and still shows them until then", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-comment-files-"));
  cleanup.push(() => removeTestTempDir(root));
  const before = replicaMigrations.slice(
    0,
    replicaMigrations.findIndex(({ id }) => id === 514),
  );
  const old = await new ReplicaManager(nodeSql, nodeFiles(root), before).open(testIdentity);
  await old.write(function* (tx) {
    yield* replaceCommentPage(tx, "page", "s".repeat(22), context, [thread()]);
    yield* pageUnavailable(tx, "gone");
  });
  await old.close();
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
  cleanup.push(() => replica.close());
  expect(await replica.read("SELECT page_id, sequence, session FROM personal_comment_pages ORDER BY page_id")).toEqual([
    { page_id: "gone", sequence: null, session: null },
    { page_id: "page", sequence: "A".repeat(22), session: "session" },
  ]);
  expect(await replica.read("SELECT count(*) AS n FROM personal_comment_threads")).toEqual([{ n: 1 }]);
});
