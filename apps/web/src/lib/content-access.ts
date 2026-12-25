import {
  accountAuthorization,
  authorizationGeneration,
  checkAuthorization,
  hasAuthorizationSession,
  hasPageAccessLoss,
  pageAuthorization,
  workspaceAuthorization,
} from "./offline-authorization";
import { sessionChanging, sessionStamp } from "./session-change";

/** A control rendered before an access fence cannot act on its old content. */
export function captureContentAccess(pageId?: string, workspaceId?: string) {
  const generation = authorizationGeneration();
  const stamp = sessionStamp();
  return () => {
    checkAuthorization();
    if (generation !== authorizationGeneration() || stamp !== sessionStamp() || sessionChanging()) return false;
    if (!hasAuthorizationSession()) return true;
    if (["locked", "unknown"].includes(accountAuthorization()) || (pageId && hasPageAccessLoss(pageId))) return false;
    // A fresh direct page share can provide online access without a workspace grant.
    return !workspaceId || !["locked", "unavailable"].includes(workspaceAuthorization(workspaceId)) || (!!pageId && pageAuthorization(pageId));
  };
}

export function blockContentAction(allowed: () => boolean, event: { preventDefault(): void; stopPropagation(): void }) {
  if (allowed()) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function contentLinkEvents(allowed: () => boolean, onOpen?: () => void) {
  const guard = (event: Parameters<typeof blockContentAction>[1]) => blockContentAction(allowed, event);
  return {
    onClick: (event: Parameters<typeof guard>[0]) => {
      if (!guard(event)) onOpen?.();
    },
    onAuxClick: guard,
    onContextMenu: guard,
    onDragStart: guard,
  };
}
