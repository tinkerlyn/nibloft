import type { CellValue } from "../../../reuse/database";
import { editDisposition } from "./value";

export type EditResult = "saved" | "unchanged" | "invalid" | "conflict" | "failed" | "finished";

/** One draft can be submitted by Return, blur, or the renderer releasing its cell. */
export function createEditSession(initial: CellValue, fingerprint = JSON.stringify, restoredBase?: string) {
  let base = restoredBase ?? fingerprint(initial);
  let canceled = false;
  let phase: "editing" | "saving" | "finished" = "editing";
  return {
    get base() {
      return base;
    },
    continueFrom(value: CellValue) {
      if (canceled) return;
      base = fingerprint(value);
      phase = "editing";
    },
    cancel() {
      canceled = true;
      phase = "finished";
    },
    async submit(current: CellValue, candidate: CellValue | undefined, write: (value: CellValue) => Promise<void>, replace = false): Promise<EditResult> {
      if (phase !== "editing") return "finished";
      const currentBase = fingerprint(current);
      const outcome = editDisposition(replace ? currentBase : base, currentBase, candidate === undefined ? undefined : fingerprint(candidate));
      if (outcome !== "commit") {
        if (outcome === "unchanged") phase = "finished";
        return outcome;
      }
      phase = "saving";
      try {
        await write(candidate!);
        phase = "finished";
        return "saved";
      } catch {
        if (!canceled) phase = "editing";
        return "failed";
      }
    },
  };
}
