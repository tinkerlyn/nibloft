import { ConnectionError, isTerminal, record } from "../connection/errors";
import { noOfflineUse, offlineLimit, spendLimit, type DeadlineHeaders, type OfflineLimit, type PolicyClock } from "./deadline";

type Policy = {
  revision: number;
  instanceRevision: number;
  limits: Readonly<Record<string, number>>;
  features: Readonly<Record<string, boolean>>;
  pluginAllowlist?: readonly string[];
  ownedByCurrentAccount?: true;
  storage: { usedBytes: number; reservedBytes: number } | null;
};

export type ReadDevicePolicy = (
  session: string, workspaceId: string | undefined, signal: AbortSignal, observe?: (headers: DeadlineHeaders) => void,
) => Promise<unknown>;
type WorkspacePolicy = Policy | { retryAt: number };
const probeDelay = 30_000;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function fieldsAre<T>(value: unknown, matches: (field: unknown) => field is T): value is Record<string, T> {
  return isObject(value) && Object.values(value).every(matches);
}

function decode(data: unknown): Policy {
  const { revision, instanceRevision, limits, features, storage, pluginAllowlist, ownedByCurrentAccount } = record(data);
  const { usedBytes, reservedBytes } = record(storage);
  if (
    !isCount(revision) ||
    !isCount(instanceRevision) ||
    !fieldsAre(limits, isCount) ||
    !fieldsAre(features, isBoolean) ||
    (pluginAllowlist !== undefined && (!Array.isArray(pluginAllowlist) || !pluginAllowlist.every((id) => typeof id === "string"))) ||
    (storage !== null && (!isCount(usedBytes) || !isCount(reservedBytes)))
  ) throw new ConnectionError("malformed");
  return {
    revision,
    instanceRevision,
    limits,
    features,
    ...(pluginAllowlist !== undefined && { pluginAllowlist }),
    ...(ownedByCurrentAccount === true && { ownedByCurrentAccount }),
    storage: storage !== null && isCount(usedBytes) && isCount(reservedBytes) ? { usedBytes, reservedBytes } : null,
  };
}

export function policyAccessEnded(error: unknown) {
  return error instanceof ConnectionError &&
    (isTerminal(error) || error.code === "signed_out" || error.code === "server_identity_changed" ||
      error.code === "identity_mismatch");
}

/** Policy snapshots for one pinned device authorization, and what the server last said about offline use. */
export class DevicePolicies {
  private session?: string;
  private reads = new AbortController();
  private account?: Policy | "unsupported" | "guest";
  private workspaces = new Map<string, WorkspacePolicy>();
  private readonly pluginPolicies = new Map<string, Pick<Policy, "features" | "pluginAllowlist">>();
  /**
   * The limit of offline use per scope, the account ("") or a workspace. `null`: the server's last answer sets none. A
   * scope that isn't here had no answer yet in this launch or a stored one before it, and has no limit either.
   */
  private readonly limits = new Map<string, OfflineLimit | null>();
  private readonly fresh = new Set<string>();
  private readonly ownedWorkspaces = new Set<string>();
  private ownershipGeneration?: string;
  private bearer?: number;
  private memberships = 0;
  private probeAfter = 0;

  constructor(
    private readonly read: ReadDevicePolicy,
    private readonly now: () => number,
    private readonly clock?: PolicyClock,
    private readonly bearerRevision?: () => number,
    private readonly limitChanged?: () => void,
  ) {}

  invalidate(recheckBeforeReplay = true) {
    this.reads.abort();
    this.reads = new AbortController();
    this.account = undefined;
    this.workspaces.clear();
    this.clearWorkspaceOwnership();
    if (recheckBeforeReplay) this.fresh.clear();
  }

  /** Takes over the limits an earlier launch stored, except where this one already has the server's answer. */
  adopt(stored: ReadonlyMap<string, OfflineLimit>) {
    for (const [scope, limit] of stored) if (!this.limits.has(scope)) this.limits.set(scope, limit);
  }

  /** Every scope with an answer, and what is left of its limit now. */
  offlineLimits(): ReadonlyMap<string, OfflineLimit | null> {
    for (const scope of this.limits.keys()) this.remaining(scope);
    return this.limits;
  }

  /** Whether the server has said how long the scope may be used offline, with or without a limit. */
  knowsLimit(scope: string) {
    return this.limits.has(scope);
  }

  hasLimit(scope: string) {
    return !!this.limits.get(scope);
  }

  /** Access to the scope has ended. Nothing but a later answer of the server gives it back. */
  refuse(scope: string) {
    this.limits.set(scope, noOfflineUse);
  }

  endSession(accessEnded = false) {
    this.invalidate();
    this.session = undefined;
    this.pluginPolicies.clear();
    if (accessEnded) this.refuse("");
  }

  /**
   * Whether the scope may be used now. A scope the server hasn't answered for yet keeps its stored limit, or none.
   * `replay`: before a write leaves, the limit has to be the answer to this session's current credential. Without a
   * session, a limit has nobody it could apply to.
   */
  permits(session: string | undefined, scope: string, replay: boolean) {
    const limit = this.limits.get(scope);
    return !limit || (session !== undefined && (!replay || this.answered(session, scope)) && this.remaining(scope) > 0);
  }

  /** The server answered for the scope to this session's current credential. */
  private answered(session: string, scope: string) {
    return this.session === session && this.bearer === this.bearerRevision?.() && this.fresh.has(scope);
  }

  private confirms(session: string, scope: string) {
    return this.answered(session, scope) && this.permits(session, scope, true);
  }

  /**
   * A guest has no policy to read. The refusal, received by this session and credential, confirms the account scope
   * alone, and only while the catalog lists no spaces: a guest is never in one.
   */
  confirmsDocumentScope(session: string, scope: string) {
    return this.session === session && this.bearer === this.bearerRevision?.() &&
      (this.account === "unsupported" || (this.account === "guest" && scope === "" && !this.memberships) || this.confirms(session, scope));
  }

  nextExpiry() {
    return Math.min(...[...this.limits.keys()].map((scope) => this.remaining(scope)).filter((remaining) => remaining > 0));
  }

  /** Whether offline use of a scope has run out: its unsent edits are locked, or are about to be. */
  expired() {
    return [...this.limits.keys()].some((scope) => this.remaining(scope) <= 0);
  }

  private remaining(scope: string) {
    const limit = this.limits.get(scope);
    if (!limit) return Infinity;
    const current = spendLimit(limit, this.clock?.());
    this.limits.set(scope, current);
    return current.remaining;
  }

  private async probe(session: string, id: string | undefined, signal: AbortSignal) {
    const start = this.clock?.();
    let headers: DeadlineHeaders = {};
    const data = await this.read(session, id, signal, (value) => { headers = value; });
    if (signal.aborted || this.bearer !== this.bearerRevision?.()) throw new ConnectionError("cancelled");
    const policy = decode(data);
    const scope = id ?? "";
    const limit = offlineLimit(headers, start, this.clock?.());
    const changed = limit || this.limits.get(scope);
    this.limits.set(scope, limit);
    this.fresh.add(scope);
    if (changed) this.limitChanged?.();
    return policy;
  }

  retainWorkspaces(ids: readonly string[]) {
    const active = new Set(ids);
    for (const id of this.workspaces.keys()) if (!active.has(id)) this.workspaces.delete(id);
    for (const id of this.pluginPolicies.keys()) if (!active.has(id)) this.pluginPolicies.delete(id);
    for (const id of this.ownedWorkspaces) if (!active.has(id)) this.ownedWorkspaces.delete(id);
  }

  permitsWorkspacePlugin(session: string, id: string, plugin: string) {
    if (this.remaining(id) <= 0 || this.remaining("") <= 0) return false;
    return this.workspacePluginDecision(session, id, plugin) ?? true;
  }

  workspacePluginDecision(session: string, id: string, plugin: string) {
    if (this.session !== session) return undefined;
    if (this.account === "unsupported") return true;
    const policy = this.pluginPolicies.get(id);
    if (policy) return policy.features.plugins !== false && (policy.pluginAllowlist?.includes(plugin) ?? true);
  }

  confirmsWorkspace(session: string, id: string) {
    const policy = this.workspaces.get(id);
    return this.session === session && this.bearer === this.bearerRevision?.() && this.fresh.has(id) && policy !== undefined && !("retryAt" in policy);
  }

  confirmsWorkspaceOwnership(session: string, generation: string, id: string) {
    return this.ownershipGeneration === generation && this.ownedWorkspaces.has(id) &&
      this.confirms(session, "") && this.confirms(session, id);
  }

  /** The account's own hidden workspace has no policy of its own: the live account policy speaks for it. */
  confirmsAccount(session: string, generation: string) {
    return this.ownershipGeneration === generation && typeof this.account === "object" && this.confirms(session, "");
  }

  clearWorkspaceOwnership() {
    this.ownedWorkspaces.clear();
  }

  // Only catalog workspace memberships belong here. A page grant alone
  // cannot authorize this endpoint, regardless of the role on that page.
  async refresh(session: string, ids: readonly string[], generation?: string): Promise<string[]> {
    const bearer = this.bearerRevision?.();
    if (session !== this.session) {
      this.endSession();
      this.session = session;
      this.probeAfter = 0;
    } else if (bearer !== this.bearer) {
      this.invalidate();
    }
    this.bearer = bearer;
    this.ownershipGeneration = generation;
    this.memberships = ids.length;
    this.ownedWorkspaces.clear();
    this.retainWorkspaces(ids);
    this.reads.abort();
    this.reads = new AbortController();
    const { signal } = this.reads;
    const superseded = () => signal.aborted || bearer !== this.bearerRevision?.();
    if (this.now() < this.probeAfter) return [];
    if (this.account === undefined || (typeof this.account !== "string" && this.hasLimit(""))) {
      try {
        const account = await this.probe(session, undefined, signal);
        if (!superseded()) this.account = account;
      } catch (error) {
        if (superseded()) return [];
        if (error instanceof ConnectionError) {
          const { status, serverCode } = error.details;
          if ((status === 403 && serverCode === "mobile_route_not_allowed") || (status === 404 && serverCode === "not_found")) {
            this.account = "unsupported";
            for (const scope of this.limits.keys()) this.limits.set(scope, null);
            this.fresh.clear();
          }
          else if (status === 403 && serverCode === "guest_forbidden") {
            this.account = "guest";
            this.limits.set("", null);
            return [...ids];
          }
          else this.failed(error);
        } else throw error;
      }
    }
    if (superseded() || !this.account || typeof this.account === "string") return [];
    const lost: string[] = [];
    let guest = false;
    const pending = ids.filter((id) => {
      const workspace = this.workspaces.get(id);
      return !workspace || !("retryAt" in workspace) || this.now() >= workspace.retryAt;
    });
    for (let offset = 0; offset < pending.length && !superseded() && typeof this.account !== "string" && this.now() >= this.probeAfter; offset += 4) {
      await Promise.all(pending.slice(offset, offset + 4).map(async (id) => {
        try {
          const policy = await this.probe(session, id, signal);
          if (!superseded() && this.account !== "guest") {
            this.workspaces.set(id, policy);
            this.pluginPolicies.set(id, policy);
            if (policy.ownedByCurrentAccount) this.ownedWorkspaces.add(id);
          }
        } catch (error) {
          if (superseded()) return;
          if (!(error instanceof ConnectionError)) throw error;
          const { status, serverCode } = error.details;
          if (status === 404 && serverCode === "not_found" && this.account !== "guest") {
            if (!("retryAt" in (this.workspaces.get(id) ?? {}))) lost.push(id);
            this.refuse(id);
            this.fresh.delete(id);
            this.pluginPolicies.delete(id);
            this.workspaces.set(id, { retryAt: this.now() + Math.max(probeDelay, error.details.retryAfterMs ?? 0) });
            this.limitChanged?.();
          } else if (status === 403 && serverCode === "guest_forbidden") {
            guest = true;
            this.account = "guest";
            this.workspaces.clear();
            this.limits.set("", null);
            this.ownedWorkspaces.clear();
          } else this.failed(error);
        }
      }));
    }
    return superseded() ? [] : guest ? [...ids] : lost;
  }

  private failed(error: ConnectionError) {
    if (error.code === "cancelled") return;
    if (policyAccessEnded(error)) {
      this.invalidate();
      this.refuse("");
      throw error;
    }
    if (error.details.status === 401) {
      this.invalidate();
      throw error;
    }
    this.probeAfter = Math.max(this.probeAfter, this.now() + Math.max(probeDelay, error.details.retryAfterMs ?? 0));
  }
}
