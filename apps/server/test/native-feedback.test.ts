import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import tmp from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { createSession } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { users } from "../src/db/schema.js";

const base = "/api/feedback/v1";
const appOrigin = "https://app.example.test";
const landing = "https://example.test";
const bridgeSecret = "bridge-01234567890123456789012345";
const webhookSecret = "webhook-012345678901234567890123";
const postId = `post_${"1".repeat(26)}`;
const commentId = `post_comment_${"2".repeat(26)}`;
const date = "2026-01-01T10:00:00.000Z";
const board = { id: "board", slug: "ideas", name: "Ideas" };
const item = { id: postId, title: "A public idea", body: "Test fixture", board, status: null, voteCount: 1,
  commentCount: 0, createdAt: date, updatedAt: date, eta: null, commentsLocked: false, tags: [], authorName: "Member",
  privateData: "must not reach a client" };
const settings = { APP_URL: appOrigin, FEEDBACK_ENABLED: "true", FEEDBACK_QUACKBACK_ORIGIN: "https://upstream.example.test",
  FEEDBACK_BRIDGE_SECRET: bridgeSecret, FEEDBACK_IDENTITY_SECRET: "identity-012345678901234567890123", FEEDBACK_LANDING_ORIGIN: landing,
  FEEDBACK_WEBHOOK_SECRET: webhookSecret, FEEDBACK_TICKET_KEY: "test-key" };
const bindings = new Map<string, string>();
const browser = (cookie = "", origin = appOrigin) => ({
  origin, cookie, "x-nibloft-feedback": "1", "x-feedback-session": bindings.get(cookie) ?? "",
});

let app: FastifyInstance;
let dataDir: string;
let alice: string;
let bob: string;
let canRead: boolean;
let online: boolean;
let loseTicketReply: boolean;
let featureModerated: boolean;
const voteState = new Set<string>();
const receipts = new Map<string, string>();
let calls: string[];

function account(id: string, verified: boolean) {
  app.db.insert(users).values({ id, name: id, email: `${id}@example.test`, emailVerified: verified, passwordHash: "test", role: "member" }).run();
  return `nibloft_session=${createSession(app.db, id).token}`;
}

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(tmp.tmpdir(), "nibloft-feedback-test-"));
  app = await buildApp({ db: openDb(":memory:"), config: loadConfig({ ...settings, DATA_DIR: dataDir }) });
  alice = account("alice", true);
  bob = account("bob", false);
  bindings.clear();
  for (const cookie of [alice, bob]) {
    const response = await app.inject({ url: `${base}/session`, headers: { cookie } });
    bindings.set(cookie, response.json().sessionBinding);
  }
  calls = [];
  canRead = true;
  online = true;
  loseTicketReply = false;
  featureModerated = true;
  voteState.clear();
  receipts.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(settings.FEEDBACK_QUACKBACK_ORIGIN);
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("cookie")).toBeNull();
    if (url.pathname === "/api/v1/files") return Response.json({ data: { fileId: `file_${"0".repeat(26)}` } });
    expect(headers.get("authorization")).toBe(`Bearer ${bridgeSecret}`);
    const data = JSON.parse(String(init.body));
    calls.push(data.op);
    if (!online) throw new Error("offline");
    if (data.op === "health") return Response.json({
      ready: true, version: "v0.18.0", heldStatusEvent: "post.status_notice",
      ...(featureModerated ? { featureBoard: { slug: board.slug, signedPostsRequireApproval: true, commentsRequireApproval: false } } : {}),
    });
    if (data.op === "posts") return Response.json({ items: canRead ? [item] : [], nextCursor: null, boards: [board], statuses: [], tags: [] });
    if (data.op === "visible-comments") return Response.json({ ids: canRead ? [commentId] : [] });
    if (data.op === "submission-states") return Response.json({ closed: [] });
    if (data.op === "bulk") return Response.json({ items: canRead ? [item] : [] });
    if (data.op === "publication") return Response.json({ post: canRead ? item : null, commentPublic: canRead });
    if (["detail", "state", "vote", "comment"].includes(data.op) && !canRead) {
      return Response.json({}, { status: 404, headers: { "x-nibloft-feedback": "1" } });
    }
    if (data.op === "detail") return Response.json(item);
    if (data.op === "vote") {
      if (data.set) voteState.add(data.actor);
      else voteState.delete(data.actor);
    }
    if (["state", "vote"].includes(data.op)) return Response.json({ voted: voteState.has(data.actor), voteCount: 1 + voteState.size });
    if (data.op === "feature") {
      receipts.set(data.receipt, postId);
      return Response.json({ id: postId, pending: true });
    }
    if (data.op === "comment") return Response.json({ state: "pending", id: commentId });
    if (data.op === "ticket") {
      receipts.set(data.receipt, "ticket_private");
      if (loseTicketReply) throw new Error("response lost after commit");
      return Response.json({ id: "ticket_private" });
    }
    throw new Error(`Unknown fixture operation ${data.op}`);
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("native feedback", () => {
  it("reports readiness only for an adapter that verifies feature-board moderation", async () => {
    const url = `${base}/readiness`;
    const ready = await app.inject({ url });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ready: true, version: "v0.18.0" });
    featureModerated = false;
    expect((await app.inject({ url })).statusCode).toBe(503);
  });

  it("keeps public reads anonymous and exposes credentialed CORS only on the feedback API", async () => {
    const publicResponse = await app.inject({ url: `${base}/posts`, headers: { origin: landing } });
    expect(publicResponse.statusCode).toBe(200);
    expect(publicResponse.headers).toMatchObject({ "access-control-allow-origin": landing,
      "access-control-allow-credentials": "true", "cache-control": "private, no-store" });
    expect(publicResponse.json().items[0].privateData).toBeUndefined();
    const preflight = await app.inject({ method: "OPTIONS", url: `${base}/posts/${postId}/vote`, headers: {
      origin: landing, "access-control-request-method": "PUT", "access-control-request-headers": "x-nibloft-feedback", } });
    expect(preflight.statusCode).toBe(204);
    expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: browser(alice, landing) })).statusCode).toBe(403);
    const refused = await app.inject({ method: "PUT", url: `${base}/posts/${postId}/vote`, headers: browser(alice, "https://other.example.test") });
    expect(refused.statusCode).toBe(403);
    expect(refused.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/vote`, headers: { cookie: alice, origin: appOrigin } })).statusCode).toBe(403);
  });

  it("requires a verified account and constrains sign-in return targets", async () => {
    const target = `${landing}/de/resources/feedback/${postId}?q=test#feedback-submit`;
    const session = await app.inject({ url: `${base}/session?returnTo=${encodeURIComponent(target)}`, headers: { cookie: alice } });
    expect(session.json()).toMatchObject({ enabled: true, signedIn: true, canParticipate: true });
    expect(new URL(session.json().signInUrl).searchParams.get("returnTo")).toBe(target);
    const allowed = await app.inject({ url: `${base}/return?returnTo=${encodeURIComponent(target)}`, headers: { cookie: alice } });
    expect(allowed.headers.location).toBe(target);
    for (const url of ["//evil.example.test/feedback", `${landing}.evil.test/resources/feedback`, `${landing}/resources/other`, `${landing}/resources/feedback/%2e%2e`]) {
      const denied = await app.inject({ url: `${base}/return?returnTo=${encodeURIComponent(url)}`, headers: { cookie: alice } });
      expect(denied.headers.location).toBe(`${appOrigin}/feedback`);
    }
    expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/vote`, headers: browser("nibloft_signed_in=1") })).json().error).toBe("sign_in_required");
    expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/vote`, headers: browser(bob) })).json().error).toBe("email_verification_required");
  });

  it("requires the originating session for mutations and private reads on both origins", async () => {
    const url = `${base}/posts/${postId}/vote`;
    const first = await app.inject({ url: `${base}/session`, headers: browser(alice, landing) });
    const binding = first.json().sessionBinding;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect((await app.inject({ url: `${base}/session` })).json().sessionBinding).toBeNull();
    for (const origin of [appOrigin, landing]) {
      const stale = { ...browser(bob, origin), "x-feedback-session": binding };
      for (const [method, path] of [["PUT", url], ["POST", `${base}/attachments`], ["GET", `${base}/submissions`],
        ["GET", `${base}/posts/${postId}/state`]] as const) {
        const response = await app.inject({ method, url: path, headers: stale });
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toBe("feedback_session_changed");
      }
      const missingBinding = { origin, cookie: alice, "x-nibloft-feedback": "1" };
      expect((await app.inject({ method: "PUT", url, headers: missingBinding })).statusCode).toBe(409);
      expect((await app.inject({ url: `${base}/submissions`, headers: missingBinding })).statusCode).toBe(409);
    }
    expect((await app.inject({ method: "PUT", url, headers: { ...browser(alice, landing), "x-feedback-session": binding } })).statusCode).toBe(200);
    const replacementCookie = `nibloft_session=${createSession(app.db, "alice").token}`;
    expect((await app.inject({ url: `${base}/submissions`, headers: { cookie: replacementCookie, "x-feedback-session": binding } })).statusCode).toBe(409);
    expect((await app.inject({ url: `${base}/posts`, headers: { cookie: bob, "x-feedback-session": binding } })).statusCode).toBe(200);
  });

  it("checks the app account and issues its binding in the same request", async () => {
    const url = `${base}/session`;
    const first = await app.inject({ url, headers: { cookie: alice, "x-feedback-account": "alice" } });
    expect(first.json().sessionBinding).toBe(bindings.get(alice));
    const switched = await app.inject({ url, headers: { cookie: bob, "x-feedback-account": "alice" } });
    expect(switched.statusCode).toBe(409);
    expect(switched.json()).toMatchObject({ error: "feedback_session_changed" });
    const crossOrigin = await app.inject({ url, headers: { cookie: alice, origin: landing, "x-feedback-account": "alice" } });
    expect(crossOrigin.statusCode).toBe(403);
  });

  it("keeps current votes separate per user and never changes a hidden post", async () => {
    app.db.update(users).set({ emailVerified: true }).where(eq(users.id, "bob")).run();
    const url = `${base}/posts/${postId}`;
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: "PUT", url: `${url}/vote`, headers: browser(alice) })).json()).toEqual({ voted: true, voteCount: 2, following: false });
    expect((await app.inject({ url: `${url}/state`, headers: browser(bob) })).json().voted).toBe(false);
    expect((await app.inject({ method: "DELETE", url: `${url}/vote`, headers: browser(alice) })).json().voted).toBe(false);
    canRead = false;
    expect((await app.inject({ url })).statusCode).toBe(404);
    expect((await app.inject({ method: "PUT", url: `${url}/vote`, headers: browser(alice) })).statusCode).toBe(404);
    expect(voteState.size).toBe(0);
  });

  it("normalizes and isolates bug images and retries a ticket without duplicating it", async () => {
    app.db.update(users).set({ emailVerified: true }).where(eq(users.id, "bob")).run();
    const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: "red" } }).png().toBuffer();
    const boundary = "nibloft-test-boundary";
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const upload = await app.inject({ method: "POST", url: `${base}/attachments`, headers: { ...browser(alice), "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
    expect(upload.statusCode, upload.body).toBe(201);
    const id = upload.json().attachment.id;
    expect(upload.json().attachment.name).toBe("screenshot.png");
    expect((await app.inject({ url: `${base}/attachments/${id}`, headers: { cookie: alice } })).statusCode).toBe(409);
    expect((await app.inject({ url: `${base}/attachments/${id}`, headers: browser(alice) })).headers["content-disposition"])
      .toBe('attachment; filename="screenshot.png"');
    expect((await app.inject({ url: `${base}/attachments/${id}`, headers: browser(bob) })).statusCode).toBe(404);
    const headers = { ...browser(alice), "idempotency-key": randomUUID() };
    const body = { kind: "bug", title: "Private report", body: "Details", attachmentIds: [id] };
    loseTicketReply = true;
    expect((await app.inject({ method: "POST", url: `${base}/submissions`, headers, payload: body })).statusCode).toBe(503);
    loseTicketReply = false;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
    const interrupted = await app.inject({ url: `${base}/submissions`, headers: browser(alice) });
    const saved = interrupted.json().items[0];
    expect(saved.deliveryPending).toBe(true);
    const retry = await app.inject({ method: "POST", url: `${base}/submissions/${saved.id}/retry`, headers: browser(alice) });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().submission.deliveryPending).toBe(false);
    const submission = retry.json().submission;
    expect(receipts.size).toBe(1);
    expect(submission).toMatchObject({ postId: null, kind: "bug", attachments: [{ id }] });
    expect((await app.inject({ url: `${base}/submissions/${submission.id}`, headers: browser(bob) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `${base}/submissions`, headers, payload: { ...body, title: "New title" } })).statusCode).toBe(409);
    app.db.delete(users).where(eq(users.id, "alice")).run();
    expect((await app.inject({ url: `${base}/submissions/${submission.id}`, headers: browser(alice) })).statusCode).toBe(401);
    expect(app.db.$client.prepare("SELECT count(*) AS count FROM feedback_attachments").get()).toEqual({ count: 0 });
  });

  it("verifies webhooks from their raw body and deduplicates notifications", async () => {
    expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/follow`, headers: browser(alice) })).statusCode).toBe(200);
    const send = async (id: string, isPrivate: boolean, valid = true) => {
      const payload = JSON.stringify({ id, type: "comment.created", createdAt: new Date(Date.now() + 1000).toISOString(),
        data: { post: { id: postId }, comment: { id: commentId, isPrivate } } });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const digest = createHmac("sha256", webhookSecret).update(`${timestamp}.${valid ? payload : "other"}`).digest("hex");
      return app.inject({ method: "POST", url: `${base}/webhook`, payload, headers: { "content-type": "application/json",
        "x-quackback-timestamp": timestamp, "x-quackback-signature": `sha256=${digest}` } });
    };
    expect((await send("invalid", false, false)).statusCode).toBe(401);
    expect((await send("private", true)).statusCode).toBe(204);
    expect((await send("valid", false)).statusCode).toBe(204);
    expect((await send("valid", false)).statusCode).toBe(204);
    const show = () => app.inject({ url: `${base}/notifications`, headers: browser(alice) });
    expect((await show()).json()).toMatchObject({ items: [{ href: `/feedback/${postId}`, kind: "comment" }], unreadCount: 1 });
    expect((await app.inject({ method: "POST", url: `${base}/notifications/read-all`, headers: browser(alice) })).statusCode).toBe(204);
    expect((await show()).json().unreadCount).toBe(0);
    canRead = false;
    expect((await show()).json().items).toEqual([]);
  });

  it("gives comments-only and status followers one notice each for the same paired event", async () => {
    app.db.update(users).set({ emailVerified: true }).where(eq(users.id, "bob")).run();
    for (const cookie of [alice, bob]) {
      expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/follow`, headers: browser(cookie) })).statusCode).toBe(200);
    }
    await app.inject({ method: "PATCH", url: `${base}/preferences`, headers: browser(alice), payload: { status: false } });
    for (const type of ["comment.created", "post.status_notice"]) {
      const payload = JSON.stringify({ id: type, type, createdAt: new Date(Date.now() + 1000).toISOString(),
        data: { post: { id: postId }, comment: { id: commentId, isPrivate: false }, postedWithStatusChange: type === "comment.created" } });
      const time = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", webhookSecret).update(`${time}.${payload}`).digest("hex");
      const result = await app.inject({ method: "POST", url: `${base}/webhook`, payload, headers: { "content-type": "application/json",
        "x-quackback-timestamp": time, "x-quackback-signature": `sha256=${signature}` } });
      expect(result.statusCode).toBe(204);
    }
    const received = async (cookie: string) => (await app.inject({ url: `${base}/notifications`, headers: browser(cookie) })).json();
    const comments = await received(alice);
    const status = await received(bob);
    expect(comments.items.map((row: { kind: string }) => row.kind)).toEqual(["comment"]);
    expect(status.items.map((row: { kind: string }) => row.kind)).toEqual(["status"]);
  });

  it("only sends follower notices for immediate or finalized status changes", async () => {
    expect((await app.inject({ method: "PUT", url: `${base}/posts/${postId}/follow`, headers: browser(alice) })).statusCode).toBe(200);
    const send = async (id: string, type: string, flags: Record<string, boolean>) => {
      const payload = JSON.stringify({ id, type, createdAt: new Date(Date.now() + 1000).toISOString(),
        data: { post: { id: postId }, ...flags } });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", webhookSecret).update(`${timestamp}.${payload}`).digest("hex");
      return app.inject({ method: "POST", url: `${base}/webhook`, payload, headers: { "content-type": "application/json",
        "x-quackback-timestamp": timestamp, "x-quackback-signature": `sha256=${signature}` } });
    };
    const read = async () => (await app.inject({ url: `${base}/notifications`, headers: browser(alice) })).json();
    for (const id of ["quieted", "undone", "first-move", "last-move"]) {
      expect((await send(id, "post.status_changed", { followersToldSeparately: true })).statusCode).toBe(204);
    }
    expect((await send("quiet", "post.status_changed", { notifySubscribers: false })).statusCode).toBe(204);
    expect((await read()).items).toEqual([]);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await send("finalized", "post.status_notice", {})).statusCode).toBe(204);
    }
    expect((await read()).items.map((item: { kind: string }) => item.kind)).toEqual(["status"]);
    expect((await send("immediate", "post.status_changed", {})).statusCode).toBe(204);
    expect((await read()).unreadCount).toBe(2);
  });

  it("does not cache public answers through an upstream outage", async () => {
    expect((await app.inject({ url: `${base}/posts` })).statusCode).toBe(200);
    online = false;
    const failure = await app.inject({ url: `${base}/posts` });
    expect(failure.json().error).toBe("feedback_unavailable");
    expect(failure.headers["cache-control"]).toBe("private, no-store");
    expect((await app.inject({ url: `${base}/posts` })).statusCode).toBe(503);
    expect(calls).toEqual(["posts", "posts"]);
  });
});
