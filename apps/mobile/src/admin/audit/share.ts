import { assertActive } from "../../connection/http";
import type { ReplicaFiles } from "../../storage/driver";
import { child } from "../../storage/layout";

type CleanupFiles = Pick<ReplicaFiles, "root" | "list" | "remove">;
type ExportFiles = CleanupFiles & Pick<ReplicaFiles, "randomId" | "mkdir" | "create" | "append">;
const prefix = "audit-export-";
const active = new Set<string>();

async function exportRoot(files: CleanupFiles) {
  const root = await files.root();
  return root.slice(0, root.lastIndexOf("/"));
}

export async function removeAbandonedAuditExports(files: CleanupFiles) {
  const root = await exportRoot(files);
  const names = await files.list(root);
  const results = await Promise.allSettled(
    names
      .filter((name) => name.startsWith(prefix))
      .map(async (name) => {
        const directory = child(root, name);
        if (!active.has(directory)) await files.remove(directory);
      }),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export async function shareAuditFile(
  load: () => Promise<Uint8Array>,
  files: ExportFiles,
  share: (url: string) => Promise<unknown>,
  signal: AbortSignal,
  now = new Date(),
) {
  assertActive(signal);
  await removeAbandonedAuditExports(files);
  const bytes = await load();
  const root = await exportRoot(files);
  const directory = child(root, prefix + files.randomId());
  const file = child(directory, "activity-log-" + now.toISOString().slice(0, 10) + ".csv");
  assertActive(signal);
  active.add(directory);
  let cleanupFailure: { error: unknown } | undefined;
  try {
    await files.mkdir(directory, true);
    await files.create(file, true);
    await files.append(file, bytes);
    assertActive(signal);
    await share("file://" + encodeURI(file));
  } finally {
    try {
      await files.remove(directory);
    } catch (error) {
      // Preserve the export or share error when cleanup fails too.
      cleanupFailure = { error };
    } finally {
      active.delete(directory);
    }
  }
  if (cleanupFailure) throw cleanupFailure.error;
}
