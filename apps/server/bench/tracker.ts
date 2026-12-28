/**
 * Fills a new data folder with a tracker of test data (test/tracker.ts), to try the app with it:
 *
 *   pnpm --filter @nibloft/server bench:tracker <empty folder> [--items 3000] [--projects 10] [--sprints 12]
 *     [--linked 0.6] [--summaryLength 300] [--textLength 2000] [--comments 0.2] [--seed 1]
 *
 * It prints how to start a server on the folder. The account and its password are made up.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client } from "../test/helpers.js";
import { makeTracker, type TrackerOptions } from "../test/tracker.js";

const names = ["items", "projects", "sprints", "linked", "summaryLength", "textLength", "comments", "seed"] as const;
const { positionals, values } = parseArgs({
  args: process.argv.slice(2).filter((argument) => argument !== "--"),
  allowPositionals: true,
  options: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])),
});
if (positionals.length !== 1) throw new Error("Give one folder to fill");
const dataDir = path.resolve(process.env.INIT_CWD ?? ".", positionals[0]!);
fs.mkdirSync(dataDir, { recursive: true });
if (fs.readdirSync(dataDir).length) throw new Error(`${dataDir} is not empty`);
const options: TrackerOptions = {};
for (const name of names) {
  if (values[name] === undefined) continue;
  options[name] = Number(values[name]);
  if (!Number.isFinite(options[name])) throw new Error(`--${name} takes a number`);
}

const APP_SECRET = "tracker-secret-0123456789";
const config = loadConfig({ APP_SECRET, APP_URL: "http://localhost:3000", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" });
const app = await buildApp({ db: openDb(path.join(dataDir, "nibloft.db")), config });
const account = { name: "Tracker", email: "tracker@example.test", password: "tracker-password", locale: "en" };
const client = new Client(app);
const setup = await client.post("/api/setup", account);
if (setup.statusCode !== 200) throw new Error(setup.body);
const started = performance.now();
const { items, projects, sprints } = await makeTracker(client, options);
await app.close();
app.db.$client.close();
const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(`${items.rows.length} items, ${projects.rows.length} projects and ${sprints.rows.length} sprints in ${seconds} s`);
console.log(`Start:   DATA_DIR='${dataDir}' APP_SECRET=${APP_SECRET} pnpm --filter @nibloft/server dev`);
console.log(`Sign in: ${account.email} / ${account.password}`);
