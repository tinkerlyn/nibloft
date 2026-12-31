import { connectionKeychain, type DroppedFile } from "../../../modules/connection-keychain";
import { ConnectionError } from "../../connection/errors";
import type { AuthoredFile } from "../../connection/assets";
import type { MessageKey } from "../../reuse/i18n";
import type { Replica } from "../../storage";
import { filePickLimit, keptFileCeiling } from "./uploads";

export type PickSource = "files" | "photos" | "camera";
export type PickError = "too_large" | "disk_full" | "camera" | "failed";
/** `width` and `height` are a picture's. */
export type StagedFile = AuthoredFile & { stageId: string; width?: number; height?: number };

const refusals: Partial<Record<string, PickError>> = {
  request_too_large: "too_large",
  attachment_disk_full: "disk_full",
  camera_unavailable: "camera",
};
export const pickErrors = {
  too_large: "mobileDatabase.fileTooLargeToKeep",
  disk_full: "mobileDatabase.fileDiskFull",
  camera: "mobilePageFiles.cameraUnavailable",
  failed: "mobileImport.pickFailed",
} as const satisfies Record<PickError, MessageKey>;

/** Gives `keep` what `copy` puts into the replica's stages: what a picker handed over, or a drop. Nothing where nothing was chosen. */
async function stage<Kept>(
  replica: Replica,
  count: number,
  copy: (paths: string[]) => ReturnType<typeof connectionKeychain.pickAttachments>,
  keep: (files: StagedFile[]) => Promise<Kept>,
): Promise<{ kept: Kept } | { error: PickError } | null> {
  const stages: { id: string; path: string }[] = [];
  try {
    for (let index = 0; index < count; index++) stages.push(await replica.createAuthoredFile());
    const picked = await copy(stages.map(({ path }) => path));
    if (!picked) return null;
    if ("error" in picked) return { error: refusals[picked.error] ?? "failed" };
    return { kept: await keep(picked.files.map((file, index) => ({ ...file, stageId: stages[index]!.id }))) };
  } catch (error) {
    if (error instanceof ConnectionError && error.code === "cancelled") return null;
    throw error;
  } finally {
    // Stages that were not published (unused, cancelled or refused) are only picker copies.
    for (const { id } of stages) if (await replica.hasProvisionalStage(id).catch(() => false)) await replica.discardPickerStage(id).catch(() => undefined);
  }
}

/** Up to `most` files that are chosen now, or the ones that were dropped, as many as they are. `keep` can be called several times. */
export async function stageFiles<Kept>(
  replica: Replica,
  from: PickSource | readonly DroppedFile[],
  most: number,
  keep: (files: StagedFile[]) => Promise<Kept[]>,
): Promise<{ kept: Kept[] } | { error: PickError } | null> {
  if (typeof from === "string") {
    const count = Math.max(0, Math.min(from === "camera" ? 1 : filePickLimit, most));
    return count ? stage(replica, count, (paths) => connectionKeychain.pickAttachments(from, paths, keptFileCeiling), keep) : null;
  }
  const kept: Kept[] = [];
  for (let at = 0; at < from.length; at += filePickLimit) {
    const some = from.slice(at, at + filePickLimit);
    const result = await stage(replica, some.length, (paths) => connectionKeychain.adoptDroppedFiles(some, paths, keptFileCeiling), keep);
    if (!result || "error" in result) return result;
    kept.push(...result.kept);
  }
  return { kept };
}
