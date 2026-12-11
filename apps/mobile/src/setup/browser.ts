import { record } from "../connection/errors";
import { accountKey, type AccountIdentity, type ConnectionState } from "../connection/types";
import { normalizeServerUrl } from "../connection/urls";

export function setupBrowserUrl(address: string, page: "setup" | "tour", allowLoopbackHttp = false): string | undefined {
  if (!address.trim()) return;
  try {
    const issuer = normalizeServerUrl(address, allowLoopbackHttp);
    // The browser reads the server's onboarding state on opening the workspace.
    return issuer + (page === "setup" ? "/setup" : "/");
  } catch {
    return undefined;
  }
}

export function firstSignInTour(current: AccountIdentity, known: readonly AccountIdentity[], recovering: boolean) {
  return !recovering && !known.some((identity) => accountKey(identity) === accountKey(current));
}

export function tourPresentation(advertised: boolean, pending: boolean | undefined, state: ConnectionState | undefined, path: boolean) {
  if (!advertised || pending !== true) return undefined;
  return { online: path && state === "online" };
}

export function eligibleTourRole(role: unknown) {
  return role === "member" || role === "admin";
}

export function browserActionEnabled(url: string | undefined, disabled: boolean) {
  return !!url && !disabled;
}

export async function readPendingTour(advertised: boolean, readRole: () => Promise<unknown>, readState: () => Promise<unknown>) {
  if (!advertised || !eligibleTourRole(await readRole())) return false;
  return record(await readState()).tour === true;
}
