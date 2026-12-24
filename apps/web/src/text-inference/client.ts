export type Mode = "hosted" | "own-key";
export type KeyIssue = "missing" | "invalid" | "exhausted" | "removed" | "key-unavailable";
type Rate = { id: string; perMillion: { input: number; cachedInput: number; output: number } };
type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };
export type Model = {
  id: string;
  mode: Mode;
  availability: "available" | KeyIssue;
  contextTokens: number;
  outputTokens: number;
  customerRate?: Rate | null;
};
export type Quote = {
  quoteId: string;
  model: string;
  confirmation: string;
  expiresAt: number;
  inputTokenUpperBound: number;
  outputTokenLimit: number;
  maxCredits?: number | null;
  customerRate?: Rate | null;
};
export type Receipt = { status: "unresolved" | "quoted" } | { status: "canceled"; keyIssue?: KeyIssue } | { status: "settled"; usage: Usage; answer?: string };

const keyIssues = new Set(["missing", "invalid", "exhausted", "removed", "key-unavailable"]);
const units = (value: number) => Number.isSafeInteger(value) && value >= 0;
const rateValid = (rate: Rate | null | undefined) =>
  rate == null || (typeof rate.id === "string" && units(rate.perMillion?.input) && units(rate.perMillion?.cachedInput) && units(rate.perMillion?.output));

export function inputAllowed(input: string) {
  return (
    !!input.trim() &&
    new TextEncoder().encode(input).length <= 8192 &&
    // Reject isolated UTF-16 surrogates instead of silently substituting them during encoding.
    !/[\uD800-\uDFFF]/u.test(input)
  );
}

export class InferenceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly absent = false,
    readonly canceled = false,
  ) {
    super("Text inference request failed");
  }
}

export function inferenceClient(resourceId: string, send: typeof fetch = fetch, observePolicy = (): ((code: string, status: number) => void) => () => {}) {
  async function post<T>(operation: "models" | "quotes" | "requests" | "status", payload: object, signal: AbortSignal) {
    const reportPolicy = observePolicy();
    const response = await send(`/api/ai/v1/${operation}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      body: JSON.stringify({ resourceId, ...payload }),
    });
    if (response.headers.has("x-nibloft-offline")) throw new InferenceError(0, "offline");
    const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get("cache-control") ?? "");
    // An unregistered route returns the ordinary 404. Registered routes set no-store even on an access refusal.
    if (operation === "models" && response.status === 404 && !noStore) throw new InferenceError(404, "not_found", true);
    const data = (await response.json()) as T & { error?: string; quoteId?: string; status?: string };
    if (!response.ok) {
      const canceled = operation === "requests" && "quoteId" in payload && data?.quoteId === payload.quoteId && data?.status === "canceled";
      const code = typeof data?.error === "string" ? data.error : "";
      if (noStore && !signal.aborted && !canceled) reportPolicy(code, response.status);
      throw new InferenceError(response.status, code, !noStore, canceled);
    }
    return { data, status: response.status };
  }

  async function receipt(operation: "requests" | "status", quoteId: string, signal: AbortSignal, payload = {}) {
    const { data, status } = await post<Receipt>(operation, { quoteId, ...payload }, signal);
    if (data?.quoteId === quoteId) {
      if (status === 202 && data.status === "unresolved") return { status: "unresolved" } as const;
      if (status === 200) {
        if (data.status === "quoted") return { status: "quoted" } as const;
        if (data.status === "canceled") {
          return { status: "canceled", keyIssue: operation === "requests" && keyIssues.has(data.keyIssue ?? "") ? data.keyIssue : undefined } as const;
        }
        if (data.status === "settled") {
          const { usage } = data;
          if (units(usage?.inputTokens) && units(usage.cachedInputTokens) && units(usage.outputTokens) && usage.cachedInputTokens <= usage.inputTokens) {
            return {
              status: "settled",
              usage,
              answer: operation === "requests" && typeof data.answer === "string" ? data.answer : undefined,
            } as const;
          }
        }
      }
    }
    throw new InferenceError(0, "invalid_receipt");
  }

  return {
    async models(signal: AbortSignal) {
      const { data, status } = await post<{ models: Model[] }>("models", {}, signal);
      if (
        status !== 200 ||
        !Array.isArray(data?.models) ||
        data.models.some(
          (model) =>
            !model ||
            typeof model.id !== "string" ||
            !model.id ||
            (model.mode !== "hosted" && model.mode !== "own-key") ||
            (model.availability !== "available" && !keyIssues.has(model.availability)) ||
            !units(model.contextTokens) ||
            !units(model.outputTokens) ||
            !rateValid(model.customerRate),
        )
      )
        throw new InferenceError(0, "invalid_models");
      // A quote selects by ID alone. An ambiguous ID must never implicitly choose a mode.
      const duplicate = new Set<string>();
      const seen = new Set<string>();
      for (const { id } of data.models) {
        if (seen.has(id)) duplicate.add(id);
        seen.add(id);
      }
      return data.models.filter(({ id }) => !duplicate.has(id));
    },
    async quote(model: string, input: string, signal: AbortSignal) {
      const { data, status } = await post<Quote>("quotes", { model, input }, signal);
      if (
        status !== 201 ||
        !data ||
        data.model !== model ||
        typeof data.quoteId !== "string" ||
        !data.quoteId ||
        typeof data.confirmation !== "string" ||
        !data.confirmation ||
        !units(data.expiresAt) ||
        !units(data.inputTokenUpperBound) ||
        !units(data.outputTokenLimit) ||
        (data.maxCredits != null && !units(data.maxCredits)) ||
        !rateValid(data.customerRate)
      )
        throw new InferenceError(0, "invalid_quote");
      return data;
    },
    confirm(quoteId: string, confirmation: string, input: string, signal: AbortSignal) {
      return receipt("requests", quoteId, signal, { confirmation, input });
    },
    status(quoteId: string, signal: AbortSignal) {
      return receipt("status", quoteId, signal);
    },
  };
}

export type InferenceClient = ReturnType<typeof inferenceClient>;
