import { ConnectionError, isUnreachable } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";

/** An edit that isn't taken on this iPad, with what the person is told: what is the matter, and what can be done. */
export class EditRefused extends Error {
  constructor(
    readonly label: MessageKey,
    message: string,
  ) {
    super(message);
    this.name = "EditRefused";
  }
}

/** A cell that can't take this, as the server would say of it. `column`: what its column is called. */
export class LinkRefused extends EditRefused {
  constructor(
    label: MessageKey,
    readonly column: string,
  ) {
    super(label, "The cell can't take this.");
    this.name = "LinkRefused";
  }
}

/** What to say about an edit that failed, with the name of the column where that is part of it. */
export const failureText = (error: unknown, t: (key: MessageKey, values?: Record<string, string>) => string) =>
  t(failureKey(error), error instanceof LinkRefused ? { name: error.column } : undefined);

/** What to say about an edit that failed. Without a known reason, that the iPad couldn't save it. */
export function failureKey(error: unknown): MessageKey {
  if (error instanceof EditRefused) return error.label;
  if (error instanceof ConnectionError) {
    if (error.code === "forbidden") return "error.forbidden";
    if (error.code === "locked") return "error.pageLocked";
    if (isUnreachable(error)) return "offline.unavailable";
  }
  return "mobileSidebar.editFailed";
}

/** Why the server didn't take a change that now waits in "Changes not sent", where its kind has no words of its own. */
export function heldReason(reason: string, locked = false): MessageKey {
  switch (reason) {
    case "conflict":
    case "conflicted":
      return "mobileSidebar.syncConflicted";
    case "locked":
      return "error.pageLocked";
    case "access_changed":
      return locked ? "error.pageLocked" : "mobileSidebar.noPermission";
    case "no_permission":
      return "mobileSidebar.noPermission";
    case "target_trashed":
      return "error.pageTrashed";
    case "target_deleted":
    case "not_found":
      return "mobileSidebar.targetGone";
    case "clock_skew":
      return "mobileAccount.checkClock";
    case "dependency_failed":
      return "mobileView.dependencyFailed";
    case "edit_base_requires_review":
      return "mobileSidebar.reviewEditBase";
    case "delivery_unconfirmed_after_reset":
    case "delivery_unconfirmed_after_expiry":
    case "id_reused":
    case "expired":
      return "mobileSidebar.unconfirmed";
    default:
      return "mobileSidebar.notAccepted";
  }
}
