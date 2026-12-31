import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import type { Editor, EditorEvents } from "@tiptap/core";
import { atRetryDeadline } from "../src/components/useRetryWaiting";
import { createUploadRecovery, editorUploads, insertFiles } from "../src/editor/upload";
import type { HeldUpload, UploadJournal } from "../src/editor/upload-journal";
import { toast } from "../src/components/Toasts";
import * as clientPolicy from "../src/lib/client-policy";
import * as authorization from "../src/lib/offline-authorization";
import { clearApiCooldowns } from "../src/lib/api";
import { changingSession } from "../src/lib/session-change";

vi.mock("../src/components/Toasts", () => ({ toast: vi.fn() }));

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const quota = () => response({ error: "storage_limit" }, 413);
const quotaFor = (reason: string) => () => response({ error: "storage_limit", reason }, 413);
const stored = (id: string, filename = id) => response({ attachment: { id, filename, mimeType: "text/plain", size: 3, url: `/api/attachments/${id}` } });
const named = (name: string) => new File(["abc"], name, { type: "text/plain" });

let serverUser: string;
let owner: string;
let pages: Record<string, Response>;
let instanceId: string;
let records: Map<string, HeldUpload>;
let journal: UploadJournal;
const read = vi.fn<(destination: string) => Promise<HeldUpload[]>>();
const post = vi.fn<(page: string, file: File, signal: AbortSignal) => Response | Promise<Response>>();
const apply = vi.fn();
const applyFileCell = vi.fn(async () => true);
const makeScope = (pageId = "page", databaseId?: string) =>
  createUploadRecovery({
    pageId,
    cell: databaseId ? { databaseId, propertyId: "file" } : undefined,
    owner: "alice",
    ownsSession: () => owner === "alice",
    restore: () => ({ apply, applyFileCell }),
    journal,
  });
const sentNames = () => post.mock.calls.map(([, file]) => file.name);

beforeEach(() => {
  owner = serverUser = "alice";
  pages = {};
  instanceId = "a".repeat(32);
  records = new Map();
  const temporary = new Set<string>();
  read.mockReset().mockImplementation(async (destination) => [...records.values()].filter((entry) => entry.destination === destination));
  journal = {
    has: async (scope) => [...records.values()].some((entry) => entry.scope === scope),
    read,
    async add(entry, durable) {
      records.set(entry.id, entry);
      if (!durable) temporary.add(entry.id);
    },
    async change(entry, next, current) {
      if (!current() || records.get(entry.id)?.revision !== entry.revision) return false;
      if (next) records.set(entry.id, next);
      else {
        records.delete(entry.id);
        temporary.delete(entry.id);
      }
      return true;
    },
    temporary: (id) => temporary.has(id),
  };
  apply.mockReset();
  applyFileCell.mockClear();
  post.mockReset();
  clearApiCooldowns();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("location", { origin: "https://example.test" });
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "Image",
    class {
      decode = async () => {};
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = init?.method === "POST" ? url : url.split("?")[0]!;
      if (path === "/api/mobile/discovery") return response({ instanceId });
      if (path === "/api/auth/me") return response({ user: { id: serverUser } });
      const id = path.split("/")[3]!;
      if (path.startsWith("/api/databases/")) {
        if (init?.method === "PATCH" && init.body instanceof FormData) return post(url, init.body.get("file") as File, init.signal!);
        return pages[path]?.clone() ?? response({ row: { id: path.split("/")[5] }, role: "editor", properties: [{ id: "file", type: "file" }] });
      }
      if (init?.method !== "POST")
        return pages[id]?.clone() ?? response({ page: { id, role: "editor", workspaceId: "space", locked: false, kind: "row", parentId: "database" } });
      return post(path, (init.body as FormData).get("file") as File, init.signal!);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const lockedPage = () => response({ page: { id: "page", role: "editor", workspaceId: "space", locked: true } });

describe("a page that is locked while files are sent", () => {
  beforeEach(() => vi.mocked(toast).mockClear());
  const told = () => expect(vi.mocked(toast).mock.calls).toEqual([[{ text: t("error.pageLocked"), tone: "error" }]]);

  it("before they leave: the person is told, and nothing is sent or kept", async () => {
    const workspace = vi.spyOn(authorization, "authorizedPageWorkspace").mockReturnValue("space");
    try {
      const scope = makeScope();
      pages.page = lockedPage();
      await scope.start([named("late.txt")], { apply });
      told();
      expect(sentNames()).toEqual([]);
      expect(records.size).toBe(0);
      expect(scope.getSnapshot()).toMatchObject({ busy: false, count: 0, errors: [], locked: false });
      delete pages.page;
      const unlocked = makeScope();
      await unlocked.recheck();
      expect(unlocked.getSnapshot().names).toEqual([]);
    } finally {
      workspace.mockRestore();
    }
  });

  it("refused by the server as they arrive", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(() => ((pages.page = lockedPage()), response({ error: "locked" }, 423)));
    await scope.start([named("late.txt"), named("later.txt")], { apply });
    told();
    expect(apply).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
    expect(scope.getSnapshot()).toMatchObject({ count: 0, errors: [], locked: false });
  });

  it("the editor hears of it first and lets go of the upload", async () => {
    const scope = makeScope();
    let valid = true;
    post.mockImplementationOnce(() => {
      pages.page = lockedPage();
      valid = false;
      scope.reset();
      return stored("late");
    });
    await scope.start([named("late.txt")], { apply, valid: () => valid });
    told();
    expect(apply).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
  });

  it("while the files were chosen, and only when there are any", async () => {
    const choose = (files: File[]) => async () => {
      pages.page = lockedPage();
      scope.reset();
      return files;
    };
    let scope = makeScope();
    await scope.start(choose([]), { apply });
    expect(toast).not.toHaveBeenCalled();
    delete pages.page;
    scope = makeScope();
    await scope.start(choose([named("late.txt")]), { apply });
    told();
    expect(records.size).toBe(0);
  });

  it("not when the files arrived and are in the page before it", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(() => stored("sent"));
    await scope.start([named("sent.txt")], { apply: () => void (pages.page = lockedPage()) });
    expect(toast).not.toHaveBeenCalled();
  });

  it("an upload that was let go for another reason is still kept, without a word of a lock", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(() => (scope.reset(), stored("late")));
    await scope.start([named("late.txt")], { apply });
    expect(toast).not.toHaveBeenCalled();
    expect(records.size).toBe(1);
  });
});

describe("direct upload recovery", () => {
  it("retains selected files when access is lost during preflight and waits for matching access", async () => {
    const workspace = vi.spyOn(authorization, "authorizedPageWorkspace").mockReturnValue("space");
    try {
      const scope = makeScope();
      pages.page = response({ error: "not_found" }, 404);
      await scope.start([named("pending.txt")], { apply });
      expect(records.size).toBe(1);
      expect(sentNames()).toEqual([]);
      expect(scope.getSnapshot().names).toEqual([]);

      scope.reset();
      delete pages.page;
      const reopened = makeScope();
      await reopened.recheck();
      expect(reopened.getSnapshot().names).toEqual(["pending.txt"]);
      post.mockImplementationOnce(() => stored("saved"));
      await reopened.retry();
      expect(sentNames()).toEqual(["pending.txt"]);
      expect(records.size).toBe(0);
    } finally {
      workspace.mockRestore();
    }
  });

  it("uses the storage refusal code and retries the original file and upload kind only on request", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quota).mockImplementationOnce(() => stored("saved"));
    await scope.start([named("original.txt")], { apply, kind: "card-image" });
    expect(scope.getSnapshot()).toMatchObject({ count: 1, names: ["original.txt"], errors: [] });
    expect(sentNames()).toEqual(["original.txt"]);
    expect(apply).not.toHaveBeenCalled();

    await scope.recheck();
    expect(sentNames()).toEqual(["original.txt"]);
    await Promise.all([scope.retry(), scope.retry()]);
    expect(post.mock.calls.map(([path]) => path)).toEqual(Array(2).fill("/api/pages/page/attachments?kind=card-image"));
    expect(sentNames()).toEqual(["original.txt", "original.txt"]);
    expect(await post.mock.calls[1]![1].text()).toBe("abc");
    expect(apply).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: "saved" })]);
    expect(scope.getSnapshot().count).toBe(0);
  });

  it("keeps the reason of a refusal with the file, and the reason of the latest one after a retry", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quotaFor("member_allocation")).mockImplementationOnce(quotaFor("pool_limit")).mockImplementationOnce(quota);
    await scope.start([named("original.txt")], { apply });
    expect(scope.getSnapshot()).toMatchObject({ quota: true, quotaReason: "member_allocation", quotaWorkspace: "space" });
    scope.reset();
    expect(scope.getSnapshot()).toMatchObject({ quota: false, quotaReason: undefined, quotaWorkspace: undefined });

    const reopened = makeScope();
    await reopened.recheck();
    expect(reopened.getSnapshot()).toMatchObject({ names: ["original.txt"], quotaReason: "member_allocation", canRetry: true });
    // Knowing the reason never sends the file again by itself.
    expect(sentNames()).toEqual(["original.txt"]);
    await reopened.retry();
    expect(reopened.getSnapshot()).toMatchObject({ count: 1, quota: true, quotaReason: "pool_limit" });
    // An older server gives none, so an earlier one isn't shown for it.
    await reopened.retry();
    expect(reopened.getSnapshot()).toMatchObject({ count: 1, quota: true, quotaReason: undefined });
    expect([...records.values()]).toEqual([expect.objectContaining({ reason: "storage_limit", limitReason: undefined })]);
    expect(sentNames()).toHaveLength(3);
  });

  it("reads the policy of the space before it sends a refused file again, and keeps the file when it can't", async () => {
    const sentBefore: number[] = [];
    let answer: "ready" | "denied" | "unreachable" = "unreachable";
    const recheck = vi.spyOn(clientPolicy, "recheckStorage").mockImplementation(async () => {
      sentBefore.push(sentNames().length);
      return answer;
    });
    try {
      const scope = makeScope();
      post.mockImplementationOnce(quota).mockImplementationOnce(() => stored("saved"));
      await scope.start([named("original.txt")], { apply });
      expect(recheck).not.toHaveBeenCalled();

      await scope.retry();
      expect(scope.getSnapshot()).toMatchObject({ names: [], locked: true, errors: [t("offline.unavailable")] });
      answer = "denied";
      await scope.recheck();
      expect(scope.getSnapshot()).toMatchObject({ names: ["original.txt"], quota: true, canRetry: true });
      await scope.retry();
      expect(sentNames()).toHaveLength(1);
      expect([...records.values()]).toMatchObject([{ name: "original.txt", reason: "storage_limit" }]);

      answer = "ready";
      await scope.recheck();
      await scope.retry();
      expect(records.size).toBe(0);
      expect(sentNames()).toHaveLength(2);
      expect(recheck.mock.calls).toEqual([
        ["space", true],
        ["space", true],
        ["space", true],
      ]);
      expect(sentBefore).toEqual([1, 1, 1]);
    } finally {
      recheck.mockRestore();
    }
  });

  it("gives no single reason for files refused for different or unknown ones", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quotaFor("member_allocation")).mockImplementationOnce(quotaFor("pool_limit"));
    await scope.start(["first", "second"].map(named), { apply });
    expect(scope.getSnapshot()).toMatchObject({ count: 2, quota: true, quotaReason: undefined });

    const other = makeScope("another-page");
    post.mockImplementationOnce(quotaFor("future_limit"));
    await other.start([named("third")], { apply });
    expect(other.getSnapshot()).toMatchObject({ count: 1, quota: true, quotaReason: undefined });
  });

  it("inserts partial successes and retries only quota-refused files from a mixed selection", async () => {
    const scope = makeScope();
    post
      .mockImplementationOnce(() => stored("first"))
      .mockImplementationOnce(quota)
      .mockImplementationOnce(() => response({ error: "too_large", message: "Per-file maximum exceeded" }, 413))
      .mockImplementationOnce(quota)
      .mockImplementationOnce(() => stored("second"))
      .mockImplementationOnce(() => stored("third"));
    await scope.start(["first", "second", "oversize", "third"].map(named), { apply });
    expect(apply).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: "first" })]);
    expect(scope.getSnapshot()).toMatchObject({
      count: 2,
      names: ["second", "third"],
      errors: [t("editor.uploadFailed", { name: "oversize", error: "Per-file maximum exceeded" })],
    });

    await scope.retry();
    expect(sentNames()).toEqual(["first", "second", "oversize", "third", "second", "third"]);
    expect(apply).toHaveBeenLastCalledWith([expect.objectContaining({ id: "second" }), expect.objectContaining({ id: "third" })]);
    expect(scope.getSnapshot()).toMatchObject({ count: 0, errors: [] });
  });

  it("discards the file and cannot retry it afterwards", async () => {
    const scope = makeScope();
    post.mockImplementation(quota);
    await scope.start([named("private.txt")], { apply });
    await scope.discard();
    const restored = makeScope();
    await restored.recheck();
    await restored.retry();
    expect(restored.getSnapshot()).toMatchObject({ count: 0, names: [], errors: [] });
    expect(records.size).toBe(0);
    expect(sentNames()).toEqual(["private.txt"]);
    expect(apply).not.toHaveBeenCalled();
  });

  it("aborts on unmount, retains uncertain bytes and ignores a late success", async () => {
    const scope = makeScope();
    let complete!: (result: Response) => void;
    let sending!: () => void;
    const started = new Promise<void>((resolve) => {
      sending = resolve;
    });
    post.mockImplementationOnce(quota).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
          sending();
        }),
    );
    await scope.start([named("private.txt")], { apply });
    const retry = scope.retry();
    await started;
    scope.reset();
    complete(stored("late"));
    await retry;
    expect(post.mock.calls[1]![2].aborted).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    expect(scope.getSnapshot().count).toBe(0);
    const restored = makeScope();
    await restored.recheck();
    expect(restored.getSnapshot()).toMatchObject({ count: 1, uncertain: true, canRetry: false });
    await restored.retry();
    expect(sentNames()).toEqual(["private.txt", "private.txt"]);
    expect(await [...records.values()][0]!.blob.text()).toBe("abc");
  });

  it("rejects a changed cookie account before sending retained bytes", async () => {
    const scope = makeScope();
    post.mockImplementation(quota);
    await scope.start([named("private.txt")], { apply });
    serverUser = "bob";
    await scope.retry();
    expect(sentNames()).toEqual(["private.txt"]);
    expect(scope.getSnapshot().names).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
  });

  it("drops a late reply when the local account changes during an upload", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(() => {
      owner = "bob";
      return stored("late");
    });
    await scope.start([named("private.txt")], { apply });
    expect(apply).not.toHaveBeenCalled();
    expect(scope.getSnapshot()).toMatchObject({ busy: false, count: 0, names: [], errors: [] });
  });

  it("rejects a replaced session while the file picker is open, including sign-in as the same account", async () => {
    const scope = makeScope();
    let select!: (files: File[]) => void;
    const operation = scope.start(
      () =>
        new Promise((resolve) => {
          select = resolve;
        }),
      { apply },
    );
    await changingSession(async () => {});
    select([named("private.txt")]);
    await operation;
    expect(sentNames()).toEqual([]);
    expect(scope.getSnapshot()).toMatchObject({ busy: false, count: 0, errors: [] });
  });

  it("locks on confirmed page access loss until the same destination can be edited again", async () => {
    const scope = makeScope("row", "database");
    post.mockImplementation(quota);
    await scope.start([named("private.txt")], { apply, applyFileCell });
    pages.row = response({ page: { id: "row", role: "viewer" } });
    await scope.recheck();
    await scope.retry();
    await scope.discard();
    const other = makeScope("another-page");
    await other.recheck();
    await other.retry();
    expect(sentNames()).toEqual(["private.txt"]);
    expect(scope.getSnapshot()).toMatchObject({ count: 0, names: [], locked: true, canDiscard: false });
    expect(records.size).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(applyFileCell).not.toHaveBeenCalled();
    delete pages.row;
    await scope.recheck();
    expect(scope.getSnapshot()).toMatchObject({ names: ["private.txt"], locked: false });
  });

  it("uses the row share without reading its database and validates the specific file column", async () => {
    const scope = makeScope("row", "database");
    pages.database = response({ error: "not_found" }, 404);
    post.mockImplementationOnce(quota);
    await scope.start([named("private.txt")], { apply, applyFileCell });
    expect(scope.getSnapshot().count).toBe(1);
    pages["/api/databases/database/rows/row"] = response({ row: { id: "row" }, role: "editor", properties: [{ id: "file", type: "text" }] });
    await scope.retry();
    expect(sentNames()).toEqual(["private.txt"]);
    expect(scope.getSnapshot().count).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect(applyFileCell).not.toHaveBeenCalled();
  });

  it("retains file-cell bytes without falling back when the server refuses multipart row uploads", async () => {
    const scope = makeScope("row", "database");
    post.mockImplementationOnce(() => response({ error: "invalid_input" }, 400));
    await scope.start([named("private.txt")], { apply, applyFileCell });
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[0]).toMatch(/^\/api\/databases\/database\/rows\/row\?propertyId=file&uploadId=/);
    expect(scope.getSnapshot()).toMatchObject({ names: ["private.txt"], canRetry: true });
    expect(apply).not.toHaveBeenCalled();
    expect(applyFileCell).not.toHaveBeenCalled();
  });

  it("retries a held Files-cell selection with the acknowledged upload ID and without calling the source again", async () => {
    const scope = makeScope("row", "database");
    const picked = vi.fn(async (_signal: AbortSignal) => [named("source.txt")]);
    post.mockImplementationOnce((path) => response({ fileUpload: { id: new URL(path, location.origin).searchParams.get("uploadId") } }));
    applyFileCell.mockRejectedValueOnce(new TypeError("Lost commit response"));
    await scope.start(picked, { applyFileCell });
    expect(picked).toHaveBeenCalledOnce();
    expect(scope.getSnapshot()).toMatchObject({ names: ["source.txt"], canRetry: true });
    const held = [...records.values()][0]!;
    expect(await held.blob.text()).toBe("abc");
    expect(held.fileCellUpload?.prepared).toBe(true);

    await scope.retry();
    expect(picked).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    expect(applyFileCell.mock.calls).toEqual([
      [[held.fileCellUpload!.id], expect.any(AbortSignal)],
      [[held.fileCellUpload!.id], expect.any(AbortSignal)],
    ]);
    expect(records.size).toBe(0);
  });

  it("checks access again before each further Files-cell upload of a retry", async () => {
    const scope = makeScope("row", "database");
    const prepared = (path: string) => response({ fileUpload: { id: new URL(path, location.origin).searchParams.get("uploadId") } });
    post.mockImplementationOnce(quota).mockImplementationOnce(quota);
    await scope.start(["first.txt", "second.txt"].map(named), { applyFileCell });
    expect(scope.getSnapshot()).toMatchObject({ count: 2, quota: true });

    // Access ends while the first file is on its way: the second one never leaves the device.
    post.mockImplementationOnce((path) => {
      pages.row = response({ error: "not_found" }, 404);
      return prepared(path);
    });
    await scope.retry();
    expect(sentNames()).toEqual(["first.txt", "second.txt", "first.txt"]);
    expect(applyFileCell).not.toHaveBeenCalled();
    expect(scope.getSnapshot()).toMatchObject({ names: [], locked: true, canRetry: false, canDiscard: false });
    expect([...records.values()].map(({ name, sendingUntil }) => [name, sendingUntil])).toEqual([
      ["first.txt", undefined],
      ["second.txt", undefined],
    ]);

    delete pages.row;
    await scope.recheck();
    post.mockImplementationOnce(prepared);
    await scope.retry();
    // The first one was already accepted, so only the second is sent.
    expect(sentNames().slice(3)).toEqual(["second.txt"]);
    expect(records.size).toBe(0);
  });

  it("still treats a Files-cell upload as refused by storage after a rate limit", async () => {
    vi.useFakeTimers();
    const recheck = vi.spyOn(clientPolicy, "recheckStorage");
    try {
      const scope = makeScope("row", "database");
      post
        .mockImplementationOnce(quotaFor("pool_limit"))
        .mockImplementationOnce(() => response({ error: "too_many_requests", retryAfterSeconds: 30 }, 429))
        .mockImplementationOnce(quotaFor("pool_limit"));
      await scope.start([named("private.txt")], { applyFileCell });
      await scope.retry();
      expect(scope.getSnapshot()).toMatchObject({ quota: true, quotaReason: "pool_limit", canRetry: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await scope.retry();
      expect(sentNames()).toHaveLength(3);
      expect(recheck).toHaveBeenCalledTimes(2);
    } finally {
      recheck.mockRestore();
    }
  });

  it("keeps a refusal while the server is unreachable and requires live access before a retry", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quota).mockImplementationOnce(() => stored("saved"));
    await scope.start([named("private.txt")], { apply });
    scope.invalidate();
    expect(scope.getSnapshot()).toMatchObject({ count: 0, names: [], locked: true });
    pages.page = new Response(JSON.stringify({ page: { id: "page", role: "editor" } }), {
      headers: { "content-type": "application/json", "x-nibloft-offline": "1" },
    });
    await scope.recheck();
    await scope.retry();
    expect(sentNames()).toEqual(["private.txt"]);
    expect(scope.getSnapshot()).toMatchObject({ count: 0, names: [], locked: true });
    delete pages.page;
    await scope.recheck();
    await scope.retry();
    expect(sentNames()).toEqual(["private.txt", "private.txt"]);
  });

  it("holds a retained upload if the attachment endpoint denies access after preflight", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quota).mockImplementationOnce(() => response({ error: "not_found" }, 404));
    await scope.start([named("private.txt")], { apply });
    await scope.retry();
    await scope.retry();
    expect(sentNames()).toEqual(["private.txt", "private.txt"]);
    expect(scope.getSnapshot()).toMatchObject({ count: 0, locked: true, canDiscard: false });
    expect(records.size).toBe(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("does not bypass Retry-After or send automatically when the deadline arrives", async () => {
    vi.useFakeTimers();
    const scope = makeScope();
    post
      .mockImplementationOnce(quota)
      .mockImplementationOnce(() => response({ error: "too_many_requests", retryAfterSeconds: 30 }, 429))
      .mockImplementationOnce(() => stored("saved"));
    await scope.start([named("private.txt")], { apply });
    await scope.retry();
    const ready = vi.fn();
    const cancel = atRetryDeadline(scope.getSnapshot().retryAt!, ready);
    await vi.advanceTimersByTimeAsync(29_999);
    await scope.retry();
    expect(ready).not.toHaveBeenCalled();
    expect(sentNames()).toEqual(["private.txt", "private.txt"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toHaveBeenCalledOnce();
    expect(sentNames()).toEqual(["private.txt", "private.txt"]);
    await scope.retry();
    expect(apply).toHaveBeenCalledOnce();
    cancel();
  });

  it("does not replay a timed-out POST with an unknown outcome and keeps untouched refusals", async () => {
    vi.useFakeTimers();
    const scope = makeScope();
    post
      .mockImplementationOnce(quota)
      .mockImplementationOnce(quota)
      .mockImplementationOnce(
        (_path, _file, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      )
      .mockImplementationOnce(() => stored("other"));
    await scope.start([named("ambiguous"), named("other")], { apply });
    const retry = scope.retry();
    await vi.advanceTimersByTimeAsync(300_000);
    await retry;
    await scope.recheck();
    expect(scope.getSnapshot()).toMatchObject({ busy: false, count: 2, names: ["ambiguous", "other"], uncertain: true });
    await scope.retry();
    expect(sentNames()).toEqual(["ambiguous", "other", "ambiguous", "other"]);
    expect(apply).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: "other" })]);
  });

  it("restores original bytes after navigation and session replacement without automatically posting", async () => {
    const original = makeScope();
    const file = new File(["held bytes"], "report.bin", { type: "application/octet-stream", lastModified: 145 });
    post.mockImplementationOnce(quota).mockImplementationOnce(() => stored("saved"));
    await original.start([file], { apply, kind: "card-image" });
    original.reset();
    await changingSession(async () => {});
    const restored = makeScope();
    await restored.recheck();
    expect(restored.getSnapshot()).toMatchObject({ names: ["report.bin"], restored: true, canRetry: true, canDiscard: true });
    expect(sentNames()).toEqual(["report.bin"]);
    await restored.retry();
    const [path, retry] = post.mock.calls[1]!;
    expect(path).toBe("/api/pages/page/attachments?kind=card-image");
    expect(await retry.text()).toBe("held bytes");
    expect(retry.type).toBe(file.type);
    expect(retry.lastModified).toBe(145);
    expect(records.size).toBe(0);
  });

  it("keeps the files of the page's list apart from those of its text", async () => {
    const list = () => createUploadRecovery({ pageId: "page", owner: "alice", ownsSession: () => true, list: true, restore: () => ({ apply }), journal });
    post.mockImplementation(quota);
    const first = list();
    await first.start([named("for the list.txt")], { apply });
    first.reset();
    const [text, again] = [makeScope(), list()];
    await Promise.all([text.recheck(), again.recheck()]);
    expect([text.getSnapshot().names, again.getSnapshot().names]).toEqual([[], ["for the list.txt"]]);
    // Nothing to say about a lost place: the list has none.
    expect(again.getSnapshot().restored).toBe(false);
  });

  it("keeps revoked bytes unread until a live check for that account, instance and workspace succeeds", async () => {
    const original = makeScope();
    post.mockImplementation(quota);
    await original.start([named("owner only")], { apply });
    original.reset();
    read.mockClear();

    const restored = makeScope();
    serverUser = "bob";
    await restored.recheck();
    expect(read).not.toHaveBeenCalled();
    expect(restored.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false });
    serverUser = "alice";
    pages.page = response({ page: { id: "page", role: "editor", locked: false, workspaceId: "other-space" } });
    await restored.recheck();
    expect(restored.getSnapshot().names).toEqual([]);
    delete pages.page;

    instanceId = "b".repeat(32);
    await restored.recheck();
    expect(restored.getSnapshot().names).toEqual([]);
    vi.stubGlobal("location", { origin: "https://other.example.test" });
    const anotherOrigin = makeScope();
    await anotherOrigin.recheck();
    expect(anotherOrigin.getSnapshot().names).toEqual([]);
    expect(records.size).toBe(1);

    instanceId = "a".repeat(32);
    await restored.recheck();
    expect(restored.getSnapshot().names).toEqual(["owner only"]);
  });

  it("rechecks before discard and retains the file if the current permission is stale", async () => {
    const scope = makeScope();
    post.mockImplementation(quota);
    await scope.start([named("owner only")], { apply });
    pages.page = response({ error: "not_found" }, 404);
    await scope.discard();
    expect(scope.getSnapshot()).toMatchObject({ names: [], canDiscard: false, locked: true });
    expect(records.size).toBe(1);
    delete pages.page;
    await scope.recheck();
    await scope.discard();
    expect(records.size).toBe(0);
  });

  it("ignores an authorized read that finishes after invalidation", async () => {
    const scope = makeScope();
    post.mockImplementation(quota);
    await scope.start([named("owner only")], { apply });
    let finish!: (entries: HeldUpload[]) => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          entered();
        }),
    );
    const refresh = scope.recheck();
    await reading;
    scope.invalidate();
    finish([...records.values()]);
    await refresh;
    expect(scope.getSnapshot()).toMatchObject({ names: [], canRetry: false, canDiscard: false, locked: true });
    expect(records.size).toBe(1);
  });

  it("uses the journal revision to reject a duplicate retry from a second mounted view", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(quota).mockImplementationOnce(() => stored("saved"));
    await scope.start([named("only once")], { apply });
    scope.reset();
    const first = makeScope();
    const second = makeScope();
    await Promise.all([first.recheck(), second.recheck()]);
    await Promise.all([first.retry(), second.retry()]);
    expect(sentNames()).toEqual(["only once", "only once"]);
    expect(apply).toHaveBeenCalledOnce();
    expect(records.size).toBe(0);
  });

  it("warns about volatile bytes if IndexedDB is unavailable and releases them on verified discard", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const scope = createUploadRecovery({ pageId: "page", owner: "alice", ownsSession: () => owner === "alice" });
    post.mockImplementation(quota);
    await scope.start([named("memory only")], { apply });
    expect(scope.getSnapshot()).toMatchObject({ names: ["memory only"], temporary: true });
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    await scope.discard();
    expect(scope.getSnapshot()).toMatchObject({ count: 0, temporary: false });
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("retains the selection in memory when the IndexedDB write aborts on quota", async () => {
    const transaction = vi.fn((_store: string, mode: string) => {
      const tx = {
        error: new DOMException("Browser storage is full", "QuotaExceededError"),
        onabort: () => {},
        oncomplete: () => {},
        objectStore: () => ({
          add: () => queueMicrotask(() => tx.onabort()),
          index: () => ({
            getAll: () => {
              const request = { result: [], onsuccess: () => {} };
              queueMicrotask(() => {
                request.onsuccess();
                tx.oncomplete();
              });
              return request;
            },
          }),
        }),
      };
      expect(["readonly", "readwrite"]).toContain(mode);
      return tx;
    });
    const db = { transaction, onversionchange: () => {}, close: vi.fn() };
    vi.stubGlobal("indexedDB", {
      open() {
        const request = { result: db, onsuccess: () => {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });
    const scope = createUploadRecovery({ pageId: "page", owner: "alice", ownsSession: () => owner === "alice" });
    post.mockImplementation(quota);
    try {
      await scope.start([named("storage full")], { apply });
      expect(transaction).toHaveBeenCalledWith("uploads", "readwrite", { durability: "strict" });
      expect(scope.getSnapshot()).toMatchObject({ names: ["storage full"], temporary: true });
      await scope.discard();
      expect(scope.getSnapshot()).toMatchObject({ count: 0, temporary: false });
    } finally {
      db.onversionchange();
    }
  });

  it("keeps an access-refused file and untouched selections private without replaying on restore", async () => {
    const scope = makeScope();
    post.mockImplementationOnce(() => response({ error: "not_found" }, 404));
    await scope.start([named("refused"), named("untouched")], { apply });
    expect(scope.getSnapshot()).toMatchObject({ locked: true, names: [], canRetry: false });
    expect(records.size).toBe(2);
    expect(sentNames()).toEqual(["refused"]);
    await scope.recheck();
    expect(scope.getSnapshot().names).toEqual(["refused", "untouched"]);
    expect(sentNames()).toEqual(["refused"]);
  });

  it("maps a document insertion while editing and refuses an insertion whose anchor was removed", async () => {
    const scope = makeScope();
    let transaction!: (event: EditorEvents["transaction"]) => void;
    const insertContentAt = vi.fn();
    const editor = {
      isEditable: true,
      isDestroyed: false,
      state: { selection: { from: 6 } },
      on: (_name: string, fn: typeof transaction) => {
        transaction = fn;
      },
      off: vi.fn(),
      commands: { insertContentAt },
    } as unknown as Editor;
    const edit = (pos: number, deletedAcross = false) =>
      transaction({
        transaction: { mapping: { mapResult: () => ({ pos, deletedAcross }) } },
      } as unknown as EditorEvents["transaction"]);

    editorUploads.set(editor, { pageId: "page", recovery: scope });
    post
      .mockImplementationOnce(quota)
      .mockImplementationOnce(() => stored("saved"))
      .mockImplementationOnce(quota);
    await insertFiles(editor, "page", [named("kept")]);
    edit(9);
    await scope.retry();
    expect(insertContentAt).toHaveBeenCalledExactlyOnceWith(9, expect.any(Array));
    await insertFiles(editor, "page", [named("removed")]);
    edit(3, true);
    await scope.retry();
    expect(sentNames()).toEqual(["kept", "kept", "removed"]);
    expect(scope.getSnapshot()).toMatchObject({ count: 1, names: ["removed"], restored: true });
  });
});
