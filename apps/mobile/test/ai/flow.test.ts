import { describe, expect, it, vi } from "vitest";
import { inferenceClient, validInput, type Model } from "../../src/ai/client";
import { inferenceScope, inferenceTestEnabled } from "../../src/ai/entry";
import { InferenceFlow, type InferenceState } from "../../src/ai/flow";
import type { RequestOptions, RequestResult } from "../../src/connection/client";
import { apiError, ConnectionError } from "../../src/connection/errors";

const resourceId = "canonical-page";
const quoteId = "f097e426-b7f6-4766-8031-1b6d0f0af02f";
const model: Model = {
  id: "example-model",
  mode: "own-key",
  contextTokens: 8192,
  outputTokens: 1024,
  availability: "available",
  customerRate: { id: "configured-rate", perMillion: { input: 1, cachedInput: 0, output: 2 } },
};
const input = "  Typed text 🤝\nLine two.  ";
const quote = { quoteId, model: model.id, confirmation: "opaque", expiresAt: 2000, inputTokenUpperBound: 64, outputTokenLimit: 256, maxCredits: 1 };
const settled = { quoteId, status: "settled", usage: { inputTokens: 32, cachedInputTokens: 2, outputTokens: 12 }, answer: "Example result" };
const unresolved = { quoteId, status: "unresolved" };
const operation = (path: string) => path.slice("/api/mobile/v1/ai/".length);

function fixture() {
  const calls: { path: string; options: RequestOptions; bearer: number }[] = [];
  const fallback = (path: string): [number, unknown] => {
    switch (operation(path)) {
      case "models":
        return [200, { models: [model] }];
      case "quotes":
        return [201, quote];
      case "requests":
      case "status":
        return [200, settled];
      default:
        throw new Error("Unexpected inference route");
    }
  };
  const ctx = {
    online: true,
    allowed: true,
    bearer: 1,
    now: 1000,
    beforeWire: (_path: string) => {},
    reply: (path: string): [number, unknown] | Promise<[number, unknown]> => fallback(path),
  };
  const publish = vi.fn<(state: InferenceState) => void>();
  const request = async <T>(path: string, options: RequestOptions): Promise<RequestResult<T>> => {
    ctx.beforeWire(path);
    options.beforeSend?.();
    calls.push({ path, options, bearer: ctx.bearer });
    const [status, data] = await ctx.reply(path);
    if (status >= 400) throw apiError(status, data);
    return { status, data: data as T, notModified: false };
  };
  const pin = vi.fn(async () => inferenceClient(request, resourceId));
  const flow = new InferenceFlow(pin, { online: () => ctx.online, authorized: () => ctx.allowed, bearer: () => ctx.bearer }, publish, () => ctx.now);
  async function draft() {
    await flow.load();
    flow.update({ model });
    flow.update({ input });
  }
  async function review() {
    await draft();
    await flow.quote();
  }
  return { ctx, calls, flow, draft, review, pin, state: () => publish.mock.lastCall?.[0], fallback };
}

describe("native inference entry", () => {
  it("requires a development bundle and explicit test opt-in", () => {
    expect(inferenceTestEnabled(false, "1")).toBe(false);
    expect(inferenceTestEnabled(true, undefined)).toBe(false);
    expect(inferenceTestEnabled(true, "true")).toBe(false);
    expect(inferenceTestEnabled(true, "1")).toBe(true);
  });

  it("excludes locked and ineligible pages and changes scope for account, page or grant changes", () => {
    const page = { id: resourceId, workspaceId: "workspace", role: "editor", tree: { sharedGrant: "grant" } };
    const scope = inferenceScope("account", 1, page, "viewer", true);
    expect(scope).toBeDefined();
    expect(inferenceScope("account", 1, { ...page, locked: true }, "viewer", true)).toBeUndefined();
    expect(inferenceScope("account", 1, page, "viewer", false)).toBeUndefined();
    expect(inferenceScope("other", 1, page, "viewer", true)).not.toBe(scope);
    expect(inferenceScope("account", 2, page, "viewer", true)).not.toBe(scope);
    expect(inferenceScope("account", 1, { ...page, id: "other-page" }, "viewer", true)).not.toBe(scope);
    expect(inferenceScope("account", 1, { ...page, tree: { sharedGrant: "other" } }, "viewer", true)).not.toBe(scope);
    expect(inferenceScope("account", 1, page, "editor", true)).not.toBe(scope);
  });
});

describe("page inference", () => {
  it("requires a model, valid typed text and separate quote and confirmation actions", async () => {
    const f = fixture();
    await f.flow.load();
    f.flow.update({ model: { ...model, availability: "invalid" } });
    f.flow.update({ input });
    await f.flow.quote();
    await f.flow.confirm();
    expect(f.calls.map(({ options }) => options.body)).toEqual([{ resourceId }]);

    f.flow.update({ model });
    await f.flow.quote();
    expect(f.calls).toHaveLength(2);
    expect(f.state()).toMatchObject({ kind: "review", quote: { maxCredits: 1, inputTokenUpperBound: 64, outputTokenLimit: 256 } });
    const sending = f.flow.confirm();
    await f.flow.confirm();
    await sending;

    expect(f.calls.map(({ path, options }) => [path, options.method, options.singleAttempt, options.body])).toEqual([
      ["/api/mobile/v1/ai/models", "POST", true, { resourceId }],
      ["/api/mobile/v1/ai/quotes", "POST", true, { resourceId, model: model.id, input }],
      ["/api/mobile/v1/ai/requests", "POST", true, { resourceId, quoteId, confirmation: quote.confirmation, input }],
    ]);
    expect(f.state()).toEqual({ kind: "complete", receipt: { status: "settled", usage: settled.usage, answer: settled.answer } });
    expect(f.pin).toHaveBeenCalledTimes(1);
  });

  it("bounds UTF-8 bytes and rejects empty or malformed text without altering valid input", () => {
    expect(validInput("字".repeat(2730) + "ab")).toBe(true);
    expect(validInput("字".repeat(2730) + "abc")).toBe(false);
    expect(validInput("🤝".repeat(2048))).toBe(true);
    expect(validInput("🤝".repeat(2049))).toBe(false);
    expect(validInput(" ")).toBe(false);
    expect(validInput("\ud800")).toBe(false);
  });

  it.each(["edit", "expired", "rotation", "rotation before dispatch"])("requires a fresh quote after %s", async (change) => {
    const f = fixture();
    await f.review();
    if (change === "edit") {
      f.flow.edit();
      f.flow.update({ input: "Changed input" });
    } else if (change === "expired") f.ctx.now = quote.expiresAt;
    else if (change === "rotation") {
      f.ctx.bearer++;
      f.flow.bearerChanged();
    } else
      f.ctx.beforeWire = () => {
        f.ctx.bearer++;
      };

    await f.flow.confirm();
    expect(f.calls.map(({ path }) => operation(path))).toEqual(["models", "quotes"]);
    expect(f.state()?.kind).not.toBe("review");
    if (change !== "edit") expect(f.state()).toMatchObject({ issue: "inference.stale" });
  });

  it.each(["202", "timeout", "401", "rotation", "rotated stale response", "malformed"])(
    "checks only the receipt with the current same-session bearer after %s",
    async (outcome) => {
      const f = fixture();
      f.ctx.reply = (path) => {
        if (operation(path) === "requests") {
          switch (outcome) {
            case "202":
              return [202, unresolved];
            case "timeout":
              throw new ConnectionError("timeout", { delivery: "unknown" });
            case "401":
              return [401, { error: "bad_token" }];
            case "rotation":
              f.ctx.bearer++;
              return [200, settled];
            case "rotated stale response":
              f.ctx.bearer++;
              return [409, { error: "stale_quote" }];
            case "malformed":
              return [200, { ...settled, quoteId: "unexpected" }];
          }
        }
        return f.fallback(path);
      };
      await f.review();
      await f.flow.confirm();
      expect(f.state()).toEqual({ kind: "pending", quoteId, issue: "inference.pending" });
      expect(f.calls).toHaveLength(3);

      f.ctx.online = false;
      f.flow.connectivityLost();
      await f.flow.check();
      expect(f.calls).toHaveLength(3);
      f.ctx.online = true;
      f.ctx.bearer = 9;
      expect(f.calls).toHaveLength(3);

      await f.flow.check();
      expect(f.calls.at(-1)).toMatchObject({
        path: "/api/mobile/v1/ai/status",
        bearer: 9,
        options: { method: "POST", body: { resourceId, quoteId } },
      });
      expect(f.calls.filter(({ path }) => operation(path) === "requests")).toHaveLength(1);
      expect(f.pin).toHaveBeenCalledTimes(1);
      expect(f.state()).toMatchObject({ kind: "complete", receipt: { status: "settled", usage: settled.usage, answer: undefined } });
    },
  );

  it("keeps a still-quoted receipt available for status only", async () => {
    const f = fixture();
    f.ctx.reply = (path) => {
      if (operation(path) === "requests") return [202, unresolved];
      if (operation(path) === "status") return [200, { quoteId, status: "quoted" }];
      return f.fallback(path);
    };
    await f.review();
    await f.flow.confirm();
    await f.flow.check();
    await f.flow.confirm();
    expect(f.state()).toMatchObject({ kind: "pending", issue: "inference.quoted", quoteId });
    expect(f.calls.map(({ path }) => operation(path))).toEqual(["models", "quotes", "requests", "status"]);
  });

  it("keeps the receipt after a rejected bearer on status and allows a later same-session check", async () => {
    const f = fixture();
    f.ctx.reply = (path) => {
      if (operation(path) === "requests") return [202, unresolved];
      if (operation(path) === "status" && f.ctx.bearer === 1) return [401, { error: "bad_token" }];
      return f.fallback(path);
    };
    await f.review();
    await f.flow.confirm();
    await f.flow.check();
    expect(f.state()).toEqual({ kind: "pending", issue: "inference.statusFailed", quoteId });
    f.ctx.bearer++;
    await f.flow.check();
    expect(f.state()).toMatchObject({ kind: "complete", receipt: { answer: undefined } });
  });

  it("requires another explicit quote after provider unavailability and clears the composer on network loss", async () => {
    const f = fixture();
    f.ctx.reply = (path) => (operation(path) === "quotes" ? [503, { error: "provider_unavailable" }] : f.fallback(path));
    await f.draft();
    await f.flow.quote();
    expect(f.state()).toMatchObject({ kind: "draft", issue: "inference.unavailable" });
    await f.flow.confirm();
    expect(f.calls).toHaveLength(2);
    f.ctx.online = false;
    f.flow.connectivityLost();
    expect(f.state()).toEqual({ kind: "failure", issue: "inference.offline", retry: true });
    f.ctx.online = true;
    await f.flow.load();
    expect(f.state()).toMatchObject({ kind: "draft", input: "" });
    expect(f.calls.map(({ path }) => operation(path))).toEqual(["models", "quotes", "models"]);
  });

  it.each([
    [403, "ai_off", "inference.policy"],
    [404, "not_found", "inference.access"],
    [409, "stale_quote", "inference.stale"],
    [409, "confirmation_mismatch", "inference.stale"],
    [429, "daily_limit", "inference.limit"],
    [401, "session_revoked", "inference.session"],
  ])("clears sensitive state on a %s %s refusal", async (status, error, issue) => {
    const f = fixture();
    f.ctx.reply = (path) => (operation(path) === "requests" ? [status, { error }] : f.fallback(path));
    await f.review();
    await f.flow.confirm();
    expect(f.state()).toEqual({ kind: "failure", issue, retry: status === 409 });
    await f.flow.check();
    expect(f.calls.map(({ path }) => operation(path))).toEqual(["models", "quotes", "requests"]);
  });

  it("shows a typed provider key refusal without an answer", async () => {
    const f = fixture();
    f.ctx.reply = (path) =>
      operation(path) === "requests" ? [200, { quoteId, status: "canceled", keyIssue: "invalid", answer: "discard" }] : f.fallback(path);
    await f.review();
    await f.flow.confirm();
    expect(f.state()).toEqual({ kind: "complete", receipt: { status: "canceled", keyIssue: "invalid" } });
  });

  it.each(["older", "unreachable", "provider", "offline"])("gives a bounded failure on %s and never submits or falls back", async (reason) => {
    const f = fixture();
    if (reason === "offline") f.ctx.online = false;
    f.ctx.reply = () => {
      if (reason === "unreachable") throw new ConnectionError("offline");
      if (reason === "older") return [404, { error: "not_found" }];
      return [503, { error: "provider_unavailable" }];
    };
    await f.flow.load();
    await f.flow.quote();
    await f.flow.confirm();
    expect(f.state()).toEqual({ kind: "failure", issue: reason === "offline" ? "inference.offline" : "inference.unavailable", retry: true });
    expect(f.calls.map(({ path }) => path)).toEqual(reason === "offline" ? [] : ["/api/mobile/v1/ai/models"]);
  });

  it("checks page authorization immediately before sending quote text", async () => {
    const f = fixture();
    await f.draft();
    f.ctx.beforeWire = () => {
      f.ctx.allowed = false;
    };
    await f.flow.quote();
    expect(f.calls).toHaveLength(1);
    expect(f.state()).toEqual({ kind: "failure", issue: "inference.access", retry: false });
  });

  it.each(["close", "authorization lost"])("ignores an in-flight answer after %s", async (reason) => {
    const f = fixture();
    const response = Promise.withResolvers<[number, unknown]>();
    const dispatched = Promise.withResolvers<void>();
    f.ctx.reply = (path) => {
      if (operation(path) !== "requests") return f.fallback(path);
      dispatched.resolve();
      return response.promise;
    };
    await f.review();
    const sending = f.flow.confirm();
    await dispatched.promise;
    if (reason === "close") f.flow.dispose();
    else f.ctx.allowed = false;
    response.resolve([200, settled]);
    await sending;
    expect(f.state()?.kind).not.toBe("complete");
    await f.flow.check();
    expect(f.calls).toHaveLength(3);
    if (reason === "close") expect(f.calls.at(-1)?.options.signal?.aborted).toBe(true);
    else expect(f.state()).toMatchObject({ kind: "failure", issue: "inference.access" });
  });
});
