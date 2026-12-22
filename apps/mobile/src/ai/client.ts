import type { RequestOptions, RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";

const keyIssues = ["missing", "invalid", "exhausted", "removed", "key-unavailable"] as const;
type KeyIssue = (typeof keyIssues)[number];
type Rate = { id: string; perMillion: { input: number; cachedInput: number; output: number } };

export type Model = {
  id: string;
  mode: "hosted" | "own-key";
  contextTokens: number;
  outputTokens: number;
  availability: "available" | KeyIssue;
  customerRate?: Rate;
};

export type Quote = {
  quoteId: string;
  confirmation: string;
  expiresAt: number;
  inputTokenUpperBound: number;
  outputTokenLimit: number;
  maxCredits?: number;
  customerRate?: Rate;
};

type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };
export type Receipt = { status: "unresolved" | "quoted" } | { status: "settled"; usage: Usage; answer?: string } | { status: "canceled"; keyIssue?: KeyIssue };

type Request = <T>(path: string, options: RequestOptions) => Promise<RequestResult<T>>;
type Send = { signal: AbortSignal; beforeSend: () => void };
const malformed = () => new ConnectionError("malformed");
const units = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => units(value) && value > 0;
const text = (value: unknown, limit: number): value is string => typeof value === "string" && value.length > 0 && value.length <= limit;
const keyIssue = (value: unknown) => keyIssues.find((issue) => issue === value);

export const inputLimit = 8192;

export function validInput(input: string) {
  if (!input.trim() || input.length > inputLimit) return false;
  let bytes = 0;
  for (const scalar of input) {
    const first = scalar.charCodeAt(0);
    if (scalar.length === 1 && first >= 0xd800 && first <= 0xdfff) return false;
    bytes += scalar.length === 2 ? 4 : first < 0x80 ? 1 : first < 0x800 ? 2 : 3;
    if (bytes > inputLimit) return false;
  }
  return true;
}

function readRate(value: unknown): Rate | undefined {
  if (value == null) return undefined;
  const { id, perMillion } = record(value);
  const { input, cachedInput, output } = record(perMillion);
  if (!text(id, 128) || !units(input) || !units(cachedInput) || !units(output)) throw malformed();
  return { id, perMillion: { input, cachedInput, output } };
}

function readModel(value: unknown): Model {
  const { id, mode, contextTokens, outputTokens, customerRate, availability } = record(value);
  const available = availability === "available" ? availability : keyIssue(availability);
  if (!text(id, 256) || (mode !== "hosted" && mode !== "own-key") || !positive(contextTokens) || !positive(outputTokens) || !available) throw malformed();
  return { id, mode, contextTokens, outputTokens, availability: available, customerRate: readRate(customerRate) };
}

function readQuote(data: Record<string, unknown>, model: string): Quote {
  const { quoteId, confirmation, expiresAt, inputTokenUpperBound, outputTokenLimit, maxCredits, customerRate } = data;
  if (
    data.model !== model ||
    typeof quoteId !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(quoteId) ||
    !text(confirmation, 8500) ||
    !positive(expiresAt) ||
    !positive(inputTokenUpperBound) ||
    !positive(outputTokenLimit) ||
    (maxCredits != null && !units(maxCredits))
  )
    throw malformed();
  return {
    quoteId,
    confirmation,
    expiresAt,
    inputTokenUpperBound,
    outputTokenLimit,
    maxCredits: maxCredits ?? undefined,
    customerRate: readRate(customerRate),
  };
}

function readReceipt(data: Record<string, unknown>, statusCode: number, quoteId: string, initial: boolean): Receipt {
  if (data.quoteId !== quoteId) throw malformed();
  if (statusCode === 202 && data.status === "unresolved") return { status: "unresolved" };
  if (statusCode !== 200) throw malformed();
  if (data.status === "quoted") return { status: "quoted" };
  if (data.status === "canceled") return { status: "canceled", keyIssue: initial ? keyIssue(data.keyIssue) : undefined };
  if (data.status !== "settled") throw malformed();
  const { inputTokens, cachedInputTokens, outputTokens } = record(data.usage);
  if (!units(inputTokens) || !units(cachedInputTokens) || cachedInputTokens > inputTokens || !units(outputTokens)) throw malformed();
  return {
    status: "settled",
    usage: { inputTokens, cachedInputTokens, outputTokens },
    answer: initial && typeof data.answer === "string" ? data.answer : undefined,
  };
}

export function inferenceClient(request: Request, resourceId: string) {
  async function post(op: "models" | "quotes" | "requests" | "status", body: object, send: Send) {
    const reply = await request<unknown>("/api/mobile/v1/ai/" + op, {
      method: "POST",
      body: { resourceId, ...body },
      timeoutMs: 15_000,
      maxResponseBytes: 128 * 1024,
      // Only a status read may go through the connection client's same-session 401 refresh.
      singleAttempt: op !== "status",
      ...send,
    });
    if (reply.notModified) throw malformed();
    return { status: reply.status, data: record(reply.data) };
  }

  return {
    async models(send: Send) {
      const { status, data } = await post("models", {}, send);
      if (status !== 200 || !Array.isArray(data.models) || data.models.length > 256) throw malformed();
      const models = data.models.map(readModel);
      // The protocol sends only the discovery ID on quote. Ambiguous IDs cannot be quoted safely.
      if (new Set(models.map(({ id }) => id)).size !== models.length) throw malformed();
      return models;
    },
    async quote(model: string, input: string, send: Send) {
      if (!validInput(input)) throw new ConnectionError("invalid_request");
      const { status, data } = await post("quotes", { model, input }, send);
      if (status !== 201) throw malformed();
      return readQuote(data, model);
    },
    async confirm(quote: Quote, input: string, send: Send) {
      const { quoteId, confirmation } = quote;
      const { status, data } = await post("requests", { quoteId, confirmation, input }, send);
      return readReceipt(data, status, quoteId, true);
    },
    async status(quoteId: string, send: Send) {
      const { status, data } = await post("status", { quoteId }, send);
      return readReceipt(data, status, quoteId, false);
    },
  };
}

export type InferenceClient = ReturnType<typeof inferenceClient>;
