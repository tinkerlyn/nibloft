import { mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { ImportLimits } from "../import-files.js";
import { backupDestinationBindings, type BackupDestinationBinding } from "./backup-destination-binding.js";
import { BACKUP_DESTINATIONS_SETTING, type BackupDestinationsConfig } from "./backup-destination-config.js";
import type { MachineBackupDestination } from "./backup-destinations.js";
import { scopedRestoreDrill } from "./scoped-restore.js";

/** Private to the server's user and outside the data folder. Made when missing. */
function scratchDirectory(directory: string, dataDir: string) {
  let problem = "can't be created or opened";
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const root = realpathSync(directory);
    const relative = path.relative(realpathSync(dataDir), root);
    const stat = statSync(root);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) problem = "must be outside the data folder";
    else if (process.platform !== "win32" && (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)) {
      problem = "must belong to the user running Nibloft and be closed to others (mode 700)";
    } else return root;
  } catch {
    // The reason below is enough: the system's message has the path in it.
  }
  throw new Error(`${BACKUP_DESTINATIONS_SETTING}: scratchDir ${problem}. See docs/DEPLOYMENT.md.`);
}

/**
 * The configured destinations, for buildApp's `machineBackups`. The operator's file is the grant: any live machine key
 * made for that exact account or team with the backup actions may use its destinations. Each can verify its copies by
 * restoring them into a disposable server.
 */
export function configuredBackupDestinations(
  config: BackupDestinationsConfig | undefined,
  transports?: Parameters<typeof backupDestinationBindings>[1],
): ((app: FastifyInstance) => readonly MachineBackupDestination[]) | undefined {
  if (!config) return undefined;
  return (app) => {
    const scratchRoot = scratchDirectory(config.scratchDir, app.config.dataDir);
    const { maxUploadMb, importMaxMb } = app.config;
    const bytes = (mb: number) => Math.floor(mb * 1024 * 1024);
    // The same limits as an import on this server (routes/import-files.ts), so that a verified copy is one it can take back.
    const limits: ImportLimits = { maxFileBytes: bytes(maxUploadMb), maxTotalBytes: bytes(importMaxMb) * 4, maxEntries: 20_000 };
    const bindings = config.destinations.map((target): BackupDestinationBinding => {
      const base = { name: target.name, generation: target.generation, scratchRoot, canAccess: () => true };
      const drill = scopedRestoreDrill({ scope: target.scope, scratchRoot, limits, maxBackupBytes: 5_000_000_000 });
      return "webdav" in target ? { ...base, ...target.scope, webdav: target.webdav, drill } : { ...base, ...target.scope, s3: target.s3, drill };
    });
    return backupDestinationBindings(bindings, transports)(app);
  };
}
