import { toUSVString } from "node:util";
import { z } from "zod";
import type { AiProviderConfig } from "./config.js";

export const AI_BODY_LIMIT = 64 * 1024;
const MAX_INPUT_BYTES = 8192;
const MAX_RESPONSE_BYTES = 128 * 1024;

const id = z.string().min(1).max(128);
const wellFormed = (value: string) => value === toUSVString(value);
const inputText = z
  .string()
  .min(1)
  .max(MAX_INPUT_BYTES)
  .refine((value) => wellFormed(value) && Buffer.byteLength(value) <= MAX_INPUT_BYTES);
const quoteId = z.uuid();
const modelId = z.string().min(1).max(256);
const providerConfirmation = z.string().min(1).max(2048).refine(wellFormed);
const base = { resourceId: id };
export const modelsInput = z.strictObject(base);
export const quoteInput = z.strictObject({ ...base, model: modelId, input: inputText });
export const confirmInput = z.strictObject({ ...base, quoteId, confirmation: z.string().min(1).max(8500), input: inputText });
export const statusInput = z.strictObject({ ...base, quoteId });
export const assertionInput = z.strictObject({ ...base, instanceId: id, assertion: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

const units = z.int().nonnegative();
const bound = z.int().positive();
const rate = z.object({ id, perMillion: z.object({ input: units, cachedInput: units, output: units }) }).nullish();
export const modelsResult = z.object({
  models: z
    .array(
      z.object({
        id: modelId,
        mode: z.enum(["hosted", "own-key"]),
        contextTokens: bound,
        outputTokens: bound,
        customerRate: rate,
        availability: z.enum(["available", "missing", "invalid", "exhausted", "removed", "key-unavailable"]),
      }),
    )
    .max(256),
});
export const quoteResult = z.object({
  quoteId,
  confirmation: providerConfirmation,
  model: modelId,
  expiresAt: bound,
  inputTokenUpperBound: bound,
  outputTokenLimit: bound,
  maxCredits: units.nullish(),
  customerRate: rate,
});
const usage = z.object({ inputTokens: units, cachedInputTokens: units, outputTokens: units }).refine((value) => value.cachedInputTokens <= value.inputTokens);
export const attemptResult = z.object({
  quoteId,
  status: z.enum(["quoted", "reserved", "dispatched", "ambiguous", "settled", "canceled"]),
  usage: usage.optional(),
  answer: z.string().refine(wellFormed).optional(),
  keyIssue: z.enum(["missing", "invalid", "exhausted", "removed", "key-unavailable"]).optional(),
});

const refusal = z.object({ error: z.string() });
// Only recognized status/code pairs for this protocol are exposed to clients.
const refusalCodes = new Map<number, readonly string[]>([
  [400, ["invalid-input"]],
  [402, ["insufficient-credits"]],
  [404, ["not-found"]],
  [409, ["stale-quote", "confirmation-mismatch", "route-unavailable", "conflict", "invalid-state"]],
  [422, ["model-cap"]],
  [429, ["budget", "request-rate"]],
  [503, ["disabled", "busy"]],
]);

export function providerRefusal(response: ProviderReply) {
  const parsed = refusal.safeParse(response.body);
  return parsed.success && refusalCodes.get(response.status)?.includes(parsed.data.error) ? parsed.data.error : undefined;
}

type Operation = "models" | "quotes" | "requests" | "status";
type ProviderReply = { status: number; body: unknown };
export type AiTransport = (url: URL, init: RequestInit) => Promise<Response>;

export function providerTransport(config: AiProviderConfig, send: AiTransport = fetch) {
  return async (op: Operation, payload: object, instanceId: string, assertion: string): Promise<ProviderReply> => {
    try {
      const response = await send(new URL(`/v1/${op}`, config.origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${config.credential}`,
          "content-type": "application/json",
          "x-ai-instance": instanceId,
          "x-ai-actor": assertion,
        },
        body: JSON.stringify(payload),
      });
      if (!response.body) return { status: response.status, body: null };
      const stream = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > MAX_RESPONSE_BYTES) throw new Error("Provider reply too large.");
          chunks.push(chunk.value);
        }
        const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
        return { status: response.status, body };
      } finally {
        void stream.cancel().catch(() => undefined);
        stream.releaseLock();
      }
    } catch {
      return { status: 0, body: null };
    }
  };
}
