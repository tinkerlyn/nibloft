import { z } from "zod";
import type { AiProviderConfig } from "./config.js";
import type { AiTransport } from "./provider.js";

/**
 * How long one streamed answer may take. Its assertion stays verifiable until then, or until the session's own deadline
 * if that is sooner.
 */
export const CHAT_LIMIT_MS = 10 * 60_000;
/** Longest answer asked for, in tokens. A model with a lower limit keeps its own. */
export const CHAT_OUTPUT_TOKENS = 8000;
const IDLE_MS = 120_000;
const MAX_REFUSAL_BYTES = 64 * 1024;
const MAX_LINE_CHARS = 256 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type ChatUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };
export type ChatEvent = { text: string } | { finish: string } | { usage: ChatUsage } | { error: string } | { done: true };

/** The provider's codes that clients may see. Any other becomes `provider_error`. */
const CODES = new Set([
  "invalid-input",
  "too-large",
  "unauthenticated",
  "insufficient-credits",
  "not-found",
  "route-unavailable",
  "conflict",
  "invalid-state",
  "duplicate-request",
  "key-invalid",
  "key-exhausted",
  "model-cap",
  "budget",
  "request-rate",
  "provider-refused",
  "unresolved",
  "disabled",
  "busy",
]);
const known = (code: string | undefined) => (code !== undefined && CODES.has(code) ? code : "provider_error");

const refusal = z.object({
  error: z.object({ code: z.string().max(64), request_id: z.string().nullish() }),
  request_id: z.string().nullish(),
});
const errorCode = z.object({ code: z.string().max(64) });
const units = z.int().nonnegative();
const reportedUsage = z.object({
  prompt_tokens: units,
  completion_tokens: units,
  prompt_tokens_details: z.object({ cached_tokens: units.nullish() }).nullish(),
});
const chunk = z.object({
  error: z.unknown().optional(),
  choices: z.array(z.object({ delta: z.object({ content: z.string().nullish() }).nullish(), finish_reason: z.string().nullish() })).optional(),
  usage: z.unknown().optional(),
});

/** A request that got no stream. `sent` is false only when the provider or the failed connection rules out that it was. */
export class ChatRefused extends Error {
  constructor(
    readonly code: string,
    readonly sent: boolean,
    readonly status = 502,
  ) {
    super(code);
  }
}

/** Failures before a connection existed, so nothing can have been sent. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

async function* read(body: ReadableStream<Uint8Array>, max: number, alive: () => void) {
  const reader = body.getReader();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      alive();
      length += value.byteLength;
      if (length > max) throw new Error("Provider reply too large.");
      yield value;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function parse(data: string): ChatEvent[] {
  if (data === "[DONE]") return [{ done: true }];
  const value = chunk.parse(JSON.parse(data));
  if (value.error !== undefined && value.error !== null) return [{ error: known(errorCode.safeParse(value.error).data?.code) }];
  const events: ChatEvent[] = [];
  const choice = value.choices?.[0];
  if (choice?.delta?.content) events.push({ text: choice.delta.content });
  if (choice?.finish_reason) events.push({ finish: choice.finish_reason });
  const usage = reportedUsage.safeParse(value.usage);
  if (usage.success) {
    const { prompt_tokens: inputTokens, completion_tokens: outputTokens, prompt_tokens_details: details } = usage.data;
    events.push({ usage: { inputTokens, outputTokens, cachedInputTokens: details?.cached_tokens ?? 0 } });
  }
  return events;
}

async function* events(body: ReadableStream<Uint8Array>, alive: () => void, stop: () => void): AsyncGenerator<ChatEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const bytes of read(body, MAX_STREAM_BYTES, alive)) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      if (buffer.length > MAX_LINE_CHARS) throw new Error("Provider event too large.");
      for (const line of lines) if (line.startsWith("data:")) yield* parse(line.slice(5).trim());
    }
  } finally {
    stop();
  }
}

/**
 * Sends one chat request and returns its events. Never retries. Throws ChatRefused when no stream begins. The events
 * throw when the stream breaks, which says nothing about whether the provider charges for it.
 */
export async function openChat(
  config: AiProviderConfig,
  send: AiTransport,
  call: { instanceId: string; assertion: string; resourceId: string; requestId: string; model: string; maxTokens: number; messages: readonly ChatMessage[] },
  signal: AbortSignal,
): Promise<AsyncGenerator<ChatEvent>> {
  const idle = new AbortController();
  const silence = setTimeout(() => idle.abort(), IDLE_MS);
  silence.unref();
  const alive = () => void silence.refresh();
  const stop = () => clearTimeout(silence);
  let response: Response;
  try {
    response = await send(new URL("/v1/chat/completions", config.origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, idle.signal]),
      headers: {
        authorization: `Bearer ${config.credential}`,
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        "x-ai-instance": call.instanceId,
        "x-ai-actor": call.assertion,
        "x-ai-resource": call.resourceId,
        "idempotency-key": call.requestId,
      },
      body: JSON.stringify({
        model: call.model,
        messages: call.messages,
        max_tokens: call.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (error) {
    stop();
    const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
    const connected = !(typeof code === "string" && NOT_CONNECTED.has(code));
    throw new ChatRefused(connected ? "lost" : "provider_unavailable", connected);
  }
  alive();
  if (response.status === 200 && response.body && /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
    return events(response.body, alive, stop);
  }
  let parsed: z.infer<typeof refusal> | undefined;
  try {
    const chunks: Uint8Array[] = [];
    if (response.body) for await (const bytes of read(response.body, MAX_REFUSAL_BYTES, alive)) chunks.push(bytes);
    if (response.status >= 400) parsed = refusal.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data;
  } catch {
    // Not the provider's error shape: a proxy in between, or a cut reply. Nothing is known about the request.
  } finally {
    stop();
  }
  if (!parsed) throw new ChatRefused("lost", true);
  const code = known(parsed.error.code);
  // A duplicate belongs to the request that used the ID first, so it is not released here.
  const sent = code === "duplicate-request" || !!(parsed.error.request_id ?? parsed.request_id);
  throw new ChatRefused(code, sent, response.status);
}
