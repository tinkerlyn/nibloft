import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MOBILE_CLIENT_ID } from "@nibloft/shared";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { newToken } from "../src/auth/tokens.js";
import { openDb } from "../src/db/index.js";
import { effectivePolicy, workspaceScope } from "../src/policy.js";
import { captureScopedBackup, verifyScopedBackup } from "../src/scoped-backup.js";
import { scopedWorkspaces } from "../src/scoped-backup-source.js";
import { recountStorage, storageUsage } from "../src/storage-quota.js";
import facts from "./fixtures/release-v0.2.0/facts.json" with { type: "json" };
import { ordered, pull, snapshot, type Replica } from "./fixtures/mobile-changes.js";
import { Client } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";

/**
 * The database as the released v0.2.0 server wrote it (fixtures/release-v0.2.0.ts), upgraded by today's. The clock
 * stands shortly after it was made, so sessions, invitations and the trash are as old as they would be on upgrade day.
 */
const release = fileURLToPath(new URL("./fixtures/release-v0.2.0", import.meta.url));
const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const mobile = "/api/mobile/v1";
const { users, spaces, pages, devices } = facts;

type Row = Record<string, unknown>;
type Tables = Map<string, Row[]>;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function readFile<T>(file: string, read: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** Every row of every table, or of the given columns when comparing with an older schema. */
function contents(db: Database.Database, columns?: Map<string, string[]>): Tables {
  const names = columns ? [...columns.keys()] : (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").pluck().all() as string[]);
  return new Map(
    names.map((name) => {
      const list = columns ? columns.get(name)!.map(quote).join(", ") : "*";
      return [name, db.prepare<[], Row>(`SELECT ${list} FROM ${quote(name)}`).all()];
    }),
  );
}
const columnsOf = (db: Database.Database) =>
  new Map(
    (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").pluck().all() as string[]).map((name) => [
      name,
      db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(name) as string[],
    ]),
  );
const schemaOf = (db: Database.Database) => db.prepare<[], Row>("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
/** Only the two lists of applied migrations may change in the tables v0.2.0 had. */
function expectRowsKept(before: Tables, after: Tables) {
  for (const [name, rows] of before) {
    const now = after.get(name)!;
    if (name === "__drizzle_migrations" || name === "_nibloft_mobile_migrations") expect(now, name).toEqual(expect.arrayContaining(rows));
    else expect(now, name).toEqual(rows);
  }
}

function restore() {
  const dir = makeTestTempDir("nibloft-release-upgrade-");
  const file = path.join(dir, "nibloft.db");
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(path.join(release, "nibloft.db.gz"))));
  fs.copyFileSync(path.join(release, "nibloft.db.mobile-generation"), `${file}.mobile-generation`);
  fs.cpSync(path.join(release, "files"), dir, { recursive: true });
  return { dir, file };
}

const dirs: string[] = [];
let app: FastifyInstance;
let file: string;
let released: { columns: Map<string, string[]>; rows: Tables; grants: Tables };
let upgraded: { rows: Tables; grants: Tables; schema: Row[]; sidecar: string; integrity: unknown; foreignKeys: unknown };
const grantViews = new Map([
  ["effective_workspace_members", ["workspace_id", "user_id", "role"]],
  ["effective_page_permissions", ["page_id", "user_id", "role"]],
]);

async function start() {
  const config = loadConfig({
    APP_SECRET: "release-fixture-secret",
    APP_URL: "http://localhost:3000",
    DATA_DIR: path.dirname(file),
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  app = await buildApp({ db: openDb(file), config, mailSender: async () => undefined });
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: facts.generatedAt + 60_000 });
  const copy = restore();
  dirs.push(copy.dir);
  file = copy.file;
  released = readFile(file, (db) => {
    const columns = columnsOf(db);
    return { columns, rows: contents(db, columns), grants: contents(db, grantViews) };
  });
});
beforeAll(() => {
  const { $client: db } = openDb(file);
  upgraded = {
    rows: contents(db, released.columns),
    grants: contents(db, grantViews),
    schema: schemaOf(db),
    sidecar: fs.readFileSync(`${file}.mobile-generation`, "utf8"),
    integrity: db.pragma("integrity_check"),
    foreignKeys: db.pragma("foreign_key_check"),
  };
  db.close();
});
beforeAll(start);

afterAll(async () => {
  await app?.close();
  app?.db.$client.close();
  vi.useRealTimers();
  for (const dir of dirs) removeTestTempDirSync(dir);
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
function browser(name: keyof typeof facts.cookies) {
  const client = new Client(app);
  client.cookie = facts.cookies[name];
  return client;
}
const device = (name: keyof typeof devices) => bearer(devices[name].tokens.access_token);
const anon = () => new Client(app);

it("leaves the migrations v0.2.0 shipped with as they were", () => {
  const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
  const applied = released.rows.get("__drizzle_migrations")!;
  expect(journal.entries[applied.length - 1]!.tag).toBe("0068_clear_interrupted_sync_flag");
  const sha256 = (name: string) =>
    createHash("sha256")
      .update(fs.readFileSync(path.join(migrations, name)))
      .digest("hex");
  expect(journal.entries.slice(0, applied.length).map(({ tag, when }) => ({ hash: sha256(`${tag}.sql`), created_at: when }))).toEqual(
    applied.map(({ hash, created_at }) => ({ hash, created_at })),
  );
  for (const { tag, checksum } of released.rows.get("_nibloft_mobile_migrations")!) expect(sha256(`mobile/${String(tag)}.sql`), String(tag)).toBe(checksum);
});

it("keeps every row, passes SQLite's checks and ends with the schema of a new database", () => {
  expect(upgraded.integrity).toEqual([{ integrity_check: "ok" }]);
  expect(upgraded.foreignKeys).toEqual([]);
  expectRowsKept(released.rows, upgraded.rows);
  const fresh = openDb(":memory:");
  try {
    expect(upgraded.schema).toEqual(schemaOf(fresh.$client));
  } finally {
    fresh.$client.close();
  }
});

it("gives everyone exactly the access they had, and nobody a team, an owner record or a limit", async () => {
  expect(upgraded.grants).toEqual(released.grants);
  for (const table of ["teams", "team_members", "team_access_revocations", "workspace_ownership", "policies", "sso_identities"]) {
    expect(app.db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
  }
  for (const [name, expected] of Object.entries(facts.access)) {
    const client = browser(name as keyof typeof facts.cookies);
    const list = await client.get("/api/workspaces");
    expect(
      list.statusCode === 200 ? list.json().workspaces.map((space: { id: string; role: string }) => [space.id, space.role]) : list.statusCode,
      name,
    ).toEqual(expected.spaces);
    const roles: Record<string, string | number> = {};
    for (const page of Object.keys(expected.pages)) {
      const answer = await client.get(`/api/pages/${page}`);
      roles[page] = answer.statusCode === 200 ? answer.json().page.role : answer.statusCode;
    }
    expect(roles, name).toEqual(expected.pages);
  }
  for (const id of Object.values(users).filter((id) => id !== users.former)) {
    expect(effectivePolicy(app.db, { kind: "account", id })).toMatchObject({ limits: {}, features: {} });
  }
});

it("counts the storage in use and picks each person's own spaces for their backup", async () => {
  const sum = (query: string, id: string) => app.db.$client.prepare<[string], number>(`SELECT coalesce(sum(bytes), 0) FROM (${query})`).pluck().get(id)!;
  const sizeOf = (folder: string) =>
    fs.readdirSync(path.join(release, "files", folder)).reduce((total, name) => total + fs.statSync(path.join(release, "files", folder, name)).size, 0);
  const spaceBytes = (id: string) =>
    sum("SELECT a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = ?", id) +
    sum(
      `SELECT length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 AS bytes FROM surface_items i
       JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id WHERE p.workspace_id = ? AND i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky')`,
      id,
    );
  // Avatars and icons had no recorded size: the server reads it from the files when it starts.
  const pictures = sizeOf("avatars") + sizeOf("icons");
  expect(pictures).toBeGreaterThan(0);
  await expect
    .poll(() => storageUsage(app.db, { kind: "account", id: users.alice }))
    .toEqual({
      reservedBytes: 0,
      usedBytes: spaceBytes(spaces.starter) + spaceBytes(spaces.left) + spaceBytes(spaces.orphan) + pictures,
    });
  const adminBytes = spaceBytes(spaces.team) + spaceBytes(spaces.secret) + spaceBytes(spaces.adminStarter);
  expect(adminBytes).toBeGreaterThan(sizeOf("uploads"));
  const pluginBytes = sum("SELECT length(CAST(value AS BLOB)) AS bytes FROM plugin_user_store WHERE user_id = ?", users.admin);
  expect(pluginBytes).toBeGreaterThan(0);
  expect(storageUsage(app.db, { kind: "account", id: users.admin })).toEqual({ reservedBytes: 0, usedBytes: adminBytes + pluginBytes });
  expect(recountStorage(app.db)).toMatchObject({ rows: 0, bytes: 0 });

  const owners = Object.entries(spaces).map(([name, id]) => [name, workspaceScope(app.db, id)]);
  const account = (id: string) => ({ kind: "account", id });
  expect(Object.fromEntries(owners)).toEqual({
    team: account(users.admin),
    secret: account(users.admin),
    adminStarter: account(users.admin),
    starter: account(users.alice),
    left: account(users.alice),
    orphan: account(users.alice),
    held: account(users.disabled),
  });
  const chosen = (id: string) =>
    scopedWorkspaces(app.db, { kind: "account", id })
      .filter(({ space }) => space.kind === "shared")
      .map(({ space }) => space.id)
      .sort();
  expect(chosen(users.admin)).toEqual([spaces.team, spaces.secret, spaces.adminStarter].sort());
  expect(chosen(users.alice)).toEqual([spaces.starter, spaces.left, spaces.orphan].sort());
  const starterOf = async (name: "editor" | "reader") => [await browser(name).personalWorkspace()];
  // The editor also owns "orphan", but Alice has owned it for longer.
  expect(chosen(users.reader)).toEqual(await starterOf("reader"));
  expect(chosen(users.editor)).not.toContain(spaces.orphan);
  expect(chosen(users.editor)).toHaveLength(1);

  const scratch = makeTestTempDir("nibloft-release-backup-");
  dirs.push(scratch);
  const scope = { kind: "account", id: users.alice } as const;
  const source = { db: app.db, dataDir: path.dirname(file), flushPendingStores: () => undefined };
  const copy = await captureScopedBackup(source, scope, scratch, { scope, assertAuthorized: () => undefined });
  try {
    expect(await verifyScopedBackup(copy.directory, scope, copy.verification)).toEqual(copy.verification);
  } finally {
    await copy.dispose();
  }
});

it("still shows history, synced blocks, comments, relations, files and search results", async () => {
  const admin = browser("admin");
  const { versions } = ok(await admin.get(`/api/pages/${pages.plan}/history`)) as { versions: { id: string }[] };
  const old = await Promise.all(versions.map(async ({ id }) => (await admin.get(`/api/pages/${pages.plan}/history/${id}`)).body));
  expect(old.some((version) => version.includes("First draft"))).toBe(true);
  expect(JSON.stringify(ok(await admin.get(`/api/synced-blocks/${pages.synced}`)).block)).toContain("Shared by two pages");
  expect((await admin.get(`/api/pages/${pages.plan}/comments`)).body).toContain("looks good");
  const { row } = ok(await admin.get(`/api/databases/${pages.invoices}/rows/${pages.invoice}`));
  const { amount, files, relation } = facts.columns;
  expect(row.values).toMatchObject({ [amount]: 42.5, [relation]: [pages.supplier], [files]: [{ id: facts.attachments.receipt, name: "receipt.txt" }] });
  for (const id of Object.values(facts.attachments)) {
    expect((await admin.get(`/api/attachments/${id}`)).rawPayload).toEqual(fs.readFileSync(path.join(release, "files/uploads", id)));
  }
  const search = async (name: "alice" | "reader") => (await browser(name).get("/api/search?q=notes")).body;
  expect(await search("alice")).toContain(pages.own);
  expect(await search("reader")).not.toContain(pages.own);
});

it("opens the public links and the form, and takes an answer", async () => {
  const { open, guarded, password, form } = facts.publicLinks;
  expect(ok(await anon().get(`/api/public/${open}/pages/${pages.child}`)).page.title).toBeDefined();
  expect(ok(await anon().get(`/api/public/${open}/pages/${pages.plan}`)).page.title).toBe("Plan");
  expect((await anon().get(`/api/public/${open}/pages/${pages.confidential}`)).statusCode).toBe(404);
  expect((await anon().get(`/api/public/${guarded}/databases/${pages.invoices}`)).statusCode).toBe(401);
  const unlocked = await anon().post(`/api/public/${guarded}/unlock`, { password });
  const cookie = `nibloft_unlock=${unlocked.cookies.find(({ name }) => name === "nibloft_unlock")!.value}`;
  ok(await anon().request("GET", `/api/public/${guarded}/databases/${pages.invoices}`, undefined, { cookie }));
  const { revision } = ok(await anon().get(`/api/forms/${form}`));
  ok(await anon().post(`/api/forms/${form}`, { now: "2030-01-01T12:00", revision, form: { f1: "Water company" } }));
  const rows = ok(await browser("alice").post(`/api/databases/${pages.suppliers}/query`, {})).rows as { title: string }[];
  expect(rows.map(({ title }) => title)).toEqual(expect.arrayContaining(["Power company", "Water company"]));
});

it("continues every iPad where it was, without a reset or a second effect of a command it repeats", async () => {
  const { incarnation } = readSidecar(upgraded.sidecar);
  expect(incarnation).toBe(readSidecar(fs.readFileSync(path.join(release, "nibloft.db.mobile-generation"), "utf8")).incarnation);
  for (const name of ["admin", "alice", "reader", "guest"] as const) {
    const auth = device(name);
    const replica = devices[name].catalog as unknown as Replica;
    const delta = await pull(anon(), auth, replica, () => 100);
    const now = await snapshot(anon(), auth);
    expect(delta.watermark.incarnation, name).toBe(replica.watermark.incarnation);
    expect(ordered(delta.entries), name).toEqual(ordered(now.entries));
    ok(await anon().post(`${mobile}/personal/changes`, { ...devices[name].personal, limit: 100 }, auth));
    // This stream is kept in memory, so every restart starts it again, also one without an upgrade.
    const links = await anon().post(`${mobile}/library/links`, { cursor: devices[name].links, limit: 100 }, auth);
    expect(links.json()).toMatchObject({ error: "library_links_reset", reason: "cursor_unavailable" });
    ok(await anon().post(`${mobile}/library/links`, { limit: 100 }, auth));
  }
  const auth = device("admin");
  const { document, commands, commandOutcome, notebook } = facts;
  const { id, sequence } = document;
  const changed = ok(await anon().post(`${mobile}/documents/changes`, { incarnation: document.incarnation, documents: [{ id, sequence }] }, auth));
  expect(JSON.stringify(changed)).not.toContain("reset");
  expect(ok(await anon().request("GET", `${mobile}/documents/snapshot?id=${id}`, undefined, auth)).update).toBe(document.update);
  ok(
    await anon().request(
      "GET",
      `${mobile}/database/changes?${new URLSearchParams({ databaseId: pages.invoices, generation: facts.rows.generation, position: facts.rows.position })}`,
      undefined,
      auth,
    ),
  );
  expect(ok(await browser("admin").get(`/api/pages/${notebook.page}/surface`)).epoch.incarnation).toBe(document.incarnation);

  ok(await browser("admin").patch(`/api/pages/${pages.child}`, { title: "Renamed since" }));
  expect(ok(await anon().post(`${mobile}/commands`, commands, auth)).outcomes).toEqual(commandOutcome.outcomes);
  expect(ok(await browser("admin").get(`/api/pages/${pages.child}`)).page.title).toBe("Renamed since");
  const logged = async () => ok(await browser("admin").post(`/api/databases/${pages.logs}/query`, {})).rows.length as number;
  expect(await logged()).toBe(1);
  expect(ok(await anon().post(`${mobile}/personal/timer/log`, facts.timerLog, auth)).outcomes).toEqual(facts.timerOutcome.outcomes);
  expect(await logged()).toBe(1);
  // A cover uploaded before the upgrade and only used now.
  ok(await browser("admin").patch(`/api/pages/${pages.child}`, { cover: facts.cover }));

  const { refresh_token } = devices.alice.tokens;
  const renewed = ok(
    await anon().post("/api/oauth/token", { grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token, refresh_request_id: newToken() }),
  );
  ok(await anon().request("GET", `${mobile}/catalog/snapshot`, undefined, bearer(renewed.access_token)));
});

it("still honours API tokens, invitations, a password reset and a changed address from before the upgrade", async () => {
  const { tokens, pending, password } = facts;
  const withToken = (token: string, method: string, url: string, body?: unknown) => anon().request(method, url, body, { authorization: `Bearer ${token}` });
  ok(await withToken(tokens.write, "PATCH", `/api/pages/${pages.plan}`, { title: "Plan, changed by a script" }));
  expect((await withToken(tokens.write, "GET", `/api/pages/${pages.confidential}`)).statusCode).toBe(404);
  ok(await withToken(tokens.read, "GET", `/api/pages/${pages.confidential}`));
  expect((await withToken(tokens.read, "PATCH", `/api/pages/${pages.confidential}`, { title: "No" })).statusCode).toBe(403);

  ok(await withToken(facts.oauth.access, "GET", `/api/pages/${pages.own}`));
  expect((await withToken(facts.oauth.access, "GET", `/api/pages/${pages.plan}`)).statusCode).toBe(404);
  ok(await anon().post("/api/oauth/token", { grant_type: "refresh_token", client_id: facts.oauth.clientId, refresh_token: facts.oauth.refresh }));
  expect((await anon().get(new URL(facts.feed).pathname)).body).toContain("BEGIN:VCALENDAR");
  const secondStep = await anon().post("/api/auth/login", { email: "leaver@example.test", password });
  expect(secondStep.cookies.map(({ name }) => name)).toContain("nibloft_2fa");

  const joined = anon();
  ok(await joined.post(`/api/invitations/${pending.invitation}/accept`, { name: "New", email: "new@example.test", password, locale: "en" }));
  expect(ok(await joined.get("/api/workspaces")).workspaces).toHaveLength(1);
  const visitor = anon();
  ok(await visitor.post(`/api/invitations/${pending.guestInvitation}/accept`, { name: "Later", email: "later@example.test", password, locale: "en" }));
  expect(ok(await visitor.get(`/api/pages/${pages.plan}`)).page.role).toBe("viewer");
  expect((await visitor.get(`/api/pages/${pages.confidential}`)).statusCode).toBe(404);
  ok(await anon().post("/api/auth/reset", { token: pending.reset, password: "another-password" }));
  ok(await anon().post("/api/auth/login", { email: "reader@example.test", password: "another-password" }));
  ok(await browser("alice").post("/api/auth/confirm-email", { token: pending.confirmation }));
  expect(ok(await browser("alice").get("/api/auth/me")).user.email).toBe("alice-new@example.test");
});

it("changes nothing at the second start", () => {
  const copy = restore();
  dirs.push(copy.dir);
  const state = () => {
    const { $client: db } = openDb(copy.file);
    const found = { rows: contents(db), schema: schemaOf(db) };
    db.close();
    return {
      ...found,
      bytes: createHash("sha256").update(fs.readFileSync(copy.file)).digest("hex"),
      sidecar: fs.readFileSync(`${copy.file}.mobile-generation`, "utf8"),
    };
  };
  const first = state();
  expect(state()).toEqual(first);
});

/** The current migrations, except that `tag` never comes to an end. */
function stalledMigrations(tag: string) {
  const dir = makeTestTempDir("nibloft-stalled-migrations-");
  dirs.push(dir);
  fs.cpSync(migrations, dir, { recursive: true, filter: (name) => !name.endsWith("_snapshot.json") });
  const stall =
    "CREATE TABLE stalled AS WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 100000000) SELECT x, hex(randomblob(500)) AS y FROM n;";
  fs.appendFileSync(path.join(dir, `${tag}.sql`), (tag.startsWith("mobile/") ? "\n" : "\n--> statement-breakpoint\n") + stall);
  return dir;
}

it.each([
  ["in the last migration of the database", "0091_joined_team_invitations", true],
  ["between those and the last one for the iPad", "mobile/0036_s14a_timer_log_destination", false],
])(
  "starts again after the process dies %s",
  async (_when, tag, untouched) => {
    const copy = restore();
    dirs.push(copy.dir);
    const child = fork(fileURLToPath(new URL("./release-upgrade-worker.ts", import.meta.url)), [copy.file], {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, MIGRATIONS_DIR: stalledMigrations(tag) },
      silent: true,
    });
    const exited = once(child, "exit");
    try {
      // Megabytes in the write-ahead log: SQLite has started writing down a transaction that nobody will commit.
      await vi.waitFor(() => expect(fs.statSync(`${copy.file}-wal`).size).toBeGreaterThan(8_000_000), { timeout: 60_000, interval: 5 });
    } finally {
      child.kill("SIGKILL");
    }
    expect(await exited).toEqual([null, "SIGKILL"]);

    readFile(copy.file, (db) => {
      expectRowsKept(released.rows, contents(db, released.columns));
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'stalled'").get()).toBeUndefined();
      const applied = db.prepare("SELECT count(*) FROM __drizzle_migrations").pluck().get();
      if (untouched) expect(applied).toBe(released.rows.get("__drizzle_migrations")!.length);
      else expect(applied).toBe(upgraded.rows.get("__drizzle_migrations")!.length);
    });
    const { $client: db } = openDb(copy.file);
    try {
      expect(contents(db, released.columns)).toEqual(upgraded.rows);
      expect(schemaOf(db)).toEqual(upgraded.schema);
      expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
    expect(fs.readFileSync(`${copy.file}.mobile-generation`, "utf8")).toBe(upgraded.sidecar);
  },
  30_000,
);

function readSidecar(text: string) {
  return JSON.parse(text) as { incarnation: string };
}
