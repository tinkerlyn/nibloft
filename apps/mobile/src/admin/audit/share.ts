import { assertActive } from "../../connection/http";
import type { ReplicaFiles } from "../../storage/driver";
import { child } from "../../storage/layout";

type ExportFiles = Pick<ReplicaFiles, "root" | "randomId" | "mkdir" | "create" | "append" | "remove">;

export async function shareAuditFile(bytes: Uint8Array, files: ExportFiles, share: (url: string) => Promise<unknown>, signal: AbortSignal, now = new Date()) {
  assertActive(signal);
  const replicaRoot = await files.root();
  // Use a backup-excluded sibling of the replica. The CSV never enters an account's storage.
  const directory = child(replicaRoot.slice(0, replicaRoot.lastIndexOf("/")), "audit-export-" + files.randomId());
  const file = child(directory, "activity-log-" + now.toISOString().slice(0, 10) + ".csv");
  try {
    assertActive(signal);
    await files.mkdir(directory, true);
    await files.create(file, true);
    await files.append(file, bytes);
    assertActive(signal);
    await share("file://" + encodeURI(file));
  } finally {
    await files.remove(directory);
  }
}
