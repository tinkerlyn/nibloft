import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, lt, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { t } from "@nibloft/shared";
import { newToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { aiProviderRequests as requests } from "../db/schema.js";
import { HttpError, notFound } from "../http.js";
import { countAiRequest, recordAiTokens, releaseCountedAiRequest } from "../usage-limits.js";
import { readAiGrant, staleQuote, type AiCredential, type AiGrant } from "./access.js";
import type { AiProviderConfig } from "./config.js";
import { attemptResult, modelsResult, providerRefusal, providerTransport, quoteResult, type AiTransport } from "./provider.js";

type Receipt = typeof requests.$inferSelect;
type Operation = Parameters<ReturnType<typeof providerTransport>>[0];
type ProviderReply = Awaited<ReturnType<ReturnType<typeof providerTransport>>>;
type Claim = { credential: AiCredential; grant: AiGrant; expiresAt: number };
const DAY_MS = 86_400_000;
const CLAIM_MS = 45_000;
const MAX_ACTIVE_CALLS = 128;
const unavailable = () => new HttpError(503, "provider_unavailable", t("error.internal"));
const mismatch = () => new HttpError(409, "confirmation_mismatch", t("error.invalidInput"));

export function createAiService(app: Pick<FastifyInstance, "db" | "sso">, config: AiProviderConfig, secret: string, transport?: AiTransport, now = Date.now) {
  const db = app.db;
  const send = providerTransport(config, transport);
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
    if (claims.size >= MAX_ACTIVE_CALLS) throw unavailable();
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

  function processAttempt(row: Receipt, response: ProviderReply, confirmingMemberId?: string) {
    const parsed = attemptResult.safeParse(response.body);
    const result = response.status === 200 && parsed.success && parsed.data.quoteId === row.quoteId ? parsed.data : undefined;
    const validUsage =
      result?.status === "settled" && result.usage && result.usage.inputTokens <= row.inputTokens && result.usage.outputTokens <= row.outputTokens
        ? result.usage
        : null;
    const error = confirmingMemberId ? providerRefusal(response) : undefined;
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
    const next = db.transaction(
      (tx) => {
        const current = read(tx, row.quoteId)!;
        if (current.status !== "pending" || (!validUsage && result?.status !== "canceled" && !rejected)) return current;
        const owner = { kind: row.ownerKind, id: row.ownerId };
        if (validUsage) recordAiTokens(tx, owner, row.admittedAt!, validUsage);
        if (rejected && confirmingMemberId) releaseCountedAiRequest(tx, owner, confirmingMemberId, row.admittedAt!);
        return tx
          .update(requests)
          .set({ status: validUsage ? "settled" : "canceled", usage: validUsage })
          .where(byId(row.quoteId))
          .returning()
          .get()!;
      },
      { behavior: "immediate" },
    );
    if (rejected && next.status === "canceled") return { code: response.status, body: { quoteId: row.quoteId, status: "canceled", error } };
    const reply = replyFor(next, now());
    const sameUsage =
      validUsage &&
      next.usage &&
      validUsage.inputTokens === next.usage.inputTokens &&
      validUsage.cachedInputTokens === next.usage.cachedInputTokens &&
      validUsage.outputTokens === next.usage.outputTokens;
    if (confirmingMemberId && result && (sameUsage || (result.status === "canceled" && next.status === "canceled"))) {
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
        expiresAt: Math.min(claim.expiresAt, grant.expiresAt),
      };
    },
    async models(credential: AiCredential, input: { resourceId: string }) {
      const grant = grantFor(credential, input.resourceId, now());
      requireCapacity();
      return call(credential, grant, "models", input, (response, recheck) => {
        recheck();
        const parsed = modelsResult.safeParse(response.body);
        if (response.status !== 200 || !parsed.success) throw upstreamFailure(response);
        return parsed.data;
      });
    },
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
            tx.delete(requests)
              .where(
                or(
                  and(eq(requests.status, "quoted"), lt(requests.expiresAt, now() - DAY_MS)),
                  and(or(eq(requests.status, "settled"), eq(requests.status, "canceled")), lt(requests.expiresAt, now() - 30 * DAY_MS)),
                ),
              )
              .run();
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
        const reply = processAttempt(row, response, grant.memberId);
        recheck();
        return reply;
      });
    },
    async status(credential: AiCredential, input: { resourceId: string; quoteId: string }) {
      const grant = grantFor(credential, input.resourceId, now());
      const row = requireReceipt(db, grant, input.quoteId);
      if (row.status !== "pending") return replyFor(row, now());
      requireCapacity();
      return call(credential, grant, "status", input, (response, recheck) => {
        const reply = processAttempt(row, response);
        recheck();
        return reply;
      });
    },
  };
}

export type AiService = ReturnType<typeof createAiService>;
