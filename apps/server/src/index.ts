import { readFileSync } from "node:fs";
import path from "node:path";
import { buildApp } from "./app.js";
import { purgeExpiredSessions } from "./auth/sessions.js";
import { purgeOldAuditEvents } from "./audit.js";
import { cleanOrphanFiles } from "./attachments.js";
import { fileStore } from "./files.js";
import { purgeOrphanViews } from "./databases.js";
import { purgeAnnotationTombstones } from "./annotations.js";
import { loadConfig } from "./config.js";
import { purgeCreationKeys } from "./page-creation.js";
import { openDb } from "./db/index.js";

// The desktop app sends its token through a private pipe before the server starts listening.
const desktopToken = process.argv.includes("--desktop") ? readFileSync(0, "utf8").trim() : undefined;
if (desktopToken === "") throw new Error("Missing desktop token on stdin.");
const config = loadConfig(desktopToken !== undefined ? { ...process.env, NIBLOFT_DESKTOP_TOKEN: desktopToken } : process.env);
const db = openDb(path.join(config.dataDir, "nibloft.db"));
const app = await buildApp({ db, config, logger: true });

// A bucket that can't be reached is said at once, rather than at the first upload.
const files = fileStore(config.dataDir);
try {
  await files.check();
} catch (err) {
  app.log.error(`Attached files: ${(err as Error).message}`);
  process.exit(1);
}
if (files.kind === "s3") app.log.info(`Attached files are kept in ${files.describe()}`);

purgeExpiredSessions(db);
void cleanOrphanFiles(db, config.dataDir).catch((err) => app.log.warn({ err }, "Couldn't remove orphan files"));
purgeOrphanViews(db);
purgeOldAuditEvents(db);
purgeAnnotationTombstones(db);
purgeCreationKeys(db);
setInterval(() => {
  purgeExpiredSessions(db);
  purgeOrphanViews(db);
  purgeOldAuditEvents(db);
  purgeAnnotationTombstones(db);
  purgeCreationKeys(db);
  void cleanOrphanFiles(db, config.dataDir).catch((err) => app.log.warn({ err }, "Couldn't remove orphan files"));
}, 60 * 60 * 1000).unref();

const shutdown = async () => {
  await app.close();
  db.$client.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Started by the desktop app: stop with it, even if it crashed and couldn't say so.
const parent = Number(process.env.NIBLOFT_DESKTOP_PARENT_PID);
if (config.desktop && parent > 0) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      void shutdown();
    }
  }, 5000).unref();
}

await app.listen({ port: config.port, host: config.host });
void app.automations.drainRowCreations().catch((err) => app.log.warn({ err }, "Couldn't recover row creation events"));
