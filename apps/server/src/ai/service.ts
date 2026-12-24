import { createHmac, timingSafeEqual } from "node:crypto";
import { toUSVString } from "node:util";
import { and, desc, eq, like, lt, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { t } from "@nibloft/shared";
import { newToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { aiProviderRequests as requests } from "../db/schema.js";
import { HttpError, notFound } from "../http.js";
import { countAiRequest, recordAiTokens, releaseCountedAiRequest } from "../usage-limits.js";
import { readAiGrant, staleQuote, type AiCredential, type AiGrant } from "./access.js";
import { CHAT_LIMIT_MS, CHAT_OUTPUT_TOKENS, ChatRefused, openChat, type ChatMessage, type ChatUsage } from "./chat.js";
import type { AiProviderConfig } from "./config.js";
import { attemptResult, modelsResult, providerRefusal, providerTransport, quoteResult, type AiTransport } from "./provider.js";

type Receipt = typeof requests.$inferSelect;
type Operation = Parameters<ReturnType<typeof providerTransport>>[0];
type ProviderReply = Awaited<ReturnType<ReturnType<typeof providerTransport>>>;
/** `chat` marks a streamed answer, whose assertion outlives CLAIM_MS. */
type Claim = { credential: AiCredential; grant: AiGrant; expiresAt: number; chat?: boolean };
const DAY_MS = 86_400_000;
const CLAIM_MS = 45_000;
const MAX_ACTIVE_CALLS = 128;
const MAX_OPEN_CHATS = 256;
const MAX_CHATS_PER_PERSON = 5;
/** While text is delivered, the grant is read again this often. */
const RECHECK_MS = 5_000;
/** When to ask again about a request whose outcome was still open. */
const FOLLOW_UP_MS = [5_000, 30_000, 180_000];
const PASSED_ON = new Set([402, 409, 413, 422, 429, 503]);
// A chat request has no quote. Its row says so in front of the grant it was admitted with, which only quotes compare.
const CHAT_ROW = "chat:";
const isChat = (row: Receipt) => row.grantRevision.startsWith(CHAT_ROW);

export interface AiChatInput {
  resourceId: string;
  /** A new lowercase UUID for each request a person makes. */
  requestId: string;
  model: string;
  /** The rate and answer limit the person was shown. */
  rateId: string | null;
  outputLimit: number;
  messages: ChatMessage[];
  /** The Assistant's own limit of requests per person and day, 0 for none. */
  memberLimit: number;
}
export type AiChatStatus = "settled" | "canceled" | "unresolved";
/** What a chat yields: text, then one last piece. Without that piece the answer is incomplete. */
export type AiChatPiece = { text: string } | { end: "complete" } | { end: "incomplete"; code: string; status: AiChatStatus };
const unavailable = () => new HttpError(503, "provider_unavailable", t("error.internal"));
const mismatch = () => new HttpError(409, "confirmation_mismatch", t("error.invalidInput"));

export function createAiService(app: Pick<FastifyInstance, "db" | "sso">, config: AiProviderConfig, secret: string, transport?: AiTransport, now = Date.now) {
  const db = app.db;
  const send = providerTransport(config, transport);
  const sendChat = transport ?? fetch;
  const followUps = new Set<NodeJS.Timeout>();
  const openChats = new Set<string>();
  let closed = false;
  const claims = new Map<string, Claim>();
  const sign = (data: unknown) => createHmac("sha256", secret).update("nibloft:ai:confirmation:v1\0").update(JSON.stringify(data)).digest();
  const byId = (quoteId: string) => and(eq(requests.origin, config.origin), eq(requests.quoteId, quoteId));
  const read = (tx: DbLike, quoteId: string) => tx.select().from(requests).where(byId(quoteId)).get();
  const grantFor = (credential: AiCredential, resourceId: string, at: number) => db.transaction((tx) => readAiGrant(tx, app, credential, resourceId, at));

  function sameGrant(claim: Claim, at: number) {
    if (at >= claim.expiresAt) throw staleQuote();
    const current = grantFor(claim.credential, claim.grant.resourceId, at);
    if (current.instanceId !== claim.grant.instanceId || current.grantRevision !== claim.grant.grantRevision) throw staleQuote();
    return current;
  }

  async function call<T>(credential: AiCredential, grant: AiGrant, op: Operation, payload: object, finish: (reply: ProviderReply, recheck: () => void) => T) {
    const assertion = newToken();
    const claim = { credential, grant, expiresAt: Math.min(now() + CLAIM_MS, grant.expiresAt) };
    claims.set(assertion, claim);
    try {
      const response = await send(op, payload, grant.instanceId, assertion);
      return finish(response, () => {
        sameGrant(claim, now());
      });
    } finally {
      claims.delete(assertion);
    }
  }

  function requireCapacity() {
    if (claims.size - openChats.size >= MAX_ACTIVE_CALLS) throw unavailable();
  }

  function requireChatCapacity(memberId: string) {
    const own = [...claims.values()].filter((claim) => claim.chat && claim.grant.memberId === memberId).length;
    if (openChats.size >= MAX_OPEN_CHATS || own >= MAX_CHATS_PER_PERSON) throw new HttpError(503, "busy", t("error.internal"));
  }

  function prune(tx: DbLike) {
    tx.delete(requests)
      .where(
        or(
          and(eq(requests.status, "quoted"), lt(requests.expiresAt, now() - DAY_MS)),
          and(or(eq(requests.status, "settled"), eq(requests.status, "canceled")), lt(requests.expiresAt, now() - 30 * DAY_MS)),
        ),
      )
      .run();
  }

  function requireReceipt(tx: DbLike, grant: AiGrant, quoteId: string) {
    const row = read(tx, quoteId);
    if (!row || row.callerId !== grant.callerId || row.resourceId !== grant.resourceId || row.ownerId !== grant.owner.id || row.ownerKind !== grant.owner.kind)
      throw notFound();
    return row;
  }

  const proof = (grant: AiGrant, quoteId: string, confirmation: string, input: string) =>
    sign([config.origin, grant.instanceId, grant.callerId, grant.resourceId, quoteId, confirmation, input]);

  function checkConfirmation(grant: AiGrant, quoteId: string, confirmation: string, input: string) {
    const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(confirmation);
    if (!parts) throw mismatch();
    const upstream = Buffer.from(parts[1]!, "base64url").toString("utf8");
    const signature = Buffer.from(parts[2]!, "base64url");
    if (upstream.length > 2048 || !timingSafeEqual(signature, proof(grant, quoteId, upstream, input))) throw mismatch();
    return upstream;
  }

  function replyFor(row: Receipt, at: number) {
    if (row.status === "quoted" && at >= row.expiresAt) throw staleQuote();
    if (row.status === "pending") return { code: 202, body: { quoteId: row.quoteId, status: "unresolved" } };
    return { code: 200, body: { quoteId: row.quoteId, status: row.status, ...(row.usage ? { usage: row.usage } : {}) } };
  }

  const withinBounds = (row: Receipt, usage: ChatUsage) =>
    usage.inputTokens <= row.inputTokens && usage.outputTokens <= row.outputTokens && usage.cachedInputTokens <= usage.inputTokens;

  /** Ends a pending request once. With a member, its place in the daily counts is given back. */
  function finish(row: Receipt, usage: ChatUsage | null, releaseMemberId?: string) {
    return db.transaction(
      (tx) => {
        const current = read(tx, row.quoteId)!;
        if (current.status !== "pending") return current;
        const owner = { kind: row.ownerKind, id: row.ownerId };
        if (usage) recordAiTokens(tx, owner, row.admittedAt!, usage);
        else if (releaseMemberId) releaseCountedAiRequest(tx, owner, releaseMemberId, row.admittedAt!);
        return tx
          .update(requests)
          .set({ status: usage ? "settled" : "canceled", usage })
          .where(byId(row.quoteId))
          .returning()
          .get()!;
      },
      { behavior: "immediate" },
    );
  }

  /** `memberId` is the person asking, and `confirming` tells their confirmation from a later status check. */
  function processAttempt(row: Receipt, response: ProviderReply, memberId: string, confirming: boolean) {
    const parsed = attemptResult.safeParse(response.body);
    const result = response.status === 200 && parsed.success && parsed.data.quoteId === row.quoteId ? parsed.data : undefined;
    const validUsage = result?.status === "settled" && result.usage && withinBounds(row, result.usage) ? result.usage : null;
    const error = confirming ? providerRefusal(response) : undefined;
    // These are protocol refusals before dispatch. All uncertain responses retain their claim for status checks.
    const rejected =
      error &&
      [
        "invalid-input",
        "insufficient-credits",
        "not-found",
        "stale-quote",
        "confirmation-mismatch",
        "route-unavailable",
        "model-cap",
        "budget",
        "request-rate",
      ].includes(error);
    const canceled = result?.status === "canceled";
    const next =
      validUsage || canceled || rejected ? finish(row, validUsage, rejected || (canceled && isChat(row)) ? memberId : undefined) : read(db, row.quoteId)!;
    if (rejected && next.status === "canceled") return { code: response.status, body: { quoteId: row.quoteId, status: "canceled", error } };
    const reply = replyFor(next, now());
    const sameUsage =
      validUsage &&
      next.usage &&
      validUsage.inputTokens === next.usage.inputTokens &&
      validUsage.cachedInputTokens === next.usage.cachedInputTokens &&
      validUsage.outputTokens === next.usage.outputTokens;
    if (confirming && result && (sameUsage || (result.status === "canceled" && next.status === "canceled"))) {
      return {
        ...reply,
        body: {
          ...reply.body,
          ...(validUsage && result.answer !== undefined ? { answer: result.answer } : {}),
          ...(result.keyIssue ? { keyIssue: result.keyIssue } : {}),
        },
      };
    }
    return reply;
  }

  function upstreamFailure(response: ProviderReply) {
    const error = providerRefusal(response);
    if (error) throw new HttpError(response.status, error, t("error.invalidInput"));
    throw unavailable();
  }

  async function models(credential: AiCredential, input: { resourceId: string }) {
    const grant = grantFor(credential, input.resourceId, now());
    requireCapacity();
    return call(credential, grant, "models", input, (response, recheck) => {
      recheck();
      const parsed = modelsResult.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) throw upstreamFailure(response);
      return parsed.data;
    });
  }

  /** Asks what became of a chat request, under its own ID and with a fresh assertion. Never sends it again. */
  async function askOutcome(credential: AiCredential, row: Receipt): Promise<AiChatStatus> {
    try {
      const current = read(db, row.quoteId)!;
      if (current.status !== "pending") return current.status as AiChatStatus;
      const grant = grantFor(credential, row.resourceId, now());
      const reply = await call(credential, grant, "status", { resourceId: row.resourceId, quoteId: row.quoteId }, (response) =>
        processAttempt(row, response, grant.memberId, false),
      );
      return reply.body.status as AiChatStatus;
    } catch {
      // The session or the page is gone, or the server is stopping: the request stays counted.
      return "unresolved";
    }
  }

  function followUp(credential: AiCredential, row: Receipt, attempt = 0) {
    const delay = FOLLOW_UP_MS[attempt];
    if (closed || delay === undefined) return;
    const timer = setTimeout(() => {
      followUps.delete(timer);
      void askOutcome(credential, row).then((status) => status === "unresolved" && followUp(credential, row, attempt + 1));
    }, delay);
    timer.unref();
    followUps.add(timer);
  }

  async function outcomeOf(credential: AiCredential, row: Receipt) {
    const status = await askOutcome(credential, row);
    if (status === "unresolved") followUp(credential, row);
    return status;
  }

  /** Requests of this session on this page that a restart or a lost connection left open. */
  function recoverChats(credential: AiCredential, resourceId: string) {
    const { callerId } = grantFor(credential, resourceId, now());
    const open = db
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.origin, config.origin),
          eq(requests.status, "pending"),
          eq(requests.callerId, callerId),
          eq(requests.resourceId, resourceId),
          like(requests.grantRevision, `${CHAT_ROW}%`),
        ),
      )
      .orderBy(desc(requests.admittedAt))
      .limit(3)
      .all();
    for (const row of open) if (!openChats.has(row.quoteId)) void askOutcome(credential, row);
  }

  async function chat(credential: AiCredential, input: AiChatInput, gone: AbortSignal): Promise<AsyncGenerator<AiChatPiece>> {
    const refuse = (code: string, status = 409) => new HttpError(status, code, t("error.invalidInput"));
    const model = (await models(credential, { resourceId: input.resourceId })).models.find(({ id }) => id === input.model);
    if (!model) throw refuse("route-unavailable");
    if (model.availability !== "available") throw refuse(model.availability === "exhausted" ? "key-exhausted" : "key-invalid");
    if ((model.customerRate?.id ?? null) !== input.rateId) throw refuse("rate-changed");
    if (gone.aborted) throw refuse("lost");
    const maxTokens = Math.min(input.outputLimit, model.outputTokens, CHAT_OUTPUT_TOKENS);
    const { grant, row } = db.transaction(
      (tx) => {
        const at = now();
        const grant = readAiGrant(tx, app, credential, input.resourceId, at);
        requireChatCapacity(grant.memberId);
        prune(tx);
        const row = tx
          .insert(requests)
          .values({
            origin: config.origin,
            quoteId: input.requestId,
            resourceId: grant.resourceId,
            callerId: grant.callerId,
            ownerId: grant.owner.id,
            ownerKind: grant.owner.kind,
            grantRevision: `${CHAT_ROW}${grant.grantRevision}`,
            expiresAt: at + CHAT_LIMIT_MS,
            inputTokens: model.contextTokens,
            outputTokens: maxTokens,
            status: "pending",
            admittedAt: at,
          })
          .onConflictDoNothing()
          .returning()
          .get();
        if (!row) throw refuse("duplicate-request");
        countAiRequest(tx, grant.owner, grant.memberId, at, input.memberLimit);
        return { grant, row };
      },
      { behavior: "immediate" },
    );

    const assertion = newToken();
    const claim: Claim = { credential, grant, chat: true, expiresAt: Math.min(row.expiresAt, grant.expiresAt) };
    claims.set(assertion, claim);
    openChats.add(row.quoteId);
    const abort = new AbortController();
    let overdue = false;
    // Also frees the place of an answer that nobody reads any more.
    const limit = setTimeout(() => {
      overdue = true;
      void end();
    }, claim.expiresAt - now());
    limit.unref();
    let ended: Promise<AiChatStatus> | undefined;
    /** Closes the call and its assertion, then settles the request. Only the first way it ended counts. */
    const end = (known?: ChatUsage | "never-sent") =>
      (ended ??= (async () => {
        clearTimeout(limit);
        gone.removeEventListener("abort", left);
        claims.delete(assertion);
        openChats.delete(row.quoteId);
        abort.abort();
        try {
          if (known === "never-sent") finish(row, null, grant.memberId);
          else if (known && withinBounds(row, known)) finish(row, known);
          else return await outcomeOf(credential, row);
          return read(db, row.quoteId)!.status as AiChatStatus;
        } catch {
          return "unresolved";
        }
      })());
    // The person left or stopped: the text ends here, and the provider may still charge for it.
    const left = () => void end();
    gone.addEventListener("abort", left, { once: true });

    const why = () => (overdue || now() >= claim.expiresAt ? "time-limit" : "lost");

    let events: Awaited<ReturnType<typeof openChat>>;
    try {
      events = await openChat(
        config,
        sendChat,
        {
          instanceId: grant.instanceId,
          assertion,
          resourceId: grant.resourceId,
          requestId: row.quoteId,
          model: input.model,
          maxTokens,
          messages: input.messages.map(({ role, content }) => ({ role, content: toUSVString(content) })),
        },
        abort.signal,
      );
    } catch (error) {
      const refused = error instanceof ChatRefused ? error : new ChatRefused("lost", true);
      const code = refused.code === "lost" ? why() : refused.code;
      const status = await end(refused.sent ? undefined : "never-sent");
      // The provider's 401 or 404 is about its own request. Passed on, it would tell the browser that its session or page
      // is gone. A request that may have been sent is always a 502, so that the app asks for its outcome.
      throw new HttpError(!refused.sent && PASSED_ON.has(refused.status) ? refused.status : 502, code, t("error.internal"), { status });
    }

    return (async function* (): AsyncGenerator<AiChatPiece> {
      let code = "lost";
      let checkedAt = -Infinity;
      let usage: ChatUsage | undefined;
      let finished: string | undefined;
      try {
        for await (const event of events) {
          if ("text" in event) {
            const at = now();
            if (at >= claim.expiresAt || at - checkedAt >= RECHECK_MS) {
              sameGrant(claim, at);
              checkedAt = at;
            }
            yield event;
          } else if ("finish" in event) finished = event.finish;
          else if ("usage" in event) usage = event.usage;
          else if ("error" in event) {
            code = event.error;
            break;
          } else {
            const status = await end(usage);
            if (finished === "length") yield { end: "incomplete", code: "cut", status };
            else if (finished === "content_filter") yield { end: "incomplete", code: "declined", status };
            else yield { end: "complete" };
            return;
          }
        }
      } catch (error) {
        code = error instanceof HttpError && now() < claim.expiresAt ? "access-ended" : why();
      }
      yield { end: "incomplete", code, status: await end() };
    })();
  }

  return {
    verifyAssertion(input: { instanceId: string; resourceId: string; assertion: string }) {
      const at = now();
      const claim = claims.get(input.assertion);
      if (!claim || claim.grant.instanceId !== input.instanceId || claim.grant.resourceId !== input.resourceId) throw notFound();
      let grant: AiGrant;
      try {
        grant = sameGrant(claim, at);
      } catch (error) {
        if (error instanceof HttpError) throw notFound();
        throw error;
      }
      return {
        instanceId: grant.instanceId,
        actorId: grant.actorId,
        sessionRevision: grant.sessionRevision,
        resourceId: grant.resourceId,
        owner: grant.owner,
        memberId: grant.memberId,
        membershipRevision: grant.membershipRevision,
        groupIds: grant.groupIds,
        permissionRevision: grant.permissionRevision,
        observedAt: at,
        // Each verification of a long answer holds as briefly as any other: the provider has to come back for the next.
        expiresAt: Math.min(claim.expiresAt, grant.expiresAt, at + CLAIM_MS),
      };
    },
    models,
    async quote(credential: AiCredential, input: { resourceId: string; model: string; input: string }) {
      const grant = grantFor(credential, input.resourceId, now());
      requireCapacity();
      return call(credential, grant, "quotes", input, (response, recheck) => {
        recheck();
        const parsed = quoteResult.safeParse(response.body);
        if (response.status !== 201 || !parsed.success || parsed.data.model !== input.model) throw upstreamFailure(response);
        const quote = parsed.data;
        if (quote.expiresAt <= now()) throw staleQuote();
        db.transaction(
          (tx) => {
            prune(tx);
            const inserted = tx
              .insert(requests)
              .values({
                origin: config.origin,
                quoteId: quote.quoteId,
                resourceId: grant.resourceId,
                callerId: grant.callerId,
                ownerId: grant.owner.id,
                ownerKind: grant.owner.kind,
                grantRevision: grant.grantRevision,
                expiresAt: quote.expiresAt,
                inputTokens: quote.inputTokenUpperBound,
                outputTokens: quote.outputTokenLimit,
                status: "quoted",
              })
              .onConflictDoNothing()
              .run();
            if (!inserted.changes) throw unavailable();
          },
          { behavior: "immediate" },
        );
        return {
          ...quote,
          confirmation: `${Buffer.from(quote.confirmation).toString("base64url")}.${proof(grant, quote.quoteId, quote.confirmation, input.input).toString("base64url")}`,
        };
      });
    },
    async confirm(credential: AiCredential, input: { resourceId: string; quoteId: string; confirmation: string; input: string }) {
      const admitted = db.transaction(
        (tx) => {
          const at = now();
          const grant = readAiGrant(tx, app, credential, input.resourceId, at);
          const row = requireReceipt(tx, grant, input.quoteId);
          const confirmation = checkConfirmation(grant, input.quoteId, input.confirmation, input.input);
          if (row.status !== "quoted") return { row };
          if (at >= row.expiresAt || row.grantRevision !== grant.grantRevision) throw staleQuote();
          requireCapacity();
          countAiRequest(tx, grant.owner, grant.memberId, at);
          tx.update(requests).set({ status: "pending", admittedAt: at }).where(byId(row.quoteId)).run();
          return { grant, row: { ...row, admittedAt: at }, confirmation };
        },
        { behavior: "immediate" },
      );
      const { grant, row } = admitted;
      if (!grant) return replyFor(row, now());
      return call(credential, grant, "requests", { ...input, confirmation: admitted.confirmation }, (response, recheck) => {
        // A dispatch can finish after revocation. Settle its usage before deciding whether to expose the result.
        const reply = processAttempt(row, response, grant.memberId, true);
        recheck();
        return reply;
      });
    },
    chat,
    recoverChats,
    /** What became of a chat request of this session. */
    async chatStatus(credential: AiCredential, input: { resourceId: string; requestId: string }): Promise<AiChatStatus> {
      const grant = grantFor(credential, input.resourceId, now());
      const row = requireReceipt(db, grant, input.requestId);
      if (!isChat(row)) throw notFound();
      if (row.status !== "pending") return row.status as AiChatStatus;
      if (openChats.has(row.quoteId)) return "unresolved";
      requireCapacity();
      return askOutcome(credential, row);
    },
    close() {
      closed = true;
      for (const timer of followUps) clearTimeout(timer);
      followUps.clear();
    },
    async status(credential: AiCredential, input: { resourceId: string; quoteId: string }) {
      const grant = grantFor(credential, input.resourceId, now());
      const row = requireReceipt(db, grant, input.quoteId);
      if (row.status !== "pending") return replyFor(row, now());
      requireCapacity();
      return call(credential, grant, "status", input, (response, recheck) => {
        const reply = processAttempt(row, response, grant.memberId, false);
        recheck();
        return reply;
      });
    },
  };
}

export type AiService = ReturnType<typeof createAiService>;
