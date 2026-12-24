import type { Replica } from "../../storage";
import { recoveryUnavailable, type Decision, type RecoveryClient } from "./client";
import { affectsRecovery, assertDraft, readApprovedInk, type LockedStroke } from "./journal";
import { recoverySvg } from "./stroke";

export type RecoveryResult = Decision | "requested" | "saved";
export type StageStroke = (svg: string) => Promise<{ release: () => Promise<boolean>; remove: () => Promise<void> }>;

/** The final server reply, the journal fence and release all meet in the same JavaScript turn. */
export async function actOnStroke(
  replica: Replica,
  api: RecoveryClient,
  draft: LockedStroke,
  action: "request" | "check" | "save",
  assertOnline: () => void,
  stage: StageStroke,
): Promise<RecoveryResult> {
  const affected = (change: Parameters<typeof affectsRecovery>[0]) => affectsRecovery(change, draft.pageId, draft.binding.draftRef);
  let changed = false;
  const stop = replica.subscribe(({ changes }) => {
    changed ||= changes.some(affected);
  });
  const current = () => {
    assertOnline();
    if (changed || replica.closeSignal.aborted || replica.restoredFromBackup || replica.isCommitting(affected)) throw recoveryUnavailable();
  };
  try {
    current();
    if ((await api.session()) !== draft.session) throw recoveryUnavailable();
    await replica.readSnapshot((tx) => assertDraft(tx, replica, draft));
    current();
    if (action === "request") {
      await api.request(draft.binding);
      current();
      return "requested";
    }
    const state = await api.check(draft.binding);
    current();
    if (action !== "save" || state !== "approved") return state;
    const entry = await replica.readSnapshot((tx) => readApprovedInk(tx, replica, draft));
    current();
    const exportFile = await stage(recoverySvg(draft.kind, entry.payload, entry.itemId, entry.scope));
    try {
      current();
      const last = await api.check(draft.binding);
      current();
      if (last !== "approved") return last;
      return (await exportFile.release()) ? "saved" : "approved";
    } finally {
      await exportFile.remove();
    }
  } finally {
    stop();
  }
}
