import { nibloftCore } from "../../modules/nibloft-core";
import type { Replica } from "../storage";
import { decodeCellDraft, type CellDraftSlot } from "./cells/core/drafts";

export function nativeCellDrafts(replica: Replica, canRead: () => boolean) {
  return (databaseId: string, rowId: string, propertyId: string): CellDraftSlot => {
    const key = JSON.stringify([databaseId, rowId, propertyId]);
    return {
      read: () => canRead() ? decodeCellDraft(nibloftCore.readCellDraft(replica.accountDirectory, key)) : undefined,
      write(draft) {
        if (canRead()) nibloftCore.writeCellDraft(replica.accountDirectory, key, draft === null ? null : JSON.stringify(draft));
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
      copy: (text) => canRead() ? nibloftCore.copyAccountSecret(text) : Promise.resolve(),
    };
  };
}
