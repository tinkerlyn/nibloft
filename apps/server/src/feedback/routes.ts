import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import sharp from "sharp";
import { z } from "zod";
import { findSessionUser, SESSION_COOKIE } from "../auth/sessions.js";
import { HttpError } from "../http.js";
import { FeedbackClient } from "./client.js";
import { FEEDBACK_PATH } from "./config.js";
import { FeedbackStore, page, receipt } from "./store.js";
import * as schema from "./types.js";

const writeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const preflightHeaders = new Set(["content-type", "idempotency-key", "x-nibloft-feedback", "x-feedback-session"]);
const fileLimit = 5 * 1024 * 1024;
const idParam = z.object({ id: schema.postId });
const uuidParam = z.object({ id: schema.uuid });
const newSubmission = z.object({
  kind: z.enum(["feature", "bug"]), title: z.string().trim().min(3).max(120), body: z.string().trim().min(1).max(10000),
  attachmentIds: z.array(schema.uuid).max(3).optional(),
}).strict().refine(({ kind, body, attachmentIds }) => kind === "bug"
  ? body.length <= 3900 && new Set(attachmentIds).size === (attachmentIds?.length ?? 0)
  : !attachmentIds?.length);
const newComment = z.object({ body: z.string().trim().min(1).max(4000), parentId: schema.commentId.optional() }).strict();
const publication = z.object({ post: schema.post.nullable(), commentPublic: z.boolean(), actor: z.string().regex(/^[a-f0-9]{64}$/).optional() });

export function feedbackOrigin(app: FastifyInstance, origin?: string): boolean {
  return !!origin && !!app.config.feedback &&
    (origin === new URL(app.config.appUrl).origin || origin === app.config.feedback.landingOrigin);
}

function session(app: FastifyInstance, req: FastifyRequest) {
  if (req.headers.authorization || req.tokenScope || req.mobilePrincipal) return null;
  const cookie = req.cookies[SESSION_COOKIE];
  return cookie ? findSessionUser(app.db, cookie) : null;
}

function sessionBinding(app: FastifyInstance, req: FastifyRequest) {
  const token = req.cookies[SESSION_COOKIE];
  return token && app.config.feedback ? createHmac("sha256", app.config.feedback.identitySecret)
    .update(`feedback-session:${token}`).digest("hex") : null;
}

function changedSession() {
  return new HttpError(409, "feedback_session_changed", "Your feedback session changed. Refresh before continuing.");
}

function participant(app: FastifyInstance, req: FastifyRequest) {
  const user = session(app, req);
  if (!user) throw new HttpError(401, "sign_in_required", "Sign in to your Nibloft account to participate.");
  const expected = sessionBinding(app, req);
  const received = req.headers["x-feedback-session"];
  if (!expected || typeof received !== "string" || !/^[a-f0-9]{64}$/.test(received) ||
    !timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"))) {
    throw changedSession();
  }
  if (user.role === "guest") throw schema.denied();
  if (!user.emailVerified) throw new HttpError(403, "email_verification_required", "Verify your email address to participate.");
  return user;
}

function returnTarget(app: FastifyInstance, input: unknown): string {
  const base = new URL(app.config.appUrl);
  const fallback = new URL("/feedback", base).href;
  if (typeof input !== "string" || input.length > 2000) return fallback;
  try {
    const url = new URL(input, base);
    if (url.username || url.password) return fallback;
    if (url.origin === base.origin && /^\/(?:feedback|roadmap)(?:\/(?:mine(?:\/[\da-f-]{36})?|following|notifications|preferences|post_[\da-z]{26}))?\/?$/.test(url.pathname)) return url.href;
    if (url.origin === app.config.feedback?.landingOrigin && /^\/(?:[a-z]{2}(?:-[a-zA-Z]{2})?\/)?resources\/(?:feedback|roadmap)(?:\/post_[\da-z]{26})?\/?$/.test(url.pathname)) return url.href;
  } catch {
    return fallback;
  }
  return fallback;
}

function signInUrl(app: FastifyInstance, target: string) {
  const url = new URL("/feedback/return", app.config.appUrl);
  url.searchParams.set("returnTo", target);
  return url.href;
}

function limiter() {
  const buckets = new Map<string, number>();
  let window = 0;
  return (key: string, maximum: number) => {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== window) {
      buckets.clear();
      window = minute;
    }
    if (buckets.size >= 12000 && !buckets.has(key)) throw schema.limited();
    const count = (buckets.get(key) ?? 0) + 1;
    if (count > maximum) throw schema.limited();
    buckets.set(key, count);
  };
}

export async function feedbackRoutes(app: FastifyInstance) {
  const config = app.config.feedback;
  const limit = limiter();
  app.addHook("onRequest", async (req, reply) => {
    reply.header("cache-control", "private, no-store").header("vary", "Origin");
    const webhook = req.routeOptions.url === `${FEEDBACK_PATH}/webhook`;
    if (webhook) {
      limit(`webhook:${req.ip}`, 150);
      return;
    }
    const origin = req.headers.origin;
    if (feedbackOrigin(app, origin)) {
      reply.header("access-control-allow-origin", origin).header("access-control-allow-credentials", "true")
        .header("access-control-expose-headers", "Retry-After");
    } else if (origin && config) {
      throw new HttpError(403, "bad_origin", "This origin cannot use the feedback API.");
    }
    if (writeMethods.has(req.method) && (!feedbackOrigin(app, origin) || req.headers["x-nibloft-feedback"] !== "1")) {
      throw new HttpError(403, "bad_origin", "This request requires a trusted feedback origin.");
    }
    limit(`ip:${req.ip}`, 150);
  });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) {
      if (error.statusCode === 429) reply.header("retry-after", "60");
      if (error.statusCode === 503) reply.header("retry-after", "5");
      return reply.code(error.statusCode).send({ error: error.code, message: error.message });
    }
    const fault = error as { statusCode?: number; code?: string };
    if (fault.statusCode === 413) return reply.code(413).send({ error: "payload_too_large", message: "The upload is too large." });
    if (fault.statusCode === 415) return reply.code(415).send({ error: "unsupported_attachment", message: "Unsupported request format." });
    if (fault.statusCode && fault.statusCode < 500) return reply.code(400).send({ error: "invalid_input", message: "Check the feedback request." });
    req.log.error({ code: fault.code }, "Native feedback request failed");
    return reply.code(503).send({ error: "feedback_unavailable", message: "Feedback is temporarily unavailable." });
  });
  app.get("/session", async (req) => {
    const user = session(app, req);
    const expectedAccount = req.headers["x-feedback-account"];
    if (expectedAccount !== undefined) {
      if (req.headers.origin && req.headers.origin !== new URL(app.config.appUrl).origin) {
        throw new HttpError(403, "bad_origin", "This origin cannot verify the app account.");
      }
      if (!user || expectedAccount !== user.id) throw changedSession();
    }
    const target = returnTarget(app, (req.query as { returnTo?: string }).returnTo);
    return { enabled: !!config, signedIn: !!user, canParticipate: !!config && !!user?.emailVerified && user.role !== "guest",
      signInUrl: signInUrl(app, target), sessionBinding: user ? sessionBinding(app, req) : null };
  });
  if (!config) return;
  app.options("/*", async (req, reply) => {
    const method = req.headers["access-control-request-method"];
    const headers = req.headers["access-control-request-headers"]?.toLowerCase().split(",").map((name) => name.trim()) ?? [];
    if (!feedbackOrigin(app, req.headers.origin) || !method || (method !== "GET" && !writeMethods.has(method)) ||
      !headers.every((name) => preflightHeaders.has(name))) throw new HttpError(403, "bad_origin", "This preflight is unavailable.");
    reply.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE")
      .header("access-control-allow-headers", "Content-Type, Idempotency-Key, X-Nibloft-Feedback, X-Feedback-Session");
    return reply.code(204).send();
  });
  const client = new FeedbackClient(config);
  const store = new FeedbackStore(app.db);
  const pending = new Set<string>();
  let imageJobs = 0;
  const localUser = (req: FastifyRequest, level?: "write" | "submit") => {
    const user = participant(app, req);
    if (level) limit(`${level}:${user.id}`, level === "submit" ? 6 : 35);
    return user;
  };
  const upstreamPosts = async (ids: string[]) => {
    const batches = [];
    for (let offset = 0; offset < ids.length; offset += 50) {
      batches.push(await client.bridge("bulk", { ids: ids.slice(offset, offset + 50) }, schema.bulk));
    }
    return new Map(batches.flatMap(({ items }) => items.map((item) => [item.id, item] as const)));
  };
  const itemId = (req: FastifyRequest) => schema.parse(idParam, req.params).id;
  const localId = (req: FastifyRequest) => schema.parse(uuidParam, req.params).id;
  const item = (id: string) => client.bridge("detail", { id }, schema.post);
  const toSubmissions = async (userId: string, rows: ReturnType<FeedbackStore["submissions"]>) => {
    const features = rows.flatMap((row) => row.kind === "feature" && row.upstreamId ? [row.upstreamId] : []);
    const ids = rows.filter((row) => row.upstreamId).map((row) => row.id);
    const [publicItems, states] = await Promise.all([
      upstreamPosts(features).catch((error: unknown) => {
        if (error instanceof HttpError && error.statusCode === 503) return new Map<string, z.infer<typeof schema.post>>();
        throw error;
      }),
      ids.length ? client.bridge("submission-states", { ids, actor: client.actor(userId) }, z.object({ closed: z.array(schema.uuid) }))
        .catch((error: unknown) => {
          if (error instanceof HttpError && error.statusCode === 503) return { closed: [] };
          throw error;
        }) : { closed: [] },
    ]);
    const closed = new Set(states.closed);
    const files = store.attachmentInfo(userId, rows.map((row) => row.id));
    return rows.map(({ id, kind, title, body, upstreamId, createdAt }) => schema.submission.parse({
      id, kind, title, body, createdAt, deliveryPending: !upstreamId,
      state: closed.has(id) ? "closed" : upstreamId && publicItems.has(upstreamId) ? "published" : "pending",
      postId: upstreamId && publicItems.has(upstreamId) ? upstreamId : null,
      attachments: files.filter((file) => file.submissionId === id).map(({ id, name, size }) => ({ id, name, size, contentType: "image/png" })),
    }));
  };

  app.get("/return", async (req, reply) => {
    const target = returnTarget(app, (req.query as { returnTo?: string }).returnTo);
    if (!session(app, req)) throw new HttpError(401, "sign_in_required", "Sign in to return to feedback.");
    return reply.redirect(target, 303);
  });
  app.get("/readiness", async () => {
    const { ready, version } = await client.bridge("health", {}, z.object({
      ready: z.literal(true),
      version: z.literal("v0.18.0"),
      heldStatusEvent: z.literal("post.status_notice"),
      featureBoard: z.object({
        slug: z.string().min(1),
        signedPostsRequireApproval: z.literal(true),
        commentsRequireApproval: z.boolean(),
      }),
    }));
    return { ready, version };
  });
  app.get("/posts", async (req) => client.bridge("posts", schema.parse(schema.boardQuery, req.query), schema.posts));
  app.get("/roadmap", async () => client.bridge("roadmap", {}, schema.roadmap));
  app.get("/posts/:id", async (req) => ({ post: await item(itemId(req)) }));
  app.get("/posts/:id/comments", async (req) => client.bridge("comments", {
    id: itemId(req), ...schema.parse(schema.listing, req.query),
  }, schema.comments));

  const voteState = async (req: FastifyRequest, op: "state" | "vote" | "follow") => {
    const user = localUser(req, op === "state" ? undefined : "write");
    const id = itemId(req);
    const set = req.method === "PUT";
    const result = await client.bridge(op === "vote" ? "vote" : "state", { id, actor: client.actor(user.id), set }, schema.vote);
    if (op === "follow") {
      localUser(req);
      store.setFollow(user.id, id, set);
    }
    return { ...result, following: store.follows(user.id, id) };
  };
  app.get("/posts/:id/state", async (req) => voteState(req, "state"));
  app.route({ method: ["PUT", "DELETE"], url: "/posts/:id/vote", handler: (req) => voteState(req, "vote") });
  app.route({ method: ["PUT", "DELETE"], url: "/posts/:id/follow", handler: (req) => voteState(req, "follow") });
  app.get("/following", async (req) => {
    const { id } = localUser(req);
    const { limit, cursor } = schema.parse(schema.listing, req.query);
    const following = store.following(id);
    const visible = await upstreamPosts(following.map((row) => row.postId));
    const result = page(following, (row) => row.postId, limit, cursor);
    return { ...result, items: result.items.flatMap((row) => visible.get(row.postId) ?? []) };
  });

  app.post("/posts/:id/comments", { bodyLimit: 24000 }, async (req, reply) => {
    const user = localUser(req, "submit");
    const id = itemId(req);
    const input = schema.parse(newComment, req.body);
    const key = receipt(req.headers["idempotency-key"]);
    const operation = store.reserve(user.id, key, ["comment", id, input]);
    if (pending.has(operation.resourceId)) throw schema.unavailable();
    pending.add(operation.resourceId);
    try {
      const result = await client.bridge("comment", { id, ...input, actor: client.actor(user.id), receipt: operation.resourceId }, schema.createdComment);
      if (!operation.result) store.finish(user.id, key, { acknowledged: true });
      return reply.code(result.state === "pending" ? 202 : 201).send(result);
    } finally {
      pending.delete(operation.resourceId);
    }
  });

  app.post("/attachments", async (req, reply) => {
    const user = localUser(req, "submit");
    if (!req.isMultipart()) throw new HttpError(415, "unsupported_attachment", "Choose a PNG, JPEG or WebP image.");
    const uploads = req.parts({ limits: { fileSize: fileLimit, files: 1, fields: 0, parts: 2 } });
    let input: Buffer | undefined;
    for await (const part of uploads) {
      if (part.type !== "file" || part.fieldname !== "file" || input) throw schema.badInput();
      input = await part.toBuffer();
      if (part.file.truncated) throw new HttpError(413, "payload_too_large", "The upload is too large.");
    }
    if (!input) throw schema.badInput();
    let data: Buffer;
    if (imageJobs >= 4) throw schema.limited();
    imageJobs++;
    try {
      const source = sharp(input, { limitInputPixels: 12000000, failOn: "error" });
      const info = await source.metadata();
      if (!info.format || !["png", "jpeg", "webp"].includes(info.format) || (info.pages ?? 1) > 1) throw schema.badInput();
      data = await source.rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true }).png().toBuffer();
    } catch {
      throw new HttpError(415, "unsupported_attachment", "Choose a valid, single-frame PNG, JPEG or WebP image.");
    } finally {
      imageJobs--;
    }
    if (data.length > fileLimit) throw new HttpError(413, "payload_too_large", "The normalized image is too large.");
    localUser(req);
    return reply.code(201).send({ attachment: store.saveAttachment(user.id, "screenshot.png", data) });
  });
  app.get("/attachments/:id", async (req, reply) => {
    const user = localUser(req);
    const { data } = store.attachment(user.id, localId(req));
    return reply.type("image/png").header("content-disposition", 'attachment; filename="screenshot.png"').send(data);
  });
  const deliverSubmission = async (userId: string, row: ReturnType<FeedbackStore["createSubmission"]>) => {
    if (pending.has(row.id)) throw schema.unavailable();
    pending.add(row.id);
    try {
      let postId: string | null = null;
      if (!row.upstreamId) {
        let upstreamId: string;
        if (row.kind === "feature") {
          const result = await client.bridge("feature", { title: row.title, body: row.body, actor: client.actor(userId), receipt: row.id },
            schema.createdFeature);
          upstreamId = result.id;
          if (!result.pending) postId = result.id;
        } else {
          upstreamId = await client.ticket(row.title, row.body, row.id, client.actor(userId), store.submissionFiles(userId, row.id));
        }
        row = store.markSubmitted(userId, row.id, upstreamId);
      }
      const { id, kind, title, body, createdAt } = row;
      const attachments = store.attachmentInfo(userId, [id]).map(({ id, name, size }) => ({ id, name, size, contentType: "image/png" }));
      return { submission: schema.submission.parse({ id, kind, title, body, createdAt, attachments, deliveryPending: false,
        state: postId ? "published" : "pending", postId }) };
    } finally {
      pending.delete(row.id);
    }
  };
  app.post("/submissions", { bodyLimit: 52000 }, async (req, reply) => {
    const user = localUser(req, "submit");
    const input = schema.parse(newSubmission, req.body);
    const key = receipt(req.headers["idempotency-key"]);
    if (input.kind === "bug" && !config.ticketKey) throw schema.unavailable();
    const operation = store.reserve(user.id, key, ["submission", input]);
    let row;
    try {
      row = store.createSubmission(user.id, operation.resourceId, input);
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) store.removeOperation(user.id, key);
      throw error;
    }
    return reply.code(201).send(await deliverSubmission(user.id, row));
  });
  app.post("/submissions/:id/retry", async (req) => {
    const user = localUser(req, "submit");
    const [row] = store.submissions(user.id, localId(req));
    if (!row) throw schema.missing();
    return deliverSubmission(user.id, row);
  });
  app.get("/submissions", async (req) => {
    const user = localUser(req);
    const { limit, cursor } = schema.parse(schema.listing, req.query);
    const result = page(store.submissions(user.id), (row) => row.id, limit, cursor);
    return { ...result, items: await toSubmissions(user.id, result.items) };
  });
  app.get("/submissions/:id", async (req) => {
    const user = localUser(req);
    const rows = store.submissions(user.id, localId(req));
    if (!rows.length) throw schema.missing();
    const [submission] = await toSubmissions(user.id, rows);
    return { submission };
  });
  app.get("/preferences", async (req) => ({ preferences: store.prefs(localUser(req).id) }));
  app.patch("/preferences", async (req) => ({ preferences: store.setPrefs(localUser(req, "write").id,
    schema.parse(schema.prefs.partial().strict(), req.body)) }));
  app.patch("/notifications/:id", async (req, reply) => {
    const user = localUser(req, "write");
    const { read } = schema.parse(z.object({ read: z.boolean() }).strict(), req.body);
    store.markNotifications(user.id, read, localId(req));
    return reply.code(204).send();
  });
  app.post("/notifications/read-all", async (req, reply) => {
    store.markNotifications(localUser(req, "write").id, true);
    return reply.code(204).send();
  });
  app.get("/notifications", async (req) => {
    const user = localUser(req);
    const { limit, cursor } = schema.parse(schema.listing, req.query);
    const rows = store.notifications(user.id);
    const selection = page(rows, (row) => row.id, limit, cursor);
    const visible = await upstreamPosts([...new Set(rows.map((row) => row.postId))]);
    const commentIds = [...new Set(rows.flatMap((row) => row.kind === "comment" && row.commentId && visible.has(row.postId) ? [row.commentId] : []))];
    const visibleComments = new Set<string>();
    for (let offset = 0; offset < commentIds.length; offset += 50) {
      const { ids } = await client.bridge("visible-comments", { ids: commentIds.slice(offset, offset + 50) },
        z.object({ ids: z.array(schema.commentId) }));
      for (const id of ids) visibleComments.add(id);
    }
    const isVisible = (row: typeof rows[number]) => visible.has(row.postId) && (row.kind !== "comment" || !row.commentId || visibleComments.has(row.commentId));
    const items = selection.items.flatMap((row) => {
      const post = visible.get(row.postId);
      return post && isVisible(row) ? [{ id: row.id, kind: row.kind, postId: post.id, title: post.title,
        href: `/feedback/${post.id}`, read: row.read, createdAt: row.createdAt }] : [];
    });
    return { items, nextCursor: selection.nextCursor, unreadCount: rows.filter((row) => !row.read && isVisible(row)).length };
  });

  await app.register(async (hooks) => {
    hooks.removeContentTypeParser("application/json");
    hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    hooks.post("/webhook", { bodyLimit: 262144 }, (req, reply) => receiveWebhook(req, reply, config.webhookSecret, client, store));
  });
}

const webhook = z.object({
  id: z.string().min(1).max(100), type: z.string(), createdAt: z.iso.datetime(),
  data: z.object({ post: z.object({ id: schema.postId }).optional(), notifySubscribers: z.boolean().optional(),
    postedWithStatusChange: z.boolean().optional(), followersToldSeparately: z.boolean().optional(),
    comment: z.object({ id: schema.commentId, isPrivate: z.boolean().optional() }).optional() }),
});
async function receiveWebhook(req: FastifyRequest, reply: FastifyReply, secret: string | null, client: FeedbackClient, store: FeedbackStore) {
  if (!secret) throw schema.missing();
  const time = req.headers["x-quackback-timestamp"];
  const signature = req.headers["x-quackback-signature"];
  const body = req.body;
  if (typeof time !== "string" || !/^\d{10}$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300 ||
    typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) || !Buffer.isBuffer(body) ||
    !timingSafeEqual(Buffer.from(signature.slice(7), "hex"), createHmac("sha256", secret).update(`${time}.`).update(body).digest())) {
    throw new HttpError(401, "invalid_signature", "Webhook authentication failed.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { throw schema.badInput(); }
  const { id, type, createdAt, data } = schema.parse(webhook, parsed);
  const kind = type === "comment.created" ? "comment" :
    type === "post.status_changed" || type === "post.status_notice" ? "status" : null;
  if (!kind || !data.post || data.notifySubscribers === false ||
    (type === "post.status_changed" && data.followersToldSeparately === true) ||
    (kind === "comment" && (!data.comment || data.comment.isPrivate === true)) || store.notifiedEvents(id)) {
    return reply.code(204).send();
  }
  const commentId = data.comment?.isPrivate ? undefined : data.comment?.id;
  const visible = await client.bridge("publication", { id: data.post.id, commentId }, publication);
  if (visible.post && (kind === "status" || visible.commentPublic)) {
    store.acceptEvent({
      id, postId: data.post.id, kind, createdAt,
      commentId: visible.commentPublic ? commentId : undefined,
      paired: kind === "comment" && data.postedWithStatusChange === true,
    },
      visible.actor ? (userId) => client.actor(userId) === visible.actor : undefined);
  }
  return reply.code(204).send();
}
