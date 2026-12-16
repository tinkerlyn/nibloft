import { nibloftCore } from "../../modules/nibloft-core";
import { cellDraftRetention, type DraftTarget } from "./draftRetention";
import type { Replica } from "../storage";
import { decodeCellDraft, type CellDraftSlot } from "./cells/core/drafts";

export function nativeCellDrafts(replica: Replica, canRead: () => boolean) {
  const retention = cellDraftRetention(replica);
  const directory = replica.accountDirectory;
  void retention
    .restore(async () => {
      const targets = new Map<string, DraftTarget | null>();
      for (const name of await nibloftCore.replicaList(directory)) {
        if (!/^cell-draft-[a-f0-9]{64}$/.test(name)) continue;
        if (!canRead() || replica.closeSignal.aborted) throw new Error("Account unavailable");
        let target: DraftTarget | null = null;
        try {
          const { databaseId, rowId } = JSON.parse(await nibloftCore.replicaReadText(directory + "/" + name));
          if (typeof databaseId === "string" && typeof rowId === "string") target = { databaseId, rowId };
        } catch {
          // Keep unknown or unreadable checkpoints protected like legacy drafts.
        }
        targets.set(name.slice("cell-draft-".length), target);
      }
      return targets;
    })
    .catch(() => {
      // Listing failed. Keep database eviction paused for this replica.
    });
  return (databaseId: string, rowId: string, propertyId: string): CellDraftSlot => {
    const key = JSON.stringify([databaseId, rowId, propertyId]);
    return {
      retainEditor: () => retention.retainEditor(databaseId, rowId),
      read() {
        if (!canRead()) return;
        const draft = decodeCellDraft(nibloftCore.readCellDraft(replica.accountDirectory, key));
        if (draft) retention.update(nibloftCore.cellDraftFingerprint(key), { databaseId, rowId });
        return draft;
      },
      write(draft) {
        if (!canRead()) return;
        const fingerprint = nibloftCore.cellDraftFingerprint(key);
        // Native rename can succeed before directory sync throws. Keep the
        // target protected until a successful clear, and propagate the failure.
        if (draft !== null) retention.update(fingerprint, { databaseId, rowId });
        nibloftCore.writeCellDraft(replica.accountDirectory, key, draft === null ? null : JSON.stringify({ ...draft, databaseId, rowId }));
        if (draft === null) retention.update(fingerprint);
      },
      fingerprint: (value) => nibloftCore.cellDraftFingerprint(JSON.stringify(value)),
      async background(save) {
        const task = await nibloftCore.beginCellSave().catch(() => undefined);
        try {
          await save();
        } finally {
          if (task !== undefined) await nibloftCore.endCellSave(task).catch(() => undefined);
        }
      },
      copy: (text) => (canRead() ? nibloftCore.copyAccountSecret(text) : Promise.resolve()),
    };
  };
}
