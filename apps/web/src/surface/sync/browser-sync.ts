import { mayUseDraft } from "../../lib/draft-access";
import { canUseOfflineOwner } from "../../lib/offline";
import { randomId } from "../../lib/browser";
import { hasPendingSignOut } from "../../lib/session-actions";
import { sessionChanging, sessionStamp, stableSession } from "../../lib/session-change";
import { browserStorage } from "./storage";

export const FENCE = "nibloft-surface-rollback";
let rollback: string | undefined;
const instanceFence = {
  read: () => {
    try {
      return localStorage.getItem(FENCE) ?? rollback;
    } catch {
      return rollback;
    }
  },
  freeze: (incarnation: string) => {
    rollback = incarnation;
    try {
      localStorage.setItem(FENCE, incarnation);
    } catch {
      /* The active tab is still fenced. */
    }
  },
  rotate: (previous: string) => {
    if (rollback === previous) rollback = undefined;
    try {
      if (localStorage.getItem(FENCE) === previous) localStorage.removeItem(FENCE);
    } catch {
      /* Memory fence was rotated. */
    }
  },
};

export const accountActive = (id: string) => !hasPendingSignOut() && canUseOfflineOwner(id);

export const surfaceKey = (accountId: string | undefined, pageId: string) => JSON.stringify([location.origin, accountId, pageId]);
export const surfacePeerKey = (key: string) => `nibloft-surface-change:${key}`;

export function browserSyncOptions(accountId: string, pageId: string, background = false) {
  const key = surfaceKey(accountId, pageId);
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(`nibloft-surface:${key}`) : undefined;
  return {
    channel,
    storage: browserStorage(key, background),
    accountId,
    active: () => accountActive(accountId) && mayUseDraft(pageId),
    sessionStamp,
    sessionChanging,
    stableSession,
    instanceFence,
    onChange: () => {
      if (channel) channel.postMessage(null);
      else {
        try {
          localStorage.setItem(surfacePeerKey(key), randomId());
        } catch {
          // Polling still catches up.
        }
      }
    },
  };
}
