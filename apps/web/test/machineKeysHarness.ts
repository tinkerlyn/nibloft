import { vi } from "vitest";
import { ACTIONS_BY_SCOPE, MACHINE_ACTIONS, type MachineAuditEntry, type MachineKey } from "../src/machine-keys/client";

/*
 * A stand-in for the server's /api/admin/machine-keys routes, built from docs/API.md › Machine keys and the server's
 * own validation (strict bodies, the actions each scope may hold, expiry and overlap bounds). It answers real Response
 * objects over a fetch function, so the client under test speaks the actual HTTP contract, and it records every call.
 */

export const NOW = new Date("2026-12-21T10:00:00.000Z");
export const SECRET = "nmk_Zx9Q2mT7vB4nK8sL1wR6yH3cD5fG0j01";
export const secretFor = (n: number) => `${SECRET.slice(0, -2)}${String(n).padStart(2, "0")}`;
const DAY = 86_400_000;

export interface Call {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  init: RequestInit;
  body: unknown;
}

export const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  email: `${id}@example.test`,
  role: "member",
  disabled: false,
  ...extra,
});

export function makeKey(id: string, extra: Partial<MachineKey> = {}): MachineKey {
  return {
    id,
    name: `Key ${id}`,
    prefix: `nmk_${id.padEnd(6, "x").slice(0, 6)}`,
    scope: { kind: "instance", id: null },
    actions: ["policy:read"],
    status: "active",
    createdBy: "admin",
    createdAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    rotatedFrom: null,
    ...extra,
  };
}

export function makeEntry(n: number, keyId: string, extra: Partial<MachineAuditEntry> = {}): MachineAuditEntry {
  return {
    id: `line_${String(n).padStart(3, "0")}`,
    createdAt: new Date(NOW.getTime() - n * 60_000).toISOString(),
    key: { id: keyId, name: `Key ${keyId}` },
    resource: { kind: "instance" },
    action: "policy:read",
    event: "policy.read",
    method: "GET",
    route: "/instance/policy",
    status: 200,
    target: null,
    details: null,
    idempotencyKey: null,
    ip: "203.0.113.7",
    ...extra,
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const isInt = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** The server's issue schema (strict body, scope/id pairing, actions the scope may hold), as a message or null. */
function issueProblem(body: unknown): string | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return "invalid_input";
  if (Object.keys(b).some((k) => !["name", "scope", "actions", "expiresInDays"].includes(k))) return "unrecognized_keys";
  if (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > 100) return "name";
  const scope = b.scope as { kind?: string; id?: unknown } | undefined;
  if (!scope || !(scope.kind === "instance" || scope.kind === "team" || scope.kind === "account")) return "scope";
  if (Object.keys(scope).some((k) => !["kind", "id"].includes(k))) return "scope_keys";
  if ((scope.kind === "instance") !== (scope.id === undefined)) return "scope.id";
  if (scope.id !== undefined && (typeof scope.id !== "string" || !scope.id || scope.id.length > 64)) return "scope.id";
  const actions = b.actions;
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > MACHINE_ACTIONS.length) return "actions";
  for (const a of actions) if (!(MACHINE_ACTIONS as readonly string[]).includes(a) || !ACTIONS_BY_SCOPE[scope.kind].includes(a)) return "actions";
  if (b.expiresInDays !== undefined && b.expiresInDays !== null && !isInt(b.expiresInDays, 1, 3650)) return "expiresInDays";
  return null;
}

export interface FakeServerOptions {
  keys?: MachineKey[];
  users?: Record<string, unknown>[];
  teams?: string[];
  audit?: MachineAuditEntry[];
  admin?: boolean;
}

export type Failure = { status: number; body?: unknown; headers?: Record<string, string> } | "network";

export function createFakeServer(options: FakeServerOptions = {}) {
  let keys = [...(options.keys ?? [])];
  const users = options.users ?? [
    person("ada", "Ada Lovelace"),
    person("grace", "Grace Hopper"),
    person("kid", "Disabled", { disabled: true }),
    person("guest1", "Guest", { role: "guest" }),
  ];
  const teams = new Set(options.teams ?? ["team_a"]);
  const audit = options.audit ?? [];
  const calls: Call[] = [];
  const failures: { route: string; failure: Failure }[] = [];
  const holds = new Map<string, Promise<void>>();
  let issued = 0;

  const ownStatus = (k: MachineKey): MachineKey["status"] => (k.revokedAt ? "revoked" : k.expiresAt && new Date(k.expiresAt) <= NOW ? "expired" : "active");
  /** A key made by another one ends with it (rotations of that one aside). */
  const statusOf = (k: MachineKey) => (k.issuedBy && ownStatus(keys.find(({ id }) => id === k.issuedBy)!) !== "active" ? "revoked" : ownStatus(k));
  const view = (k: MachineKey) => ({ ...k, status: statusOf(k) });

  async function handle(input: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input, "https://nibloft.test");
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, search: url.search, headers, init, body });
    const route = `${method} ${url.pathname}`;
    const held = holds.get(route);
    if (held) await held;
    const failureAt = failures.findIndex((f) => f.route === route);
    if (failureAt >= 0) {
      const [{ failure }] = failures.splice(failureAt, 1);
      if (failure === "network") throw new TypeError("Failed to fetch");
      return json(failure.status, failure.body ?? { error: "error", message: "Failed" }, failure.headers);
    }
    if (options.admin === false) return json(403, { error: "forbidden", message: "Forbidden" });

    if (route === "GET /api/admin/users") return json(200, { users });
    if (route === "GET /api/admin/machine-keys") return json(200, { keys: keys.map(view) });
    if (route === "POST /api/admin/machine-keys") {
      const problem = issueProblem(body);
      if (problem) return json(400, { error: "invalid_input", message: `Invalid input (${problem})` });
      const b = body as { name: string; scope: { kind: "instance" | "team" | "account"; id?: string }; actions: string[]; expiresInDays?: number | null };
      const exists = b.scope.kind === "instance" || (b.scope.kind === "team" ? teams.has(b.scope.id!) : users.some((u) => u.id === b.scope.id && !u.disabled));
      if (!exists) return json(404, { error: "not_found", message: "Not found" });
      const n = ++issued;
      const key = makeKey(`new${n}`, {
        name: b.name.trim(),
        prefix: secretFor(n).slice(0, 10),
        scope: { kind: b.scope.kind, id: b.scope.id ?? null },
        actions: [...new Set(b.actions)],
        createdAt: NOW.toISOString(),
        expiresAt: b.expiresInDays ? new Date(NOW.getTime() + b.expiresInDays * DAY).toISOString() : null,
      });
      keys = [key, ...keys];
      return json(200, { key: view(key), secret: secretFor(n) });
    }
    const rotate = /^POST \/api\/admin\/machine-keys\/([^/]+)\/rotate$/.exec(route);
    if (rotate) {
      const old = keys.find((k) => k.id === decodeURIComponent(rotate[1]!));
      const b = (body ?? {}) as { overlapMinutes?: unknown; expiresInDays?: unknown };
      if (
        Object.keys(b).some((k) => !["overlapMinutes", "expiresInDays"].includes(k)) ||
        (b.overlapMinutes !== undefined && !isInt(b.overlapMinutes, 0, 1440))
      ) {
        return json(400, { error: "invalid_input", message: "Invalid input (overlapMinutes)" });
      }
      if (b.expiresInDays !== undefined && b.expiresInDays !== null && !isInt(b.expiresInDays, 1, 3650))
        return json(400, { error: "invalid_input", message: "Invalid input (expiresInDays)" });
      if (!old || statusOf(old) !== "active") return json(404, { error: "not_found", message: "Not found" });
      const overlap = (b.overlapMinutes as number | undefined) ?? 60;
      const until = new Date(NOW.getTime() + overlap * 60_000);
      if (overlap === 0) old.revokedAt = NOW.toISOString();
      else if (!old.expiresAt || new Date(old.expiresAt) > until) old.expiresAt = until.toISOString();
      const n = ++issued;
      const key = makeKey(`new${n}`, {
        name: old.name,
        prefix: secretFor(n).slice(0, 10),
        scope: old.scope,
        actions: old.actions,
        createdAt: NOW.toISOString(),
        expiresAt: b.expiresInDays ? new Date(NOW.getTime() + (b.expiresInDays as number) * DAY).toISOString() : null,
        rotatedFrom: old.id,
      });
      keys = [key, ...keys];
      return json(200, { key: view(key), secret: secretFor(n) });
    }
    const revoke = /^DELETE \/api\/admin\/machine-keys\/([^/]+)$/.exec(route);
    if (revoke) {
      const key = keys.find((k) => k.id === decodeURIComponent(revoke[1]!));
      if (!key || key.revokedAt) return json(404, { error: "not_found", message: "Not found" });
      key.revokedAt = NOW.toISOString();
      return json(200, { key: view(key) });
    }
    if (route === "GET /api/admin/machine-keys/audit") {
      const keyId = url.searchParams.get("keyId");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const before = url.searchParams.get("before");
      const all = audit.filter((e) => !keyId || e.key.id === keyId);
      const start = before ? Number(before) : 0;
      const entries = all.slice(start, start + limit);
      return json(200, { entries, next: start + limit < all.length ? String(start + limit) : null });
    }
    return json(404, { error: "not_found", message: "Not found" });
  }

  const fetch = vi.fn(handle);
  return {
    fetch,
    calls,
    /** The keys as the server holds them now. */
    keys: () => keys.map(view),
    setKeys: (next: MachineKey[]) => void (keys = next),
    /** Make the next call to a route fail once ("POST /api/admin/machine-keys"). */
    failOnce: (route: string, failure: Failure) => void failures.push({ route, failure }),
    /** Hold the answer to a route until the returned function is called. */
    hold(route: string) {
      let release!: () => void;
      holds.set(route, new Promise<void>((resolve) => (release = resolve)));
      return () => {
        holds.delete(route);
        release();
      };
    },
    count: (route: string) => calls.filter((c) => `${c.method} ${c.path}` === route).length,
  };
}

export type FakeServer = ReturnType<typeof createFakeServer>;

/** Everything a test sent or logged, flattened, to search for a secret that must never be there. */
export function wire(server: FakeServer): string {
  return JSON.stringify(server.calls.map((c) => ({ ...c, init: { ...c.init, signal: undefined } })));
}
