import { ConnectionError, isTerminal, isUnreachable } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import { validInput, type InferenceClient, type Model, type Quote, type Receipt } from "./client";

type Draft = { kind: "draft"; models: Model[]; model?: Model; input: string; busy?: boolean; issue?: MessageKey };
type Review = { kind: "review"; draft: Draft; quote: Quote; bearer: number };
type Pending = { kind: "pending"; quoteId: string; busy?: "inference.confirming" | "inference.checking"; issue: MessageKey };
type Complete = { kind: "complete"; receipt: Exclude<Receipt, { status: "unresolved" | "quoted" }> };
export type InferenceState = { kind: "loading" } | { kind: "failure"; issue: MessageKey; retry: boolean } | Draft | Review | Pending | Complete;

function issueFor(error: unknown, discovering = false): MessageKey {
  if (!(error instanceof ConnectionError)) return "inference.unavailable";
  const { status, serverCode } = error.details;
  if (status === 401 || sessionEnded(error)) return "inference.session";
  if (serverCode === "ai_off") return "inference.policy";
  if (serverCode === "daily_limit") return "inference.limit";
  if (serverCode === "stale_quote" || serverCode === "confirmation_mismatch") return "inference.stale";
  if (serverCode === "mobile_route_not_allowed" || (discovering && status === 404)) return "inference.unavailable";
  if (status === 403 || status === 404 || status === 410 || status === 423) return "inference.access";
  if (isUnreachable(error) || (status ?? 0) >= 500) return "inference.unavailable";
  if (status !== undefined && status >= 400) return "inference.refused";
  return "inference.unavailable";
}

function sessionEnded(error: unknown) {
  return error instanceof ConnectionError && (isTerminal(error) || error.code === "signed_out");
}

/** One foreground, page-bound flow. Only an in-memory receipt ID survives ambiguous delivery. */
export class InferenceFlow {
  private state: InferenceState = { kind: "loading" };
  private flight?: AbortController;
  private client?: InferenceClient;
  private disposed = false;

  constructor(
    private readonly connect: () => Promise<InferenceClient>,
    private readonly context: { online: () => boolean; authorized: () => boolean; bearer: () => number },
    private readonly publish: (state: InferenceState) => void,
    private readonly now = Date.now,
  ) {}

  private show(state: InferenceState) {
    this.state = state;
    this.publish(state);
  }

  private fail(issue: MessageKey, retry = false) {
    this.show({ kind: "failure", issue, retry });
  }

  private async run<T>(
    send: (client: InferenceClient, signal: AbortSignal, guard: () => void) => Promise<T>,
    receive: (result: T) => void,
    fail: (error: unknown) => void,
  ) {
    const controller = new AbortController();
    this.flight = controller;
    const guard = () => {
      if (!this.context.authorized() || controller.signal.aborted) throw new ConnectionError("cancelled");
      if (!this.context.online()) throw new ConnectionError("offline");
    };
    try {
      guard();
      const client = this.client ?? (await this.connect());
      guard();
      this.client = client;
      const result = await send(client, controller.signal, guard);
      if (controller.signal.aborted) return;
      if (this.context.authorized()) receive(result);
      else this.fail("inference.access");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (this.context.authorized()) fail(error);
      else this.fail("inference.access");
    } finally {
      if (this.flight === controller) this.flight = undefined;
    }
  }

  load = () => {
    if (this.disposed || this.flight || (this.state.kind !== "loading" && this.state.kind !== "failure" && this.state.kind !== "complete")) return;
    if (!this.context.online()) return this.fail("inference.offline", true);
    this.show({ kind: "loading" });
    return this.run(
      (client, signal, beforeSend) => client.models({ signal, beforeSend }),
      (models) => this.show({ kind: "draft", models, input: "" }),
      (error) => {
        const issue = issueFor(error, true);
        this.fail(issue, issue === "inference.unavailable");
      },
    );
  };

  update = (change: { input: string } | { model: Model }) => {
    if (this.disposed || this.flight || this.state.kind !== "draft") return;
    this.show({ ...this.state, ...change, issue: undefined });
  };

  quote = () => {
    const draft = this.state;
    if (this.disposed || this.flight || draft.kind !== "draft" || draft.model?.availability !== "available" || !validInput(draft.input)) return;
    const model = draft.model.id;
    let bearer = this.context.bearer();
    this.show({ ...draft, busy: true, issue: undefined });
    return this.run(
      (client, signal, guard) =>
        client.quote(model, draft.input, {
          signal,
          beforeSend: () => {
            guard();
            bearer = this.context.bearer();
          },
        }),
      (quote) => {
        if (!this.context.online()) this.fail("inference.offline", true);
        else if (bearer !== this.context.bearer() || quote.expiresAt <= this.now()) this.show({ ...draft, issue: "inference.stale" });
        else this.show({ kind: "review", quote, draft: { ...draft, issue: undefined }, bearer });
      },
      (error) => {
        const issue = issueFor(error);
        if (issue === "inference.unavailable" && this.context.online()) this.show({ ...draft, issue });
        else this.fail(issue, issue === "inference.unavailable");
      },
    );
  };

  edit = () => {
    if (this.state.kind === "review") this.show(this.state.draft);
  };

  expire = () => {
    if (this.state.kind === "review") this.show({ ...this.state.draft, issue: "inference.stale" });
  };

  bearerChanged = () => {
    if (this.state.kind === "review") this.expire();
    if (this.state.kind === "complete") {
      const { receipt } = this.state;
      if (receipt.status === "settled" && receipt.answer !== undefined) this.show({ kind: "complete", receipt: { ...receipt, answer: undefined } });
    }
  };

  connectivityLost = () => {
    if (this.state.kind === "pending") return;
    this.flight?.abort();
    this.flight = undefined;
    if (!this.disposed) this.fail("inference.offline", true);
  };

  confirm = () => {
    const review = this.state;
    if (this.disposed || this.flight || review.kind !== "review" || !this.context.online()) return;
    if (review.bearer !== this.context.bearer() || review.quote.expiresAt <= this.now()) return this.expire();
    const { quote, draft } = review;
    const pending: Pending = { kind: "pending", quoteId: quote.quoteId, issue: "inference.pending" };
    let dispatched = false;
    this.show({ ...pending, busy: "inference.confirming" });
    return this.run(
      (client, signal, guard) =>
        client.confirm(quote, draft.input, {
          signal,
          beforeSend: () => {
            guard();
            if (review.bearer !== this.context.bearer() || quote.expiresAt <= this.now()) throw new ConnectionError("cancelled");
            dispatched = true;
          },
        }),
      (receipt) => {
        if (!this.context.online() || review.bearer !== this.context.bearer()) this.show(pending);
        else this.receiveReceipt(pending, receipt);
      },
      (error) => {
        const issue = issueFor(error);
        const bearerChanged = review.bearer !== this.context.bearer();
        if (dispatched && bearerChanged && issue === "inference.stale") return this.show(pending);
        if (
          sessionEnded(error) ||
          issue === "inference.access" ||
          issue === "inference.policy" ||
          issue === "inference.limit" ||
          issue === "inference.stale" ||
          issue === "inference.refused"
        ) {
          this.fail(issue, issue === "inference.stale" || issue === "inference.refused");
        } else if (dispatched) {
          this.show(pending);
        } else {
          const stale = bearerChanged || quote.expiresAt <= this.now();
          this.fail(stale ? "inference.stale" : issue, true);
        }
      },
    );
  };

  check = () => {
    const pending = this.state;
    if (this.disposed || this.flight || pending.kind !== "pending" || !this.context.online()) return;
    this.show({ ...pending, busy: "inference.checking" });
    return this.run(
      (client, signal, beforeSend) => client.status(pending.quoteId, { signal, beforeSend }),
      (receipt) => this.receiveReceipt(pending, receipt),
      (error) => {
        const issue = issueFor(error);
        if (sessionEnded(error) || issue === "inference.access" || issue === "inference.policy") this.fail(issue);
        else this.show({ ...pending, issue: issue === "inference.stale" ? "inference.stale" : "inference.statusFailed" });
      },
    );
  };

  private receiveReceipt(pending: Pending, receipt: Receipt) {
    switch (receipt.status) {
      case "unresolved":
        this.show({ ...pending, issue: "inference.pending" });
        break;
      case "quoted":
        this.show({ ...pending, issue: "inference.quoted" });
        break;
      case "settled":
      case "canceled":
        this.show({ kind: "complete", receipt });
        break;
    }
  }

  dispose() {
    this.disposed = true;
    this.flight?.abort();
    this.flight = undefined;
    this.state = { kind: "loading" };
  }
}
