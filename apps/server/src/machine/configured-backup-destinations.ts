import { mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { ImportLimits } from "../import-files.js";
import { backupDestinationBindings, type BackupDestinationBinding } from "./backup-destination-binding.js";
import {
  BACKUP_DESTINATIONS_SETTING,
  parseBackupDestinations,
  readBackupDestinations,
  wrongFile,
  type BackupDestinationsConfig,
  type BackupDestinationsFile,
} from "./backup-destination-config.js";
import { publicFetch } from "./backup-destination-public-fetch.js";
import { backupDestinations, type BackupDestinationLookup } from "./backup-destinations.js";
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
  throw wrongFile(`scratchDir ${problem}`);
}

/** How often a changed file is looked for when nothing asks for a destination, so that a mistake in it is soon logged. */
const LOOK_MS = 5_000;

/**
 * The configured destinations, for buildApp's `machineBackups`. The operator's file is the grant: any live machine key
 * made for that exact account or team with the backup actions may use its destinations, and so may an instance key with
 * "scoped-backups:run". Each can verify its copies by restoring them into a disposable server.
 *
 * The file is read again at every use, so a list that changed counts at once: for new jobs, for queued ones, and for
 * running ones at their next check, the last of which is right before publication. One that can't be read or has a
 * mistake changes nothing: the last good list stays, and the log says why, once for each version of the
 * file. At startup a mistake is an error.
 */
export function configuredBackupDestinations(
  source: BackupDestinationsFile | undefined,
  transports?: Parameters<typeof backupDestinationBindings>[1],
): ((app: FastifyInstance) => () => BackupDestinationLookup) | undefined {
  if (!source) return undefined;
  return (app) => {
    const { maxUploadMb, importMaxMb } = app.config;
    const bytes = (mb: number) => Math.floor(mb * 1024 * 1024);
    // The same limits as an import on this server (routes/import-files.ts), so that a verified copy is one it can take back.
    const limits: ImportLimits = { maxFileBytes: bytes(maxUploadMb), maxTotalBytes: bytes(importMaxMb) * 4, maxEntries: 20_000 };

    const bind = (config: BackupDestinationsConfig): BackupDestinationLookup => {
      const scratchRoot = scratchDirectory(config.scratchDir, app.config.dataDir);
      const bindings = config.destinations.map((target): BackupDestinationBinding => {
        const base = { name: target.name, generation: target.generation, scratchRoot, canAccess: () => true };
        const drill = scopedRestoreDrill({ scope: target.scope, scratchRoot, limits, maxBackupBytes: 5_000_000_000 });
        return "webdav" in target ? { ...base, ...target.scope, webdav: target.webdav, drill } : { ...base, ...target.scope, s3: target.s3, drill };
      });
      const options = config.publicAddressesOnly ? { transport: publicFetch() } : transports;
      return backupDestinations(backupDestinationBindings(bindings, options)(app));
    };

    let { contents } = source;
    let destinations = bind(source.config);
    let logged = "";
    const current = () => {
      let now = "";
      try {
        now = readBackupDestinations(source.name);
        if (now !== contents) {
          const config = parseBackupDestinations(now);
          destinations = bind(config);
          contents = now;
          app.log.info(`${BACKUP_DESTINATIONS_SETTING}: read again, destinations: ${config.destinations.length}`);
        }
        logged = "";
      } catch (error) {
        // Only the message, which names the setting and never its value.
        const message = (error as Error).message.replace(`${BACKUP_DESTINATIONS_SETTING}: `, "");
        if (logged !== message + now) app.log.warn(`${BACKUP_DESTINATIONS_SETTING}: the last good list stays in use: ${message}`);
        logged = message + now;
      }
      return destinations;
    };
    const timer = setInterval(current, LOOK_MS);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
    return current;
  };
}
