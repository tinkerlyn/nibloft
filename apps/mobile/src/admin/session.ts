import type { AccountAsset } from "../connection/assets";
import { ConnectionError } from "../connection/errors";
import { assertActive } from "../connection/http";
import { profileKey, type AccountIdentity, type ServerProfile } from "../connection/types";
import type { PublicUser } from "../reuse/admin";
import type { AccountRequest } from "../security/request";

export type AdminSnapshot<T> = { value: T; at: number };
export type AdminCheck<T> = { observed: (value: T) => boolean; invitation?: true };
export type AdminResource<T> = { snapshot?: AdminSnapshot<T>; check?: AdminCheck<T> };

export function mayOpenAdministration(role: PublicUser["role"] | undefined, identity: AccountIdentity, server: ServerProfile) {
  return role === "admin" && profileKey(identity) === profileKey(server);
}

export function isAdminRefusal(error: unknown): error is ConnectionError {
  return error instanceof ConnectionError && error.details.status === 403 && error.details.serverCode === "forbidden";
}

/** Last reads and unresolved checks for this account's settings screen. Never stores issued credentials. */
export class AdminMemory {
  private readonly resources = new Map<string, AdminResource<unknown>>();

  resource<T>(id: string): AdminResource<T> {
    let resource = this.resources.get(id);
    if (!resource) {
      resource = {};
      this.resources.set(id, resource);
    }
    return resource as AdminResource<T>;
  }

  clear() {
    for (const resource of this.resources.values()) {
      resource.snapshot = undefined;
      resource.check = undefined;
    }
    this.resources.clear();
  }
}

/** One sheet lifetime, bound to one account and one installation. */
export class AdminSession {
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();
  private busy = false;
  readonly request: AccountRequest;

  constructor(
    readonly identity: AccountIdentity,
    request: AccountRequest,
    readonly getSmallAsset: (path: string, options: { signal: AbortSignal; timeoutMs?: number }) => Promise<AccountAsset>,
    private readonly online: () => boolean,
    private readonly revoke: (refused: boolean) => void,
    readonly recheck: () => Promise<unknown> = async () => {},
    private readonly memory = new AdminMemory(),
  ) {
    this.request = async (path, options) => {
      this.assertOnline();
      return request(path, {
        ...options,
        signal: options?.signal ?? this.signal,
        beforeSend: () => {
          this.assertOnline();
          return options?.beforeSend?.();
        },
      });
    };
  }

  get signal() {
    return this.lifetime.signal;
  }

  isOnline = () => !this.signal.aborted && this.online();

  resource<T>(id: string) {
    return this.memory.resource<T>(id);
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
    if (!this.isOnline()) throw new ConnectionError("offline");
  };

  isBusy = () => this.busy;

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
    for (const listener of this.listeners) listener();
  }
}
