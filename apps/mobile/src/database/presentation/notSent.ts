import type { Translate } from "../../sidebar/model";
import { heldReason } from "../refusals";

/** Somebody else saved an arrangement in between, or it can't be told whether they did. */
export const isArrangementConflict = (reason: string) => reason === "conflicted" || reason === "edit_base_requires_review";

/** Why the server didn't take an arrangement made here. `message`: what it says about it. */
export function arrangementReason({ reason, message }: { reason: string; message?: string }, locked: boolean, t: Translate): string {
  if (message) return message;
  if (isArrangementConflict(reason)) return t("mobileArrange.conflict");
  if (locked && reason === "access_changed") return t("error.pageLocked");
  if (reason === "access_changed" || reason === "no_permission") return t("mobileArrange.noAccess");
  return t(heldReason(reason));
}
