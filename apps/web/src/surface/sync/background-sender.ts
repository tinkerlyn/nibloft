import { verifyDraftAccess } from "../../lib/draft-access";
import { hasAuthorizationSession } from "../../lib/offline-authorization";
import { browserSyncOptions, surfaceKey } from "./browser-sync";
import { SyncedSurfaceStore } from "./engine";
import { withClosedSurface } from "./page-presence";
import { httpSurfaceTransport } from "./transport";

export async function sendPendingSurface(accountId: string, pageId: string, signal: AbortSignal, onSessionLost: () => void) {
  const key = surfaceKey(accountId, pageId);
  return withClosedSurface(key, async () => {
    if (signal.aborted) return;
    if (hasAuthorizationSession()) {
      try {
        await verifyDraftAccess(accountId, pageId, true, signal);
      } catch {
        return;
      }
    }
    const browser = browserSyncOptions(accountId, pageId, true);
    const store = new SyncedSurfaceStore({
      ...browser,
      pageId,
      transport: httpSurfaceTransport(pageId),
      active: () => !signal.aborted && browser.active(),
      onSessionLost,
    });
    const stop = () => store.stop();
    signal.addEventListener("abort", stop, { once: true });
    try {
      await store.start();
      const status = store.getStatus();
      if (store.isReady() && !status.pending && !status.error && status.durable) {
        // Complete the coalesced post-write pull before stopping this short-lived store.
        await store.refresh();
      }
      return { retryAt: store.getRetryDeadline(), rateLimited: store.getStatus().error === "rate_limit" };
    } finally {
      signal.removeEventListener("abort", stop);
      store.stop();
      browser.channel?.close();
    }
  });
}
