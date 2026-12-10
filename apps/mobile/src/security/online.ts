import { ConnectionError } from "../connection/errors";
import { supportsSecurity } from "./api";
import { assertActive } from "../connection/http";

/** One in-flight write per account panel. Leaving the panel cancels work that has not been sent. */
export class OnlineMutations {
  private active = false;
  private operation?: { controller: AbortController; onlineOnly: boolean };

  constructor(private readonly online: () => boolean) {}

  activate = () => {
    this.active = true;
  };

  deactivate = () => {
    this.active = false;
    this.cancel();
  };

  private cancel = () => this.operation?.controller.abort();

  cancelIfUnavailable = () => {
    if (this.operation?.onlineOnly && !this.online()) this.cancel();
  };

  async run<T>(work: (signal: AbortSignal) => Promise<T>, owner?: AbortSignal, onlineOnly = true): Promise<T> {
    assertActive(owner);
    if (!this.active) throw new ConnectionError("cancelled");
    if (onlineOnly && !this.online()) throw new ConnectionError("offline");
    if (this.operation) throw new ConnectionError("locked");
    const controller = new AbortController();
    this.operation = { controller, onlineOnly };
    const abort = () => controller.abort();
    owner?.addEventListener("abort", abort, { once: true });
    try {
      const result = await work(controller.signal);
      assertActive(controller.signal);
      return result;
    } finally {
      owner?.removeEventListener("abort", abort);
      this.operation = undefined;
    }
  }
}

export type SectionState<T> = { data?: T; loading?: boolean; failed?: boolean };

export function sectionState<T>(previous: SectionState<T>, change: "loading" | "failed" | "offline" | { data: T }): SectionState<T> {
  if (typeof change !== "string") return { data: change.data };
  return { data: previous.data, loading: change === "loading", failed: change === "failed" };
}

export function securityConnection(network: boolean, accountOnline: boolean, operations: Parameters<typeof supportsSecurity>[0], appUpdate: boolean): boolean {
  return network && accountOnline && !appUpdate && supportsSecurity(operations);
}

export function securityNotice(online: boolean, appUpdate: boolean) {
  if (appUpdate) return { message: "mobileAuth.appUpdate", retry: false } as const;
  if (!online) return { message: "mobileSecurity.offline", retry: true } as const;
}

export function sessionActionDisabled(current: boolean, online: boolean, busy: boolean, failed: boolean): boolean {
  return busy || (!current && (!online || failed));
}

export async function refreshAfterWrite<T>(work: () => Promise<T>, refresh: () => void): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ConnectionError && error.code === "cancelled")) refresh();
    throw error;
  }
}
