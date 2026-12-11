import { connectionKeychain } from "../../../modules/connection-keychain";
import type { ConnectionClient } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import { abortable, assertActive } from "../../connection/http";

export async function exportOperatorBackup(
  download: Awaited<ReturnType<ConnectionClient["pinBackupDownload"]>>,
  archiveId: string,
  signal: AbortSignal,
  beforeSend: () => void,
): Promise<boolean> {
  try {
    const result = await download(archiveId, signal, beforeSend);
    if (result.status !== 200) throw new ConnectionError("malformed", { status: result.status });
    assertActive(signal);
    const saved = await abortable(connectionKeychain.exportBackup(archiveId), signal);
    if (saved === "unavailable") throw new ConnectionError("storage");
    return saved === "saved";
  } finally {
    await connectionKeychain.discardBackup(archiveId).catch(() => undefined);
  }
}
