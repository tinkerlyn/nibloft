import path from "node:path";
import { buildApp } from "./app.js";
import { purgeExpiredSessions } from "./auth/sessions.js";
import { purgeOldAuditEvents } from "./audit.js";
import { cleanOrphanFiles } from "./attachments.js";
import { fileStore } from "./files.js";
import { purgeOrphanViews } from "./databases.js";
import { purgeAnnotationTombstones } from "./annotations.js";
import { loadConfig } from "./config.js";
import { configuredBackupDestinations } from "./machine/configured-backup-destinations.js";
import { purgeCreationKeys } from "./page-creation.js";
import { purgeRowOperations } from "./row-operations.js";
import { cleanEvents } from "./event-delivery.js";
import { cleanNotices } from "./notices.js";
import { cleanRowChanges } from "./row-change-log.js";
import { openDb } from "./db/index.js";
import { gitHubOf } from "./github.js";
import { runStorageRecount } from "./storage-quota.js";

const config = loadConfig(process.env);
const db = openDb(path.join(config.dataDir, "nibloft.db"));
const app = await buildApp({ db, config, logger: true, machineBackups: configuredBackupDestinations(config.backupDestinations) });

// A bucket that can't be reached is said at once, rather than at the first upload.
const files = fileStore(config.dataDir);
try {
  await files.check();
} catch (err) {
  app.log.error(`Attached files: ${(err as Error).message}`);
  process.exit(1);
}
if (files.kind === "s3") app.log.info(`Attached files are kept in ${files.describe()}`);

const cleanStorage = () =>
  cleanOrphanFiles(db, config.dataDir, (count) => app.log.info({ count }, "Released expired or abandoned storage reservations")).catch((err) =>
    app.log.warn({ err }, "Couldn't clean attachment storage"),
  );
const recountStorage = () => runStorageRecount(db, app.log);
const cleanChanges = () =>
  cleanRowChanges(db, config.historyRetentionGraceDays).catch((err) => app.log.warn({ err }, "Couldn't delete old changes of rows"));
const cleanOldEvents = () =>
  cleanEvents(db, app.eventDelivery.handlers).catch((err) => app.log.warn({ err }, "Couldn't delete old events"));

const tidyGitHub = () => {
  try {
    gitHubOf(app).tidy();
  } catch (err) {
    app.log.warn({ err }, "Couldn't look through the GitHub tokens");
  }
};
tidyGitHub();
setInterval(tidyGitHub, 60 * 1000).unref();

purgeExpiredSessions(db);
void cleanStorage();
recountStorage();
purgeOrphanViews(db);
purgeOldAuditEvents(db);
purgeAnnotationTombstones(db);
purgeCreationKeys(db);
purgeRowOperations(db);
cleanNotices(db);
void cleanChanges();
void cleanOldEvents();
setInterval(() => {
  purgeExpiredSessions(db);
  purgeOrphanViews(db);
  purgeOldAuditEvents(db);
  purgeAnnotationTombstones(db);
  purgeCreationKeys(db);
  purgeRowOperations(db);
  cleanNotices(db);
  void cleanStorage();
  void cleanChanges();
  void cleanOldEvents();
  recountStorage();
}, 60 * 60 * 1000).unref();

const shutdown = async () => {
  // While the server still answers: what is being delivered may need it.
  await app.eventDelivery.stop();
  await app.close();
  db.$client.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: config.port, host: config.host });
void app.automations.drainRowCreations().catch((err) => app.log.warn({ err }, "Couldn't recover row creation events"));
void app.automations.resumeRowsChanged();
