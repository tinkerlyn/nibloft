import type { ConnectionClient, SmallAssetOptions } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { assertActive } from "../connection/http";
import { profileKey, type AccountIdentity, type ServerProfile } from "../connection/types";
import type { PublicUser } from "../reuse/admin";
import type { AccountRequest } from "../security/request";

export type AdminSnapshot<T> = { value: T; at: number };
export type AdminCheck<T> = { observed: (value: T) => boolean; invitation?: true };
export type AdminResource<T, Check = AdminCheck<T>> = { snapshot?: AdminSnapshot<T>; check?: Check };
type AssetClient = Pick<Awaited<ReturnType<ConnectionClient["pinAccountAssets"]>>, "getSmallAsset" | "postSmallAsset">;

export function mayOpenAdministration(role: PublicUser["role"] | undefined, identity: AccountIdentity, server: ServerProfile) {
  return role === "admin" && profileKey(identity) === profileKey(server);
}

export function isAdminRefusal(error: unknown): error is ConnectionError {
  return (
    error instanceof ConnectionError &&
    error.details.status === 403 &&
    !error.details.actionClass &&
    error.code === "forbidden" &&
    (error.details.serverCode === "forbidden" || error.details.serverCode === undefined)
  );
}

export const adminReadLifetimeMs = 5 * 60_000;

/** Last reads and unresolved checks for this account's settings screen. Never stores issued credentials. */
export class AdminMemory {
  private readonly resources = new Map<string, AdminResource<unknown, unknown>>();
  private readonly listeners = new Set<() => void>();
  private expiry?: ReturnType<typeof setTimeout>;

  resource<T, Check = AdminCheck<T>>(id: string): AdminResource<T, Check> {
    let resource = this.resources.get(id);
    if (!resource) {
      resource = {};
      this.resources.set(id, resource);
    }
    return resource as AdminResource<T, Check>;
  }

  hasReads() {
    return this.expiry !== undefined;
  }

  retainReads() {
    this.expiry ??= setTimeout(() => this.clearReads(), adminReadLifetimeMs);
  }

  onClear = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  clearReads() {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    for (const resource of this.resources.values()) resource.snapshot = undefined;
    for (const listener of this.listeners) listener();
  }

  clear() {
    this.clearReads();
    for (const resource of this.resources.values()) resource.check = undefined;
    this.resources.clear();
  }
}

/** One sheet lifetime, bound to one account and one installation. */
export class AdminSession {
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();
  private busy = false;
  private confirmLeave?: (leave: () => void) => void;
  readonly request: AccountRequest;
  readonly getSmallAsset: AssetClient["getSmallAsset"];
  readonly postSmallAsset: AssetClient["postSmallAsset"];

  constructor(
    readonly identity: AccountIdentity,
    request: AccountRequest,
    getSmallAsset: AssetClient["getSmallAsset"],
    private readonly online: () => boolean,
    private readonly revoke: (refused: boolean) => void,
    readonly recheck: () => Promise<unknown> = async () => {},
    private readonly memory = new AdminMemory(),
    postSmallAsset: AssetClient["postSmallAsset"] = async () => {
      throw new ConnectionError("invalid_request");
    },
  ) {
    this.request = async (path, options) => request(path, this.guard(options));
    this.getSmallAsset = async (path, options) => getSmallAsset(path, this.guard(options));
    this.postSmallAsset = async (path, upload, options) => postSmallAsset(path, upload, this.guard(options));
  }

  private guard<T extends SmallAssetOptions>(options?: T) {
    this.assertOnline();
    return {
      ...options,
      signal: options?.signal ?? this.signal,
      beforeSend: () => {
        this.assertOnline();
        return options?.beforeSend?.();
      },
    };
  }

  get signal() {
    return this.lifetime.signal;
  }

  isOnline = () => !this.signal.aborted && this.online();

  resource<T, Check = AdminCheck<T>>(id: string) {
    return this.memory.resource<T, Check>(id);
  }

  stop = () => this.lifetime.abort();

  close = () => {
    this.stop();
    this.memory.clear();
  };

  accessDenied = (refused = true) => {
    if (this.signal.aborted) return;
    this.close();
    this.revoke(refused);
  };

  assertOnline = () => {
    assertActive(this.signal);
    if (!this.isOnline()) throw new ConnectionError("offline", { delivery: "unsent" });
  };

  isBusy = () => this.busy;
  isLeaveProtected = () => !!this.confirmLeave;

  protectLeave(confirm: (leave: () => void) => void) {
    this.confirmLeave = confirm;
    this.notify();
    return () => {
      if (this.confirmLeave !== confirm) return;
      this.confirmLeave = undefined;
      this.notify();
    };
  }

  leave = (leave: () => void) => {
    if (this.signal.aborted || this.isBusy()) return;
    if (this.confirmLeave)
      this.confirmLeave(() => {
        if (!this.signal.aborted && !this.isBusy()) leave();
      });
    else leave();
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    assertActive(this.signal);
    if (this.busy) throw new ConnectionError("locked");
    this.setBusy(true);
    try {
      return await work();
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}
