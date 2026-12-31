// The files of a comment that is being written: sent at once, kept while the text goes and comes back, and gone from the
// server when no comment takes them.
import type { CommentFile } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addFile, filesSent, forgetFiles, knowFiles, retryFile, sentId, thatFit } from "../src/comments/files";

const answers: (() => Response | Promise<Response>)[] = [];
const calls: { url: string; method: string; body?: unknown; signal?: AbortSignal }[] = [];
const ok = (id: string) => () => Response.json({ file: { id, filename: "a.png", mimeType: "image/png", size: 1, url: `/api/comments/files/${id}`, width: 1, height: 1 } });
const no = (status: number, message: string) => () => Response.json({ error: "x", message }, { status });

beforeEach(() => {
  vi.stubGlobal("window", { dispatchEvent() {}, addEventListener() {} });
  vi.stubGlobal("location", new URL("https://notes.example/page/p"));
  vi.stubGlobal("fetch", async (url: string, { method = "GET", body, signal }: RequestInit = {}) => {
    calls.push({ url, method, body, signal: signal ?? undefined });
    return method === "DELETE" ? Response.json({ ok: true }) : answers.shift()!();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  calls.length = answers.length = 0;
});
const file = (name = "a.png", type = "image/png") => new File(["x"], name, { type });
const deleted = () => calls.filter(({ method }) => method === "DELETE").map(({ url }) => url);

it("sends each to the comments of its page, and knows it by the server's id from then on", async () => {
  answers.push(ok("one"));
  const key = addFile("p", file());
  expect(sentId(key)).toBeUndefined();
  expect(await filesSent([key])).toBe(true);
  expect(sentId(key)).toBe("one");
  expect(calls[0]).toMatchObject({ url: "/api/pages/p/comments/files", method: "POST" });
  expect((calls[0]!.body as FormData).get("file")).toMatchObject({ name: "a.png" });
  forgetFiles([key], ["one"]);
  expect(sentId(key)).toBeUndefined();
  expect(deleted()).toEqual([]);
});

it("holds the comment back while one failed, until it is tried again or taken out", async () => {
  answers.push(no(413, "Too large"), ok("two"), () => Promise.reject(new TypeError("Failed to fetch")));
  const key = addFile("p", file());
  expect(await filesSent([key])).toBe(false);
  expect(sentId(key)).toBeUndefined();
  retryFile(key);
  expect(await filesSent([key])).toBe(true);
  expect(sentId(key)).toBe("two");
  const other = addFile("p", file("b.pdf", "application/pdf"));
  expect(await filesSent([key, other])).toBe(false);
  expect(await filesSent([key])).toBe(true);
  forgetFiles([key, other]);
});

it("removes from the server what no comment took, also when it arrives later, but nothing of a comment that is only edited", async () => {
  answers.push(ok("used"), ok("unused"));
  const keys = [addFile("p", file()), addFile("p", file())];
  await filesSent(keys);
  let arrive!: (answer: Response) => void;
  answers.push(() => new Promise((resolve) => (arrive = resolve)));
  const late = addFile("p", file());
  knowFiles([{ id: "had", filename: "h", mimeType: "text/plain", size: 1, url: "/", width: null, height: null } satisfies CommentFile]);
  forgetFiles([...keys, late, "had"], ["used"]);
  expect(calls.at(-2)!.signal?.aborted ?? calls.some(({ signal }) => signal?.aborted)).toBe(true);
  arrive(ok("late")());
  await vi.waitFor(() => expect(deleted().sort()).toEqual(["/api/comments/files/late", "/api/comments/files/unused"]));
  expect(sentId("had")).toBe("had");
});

it("takes as many as a comment can still have", () => {
  const list = Array.from({ length: 4 }, () => file());
  expect([thatFit(list, 0), thatFit(list, 8), thatFit(list, 10), thatFit(list, 12)].map(({ length }) => length)).toEqual([4, 2, 0, 0]);
});
