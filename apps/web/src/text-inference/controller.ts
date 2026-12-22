import { InferenceError, inputAllowed, type InferenceClient, type Mode, type Model, type Quote, type Receipt } from "./client";

type Notice = "access" | "offline" | "session" | "policy" | "limit" | "stale" | "refused" | "unavailable";
type Composition = { step: "compose"; input: string; mode?: Mode; model?: Model; notice?: Notice };
type Dialog =
  | Composition
  | { step: "review"; composition: Composition; quote: Quote }
  | { step: "pending"; quoteId: string; quoted?: boolean; checkFailed?: boolean }
  | { step: "done"; receipt: Extract<Receipt, { status: "settled" | "canceled" }> }
  | { step: "blocked"; notice: Notice };

type State = { models: Model[]; dialog?: Dialog; open: boolean; busy?: "quote" | "confirm" | "status"; online: boolean };

function noticeFor(error: unknown): Notice {
  if (!(error instanceof InferenceError)) return "unavailable";
  if (error.code === "offline") return "offline";
  if (error.status === 401) return "session";
  if (error.code === "ai_off") return "policy";
  if (error.code === "daily_limit") return "limit";
  if (["stale_quote", "confirmation_mismatch", "stale-quote", "confirmation-mismatch"].includes(error.code)) return "stale";
  if (!error.absent && [403, 404].includes(error.status) && !error.canceled) return "access";
  return error.canceled || (error.status >= 400 && error.status < 500 && !error.absent) ? "refused" : "unavailable";
}

export function createInferenceController({
  client,
  current,
  onAbsent,
  now = Date.now,
}: {
  client: InferenceClient;
  current: () => boolean;
  onAbsent: () => void;
  now?: () => number;
}) {
  let state: State = { models: [], online: true, open: false };
  let operation: AbortController | undefined;
  let discovery: AbortController | undefined;
  let checkOnFinish = false;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    listeners.forEach((listen) => listen());
  };
  const cancel = () => {
    operation?.abort();
    discovery?.abort();
    operation = discovery = undefined;
    checkOnFinish = false;
  };

  function blocked(notice: Notice) {
    update({ models: [], busy: undefined, dialog: { step: "blocked", notice } });
  }

  function run<T>(kind: NonNullable<State["busy"]>, request: (signal: AbortSignal) => Promise<T>, finish: (result: T) => void, fail: (error: unknown) => void) {
    const task = new AbortController();
    operation = task;
    update({ busy: kind });
    const stillCurrent = () => current() && task === operation;
    return request(task.signal)
      .then(
        (result) => {
          if (stillCurrent()) finish(result);
        },
        (error: unknown) => {
          if (stillCurrent()) fail(error);
        },
      )
      .finally(() => {
        if (task !== operation) return;
        operation = undefined;
        update({ busy: undefined });
        if (checkOnFinish) {
          checkOnFinish = false;
          if (state.open) void checkStatus();
        }
      });
  }

  function finishReceipt(quoteId: string, result: Receipt) {
    if (result.status === "settled" || result.status === "canceled") {
      // A closed dialog only retains an unresolved handle. Discard any answer arriving after it closes.
      update({ dialog: state.open ? { step: "done", receipt: result } : undefined });
    } else update({ dialog: { step: "pending", quoteId, quoted: result.status === "quoted" } });
  }

  function checkStatus() {
    const { dialog, busy, online } = state;
    if (dialog?.step !== "pending" || busy || !online || !current()) return;
    return run(
      "status",
      (signal) => client.status(dialog.quoteId, signal),
      (receipt) => finishReceipt(dialog.quoteId, receipt),
      (error) => {
        const notice = noticeFor(error);
        if (["session", "policy", "access", "stale"].includes(notice)) blocked(notice);
        // A failed lookup leaves the same receipt available for a later explicit check.
        else update({ dialog: { step: "pending", quoteId: dialog.quoteId, checkFailed: true } });
      },
    );
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async discover() {
      if (!current() || !state.online || state.open || discovery) return;
      const task = new AbortController();
      discovery = task;
      try {
        const models = await client.models(task.signal);
        if (current() && task === discovery) update({ models });
      } catch (error) {
        if (!current() || task !== discovery) return;
        if (error instanceof InferenceError && error.absent && error.status === 404) onAbsent();
        update({ models: [] });
      } finally {
        if (task === discovery) discovery = undefined;
      }
    },
    open(input: string) {
      if (!current() || (state.dialog?.step !== "pending" && (!state.online || !state.models.length))) return;
      update({ open: true, dialog: state.dialog?.step === "pending" ? state.dialog : { step: "compose", input } });
    },
    close() {
      if (state.dialog?.step !== "pending") {
        operation?.abort();
        operation = undefined;
        update({ open: false, dialog: undefined, busy: undefined });
      } else update({ open: false });
    },
    setOnline(online: boolean) {
      const reconnected = online && !state.online;
      update({ online });
      if (reconnected && state.open && state.dialog?.step === "pending") {
        if (state.busy) checkOnFinish = true;
        else void checkStatus();
      }
    },
    accessChanged() {
      cancel();
      const pending = state.dialog?.step === "pending" ? state.dialog : undefined;
      update({
        models: [],
        busy: undefined,
        dialog: pending ?? (state.open ? { step: "blocked", notice: "access" } : undefined),
      });
    },
    reset() {
      cancel();
      update({ models: [], dialog: undefined, open: false, busy: undefined });
    },
    edit(patch: Partial<Pick<Composition, "input" | "mode" | "model">>) {
      const { dialog } = state;
      if (dialog?.step !== "compose" || state.busy) return;
      update({ dialog: { ...dialog, ...patch, notice: undefined } });
    },
    revise() {
      if (state.dialog?.step === "review") update({ dialog: state.dialog.composition });
    },
    startNew() {
      if (state.dialog?.step === "pending" && state.dialog.quoted && !state.busy && state.models.length) {
        update({ dialog: { step: "compose", input: "" } });
      }
    },
    quote() {
      const { dialog } = state;
      if (dialog?.step !== "compose" || !dialog.model || state.busy || !state.online || !current() || !inputAllowed(dialog.input)) return;
      const model = state.models.find((m) => m === dialog.model && m.mode === dialog.mode && m.availability === "available");
      if (!model) return;
      const composition = { ...dialog, notice: undefined };
      return run(
        "quote",
        (signal) => client.quote(model.id, dialog.input, signal),
        (quote) => {
          if (quote.expiresAt <= now()) update({ dialog: { ...composition, notice: "stale" } });
          else update({ dialog: { step: "review", composition, quote } });
        },
        (error) => {
          const notice = noticeFor(error);
          if (["session", "policy", "access"].includes(notice)) blocked(notice);
          else update({ dialog: { ...composition, notice } });
        },
      );
    },
    expireQuote() {
      const { dialog } = state;
      if (dialog?.step === "review" && dialog.quote.expiresAt <= now()) update({ dialog: { ...dialog.composition, notice: "stale" } });
    },
    confirm() {
      const { dialog } = state;
      if (dialog?.step !== "review" || state.busy || !state.online || !current()) return;
      const { quote, composition } = dialog;
      if (quote.expiresAt <= now()) {
        update({ dialog: { ...composition, notice: "stale" } });
        return;
      }
      const { quoteId, confirmation } = quote;
      update({ dialog: { step: "pending", quoteId } });
      return run(
        "confirm",
        (signal) => client.confirm(quoteId, confirmation, composition.input, signal),
        (result) => finishReceipt(quoteId, result),
        (error) => {
          const notice = noticeFor(error);
          if (["session", "policy", "access"].includes(notice)) blocked(notice);
          else if (error instanceof InferenceError && (error.canceled || error.code === "confirmation_mismatch" || error.code === "daily_limit")) {
            update({ dialog: state.open ? { ...composition, notice } : undefined });
          }
          // Even stale_quote can be emitted after dispatch if a live grant changes mid-request.
        },
      );
    },
    checkStatus,
  };
}

export type InferenceController = ReturnType<typeof createInferenceController>;
