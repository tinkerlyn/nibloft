import { t } from "@nibloft/shared";
import {
  ACTIONS_BY_SCOPE,
  DEFAULT_EXPIRY_DAYS,
  DEFAULT_OVERLAP_MINUTES,
  MACHINE_ACTIONS,
  MachineKeysError,
  errorMessage,
  type AccountChoice,
  type IssueBody,
  type MachineAction,
  type MachineAuditEntry,
  type MachineKey,
  type MachineKeysClient,
  type MachineScopeKind,
} from "./client";

/*
 * Everything Administration › Machine keys remembers, outside React so that its rules can be tested without a browser.
 *
 * The one-time secret lives in `state.issued` and nowhere else: not in the list, a form, an error, a notice, a query
 * cache, browser storage, the address or the history. It is dropped when the person dismisses it, when the section is
 * left, when the session changes (`reset`) and when the page is hidden for good (`bindLifecycle`). An answer that
 * arrives after a reset is thrown away unread, so it can't bring a secret back.
 */

export interface IssueForm {
  name: string;
  scope: MachineScopeKind;
  teamId: string;
  accountId: string;
  actions: MachineAction[];
  /** Days, or null for a key that never expires (a deliberate choice, never the default). */
  expiresInDays: number | null;
  error: string | null;
  /** Actions the new target can't hold were unticked. */
  dropped: boolean;
}

export interface RotateForm {
  keyId: string;
  overlapMinutes: number;
  expiresInDays: number | null;
  error: string | null;
}

export interface IssuedSecret {
  kind: "issued" | "rotated";
  key: MachineKey;
  secret: string;
  revealed: boolean;
  copied: boolean;
  copyFailed: boolean;
  /** "Close anyway?" is showing, because the key was never copied. */
  confirmingClose: boolean;
  /** For a rotation: the key it replaces, and when that one stops (null: at once). */
  previous: { prefix: string; endsAt: string | null } | null;
}

export interface ActivityState {
  keyId: string;
  status: "loading" | "ready" | "error";
  entries: MachineAuditEntry[];
  next: string | null;
  loadingMore: boolean;
  error: string | null;
}

export interface MachineKeysState {
  keys: { status: "loading" | "ready" | "error"; items: MachineKey[]; error: string | null };
  accounts: AccountChoice[];
  busy: "issue" | "rotate" | "revoke" | null;
  form: IssueForm | null;
  rotate: RotateForm | null;
  revoke: { keyId: string; error: string | null } | null;
  issued: IssuedSecret | null;
  activity: ActivityState | null;
  notice: string | null;
}

const initial = (): MachineKeysState => ({
  keys: { status: "loading", items: [], error: null },
  accounts: [],
  busy: null,
  form: null,
  rotate: null,
  revoke: null,
  issued: null,
  activity: null,
  notice: null,
});

export interface ControllerDeps {
  client: MachineKeysClient;
  /** Puts text on the clipboard; false when it couldn't. */
  copy: (text: string) => Promise<boolean>;
  now?: () => Date;
}

/** Whether a key still works: the list's status, but with an expiry that has passed since it was loaded. */
export function effectiveStatus(key: MachineKey, now: Date): MachineKey["status"] {
  if (key.status === "active" && key.expiresAt && new Date(key.expiresAt) <= now) return "expired";
  return key.status;
}

const IDENTITY_ACTION = "accounts:identity-check";
const STAGED_ACTIONS: readonly MachineAction[] = [IDENTITY_ACTION, "policy:read", "policy:write"];

export function issueActions(scope: MachineScopeKind, pendingActivation: boolean): readonly MachineAction[] {
  return pendingActivation ? STAGED_ACTIONS : ACTIONS_BY_SCOPE[scope];
}

export function canSelectIssueAction(action: MachineAction, selected: readonly MachineAction[], pendingActivation: boolean): boolean {
  return !pendingActivation || selected.every((other) => (other === IDENTITY_ACTION) === (action === IDENTITY_ACTION));
}

function actionsForAccount(actions: MachineAction[], account: AccountChoice | undefined): MachineAction[] {
  if (!account?.pendingActivation) return actions;
  const eligible = actions.filter((action) => STAGED_ACTIONS.includes(action));
  // If the prior selection mixes identity and policy, let the administrator choose which grant to keep.
  return eligible.every((action) => canSelectIssueAction(action, eligible, true)) ? eligible : [];
}

/** What the form still lacks, in words; null when it can be sent. */
export function formProblem(form: IssueForm): string | null {
  if (!form.name.trim()) return t("machineKeys.form.needName");
  if (form.scope === "team" && !form.teamId.trim()) return t("machineKeys.form.needTeam");
  if (form.scope === "account" && !form.accountId) return t("machineKeys.form.needAccount");
  if (!form.actions.length) return t("machineKeys.form.needActions");
  return null;
}

/** The request body of the form: the actions the scope allows, in the server's order. */
export function issueBody(form: IssueForm): IssueBody {
  const allowed = ACTIONS_BY_SCOPE[form.scope];
  const id = form.scope === "team" ? form.teamId.trim() : form.scope === "account" ? form.accountId : undefined;
  return {
    name: form.name.trim(),
    scope: id === undefined ? { kind: form.scope } : { kind: form.scope, id },
    actions: MACHINE_ACTIONS.filter((a) => form.actions.includes(a) && allowed.includes(a)),
    expiresInDays: form.expiresInDays,
  };
}

export function createMachineKeysController({ client, copy, now = () => new Date() }: ControllerDeps) {
  let state = initial();
  let epoch = 0;
  let listRead = 0;
  let accountRead = 0;
  let abort = new AbortController();
  const listeners = new Set<() => void>();

  const set = (patch: Partial<MachineKeysState>) => {
    state = { ...state, ...patch };
    listeners.forEach((l) => l());
  };
  const setForm = (patch: Partial<IssueForm>) => state.form && set({ form: { ...state.form, ...patch } });
  const setRotate = (patch: Partial<RotateForm>) => state.rotate && set({ rotate: { ...state.rotate, ...patch } });
  const setIssued = (patch: Partial<IssuedSecret>) => state.issued && set({ issued: { ...state.issued, ...patch } });
  const keyById = (id: string) => state.keys.items.find((k) => k.id === id);
  const accountById = (id: string) => state.accounts.find((account) => account.id === id);

  async function refresh(run: number) {
    const read = ++listRead;
    try {
      const items = await client.list(abort.signal);
      if (run !== epoch || read !== listRead) return;
      set({ keys: { status: "ready", items, error: null } });
    } catch (error) {
      if (run !== epoch || read !== listRead) return;
      // A failed reload keeps what was shown: the person may be about to revoke something.
      set({ keys: { status: "error", items: state.keys.items, error: errorMessage(error) } });
    }
  }

  async function refreshAccounts(run: number) {
    const read = ++accountRead;
    const accounts = await client.accounts(abort.signal).catch(() => null);
    if (run !== epoch || read !== accountRead || !accounts) return;
    const form = state.form;
    if (!form?.accountId) return set({ accounts });
    const account = accounts.find((choice) => choice.id === form.accountId);
    const actions = account ? actionsForAccount(form.actions, account) : [];
    set({
      accounts,
      form: { ...form, accountId: account?.id ?? "", actions, dropped: form.dropped || actions.length < form.actions.length },
    });
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** Loads the keys (and the accounts a key can be bound to). Only when asked: nothing polls. */
    async load() {
      const run = epoch;
      if (state.keys.status !== "ready") set({ keys: { ...state.keys, status: "loading", error: null } });
      await Promise.all([refresh(run), refreshAccounts(run)]);
    },

    /** Forgets everything, secret included, and cancels what is in flight. The section starts over. */
    reset() {
      epoch++;
      abort.abort();
      abort = new AbortController();
      state = initial();
      listeners.forEach((l) => l());
    },

    // Issuing
    openForm() {
      if (state.busy) return;
      set({
        form: { name: "", scope: "instance", teamId: "", accountId: "", actions: [], expiresInDays: DEFAULT_EXPIRY_DAYS, error: null, dropped: false },
        rotate: null,
        revoke: null,
        notice: null,
      });
    },
    closeForm() {
      if (!state.busy) set({ form: null });
    },
    setName: (name: string) => setForm({ name, error: null }),
    setScope(scope: MachineScopeKind) {
      const form = state.form;
      if (!form || form.scope === scope) return;
      const allowed = ACTIONS_BY_SCOPE[scope];
      const actions = form.actions.filter((a) => allowed.includes(a));
      setForm({ scope, teamId: "", accountId: "", actions, dropped: actions.length < form.actions.length, error: null });
    },
    setTeamId: (teamId: string) => setForm({ teamId, error: null }),
    setAccountId(accountId: string) {
      const form = state.form;
      if (!form || form.scope !== "account" || form.accountId === accountId) return;
      const account = accountById(accountId);
      if (accountId && !account) return;
      const actions = actionsForAccount(form.actions, account);
      setForm({ accountId, actions, dropped: actions.length < form.actions.length, error: null });
    },
    toggleAction(action: MachineAction, on: boolean) {
      const form = state.form;
      if (!form) return;
      const pendingActivation = accountById(form.accountId)?.pendingActivation === true;
      if (!issueActions(form.scope, pendingActivation).includes(action)) return;
      if (on && !canSelectIssueAction(action, form.actions, pendingActivation)) return;
      const rest = form.actions.filter((a) => a !== action);
      setForm({ actions: on ? [...rest, action] : rest, dropped: false, error: null });
    },
    setExpiry: (expiresInDays: number | null) => setForm({ expiresInDays, error: null }),

    async submitIssue() {
      const form = state.form;
      if (!form || state.busy) return;
      const problem = formProblem(form);
      if (problem) return setForm({ error: problem });
      const run = epoch;
      set({ busy: "issue" });
      setForm({ error: null });
      try {
        const { key, secret } = await client.issue(issueBody(form), abort.signal);
        if (run !== epoch) return;
        set({
          busy: null,
          form: null,
          notice: null,
          issued: { kind: "issued", key, secret, revealed: false, copied: false, copyFailed: false, confirmingClose: false, previous: null },
        });
        await refresh(run);
      } catch (error) {
        if (run !== epoch) return;
        set({ busy: null });
        setForm({ error: errorMessage(error) });
        // A write that may have gone through: look at the list before the person tries again.
        if (error instanceof MachineKeysError) {
          if (error.outcomeUnknown) await refresh(run);
          if (error.status === 404 && form.scope === "account") await refreshAccounts(run);
        }
      }
    },

    // Rotating
    openRotate(keyId: string) {
      const key = keyById(keyId);
      if (state.busy || !key || effectiveStatus(key, now()) !== "active") return;
      set({
        rotate: { keyId, overlapMinutes: DEFAULT_OVERLAP_MINUTES, expiresInDays: DEFAULT_EXPIRY_DAYS, error: null },
        form: null,
        revoke: null,
        notice: null,
      });
    },
    closeRotate() {
      if (!state.busy) set({ rotate: null });
    },
    setOverlap: (overlapMinutes: number) => setRotate({ overlapMinutes, error: null }),
    setRotateExpiry: (expiresInDays: number | null) => setRotate({ expiresInDays, error: null }),

    async submitRotate() {
      const form = state.rotate;
      const old = form && keyById(form.keyId);
      if (!form || !old || state.busy) return;
      const run = epoch;
      set({ busy: "rotate" });
      setRotate({ error: null });
      try {
        const { key, secret } = await client.rotate(old.id, { overlapMinutes: form.overlapMinutes, expiresInDays: form.expiresInDays }, abort.signal);
        if (run !== epoch) return;
        // The old key stops at the end of the overlap, or sooner if it was due to expire before.
        const overlapEnd = form.overlapMinutes === 0 ? null : new Date(now().getTime() + form.overlapMinutes * 60_000);
        const earlier = old.expiresAt ? new Date(old.expiresAt) : null;
        const endsAt = overlapEnd && earlier && earlier < overlapEnd ? earlier : overlapEnd;
        set({
          busy: null,
          rotate: null,
          notice: null,
          issued: {
            kind: "rotated",
            key,
            secret,
            revealed: false,
            copied: false,
            copyFailed: false,
            confirmingClose: false,
            previous: { prefix: old.prefix, endsAt: endsAt?.toISOString() ?? null },
          },
        });
        await refresh(run);
      } catch (error) {
        if (run !== epoch) return;
        set({ busy: null });
        setRotate({ error: errorMessage(error) });
        if (error instanceof MachineKeysError && (error.outcomeUnknown || error.status === 404)) await refresh(run);
      }
    },

    // Revoking: always confirmed first, and it takes effect at once.
    askRevoke(keyId: string) {
      const key = keyById(keyId);
      if (state.busy || !key || effectiveStatus(key, now()) !== "active") return;
      set({ revoke: { keyId, error: null }, form: null, rotate: null, notice: null });
    },
    cancelRevoke() {
      if (!state.busy) set({ revoke: null });
    },
    async confirmRevoke() {
      const pending = state.revoke;
      const key = pending && keyById(pending.keyId);
      if (!pending || !key || state.busy) return;
      const run = epoch;
      set({ busy: "revoke", revoke: { ...pending, error: null } });
      try {
        await client.revoke(key.id, abort.signal);
        if (run !== epoch) return;
        set({ busy: null, revoke: null, notice: t("machineKeys.notice.revoked", { name: key.name }) });
        await refresh(run);
      } catch (error) {
        if (run !== epoch) return;
        set({ busy: null, revoke: { keyId: key.id, error: errorMessage(error) } });
        if (error instanceof MachineKeysError && (error.outcomeUnknown || error.status === 404)) await refresh(run);
      }
    },

    // Activity of one key
    async showActivity(keyId: string) {
      if (state.activity?.keyId === keyId) return set({ activity: null });
      const run = epoch;
      set({ activity: { keyId, status: "loading", entries: [], next: null, loadingMore: false, error: null } });
      try {
        const page = await client.audit(keyId, {}, abort.signal);
        if (run !== epoch || state.activity?.keyId !== keyId) return;
        set({ activity: { keyId, status: "ready", entries: page.entries, next: page.next, loadingMore: false, error: null } });
      } catch (error) {
        if (run !== epoch || state.activity?.keyId !== keyId) return;
        set({ activity: { keyId, status: "error", entries: [], next: null, loadingMore: false, error: errorMessage(error) } });
      }
    },
    hideActivity: () => set({ activity: null }),
    async moreActivity() {
      const current = state.activity;
      if (!current?.next || current.loadingMore) return;
      const run = epoch;
      set({ activity: { ...current, loadingMore: true, error: null } });
      try {
        const page = await client.audit(current.keyId, { before: current.next }, abort.signal);
        if (run !== epoch || state.activity?.keyId !== current.keyId) return;
        set({ activity: { ...current, entries: [...current.entries, ...page.entries], next: page.next, loadingMore: false, error: null } });
      } catch (error) {
        if (run !== epoch || state.activity?.keyId !== current.keyId) return;
        set({ activity: { ...current, loadingMore: false, error: errorMessage(error) } });
      }
    },

    // The secret, shown once
    reveal: (on: boolean) => setIssued({ revealed: on }),
    /** A deliberate copy: only when asked, only the secret on screen. Never automatic. */
    async copySecret() {
      const shown = state.issued;
      if (!shown) return;
      const run = epoch;
      const ok = await copy(shown.secret).catch(() => false);
      if (run !== epoch || !state.issued) return;
      setIssued({ copied: ok, copyFailed: !ok });
    },
    /** "Done". A key that was never copied asks once more, since it can't be shown again. */
    dismissSecret() {
      const shown = state.issued;
      if (!shown) return;
      if (!shown.copied && !shown.confirmingClose) return setIssued({ confirmingClose: true });
      set({ issued: null });
    },
    keepSecret: () => setIssued({ confirmingClose: false }),
    /** Closes without asking (leaving the page). */
    discardSecret: () => set({ issued: null }),
  };
}

export type MachineKeysController = ReturnType<typeof createMachineKeysController>;

/**
 * Ties the controller to the page: a changed session starts the section over (secret included), and a page that is
 * going away drops the secret, so it can't come back from the browser's back/forward cache.
 */
export function bindLifecycle(
  controller: Pick<MachineKeysController, "reset" | "load" | "discardSecret">,
  env: { onSessionChange: (listener: () => void) => () => void; onPageHide: (listener: () => void) => () => void },
): () => void {
  const stops = [
    env.onSessionChange(() => {
      controller.reset();
      void controller.load();
    }),
    env.onPageHide(() => controller.discardSecret()),
  ];
  return () => stops.forEach((stop) => stop());
}
