import { mobileApiPrefix, type ConnectionClient } from "../../../connection/client";
import { ConnectionError, record } from "../../../connection/errors";
import type { AccountIdentity, ServerProfile } from "../../../connection/types";
import type { TimerController } from "./controller";
import { readTimerState } from "./wire";

export function hasTimer(profile: ServerProfile | undefined) {
  return profile?.descriptor.operations.personal?.timer === true || hasTimerSync(profile);
}

export function hasTimerSync(profile: ServerProfile | undefined) {
  return profile?.descriptor.operations.personal?.timerSync === true;
}

export function observeTimerCapability(controller: TimerController, connection: ConnectionClient, identity: AccountIdentity, check: () => void) {
  return connection.subscribe(() => {
    if (!controller.isActive()) return;
    const profile = connection.getSnapshot().profiles.find(({ profile }) => profile.issuer === identity.issuer && profile.instanceId === identity.instanceId);
    const { enabled, synced } = controller.getSnapshot();
    if (profile?.state !== "online" || (hasTimer(profile.profile) === enabled && hasTimerSync(profile.profile) === Boolean(synced))) return;
    if (hasTimer(profile.profile)) check();
    else void controller.setEnabled(false).catch(() => undefined);
  });
}

export async function refreshAccountTimer(
  controller: TimerController,
  connection: ConnectionClient,
  identity: AccountIdentity,
  signal?: AbortSignal,
  pull?: () => Promise<unknown>,
) {
  const profile = await connection.checkServerProfile(identity);
  if (signal?.aborted) return;
  const enabled = hasTimer(profile);
  const synced = hasTimerSync(profile);
  await controller.setEnabled(enabled, synced);
  if (synced) {
    if (!signal?.aborted) await pull?.();
    return;
  }
  if (!enabled) return;
  const observed = controller.getSnapshot().server;
  try {
    const reply = await connection.forAccount(identity).request<unknown>(mobileApiPrefix + "/personal/timer/state", { signal });
    if (reply.notModified) throw new ConnectionError("malformed");
    await controller.acceptRemote(readTimerState(record(reply.data).state), observed);
  } catch (error) {
    // The plugin can be disabled between discovery and the authenticated read.
    if (!(error instanceof ConnectionError) || error.details.status !== 404) throw error;
    if (!hasTimer(await connection.checkServerProfile(identity))) await controller.setEnabled(false);
    else throw error;
  }
}
