import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { discussionItems, downloadFeedbackFile, feedbackAccountRequest, feedbackItemPath, feedbackPagesOptions, feedbackRequest, feedbackReturnPath, retryFeedbackPages, uploadFeedbackFile, validFeedbackFile, type Page } from "../src/feedback/api";

vi.mock("../src/lib/session", () => ({ getSessionUser: () => ({ id: "alice" }) }));
afterEach(() => vi.unstubAllGlobals());

const access = () => ({ account: "alice", binding: "a".repeat(64), stamp: "", onChanged: vi.fn() });

it("uses session credentials and prevents browser caching on feedback writes", async () => {
  const send = vi.fn().mockResolvedValueOnce(Response.json({ voted: true }));
  vi.stubGlobal("fetch", send);
  const captured = access();
  await expect(feedbackAccountRequest(captured, "/posts/idea/vote", { method: "PUT" })).resolves.toEqual({ voted: true });
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe("/api/feedback/v1/posts/idea/vote");
  expect(options).toMatchObject({ method: "PUT", credentials: "same-origin", cache: "no-store", redirect: "error" });
  expect(new Headers(options.headers).get("x-nibloft-feedback")).toBe("1");
  expect(new Headers(options.headers).get("x-feedback-session")).toBe(captured.binding);
});

it("does not send a private operation when the tab's account and the live cookie disagree", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  const captured = { ...access(), account: "bob" };
  await expect(feedbackAccountRequest(captured, "/submissions")).rejects.toMatchObject({ status: 409, code: "feedback_session_changed" });
  expect(send).not.toHaveBeenCalled();
  expect(captured.onChanged).toHaveBeenCalledOnce();
});

it("keeps the original binding when the cookie changes outside the tab's session lock", async () => {
  const captured = access();
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ attachment: { id: "file" } }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ error: "feedback_session_changed" }, { status: 409 }));
  vi.stubGlobal("fetch", send);
  await uploadFeedbackFile(captured, new File(["sample"], "shot.png", { type: "image/png" }));
  await expect(feedbackAccountRequest(captured, "/submissions", { method: "POST", body: { attachmentIds: ["file"] } }))
    .rejects.toMatchObject({ code: "feedback_session_changed" });
  expect(send.mock.calls.map(([, options]) => new Headers(options.headers).get("x-feedback-session")))
    .toEqual([captured.binding, captured.binding]);
  expect(captured.onChanged).toHaveBeenCalledOnce();
});

it("uses the binding for private downloads", async () => {
  const captured = access();
  const send = vi.fn().mockResolvedValueOnce(new Response("fixture", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", send);
  const download = await downloadFeedbackFile(captured, "opaque/file");
  expect(download.type).toBe("image/png");
  expect(send.mock.calls[0]?.[0]).toBe("/api/feedback/v1/attachments/opaque%2Ffile");
  expect(new Headers(send.mock.calls[0]?.[1].headers).get("x-feedback-session")).toBe(captured.binding);
});

it("requires a live session and rejects offline feedback responses", async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(Response.json({}, { headers: { "x-nibloft-offline": "1" } }));
  vi.stubGlobal("fetch", send);
  await expect(feedbackAccountRequest(access(), "/submissions")).rejects.toMatchObject({ status: 0 });
  await expect(feedbackRequest("/posts")).rejects.toMatchObject({ status: 503 });
});

it("holds retries for the interval set by an unavailable endpoint", async () => {
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: "feedback_unavailable" }, { status: 503, headers: { "Retry-After": "5" } }));
  vi.stubGlobal("fetch", send);
  for (let i = 0; i < 2; i++) await expect(feedbackRequest("/posts/test-backoff")).rejects.toMatchObject({ status: 503 });
  expect(send).toHaveBeenCalledTimes(1);
});

describe("feedback pagination retry", () => {
  const filters = { q: "search + filter", board: "ideas", status: "planned", tag: "opaque/tag", sort: "new" };
  const page = (id: string, nextCursor: string | null) => Response.json({ items: [{ id }], nextCursor });
  const invalid = () => Response.json({ error: "invalid_input" }, { status: 400 });

  async function openBoard(...responses: Response[]) {
    const send = vi.fn<(url: string) => Promise<Response>>().mockRejectedValue(new Error("Unexpected request"));
    for (const response of responses) send.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", send);
    const client = new QueryClient();
    const options = feedbackPagesOptions<Page<{ id: string }>>(null, "/posts", filters, true, null);
    const observer = new InfiniteQueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    onTestFinished(() => {
      unsubscribe();
      client.clear();
    });
    await observer.refetch();
    return {
      client,
      observer,
      retry: () => retryFeedbackPages(client, options.queryKey, observer.getCurrentResult()),
      requests: () => send.mock.calls.map(([url]) => Object.fromEntries(new URL(url, "https://app.example.test").searchParams)),
    };
  }

  it("restarts only the filtered traversal after a cursor expires, then loads more with the fresh cursor", async () => {
    const { client, observer, retry, requests } = await openBoard(
      page("old-1", "second"),
      page("old-2", "expired"),
      invalid(),
      page("fresh-1", "fresh-cursor"),
      page("fresh-2", null),
    );
    const otherBoard = feedbackPagesOptions(null, "/posts", { ...filters, sort: "top" }, true, null);
    const otherData = { pages: [{ items: [], nextCursor: null }], pageParams: [""] };
    client.setQueryData(otherBoard.queryKey, otherData);
    await observer.fetchNextPage();
    const failed = await observer.fetchNextPage();
    expect(failed.isFetchNextPageError).toBe(true);
    expect(failed.error).toMatchObject({ status: 400, code: "invalid_input" });

    await retry();
    expect(requests()).toEqual([filters, { ...filters, cursor: "second" }, { ...filters, cursor: "expired" }, filters]);
    expect(observer.getCurrentResult().data).toEqual({ pages: [{ items: [{ id: "fresh-1" }], nextCursor: "fresh-cursor" }], pageParams: [""] });
    expect(client.getQueryData(otherBoard.queryKey)).toEqual(otherData);

    const more = await observer.fetchNextPage();
    expect(requests().at(-1)).toEqual({ ...filters, cursor: "fresh-cursor" });
    expect(more.data?.pages.flatMap(({ items }) => items)).toEqual([{ id: "fresh-1" }, { id: "fresh-2" }]);
  });

  it("retries a transient continuation error on the same page", async () => {
    const { observer, retry, requests } = await openBoard(
      page("first", "next"),
      Response.json({ error: "feedback_unavailable" }, { status: 503 }),
      page("second", null),
    );
    const failed = await observer.fetchNextPage();
    expect(failed.isFetchNextPageError).toBe(true);
    expect(failed.error).toMatchObject({ status: 503 });

    await retry();
    expect(requests()).toEqual([filters, { ...filters, cursor: "next" }, { ...filters, cursor: "next" }]);
    expect(observer.getCurrentResult().data?.pages.flatMap(({ items }) => items)).toEqual([{ id: "first" }, { id: "second" }]);
  });

  it("restarts after an invalid continuation on refetch and surfaces a page-one rejection without looping", async () => {
    const { observer, retry, requests } = await openBoard(
      page("first", "next"),
      page("second", null),
      page("refetch", "evicted"),
      invalid(),
      invalid(),
      page("recovered", null),
    );
    await observer.fetchNextPage();
    expect((await observer.refetch()).isRefetchError).toBe(true);

    await retry();
    expect(observer.getCurrentResult()).toMatchObject({ isError: true, isFetchNextPageError: false, error: { status: 400 } });
    expect(requests()).toEqual([filters, { ...filters, cursor: "next" }, filters, { ...filters, cursor: "evicted" }, filters]);

    await retry();
    expect(requests().slice(5)).toEqual([filters]);
    expect(observer.getCurrentResult().data?.pages[0]?.items).toEqual([{ id: "recovered" }]);
  });
});

describe("feedback paths and upload controls", () => {
  it("encodes opaque IDs and the entire landing sign-in return value", () => {
    expect(feedbackItemPath("/roadmap", "opaque/id?")).toBe("/roadmap/opaque%2Fid%3F");
    const destination = "https://nibloft.com/fr/resources/roadmap/item?board=ideas&q=one%20two";
    expect(new URL(feedbackReturnPath(destination), "https://app.example.test").searchParams.get("returnTo")).toBe(destination);
  });

  it("accepts bounded raster images and rejects active images and over-limit files", () => {
    expect(validFeedbackFile(new File(["sample"], "shot.png", { type: "image/png" }))).toBe(true);
    expect(validFeedbackFile(new File(["sample"], "shot.svg", { type: "image/svg+xml" }))).toBe(false);
    expect(validFeedbackFile(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "shot.webp", { type: "image/webp" }))).toBe(false);
  });
});


it("uses the latest authoritative discussion pages after rereads and outages", () => {
  const removed = { id: "removed", parentId: null, body: "Old", createdAt: "2026-01-01", authorName: null };
  const retained = { ...removed, id: "retained", body: "Still public" };
  const first = { items: [removed, retained], nextCursor: "opaque" };
  expect(discussionItems([first, { items: [retained], nextCursor: null }], false)).toEqual([removed, retained]);
  expect(discussionItems([{ items: [retained], nextCursor: null }], false)).toEqual([retained]);
  expect(discussionItems([first], true)).toEqual([]);
});
