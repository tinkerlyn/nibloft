import { t } from "@nibloft/shared";

/*
 * Administration › Machine keys talks to /api/admin/machine-keys (docs/API.md › Machine keys). This client is
 * deliberately separate from the shared `api()` helper: these calls are privileged, and one of them answers a secret.
 * So it never retries, queues, replays or keeps anything: every request goes out once with `cache: "no-store"`, an
 * Idempotency-Key is never sent (a replayed issue would make a second key), and no answer is read back from the
 * service worker's offline copy. Errors say what happened without ever carrying the request or the secret.
 */

/** The named actions a key can be granted (the table in docs/API.md; a test compares it with the server's list). */
export const MACHINE_ACTIONS = [
  "accounts:read",
  "accounts:write",
  "accounts:identity-check",
  "accounts:identity-confirm",
  "teams:write",
  "team-keys:write",
  "members:read",
  "members:match",
  "members:write",
  "groups:read",
  "groups:write",
  "policy:read",
  "policy:write",
  "usage:read",
  "ai:verify-actor",
  "backup:read",
  "backup:run",
  "scoped-backups:run",
  "audit:read",
] as const;
export type MachineAction = (typeof MACHINE_ACTIONS)[number];

export type MachineScopeKind = "instance" | "team" | "account";
export const SCOPE_KINDS: readonly MachineScopeKind[] = ["instance", "team", "account"];

/** The actions available within each key scope. */
export const ACTIONS_BY_SCOPE: Record<MachineScopeKind, readonly MachineAction[]> = {
  instance: MACHINE_ACTIONS.filter((action) => action !== "groups:read" && action !== "groups:write" && action !== "members:match"),
  team: [
    "members:read",
    "members:match",
    "members:write",
    "groups:read",
    "groups:write",
    "policy:read",
    "policy:write",
    "usage:read",
    "backup:read",
    "backup:run",
    "audit:read",
  ],
  account: ["accounts:identity-check", "policy:read", "policy:write", "usage:read", "backup:read", "backup:run", "audit:read"],
};

/** The actions that change something (the others only read). */
export const WRITE_ACTIONS: readonly MachineAction[] = [
  "accounts:write",
  "accounts:identity-confirm",
  "teams:write",
  "team-keys:write",
  "members:write",
  "groups:write",
  "policy:write",
  "backup:run",
  "scoped-backups:run",
];

/** Lifetimes offered when issuing or rotating (days); `null` is no expiry, never the default. */
export const EXPIRY_CHOICES: readonly number[] = [30, 90, 180, 365];
export const DEFAULT_EXPIRY_DAYS = 90;
/** How long a rotated key's predecessor keeps working (minutes; the server accepts 0 to 1440). */
export const OVERLAP_CHOICES: readonly number[] = [0, 15, 60, 240, 1440];
export const DEFAULT_OVERLAP_MINUTES = 60;

export interface MachineKey {
  id: string;
  name: string;
  prefix: string;
  scope: { kind: MachineScopeKind; id: string | null };
  actions: string[];
  status: "active" | "expired" | "revoked";
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rotatedFrom: string | null;
  /** The ID of the key that made it, for a key no administrator issued. */
  issuedBy?: string;
}

export interface MachineAuditEntry {
  id: string;
  createdAt: string;
  key: { id: string; name: string };
  resource: { kind: MachineScopeKind; id?: string };
  action: string | null;
  event: string;
  method: string;
  route: string;
  status: number;
  target: { type: string; id: string | null } | null;
  details: Record<string, unknown> | null;
  idempotencyKey: string | null;
  ip?: string | null;
}

/** An account a key can be bound to. */
export interface AccountChoice {
  id: string;
  name: string;
  email: string;
  pendingActivation?: true;
}

export interface IssueBody {
  name: string;
  scope: { kind: MachineScopeKind; id?: string };
  actions: MachineAction[];
  expiresInDays: number | null;
}
export interface RotateBody {
  overlapMinutes: number;
  expiresInDays: number | null;
}

/**
 * A failed call. `outcomeUnknown` is true when a write may have reached the server (the connection dropped, or a proxy
 * answered for a server that didn't): the caller must look at the list before trying again.
 */
export class MachineKeysError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = "MachineKeysError";
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error && error.message ? error.message : t("machineKeys.error.unexpected"));

export interface MachineKeysClient {
  list(signal?: AbortSignal): Promise<MachineKey[]>;
  accounts(signal?: AbortSignal): Promise<AccountChoice[]>;
  issue(body: IssueBody, signal?: AbortSignal): Promise<{ key: MachineKey; secret: string }>;
  rotate(id: string, body: RotateBody, signal?: AbortSignal): Promise<{ key: MachineKey; secret: string }>;
  revoke(id: string, signal?: AbortSignal): Promise<MachineKey>;
  audit(keyId: string, page?: { before?: string | null; limit?: number }, signal?: AbortSignal): Promise<{ entries: MachineAuditEntry[]; next: string | null }>;
}

type Send = (input: string, init: RequestInit) => Promise<Response>;

const GATEWAY = new Set([502, 503, 504]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string";
const maybeText = (v: unknown): v is string | null => v === null || typeof v === "string";

function isKey(v: unknown): v is MachineKey {
  if (!isRecord(v) || !isRecord(v.scope)) return false;
  return (
    text(v.id) &&
    text(v.name) &&
    text(v.prefix) &&
    SCOPE_KINDS.includes(v.scope.kind as MachineScopeKind) &&
    maybeText(v.scope.id) &&
    Array.isArray(v.actions) &&
    v.actions.every(text) &&
    (v.status === "active" || v.status === "expired" || v.status === "revoked") &&
    text(v.createdAt) &&
    maybeText(v.expiresAt) &&
    maybeText(v.revokedAt) &&
    maybeText(v.lastUsedAt) &&
    maybeText(v.rotatedFrom) &&
    (v.issuedBy === undefined || text(v.issuedBy))
  );
}

const isSecret = (v: unknown): v is string => text(v) && v.startsWith("nmk_") && v.length > 12;

function isEntry(v: unknown): v is MachineAuditEntry {
  return (
    isRecord(v) &&
    text(v.id) &&
    text(v.createdAt) &&
    isRecord(v.key) &&
    text(v.key.id) &&
    text(v.event) &&
    text(v.method) &&
    text(v.route) &&
    typeof v.status === "number"
  );
}

/** What went wrong, in words, for the operation that failed. Only the server's own validation message is passed on. */
function describe(status: number, serverMessage: string | undefined, operation: "read" | "issue" | "rotate" | "revoke"): string {
  if (status === 401) return t("machineKeys.error.session");
  if (status === 403) return t("machineKeys.error.forbidden");
  if (status === 404) return operation === "issue" ? t("machineKeys.error.target") : t("machineKeys.error.gone");
  if (status === 429) return t("machineKeys.error.tooMany");
  if ((status === 400 || status === 422) && serverMessage) return serverMessage;
  if (status === 400 || status === 422) return t("machineKeys.error.invalid");
  return t("common.errorStatus", { status });
}

/** The client over `send` (the browser's fetch unless a test gives another). */
export function createMachineKeysClient(send: Send = (input, init) => globalThis.fetch(input, init)): MachineKeysClient {
  async function call(
    path: string,
    operation: "read" | "issue" | "rotate" | "revoke",
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const write = operation !== "read";
    let res: Response;
    try {
      res = await send(path, {
        method: init.method ?? "GET",
        credentials: "same-origin",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: init.signal,
        headers: init.body !== undefined ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new MachineKeysError(0, "offline", write ? t("machineKeys.error.unknownOutcome") : t("offline.unavailable"), write);
    }
    // The service worker marks answers it serves from its offline copy: never shown for these privileged calls.
    if (res.headers.has("x-nibloft-offline")) throw new MachineKeysError(0, "offline", t("offline.unavailable"));
    const data: unknown = res.headers.get("content-type")?.includes("application/json") ? await res.json().catch(() => null) : null;
    if (GATEWAY.has(res.status) && !(isRecord(data) && text(data.error))) {
      throw new MachineKeysError(0, "offline", write ? t("machineKeys.error.unknownOutcome") : t("offline.unavailable"), write);
    }
    if (!res.ok) {
      const code = isRecord(data) && text(data.error) ? data.error : "error";
      const message = isRecord(data) && text(data.message) ? data.message : undefined;
      throw new MachineKeysError(res.status, code, describe(res.status, message, operation));
    }
    return data;
  }

  /** A 2xx whose body isn't what the contract says: for a write the key may exist, so the caller reloads the list. */
  const unexpected = (write: boolean) => new MachineKeysError(200, "unexpected_response", t("machineKeys.error.unexpected"), write);

  const keyAndSecret = (data: unknown) => {
    if (!isRecord(data) || !isKey(data.key) || !isSecret(data.secret)) throw unexpected(true);
    return { key: data.key, secret: data.secret };
  };

  return {
    async list(signal) {
      const data = await call("/api/admin/machine-keys", "read", { signal });
      if (!isRecord(data) || !Array.isArray(data.keys) || !data.keys.every(isKey)) throw unexpected(false);
      return data.keys;
    },
    async accounts(signal) {
      const data = await call("/api/admin/users", "read", { signal });
      if (!isRecord(data) || !Array.isArray(data.users)) throw unexpected(false);
      const accounts: AccountChoice[] = [];
      for (const user of data.users as unknown[]) {
        if (!isRecord(user) || !text(user.id) || !text(user.name) || !text(user.email) || user.role === "guest") continue;
        const { id, name, email } = user;
        if (user.disabled !== true) accounts.push({ id, name, email });
        else if (user.role === "member" && user.pendingActivation === true) accounts.push({ id, name, email, pendingActivation: true });
      }
      return accounts;
    },
    async issue(body, signal) {
      return keyAndSecret(await call("/api/admin/machine-keys", "issue", { method: "POST", body, signal }));
    },
    async rotate(id, body, signal) {
      return keyAndSecret(await call(`/api/admin/machine-keys/${encodeURIComponent(id)}/rotate`, "rotate", { method: "POST", body, signal }));
    },
    async revoke(id, signal) {
      const data = await call(`/api/admin/machine-keys/${encodeURIComponent(id)}`, "revoke", { method: "DELETE", signal });
      if (!isRecord(data) || !isKey(data.key)) throw unexpected(true);
      return data.key;
    },
    async audit(keyId, page = {}, signal) {
      const query = new URLSearchParams({ keyId, limit: String(page.limit ?? 20) });
      if (page.before) query.set("before", page.before);
      const data = await call(`/api/admin/machine-keys/audit?${query}`, "read", { signal });
      if (!isRecord(data) || !Array.isArray(data.entries) || !data.entries.every(isEntry) || !maybeText(data.next ?? null)) throw unexpected(false);
      return { entries: data.entries, next: (data.next as string | null | undefined) ?? null };
    },
  };
}
