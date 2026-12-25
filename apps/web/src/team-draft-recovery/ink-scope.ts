import { mayUseDraft, verifyDraftAccess } from "../lib/draft-access";
import { ApiError } from "../lib/api";
import { authorizationGeneration, authorizedPageWorkspace, checkAuthorization, workspaceAuthorization } from "../lib/offline-authorization";
import { sessionStamp } from "../lib/session-change";
import { recoveryUnavailable, withRecoverySession, type RecoveryScope } from "./client";

export function inkRecoveryScope(accountId: string, pageId: string, workspaceId: string, signal: AbortSignal) {
  let scope: RecoveryScope | undefined;
  let nextAttempt = 0;
  const stamp = sessionStamp();
  const generation = authorizationGeneration();
  const active = () => {
    checkAuthorization();
    return (
      !signal.aborted &&
      stamp === sessionStamp() &&
      generation === authorizationGeneration() &&
      authorizedPageWorkspace(pageId) === workspaceId &&
      workspaceAuthorization(workspaceId) !== "unavailable" &&
      mayUseDraft(pageId)
    );
  };

  function prepare() {
    if (!navigator.onLine || !active() || Date.now() < nextAttempt) return;
    scope = undefined;
    nextAttempt = Infinity;
    void withRecoverySession(accountId, signal, async (session) => {
      const result = await session.scope(workspaceId);
      const page = await verifyDraftAccess(accountId, pageId, true, signal, false);
      if (page.workspaceId !== result.workspaceId) throw recoveryUnavailable();
      await session.verify();
      return result;
    }).then(
      (result) => {
        if (active()) scope = Object.freeze(result);
        nextAttempt = Date.now() + 60_000;
      },
      (error: unknown) => {
        const refusal = error instanceof ApiError && [403, 404, 405].includes(error.status);
        nextAttempt = Math.max(Date.now() + (refusal ? 300_000 : 15_000), error instanceof ApiError ? (error.retryAt ?? 0) : 0);
      },
    );
  }

  return {
    prepare,
    recheck() {
      if (scope && navigator.onLine) nextAttempt = 0;
      prepare();
    },
    begin() {
      if (!scope) prepare();
      return active() ? scope : undefined;
    },
    accepts: (candidate: RecoveryScope) => candidate === scope && active(),
  };
}
