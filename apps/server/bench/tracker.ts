/**
 * Fills a new data folder with a tracker of test data (test/tracker.ts), to try the app with it:
 *
 *   pnpm --filter @nibloft/server bench:tracker <empty folder> [--items 3000] [--projects 10] [--sprints 12]
 *     [--linked 0.6] [--summaryLength 300] [--textLength 2000] [--comments 0.2] [--seed 1] [--shared 2]
 *
 * It prints how to start a server on the folder. The accounts and their passwords are made up. `--shared`: a second
 * account, outside the space, gets that many projects as editor, and with them their items. While access to a part of a
 * database is switched off (`partialDatabases`), it opens those items one by one, and not the list of them.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { setAccessColumn } from "../src/access-columns.js";
import { Client, inviteUser, usePartialDatabases } from "../test/helpers.js";
import { makeTracker, type TrackerOptions } from "../test/tracker.js";

const names = ["items", "projects", "sprints", "linked", "summaryLength", "textLength", "comments", "seed"] as const;
const all = [...names, "shared"] as const;
const { positionals, values } = parseArgs({
  args: process.argv.slice(2).filter((argument) => argument !== "--"),
  allowPositionals: true,
  options: Object.fromEntries(all.map((name) => [name, { type: "string" as const }])),
});
if (positionals.length !== 1) throw new Error("Give one folder to fill");
const dataDir = path.resolve(process.env.INIT_CWD ?? ".", positionals[0]!);
fs.mkdirSync(dataDir, { recursive: true });
if (fs.readdirSync(dataDir).length) throw new Error(`${dataDir} is not empty`);
const given: Partial<Record<(typeof all)[number], number>> = {};
for (const name of all) {
  if (values[name] === undefined) continue;
  given[name] = Number(values[name]);
  if (!Number.isFinite(given[name])) throw new Error(`--${name} takes a number`);
}
const { shared, ...options }: { shared?: number } & TrackerOptions = given;

const APP_SECRET = "tracker-secret-0123456789";
const config = loadConfig({ APP_SECRET, APP_URL: "http://localhost:3000", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" });
const app = await buildApp({ db: openDb(path.join(dataDir, "nibloft.db")), config });
const account = { name: "Tracker", email: "tracker@example.test", password: "tracker-password", locale: "en" };
const client = new Client(app);
const setup = await client.post("/api/setup", account);
if (setup.statusCode !== 200) throw new Error(setup.body);
const started = performance.now();
const outside = { name: "Outside", email: "outside@example.test", password: account.password, locale: "en" };
const guests = shared ? [{ client: await inviteUser(app, client, outside), projects: shared }] : [];
const { items, projects, sprints } = await makeTracker(client, { ...options, shared: guests });
if (shared) {
  usePartialDatabases();
  const owner = await client.id();
  app.db.transaction((tx) => setAccessColumn(tx, owner, items.id, items.columns.Project!));
}
await app.close();
app.db.$client.close();
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(`${items.rows.length} items, ${projects.rows.length} projects and ${sprints.rows.length} sprints in ${seconds} s`);
console.log(`Start:   DATA_DIR='${dataDir}' APP_SECRET=${APP_SECRET} pnpm --filter @nibloft/server dev`);
console.log(`Sign in: ${account.email} / ${account.password}`);
if (shared) console.log(`     or: ${outside.email} / ${outside.password}, with ${shared} shared projects`);
