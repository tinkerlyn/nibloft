import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MOBILE_CLIENT_ID, mobileDatabaseFrameKey, type CommentThread, type DatabaseProperty, type MobileDatabaseCursor, type MobileDatabaseFrame, type NoticesAnswer } from "@nibloft/shared";
import { completeLayout, resolveLayout } from "@nibloft/shared/page-arrangement";
import { presentationDocumentSchema, type PresentationDocument } from "@nibloft/shared/presentation";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { newToken } from "../src/auth/tokens.js";
import { contentSearchText, readContent } from "../src/collab.js";
import { openDb } from "../src/db/index.js";
import { withLocale } from "../src/i18n.js";
import { countUnread, readInbox } from "../src/inbox.js";
import * as projection from "../src/mobile/database/projection.js";
import { cleanPageLinks, listSearchTexts } from "../src/page-links.js";
import { effectivePolicy, workspaceScope } from "../src/policy.js";
import { changesOfDatabase, recordedSince } from "../src/row-change-log.js";
import { captureScopedBackup, verifyScopedBackup } from "../src/scoped-backup.js";
import { scopedWorkspaces } from "../src/scoped-backup-source.js";
import { recountStorage, storageUsage } from "../src/storage-quota.js";
import v020 from "./fixtures/release-v0.2.0/facts.json" with { type: "json" };
import v030 from "./fixtures/release-v0.3.0/facts.json" with { type: "json" };
import v040 from "./fixtures/release-v0.4.0/facts.json" with { type: "json" };
import v050 from "./fixtures/release-v0.5.0/facts.json" with { type: "json" };
import v060 from "./fixtures/release-v0.6.0/facts.json" with { type: "json" };
import { ordered, pull, snapshot, type Replica } from "./fixtures/mobile-changes.js";
import { Client } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer } from "./mobile-session-helpers.js";
import { body, line, placesOf, storeText, text, titled } from "./stored-links.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const mobile = "/api/mobile/v1";
const machine = "/api/machine/v1";

/** The releases people upgrade from, each with the last migrations it shipped: the database's and the iPad's. */
type Facts = typeof v020;
const releases: { version: string; facts: Facts; lastMigration: string; lastMobile: string }[] = [
  { version: "v0.2.0", facts: v020, lastMigration: "0068_clear_interrupted_sync_flag", lastMobile: "0035_s05b_catalog_reader_positions" },
  // The same facts and more: what they are about has other ids, and more people.
  { version: "v0.3.0", facts: v030 as unknown as Facts, lastMigration: "0094_drop_feedback", lastMobile: "0036_s14a_timer_log_destination" },
  { version: "v0.4.0", facts: v040 as unknown as Facts, lastMigration: "0095_tree_and_queue_indexes", lastMobile: "0036_s14a_timer_log_destination" },
  { version: "v0.5.0", facts: v050 as unknown as Facts, lastMigration: "0100_page_link_work", lastMobile: "0037_s21_presentation_document" },
  { version: "v0.6.0", facts: v060 as unknown as Facts, lastMigration: "0108_comment_reactions", lastMobile: "0041_s25_push_kinds" },
];
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
const newest = journal.entries.at(-1)!.tag;
const newestMobile = (JSON.parse(fs.readFileSync(path.join(migrations, "mobile/journal.json"), "utf8")) as string[]).at(-1)!;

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
/** Columns the releases had and that a later migration put into another: `is_page_mention` is in `source` (mobile-migrations.test.ts has rows of it). */
const REPLACED: Record<string, string[]> = { mobile_push_events: ["is_page_mention"] };
const schemaOf = (db: Database.Database) => db.prepare<[], Row>("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
/**
 * What an upgrade may change in the tables the release had: the two lists of applied migrations, and the arrangements of item pages,
 * which have a test of their own. A change of one counts on for the devices, so that they get it.
 */
const CHANGED: Record<string, string[]> = {
  database_presentations: ["version", "document"],
  mobile_database_clock: ["seq"],
  mobile_database_revisions: ["seq"],
  mobile_database_delta_events: [],
  sqlite_sequence: ["seq"],
};
function expectRowsKept(before: Tables, after: Tables) {
  const without = (rows: Row[], columns: string[]) => rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !columns.includes(name))));
  for (const [name, rows] of before) {
    const now = after.get(name)!;
    if (name === "__drizzle_migrations" || name === "_nibloft_mobile_migrations") expect(now, name).toEqual(expect.arrayContaining(rows));
    else if (before.get("database_presentations")?.length && Object.hasOwn(CHANGED, name))
      expect(without(now, CHANGED[name]!), name).toEqual(expect.arrayContaining(without(rows, CHANGED[name]!)));
    // The devices are told to look at the items in their lists again (0043): one entry for each after the old ones, and nothing else.
    else if (name === "mobile_catalog_changes") {
      const listed = new Set<unknown>(
        ["page_permissions", "page_group_permissions", "favorites", "page_visits"].flatMap((table) => after.get(table)!.map((row) => row.page_id)),
      );
      for (const user of after.get("users")!) {
        const target = JSON.parse(String(user.capture_target ?? "null")) as { pageId?: string } | null;
        for (const id of [user.home_page_id, user.inbox_page_id, target?.pageId]) listed.add(id);
      }
      const entry = (row: Row) => [row.entity_id, row.entity, row.scope_id, row.parent_id, row.structural, row.deleted].join(" ");
      const items = after.get("pages")!.filter((page) => page.kind === "row" && listed.has(page.id));
      expect(items.length, name).toBeGreaterThan(0);
      expect(now.slice(0, rows.length), name).toEqual(rows);
      // None yet where the upgrade was broken off before 0043.
      const told = after.get("_nibloft_mobile_migrations")!.some((one) => one.tag === "0043_s27_single_items");
      expect(now.slice(rows.length).map(entry).sort(), name).toEqual(
        (told ? items : [])
          .map((page) => entry({ entity: "page", entity_id: page.id, scope_id: page.workspace_id, parent_id: page.parent_id, structural: 0, deleted: 0 }))
          .sort(),
      );
    }
    // A table that was made anew counts on, but stands last in this list. The entries above count on, too.
    else if (name === "sqlite_sequence") {
      const counted = (list: Row[]) => new Set(list.filter((row) => row.name !== "mobile_catalog_changes"));
      expect(counted(now), name).toEqual(counted(rows));
    } else expect(now, name).toEqual(rows);
  }
}

/** The text in an editing document, as the iPad gets it. */
function bodyOf(update: string) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(update, "base64url"));
  return doc.getXmlFragment("default").toJSON();
}

function readSidecar(text: string) {
  return JSON.parse(text) as { incarnation: string };
}

/**
 * The database as a released server wrote it (fixtures/release-v0.6.0.ts), upgraded by today's. The clock stands shortly
 * after it was made, so sessions, invitations and the trash are as old as they would be on upgrade day.
 */
describe.each(releases)("a database of $version", ({ version, facts, lastMigration, lastMobile }) => {
  const release = fileURLToPath(new URL(`./fixtures/release-${version}`, import.meta.url));
  const { users, spaces, pages, devices } = facts;
  /** Whether this release is `first` or a later one. */
  const since = (first: string) => releases.findIndex((one) => one.version === version) >= releases.findIndex((one) => one.version === first);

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
      const columns = new Map([...columnsOf(db)].map(([name, all]) => [name, all.filter((column) => !REPLACED[name]?.includes(column))]));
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

  it("leaves the migrations it shipped with as they were", () => {
    const applied = released.rows.get("__drizzle_migrations")!;
    expect(journal.entries[applied.length - 1]!.tag).toBe(lastMigration);
    const sha256 = (name: string) =>
      createHash("sha256")
        .update(fs.readFileSync(path.join(migrations, name)))
        .digest("hex");
    const appliedMobile = released.rows.get("_nibloft_mobile_migrations")!.map(({ tag }) => String(tag));
    expect(appliedMobile.sort().at(-1)).toBe(lastMobile);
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

  it("keeps the category of every status option, and gives none of them another", async () => {
    type Option = { id: string; group?: string };
    const statuses = (tables: Tables) =>
      new Map(
        tables
          .get("database_properties")!
          .filter((column) => column.type === "status")
          .map((column) => [String(column.id), (JSON.parse(String(column.config)) as { options: Option[] }).options.map(({ id, group }) => [id, group])]),
      );
    const before = statuses(released.rows);
    // The databases made with the first two releases have no status column.
    expect(before.size > 0).toBe("news" in facts);
    expect(statuses(upgraded.rows)).toEqual(before);
    for (const databaseId of new Set(
      released.rows.get("database_properties")!.flatMap((column) => (before.has(String(column.id)) ? [String(column.database_id)] : [])),
    )) {
      const { properties } = ok(await browser("admin").get(`/api/databases/${databaseId}/properties`)) as {
        properties: { id: string; config: { options?: Option[] } }[];
      };
      for (const { id, config } of properties) if (before.has(id)) expect(config.options!.map((option) => [option.id, option.group])).toEqual(before.get(id));
    }
  });

  it("keeps every number of an ID column, and counts on after the highest", () => {
    // "keeps every row" compares the cells themselves.
    const client = app.db.$client;
    const columns = client
      .prepare("SELECT id, database_id, json_extract(config, '$.numberBy') IS NOT NULL AS by_project FROM database_properties WHERE type = 'unique_id'")
      .all() as { id: string; database_id: string; by_project: number }[];
    expect(client.prepare("SELECT DISTINCT property_id FROM id_counters ORDER BY property_id").pluck().all()).toEqual(columns.map(({ id }) => id).sort());
    // One that counts by project has a test of its own below.
    for (const { id, database_id } of columns.filter((column) => !column.by_project)) {
      const rows = released.rows.get("pages")!.filter((page) => page.parent_id === database_id && page.kind === "row" && !page.template);
      const numbers = rows
        .map((row) => (JSON.parse(String(row.props ?? "{}")) as Record<string, unknown>)[id])
        .filter((n): n is number => typeof n === "number");
      expect(client.prepare("SELECT number FROM item_keys WHERE property_id = ? AND current = 1 ORDER BY number").pluck().all(id)).toEqual(
        [...new Set(numbers)].sort((a, b) => a - b),
      );
      expect(client.prepare("SELECT next FROM id_counters WHERE property_id = ?").pluck().get(id)).toBe(Math.max(0, ...numbers) + 1);
    }
  });

  it("finds every numbered row by its key, without anybody saving it", async () => {
    const columns = app.db.$client
      .prepare(
        "SELECT id, database_id, json_extract(config, '$.prefix') AS prefix FROM database_properties WHERE type = 'unique_id' AND json_extract(config, '$.numberBy') IS NULL",
      )
      .all() as { id: string; database_id: string; prefix: string | null }[];
    let looked = 0;
    for (const { id, database_id, prefix } of columns.filter((column) => column.prefix)) {
      const rows = released.rows.get("pages")!.filter((page) => page.parent_id === database_id && page.kind === "row" && !page.template && !page.deleted_at);
      for (const row of rows) {
        const number = (JSON.parse(String(row.props ?? "{}")) as Record<string, unknown>)[id];
        if (typeof number !== "number") continue;
        looked++;
        const key = `${prefix}-${number}`;
        expect((await browser("admin").get(`/api/items/by-key/${key}`)).body, key).toContain(String(row.id));
        expect(ok(await browser("admin").get(`/api/search?q=${key}`)).results[0], key).toMatchObject({ id: row.id, key: `${prefix}-${number}` });
      }
    }
    // Releases before 0.4.0 were set up without an ID column.
    expect(looked > 0).toBe(since("v0.4.0"));
  });

  it.runIf(!since("v0.5.0"))("records changes of rows from now on, and says since when", () => {
    const client = app.db.$client;
    expect(client.prepare("SELECT count(*) FROM row_changes").pluck().get()).toBe(0);
    const databases = released.rows.get("pages")!.filter((page) => page.kind === "database");
    expect(databases.length).toBeGreaterThan(0);
    const starts = client.prepare("SELECT database_id, since FROM row_change_starts").all() as { database_id: string; since: number }[];
    expect(starts.map(({ database_id }) => database_id).sort()).toEqual(databases.map(({ id }) => id).sort());
    // In milliseconds, on SQLite's own clock.
    for (const { since } of starts) expect(since).toBeGreaterThan(Date.parse("2026-12-01"));
  });

  it("gives everyone exactly the access they had", async () => {
    expect(upgraded.grants).toEqual(released.grants);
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
  });

  // Before the tests that end sessions and change what people are told.
  if (since("v0.6.0")) {
    const { tickets, efforts, items, columns, views, documents, files, comments, readings, orders } = (facts as unknown as typeof v060).news.tickets;
    const url = `/api/databases/${tickets}`;
    const talk = `/api/pages/${items.leak}/comments`;

    it("reads tickets as the release did: their pages, files, comments, activity, watchers and notices", async () => {
      // Two databases and their arrangements, a section, the keys, 4 items, 7 things about one of them for two people, backlinks,
      // and 7 answers about notices for each of four people
      expect(readings).toHaveLength(2 * 2 + 1 + 1 + 4 + 2 * 7 + 1 + 4 * 7);
      for (const { reader, url, answer } of readings) expect(ok(await browser(reader as "admin").get(url)), `${reader} ${url}`).toMatchObject(answer);
      const told = readings.filter(({ url }) => url.startsWith("/api/notices?")).flatMap(({ answer }) => (answer as unknown as NoticesAnswer).groups);
      expect(new Set(told.flatMap(({ notices }) => notices.map(({ kind }) => kind)))).toEqual(
        new Set(["assigned", "added", "entered", "status", "comment", "reaction", "mention", "reply", "page_mention"]),
      );
      for (const [name, viewId] of Object.entries(orders))
        expect(
          (ok(await browser("admin").post(`${url}/query`, { viewId: views[name as keyof typeof orders] })).rows as { id: string }[]).map(({ id }) => id),
          name,
        ).toEqual(viewId);
    });

    it("keeps the layouts as they were saved, with a page for each type", async () => {
      const { properties } = ok(await browser("admin").get(`${url}/properties`)) as { properties: DatabaseProperty[] };
      for (const [id, document] of [
        [tickets, documents.tickets],
        [efforts.id, documents.efforts],
      ] as const)
        expect(ok(await browser("admin").get(`/api/databases/${id}/presentation`))).toEqual({ version: 1, document });
      const arrangement = presentationDocumentSchema.parse(documents.tickets);
      const layoutOf = async (row: string) => resolveLayout(arrangement, properties, ok(await browser("admin").get(`${url}/rows/${row}`)).row.values)!.id;
      expect(await Promise.all([items.leak, items.shelf, items.pond, items.fence].map(layoutOf))).toEqual(["bugs", "features", "features", "others"]);
    });

    it("keeps the files of an item and of its comments", async () => {
      for (const id of Object.values(files))
        expect((await browser("reader").get(`/api/attachments/${id}`)).rawPayload).toEqual(fs.readFileSync(path.join(release, "files/uploads", id)));
      for (const id of Object.values(comments.files))
        expect((await browser("reader").get(`/api/comments/files/${id}`)).rawPayload).toEqual(fs.readFileSync(path.join(release, "files/uploads", id)));
      // One that waits for its comment is its writer's alone.
      expect((await browser("alice").get(`/api/comments/files/${comments.unsent}`)).statusCode).toBe(200);
      expect((await browser("admin").get(`/api/comments/files/${comments.unsent}`)).statusCode).toBe(404);
    });

    it("goes on with comments, reactions and the notice that was waiting", async () => {
      const unread = async () => ok(await browser("alice").get("/api/notices/count")).unread as number;
      const before = await unread();
      const answer = { body: "Here it is", format: "markdown", files: [comments.unsent] };
      const { thread } = ok(await browser("alice").post(`/api/comments/threads/${comments.thread}/replies`, answer)) as { thread: CommentThread };
      expect(thread.comments.at(-1)).toMatchObject({ body: "Here it is", files: [{ id: comments.unsent, filename: "unsent.txt" }] });
      const signed = ok(await browser("reader").get(talk)).threads.find(({ id }: CommentThread) => id === comments.thread) as CommentThread;
      expect(signed.comments[0]!.reactions.map(({ sign, people }) => [sign, people.length])).toEqual([
        ["thumbs_up", 2],
        ["eyes", 1],
      ]);
      ok(await browser("editor").delete(`/api/comments/${comments.first}/reactions/eyes`));

      const waiting = () => app.db.$client.prepare("SELECT count(*) FROM notifications WHERE delivered_at IS NULL AND user_id = ?").pluck().get(users.alice);
      expect(waiting()).toBe(1);
      await app.eventDelivery.idle();
      await app.notices.tick(facts.generatedAt + 600_000);
      expect(waiting()).toBe(0);
      expect(await unread()).toBe(before + 1);
      const { groups } = ok(await browser("alice").get("/api/notices")) as NoticesAnswer;
      expect(groups.find(({ pageId }) => pageId === items.leak)!.notices).toContainEqual(
        expect.objectContaining({
          kind: "status",
          status: { before: expect.objectContaining({ name: "Open" }), after: expect.objectContaining({ name: "Doing" }) },
        }),
      );
      // The item is still one of a task list: who is made responsible is told.
      ok(await browser("admin").patch(`${url}/rows/${items.shelf}`, { values: { [columns.who]: [users.editor] } }));
      await app.eventDelivery.idle();
      await app.notices.tick(facts.generatedAt + 1_200_000);
      const { groups: theirs } = ok(await browser("editor").get("/api/notices")) as NoticesAnswer;
      expect(theirs.find(({ pageId }) => pageId === items.shelf)!.notices.map(({ kind }) => kind)).toContain("assigned");
    });
  }

  it.runIf(version === "v0.2.0")("gives nobody a team, an owner record or a limit", () => {
    for (const table of ["teams", "team_members", "team_access_revocations", "workspace_ownership", "policies", "sso_identities"]) {
      expect(app.db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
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
      sum("SELECT a.size AS bytes FROM comment_attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = ?", id) +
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
    const { threads } = ok(await admin.get(`/api/pages/${pages.plan}/comments`)) as { threads: CommentThread[] };
    const said = threads.flatMap(({ comments }) => comments);
    expect(said.map(({ body }) => body).join()).toContain("looks good");
    // What was written before comments had formatting is text as it stands.
    expect(new Set(said.map(({ format }) => format))).toEqual(new Set(["plain"]));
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

  // Later ones have notices of more kinds, and a test of their own below.
  it.runIf(!since("v0.6.0"))("has every notice from before in the inbox, read, done or neither as it was", async () => {
    const { dir, file: copy } = restore();
    dirs.push(dir);
    // Alice had read one of hers, and was done with another on her iPad.
    const old = new Database(copy);
    const of = (user: string) =>
      old
        .prepare("SELECT id FROM (SELECT id, user_id, created_at FROM comment_notifications UNION SELECT id, user_id, created_at FROM page_mentions) WHERE user_id = ? ORDER BY created_at")
        .pluck()
        .all(user) as string[];
    const [hers, admins] = [of(users.alice), of(users.admin)];
    expect([hers.length > 1, admins.length > 0]).toEqual([true, true]);
    const [read, done] = hers;
    for (const table of ["comment_notifications", "page_mentions"]) old.prepare(`UPDATE ${table} SET read_at = 1000 WHERE id = ?`).run(read);
    old.prepare("INSERT INTO mobile_personal_notification_dismissals VALUES (?, ?, 1000)").run(users.alice, done);
    old.close();
    const db = openDb(copy);
    const inbox = (user: string, list: "open" | "done") =>
      readInbox(db, user, "en", { list, limit: 100 }).groups.flatMap(({ notices }) => notices.map(({ id, unread }) => [id, unread] as const));
    try {
      const open = new Map(inbox(users.alice, "open"));
      expect([open.get(read!), open.has(done!), inbox(users.alice, "done").map(([id]) => id)]).toEqual([false, false, [done]]);
      for (const id of hers.slice(2)) expect(open.get(id), id).toBe(true);
      expect(countUnread(db, users.alice)).toBe(hers.length - 2);
      expect(inbox(users.admin, "open").sort()).toEqual(admins.map((id) => [id, true]).sort());
    } finally {
      db.$client.close();
    }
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

  it("shows the pages of every database's rows as before: one that has no arrangement yet can get one", async () => {
    const admin = browser("admin");
    const path = `/api/databases/${pages.invoices}/presentation`;
    expect(ok(await admin.get(path))).toEqual({ version: 0, document: null });
    expect(app.db.$client.prepare("SELECT count(*) FROM database_presentations").pluck().get()).toBe(since("v0.6.0") ? 3 : since("v0.5.0") ? 1 : 0);
    const document = { format: 1, layouts: [], properties: {} };
    expect(ok(await admin.put(path, { baseVersion: 0, document }))).toEqual({ version: 1, document });
    app.db.$client.prepare("DELETE FROM database_presentations WHERE database_id = ?").run(pages.invoices);
  });

  it("continues every iPad where it was, but for copies of databases from before 0.5.0, and without a second effect of a command it repeats", async () => {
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
    // The same text, but for the titles of the pages it links to, which newer versions don't store.
    const received = ok(await anon().request("GET", `${mobile}/documents/snapshot?id=${id}`, undefined, auth)).update as string;
    expect(bodyOf(received)).toBe(bodyOf(document.update).replace(/(<pagelink\b[^>]*) title="[^"]*"/g, "$1"));
    // Copies of databases got a new kind of frame in 0.5.0: an iPad with an older one starts it again, once.
    const copy = (mode: string, at = {}) =>
      anon().request("GET", `${mobile}/database/${mode}?${new URLSearchParams({ databaseId: pages.invoices, ...at })}`, undefined, auth);
    const continued = await copy("changes", { generation: facts.rows.generation, position: facts.rows.position });
    if (since("v0.5.0")) ok(continued);
    else expect(continued.json()).toMatchObject({ error: "database_projection_reset", reason: "projection_unavailable" });
    const again = ok(await copy("projection"));
    expect(again.changes).toContainEqual({
      op: "upsert",
      key: "presentation",
      frame: { type: "presentation", databaseId: pages.invoices, version: 0, document: null },
    });
    ok(await copy("changes", { generation: again.cursor.generation, position: again.cursor.position }));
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

  if (since("v0.3.0")) {
    const since030 = facts as unknown as typeof v030;
    const { studio, ssoIdentity } = since030;
    const person = (name: keyof typeof v030.cookies) => browser(name as Parameters<typeof browser>[0]);
    const call = (secret: string, method: string, url: string, body?: unknown, headers = {}) =>
      anon().request(method, machine + url, body, { ...bearer(secret), ...headers });
    const team = `/teams/${studio.id}`;

    it("keeps the team, its limits, its keys and the SSO link, and lets in who was approved", async () => {
      const { founder, mate, applicant, linked } = since030.users;
      const roles = async () => {
        const { members } = ok(await call(studio.key, "GET", `${team}/members`)) as { members: { accountId: string; role: string }[] };
        return Object.fromEntries(members.map(({ accountId, role }) => [accountId, role]));
      };
      expect(await roles()).toEqual({ [founder]: "owner", [mate]: "admin" });
      expect(ok(await call(studio.key, "GET", `${team}/policy`))).toMatchObject(studio.policy);
      expect(ok(await call(studio.provisioning, "GET", `/accounts/${mate}/policy`))).toMatchObject(studio.accountPolicy);
      for (const id of Object.values(since030.users).filter((id) => id !== users.former && id !== mate)) {
        expect(effectivePolicy(app.db, { kind: "account", id })).toMatchObject({ limits: {}, features: {} });
      }
      const own = await person("mate").createPage(await person("mate").personalWorkspace(), "Not to be published");
      expect((await person("mate").put(`/api/pages/${own}/public-link`, {})).statusCode).toBe(403);
      expect(app.db.$client.prepare("SELECT issuer, subject FROM sso_identities WHERE user_id = ?").get(linked)).toEqual(ssoIdentity);

      expect(ok(await call(studio.key, "GET", `${team}/member-capacity`)).waiting).toMatchObject([{ id: studio.waiting.waitingId }]);
      const joined = await call(studio.key, "PUT", `${team}/members/${applicant}`, { role: "member" });
      expect(joined.statusCode, joined.body).toBe(201);
      expect(await roles()).toMatchObject({ [applicant]: "member" });
    });

    it("publishes only the chosen view", async () => {
      const { id, link, publicView, budget, file } = studio.roadmap;
      const { database } = ok(await anon().get(`/api/public/${link}/databases/${id}`));
      expect(database.views.map((view: { id: string }) => view.id)).toEqual([publicView]);
      expect(database.rows.map((row: { title: string }) => row.title)).toEqual(["Dark mode"]);
      expect(JSON.stringify(database)).not.toContain(budget);
      expect(JSON.stringify(database)).not.toContain("4242");
      expect((await person("founder").get(`/api/attachments/${file}`)).body).toBe("Made on the iPad\n");
    });

    it("shows what the iPad's editor wrote, and the repeating to-do checked until its next day", async () => {
      const content = readContent(app.collab, app.db, studio.guide);
      const kinds = content.content!.map(({ type }) => type).filter((type) => type !== "paragraph");
      expect(kinds).toEqual(["details", "callout", "codeBlock", "taskList"]);
      for (const text of ["How we work", "Kept in the toggle", "Mind the step", "const answer = 42;", "typescript"])
        expect(JSON.stringify(content)).toContain(text);
      const { attrs } = content.content!.find(({ type }) => type === "taskList")!.content![0]!;
      expect(attrs).toMatchObject({ checked: true, repeat: "1w:1,4", repeatAt: expect.any(String) });
    });

    it("continues with a draft asked for, the backups made and the ones planned", async () => {
      expect(ok(await person("moved").post("/api/auth/draft-recovery/check", studio.draft))).toEqual({ state: "pending" });
      const decision = { teamId: studio.id, requestId: studio.draftRequest, decision: "approved" };
      ok(await person("founder").post("/api/auth/draft-recovery/decide", decision));
      expect(ok(await person("moved").post("/api/auth/draft-recovery/check", studio.draft))).toEqual({ state: "approved" });
      expect(app.db.$client.prepare("SELECT state FROM machine_backup_jobs WHERE id = ?").pluck().get(studio.backup)).toBe("succeeded");
      const { schedule } = ok(await browser("admin").get("/api/admin/backups/schedule"));
      expect(schedule).toMatchObject({ enabled: true, frequency: "weekly", destination: { type: "webdav", hasPassword: true } });
      expect(schedule.lastRunAt).toBeNull();
    });
  }

  if (since("v0.4.0")) {
    const { news } = facts as unknown as typeof v040;
    const greta = () => browser("greta" as Parameters<typeof browser>[0]);

    it("reads imported pages, formatted text, rows and what steps copied as the release did", async () => {
      const admin = browser("admin");
      for (const [page, content] of Object.entries(news.documents))
        expect(ok(await admin.get(`/api/pages/${page}/content`)).content, page).toEqual(JSON.parse(content));
      for (const [id, { reader, columns, rows }] of Object.entries(news.databases)) {
        const { database } = ok(await (reader === "greta" ? greta() : admin).get(`/api/databases/${id}`));
        expect(database.properties.map((column: { id: string; name: string; type: string }) => [column.id, column.name, column.type])).toEqual(columns);
        expect(database.rows.map((row: { id: string; title: string; values: object }) => [row.id, row.title, row.values])).toEqual(rows);
      }
      const { imported, ideas } = news;
      const outline = news.documents[imported.outline as keyof typeof news.documents];
      for (const text of ["Level 30", "After the list", "The innermost quote", "The last line"]) expect(outline).toContain(text);
      expect(ok(await admin.get(`/api/pages/${imported.language}`)).page.title).toBe("About C#");
      // The two pictures of the web page and the Word file kept as it was
      const files = [...JSON.stringify(news.documents).matchAll(/\/api\/attachments\/([\w-]+)/g)].map(([, id]) => id!);
      expect(files).toHaveLength(3);
      for (const id of files)
        expect((await admin.get(`/api/attachments/${id}`)).rawPayload, id).toEqual(fs.readFileSync(path.join(release, "files/uploads", id)));
      const { row } = ok(await admin.get(`/api/databases/${ideas.id}/rows/${ideas.row}`));
      const { byVariable, byFormula, editedBy } = ideas.columns;
      expect(row.values).toMatchObject({ [byVariable]: ideas.braces, [byFormula]: ideas.braces, [editedBy]: [users.editor] });
      expect(ok(await admin.get(`/api/pages/${ideas.copied}`)).page.title).toBe(ideas.braces);
    });

    it("runs the automation and the button it kept, and keeps a settled comment and a smaller icon", async () => {
      const admin = browser("admin");
      const { ideas, formatted, settled, icon } = news;
      const runs = async () => {
        const { automations } = ok(await admin.get(`/api/databases/${ideas.id}/automations`)) as { automations: { id: string; runs: object[] }[] };
        return automations.find(({ id }) => id === ideas.automation)!.runs;
      };
      expect(await runs()).toMatchObject([{ rowId: ideas.row, error: null }]);
      const source = { kind: "column", databaseId: ideas.id, propertyId: ideas.columns.copy, rowId: ideas.row };
      expect(ok(await admin.post("/api/buttons/run", { source, now: "2030-01-02T12:00" })).created).toMatchObject([{ title: ideas.braces }]);
      const { row } = ok(await admin.post(`/api/databases/${ideas.id}/rows`, { values: {} }));
      await expect.poll(runs).toMatchObject([{ rowId: row.id, error: null }, { rowId: ideas.row }]);

      const { threads } = ok(await admin.get(`/api/pages/${formatted}/comments`));
      expect(threads).toMatchObject([{ id: settled, quote: "A short line", anchor: { start: "AAAA", end: "BBBB" }, resolvedAt: expect.any(String) }]);
      expect(threads[0].comments.map(({ body }: { body: string }) => body)).toEqual(["Is this right?", "It is"]);
      const picture = await browser("alice").get(icon.url);
      expect(picture.headers["content-type"]).toBe("image/webp");
      expect(picture.rawPayload).toEqual(fs.readFileSync(path.join(release, "files/icons", `${icon.id}.webp`)));
    });

    it("reads a tracker as the release did: its columns, views, templates, links and automation, and the rows each view shows", async () => {
      const { answers, shown } = news.tracker;
      expect(answers).toHaveLength(5);
      for (const { reader, url, answer } of answers) {
        const now = ok(await browser(reader as "admin").get(url));
        expect(now.database ?? now, url).toMatchObject(answer);
      }
      // 7 views, of the database and of its linked view, as two people see them
      expect(shown).toHaveLength(14);
      const issues = `/api/databases/${news.tracker.issues}`;
      for (const { reader, view, rows } of shown) {
        expect(rows.length).toBeGreaterThan(0);
        const now = ok(await browser(reader as "admin").post(`${issues}/query`, { viewId: view })).rows as { id: string }[];
        expect(
          now.map(({ id }) => id),
          `${reader}, ${view}`,
        ).toEqual(rows);
      }
    });

    it("goes on with the tracker: numbers, templates, both sides of links, moved dates, the automation and the button", async () => {
      const admin = browser("admin");
      const { projects, projectIssues, issues, rows, columns, template, automation } = news.tracker;
      const url = `/api/databases/${issues}`;
      const read = async (row: string, database = issues) => ok(await admin.get(`/api/databases/${database}/rows/${row}`)).row;
      const change = (row: string, values: object) => admin.patch(`${url}/rows/${row}`, { values });

      // The number 7 was given to a row that is in the trash.
      const { row: made } = ok(await admin.post(`${url}/rows`, { templateId: template }));
      expect(made.values).toMatchObject({
        [columns.prefixed]: 8,
        [columns.numbered]: 8,
        [columns.keyText]: { kind: "text", value: "WEB-DEV-8" },
        [columns.kind]: "bug",
        [columns.labels]: ["web"],
        [columns.project]: [rows.website],
      });
      expect(JSON.stringify(ok(await admin.get(`/api/pages/${made.id}/content`)).content)).toContain("What happens");
      expect((await read(rows.website, projects)).values[projectIssues]).toContain(made.id);

      ok(await change(made.id, { [columns.parent]: [rows.signIn] }));
      expect((await read(rows.signIn)).values[columns.children]).toEqual([rows.layout, rows.checks, made.id]);
      expect((await change(rows.signIn, { [columns.parent]: [rows.layout] })).statusCode).toBe(400);
      expect((await change(rows.layout, { [columns.blockedBy]: [rows.crash] })).statusCode).toBe(400);
      ok(await change(rows.checks, { [columns.due]: { start: "2030-01-16", end: null } }));
      expect((await read(rows.crash)).values[columns.due]).toMatchObject({ start: "2030-01-26" });

      // The sub-items and dependencies of before are kinds beside the new ones, and lose no link by it.
      const links = async () => {
        const kinds = [columns.parent, columns.children, columns.blockedBy, columns.blocks];
        const { database } = ok(await admin.get(url)) as { database: { rows: { id: string; values: Record<string, unknown> }[] } };
        return database.rows.map(({ id, values }) => [id, ...kinds.map((column) => values[column])]);
      };
      const before = await links();
      expect(before.flat(2).filter(Boolean).length).toBeGreaterThan(before.length);
      const { properties } = ok(await admin.put(`${url}/structure`, { subItems: true, dependencies: true, duplicates: true, related: true }));
      const roleOf = (id: string) => properties.find((p: { id: string }) => p.id === id).config.role;
      expect([columns.parent, columns.children, columns.blockedBy, columns.blocks].map(roleOf)).toEqual(["parent", "children", "blockedBy", "blocks"]);
      expect(await links()).toEqual(before);
      const related = properties.find((p: { config: { role?: string } }) => p.config.role === "related").id;
      ok(await change(rows.layout, { [related]: [rows.crash] }));
      expect((await read(rows.crash)).values[related]).toEqual([rows.layout]);

      const source = { kind: "column", databaseId: issues, propertyId: columns.finish, rowId: rows.crash };
      ok(await admin.post("/api/buttons/run", { source, now: "2030-01-02T12:00" }));
      expect((await read(rows.crash)).values[columns.status]).toBe("done");
      ok(await change(rows.checks, { [columns.status]: "done" }));
      await expect.poll(async () => (await read(rows.checks)).values[columns.closed]).toBe("Boris");
      const { automations } = ok(await admin.get(`${url}/automations`)) as { automations: { id: string; runs: object[] }[] };
      expect(automations.find(({ id }) => id === automation)!.runs).toContainEqual(expect.objectContaining({ rowId: rows.checks, error: null }));
    });

    it("keeps what was switched on and off, and the sites allowed for embeds", async () => {
      const admin = browser("admin");
      const { plugins, modulesOff } = ok(await admin.get("/api/plugins"));
      expect(modulesOff).toEqual(expect.arrayContaining(["core_graph", "core_notion_import"]));
      expect(modulesOff).not.toContain("core_calendar_feeds");
      for (const url of ["/api/pages/graph", "/api/import/notion"]) expect((await admin.get(url)).statusCode, url).toBe(404);
      const { embeds } = plugins.find(({ id }: { id: string }) => id === "embed");
      const sites = embeds.flatMap(({ id, origins }: { id: string; origins: string[] }) => (id === "site" ? origins : []));
      expect(sites).toEqual([news.embeds.site, "https://boards.example.test"]);
      // A visitor learns of the sites on the page alone.
      const { page: published } = ok(await anon().get(`/api/public/${facts.publicLinks.open}/pages/${news.embeds.page}`));
      expect(new Set(published.embeds.flatMap(({ origins }: { origins: string[] }) => origins))).toEqual(
        new Set(["https://open.spotify.com", news.embeds.site]),
      );
      const { places } = ok(await greta().get(`/api/plugins/map/places?db=${news.places}`));
      expect(places).toMatchObject([{ title: "Leuchtturm", lat: 10.5, lng: 20.25 }]);
    });
  }

  if (since("v0.5.0")) {
    const { work, products, items, columns, views, readings, keys, orders, changes, published, ipad, ...kept } = (facts as unknown as typeof v050).news.items;
    const url = `/api/databases/${work}`;
    const { link } = columns;
    const visitor = () => browser("visitor" as Parameters<typeof browser>[0]);
    const read = async (row: string) =>
      ok(await browser("admin").get(`${url}/rows/${row}`)).row as { id: string; values: Record<string, unknown>; keys?: Record<string, string> };
    const change = async (row: string, body: object) => ok(await browser("admin").patch(`${url}/rows/${row}`, body));
    const order = async (viewId: string) => (ok(await browser("admin").post(`${url}/query`, { viewId })).rows as { id: string }[]).map(({ id }) => id);
    const found = async (key: string) =>
      ok(await browser("admin").get(`/api/items/by-key/${key}`)).matches as { id: string; shown: string; current: boolean }[];
    const recorded = () => changesOfDatabase(app.db, users.admin, work);

    it("reads items as the release did: links of every kind, conditions, the customised page, options by project, and a guest's one item", async () => {
      // The database, its linked view, the projects, the arrangement, 7 items, and one of them for the guest
      expect(readings).toHaveLength(12);
      for (const { reader, url, answer } of readings) {
        // The arrangement is written anew: it has the next test.
        if (!url.endsWith("/presentation")) expect(ok(await browser(reader as "admin").get(url)), `${reader} ${url}`).toMatchObject(answer);
      }

      const cells = async (row: string) => (await read(row)).values;
      expect(await cells(items.header)).toMatchObject({ [link.parent]: [items.early], [link.blocks]: [items.wanderer], [link.duplicatedBy]: [items.copyOf] });
      expect(await cells(items.early)).toMatchObject({ [link.children]: [items.header], [link.related]: [items.offline] });
      expect(await cells(items.wanderer)).toMatchObject({ [link.blockedBy]: [items.header] });
      expect(await cells(items.copyOf)).toMatchObject({ [link.duplicates]: [items.header] });
      expect(await cells(items.offline)).toMatchObject({ [link.related]: [items.early, items.loose] });

      const { properties } = ok(await browser("admin").get(`${url}/properties`)) as {
        properties: { id: string; config: { options?: { id: string; when?: object }[] } }[];
      };
      const options = properties.find(({ id }) => id === columns.stage)!.config.options!;
      const offered = (...isAnyOf: string[]) => ({ propertyId: columns.product, isAnyOf });
      expect(Object.fromEntries(options.map(({ id, when }) => [id, when]))).toEqual({
        open: undefined,
        in_the_browser: offered(products.website),
        in_testflight: offered(products.app),
        in_print: offered(products.handbook, products.website),
        finished: undefined,
      });

      // The guest has the item, and learns of nothing around it.
      for (const hidden of [work, items.early, products.website, products.app])
        expect((await visitor().get(`/api/pages/${hidden}`)).statusCode, hidden).toBe(404);
      const seen = (await visitor().get(`${url}/rows/${items.header}`)).body;
      for (const hidden of [items.early, products.app, "In TestFlight"]) expect(seen, hidden).not.toContain(hidden);
      expect(ok(await visitor().get(`${url}/rows/${items.header}`)).role).toBe("editor");
    });

    // Since 0.6.0 a page shows every section that its layout names, and the upgrade leaves the layouts as they are.
    const arranged = since("v0.6.0") ? 2 : 3;
    it.runIf(!since("v0.6.0"))("arranges the page of an item as the release did, though its layout names other sections", async () => {
      const { version: saved, document } = ok(await browser("admin").get(`${url}/presentation`)) as { version: number; document: PresentationDocument };
      // Changed by the upgrade, which whoever kept a copy has to notice.
      expect(saved).toBe(arranged);
      expect(presentationDocumentSchema.parse(document)).toEqual(document);
      expect(document.properties).toEqual({ [columns.severity]: { propertyId: columns.type, isAnyOf: ["bug"] } });
      const { document: before } = released.rows.get("database_presentations")!.find((row) => row.database_id === work)!;
      const former = (JSON.parse(String(before)) as PresentationDocument).layouts;
      // The release took the header and the sections with properties from it, and nothing else: no comments beside the text.
      expect(former[0]!.tabs[0]!.side.map(({ kind }) => kind)).toEqual(["comments"]);
      expect(document.layouts.map(({ tabs: _tabs, ...layout }) => layout)).toEqual(former.map(({ tabs: _tabs, ...layout }) => layout));
      expect(document.layouts[0]!.tabs[0]!.main).toEqual(former[0]!.tabs[0]!.main.filter(({ kind }) => kind === "properties"));

      const { properties } = ok(await browser("admin").get(`${url}/properties`)) as { properties: DatabaseProperty[] };
      const shown = async (row: string) => {
        const layout = completeLayout(resolveLayout(document, properties, (await read(row)).values)!);
        return layout.tabs.map(({ main, side }) => [main, side].map((sections) => sections.map(({ id, kind }) => (kind === "properties" ? id : `(${kind})`))));
      };
      // The activity list came later, for every page whose layout is for its properties alone.
      expect(await shown(items.header)).toEqual([[["what", "(links)", "(text)", "(backlinks)", "(activity)"], []]]);
      expect(await shown(items.offline)).toEqual([[["properties", "(links)", "(text)", "(backlinks)", "(activity)"], []]]);
    });

    it("shows the views as the release did: cards in the order made by hand, exact filters, this page and what is blocked", async () => {
      expect(Object.keys(orders).sort()).toEqual(Object.keys(views).sort());
      for (const [name, viewId] of Object.entries(views)) expect(await order(viewId), name).toEqual(orders[name as keyof typeof orders]);
      expect(orders.board).toEqual([items.copyOf, items.early, items.header, items.wanderer, items.offline, items.loose, items.brought]);
      expect(orders.blocked).toEqual([items.wanderer]);
      expect([...orders.thisPage].sort()).toEqual([items.early, items.header, items.copyOf].sort());
      const { database } = ok(await anon().get(`/api/public/${published.token}/databases/${work}`));
      expect(database.views.map(({ id }: { id: string }) => id)).toEqual([views.board]);
      expect(database).toMatchObject({ properties: published.properties, rows: published.rows });
    });

    it("keeps the record of changes, line by line", () => {
      expect(changes.length).toBeGreaterThan(20);
      expect(new Set(changes.map(({ source }) => source))).toEqual(
        new Set(["web", "column", "other_side", "automation", "api", "ipad", ...(since("v0.6.0") ? [] : ["unknown"])]),
      );
      expect(recorded()).toEqual(changes);
      expect(recordedSince(app.db, work)).toBe(kept.since);
    });

    it("finds items by their keys, former ones too, and gives no number a second time", async () => {
      expect(Object.keys(keys)).toHaveLength(11);
      for (const [key, match] of Object.entries(keys)) expect(await found(key), key).toMatchObject([match]);
      expect(keys["WEB-3"]).toEqual({ id: items.wanderer, shown: "APP-14", current: false });
      expect(keys["TASK-1"]).toEqual({ id: items.early, shown: "WEB-1", current: false });
      const add = async (product?: string) => {
        const { row } = ok(await browser("admin").post(`${url}/rows`, { title: "New", values: product ? { [columns.product]: [product] } : {} }));
        return row.keys[columns.ref] as string;
      };
      // WEB-6 and APP-13 were deleted for good, and APP-15 is the newest of the app.
      expect(await add(products.website)).toBe("WEB-7");
      expect(await add(products.app)).toBe("APP-16");
      expect(await add(products.handbook)).toBe("DOC-1");
      expect(await add()).toBe("GEN-2");
      const again = await browser("admin").post(`${url}/rows`, {
        title: "Again",
        values: { [columns.product]: [products.website] },
        keys: { [columns.ref]: "WEB-3" },
      });
      expect([again.statusCode, again.json().error]).toEqual([409, "keys_refused"]);
      // Back in its first project, it has its first key again.
      await change(items.wanderer, { values: { [columns.product]: [products.website] } });
      expect((await read(items.wanderer)).keys![columns.ref]).toBe("WEB-3");
      expect(await found("APP-14")).toMatchObject([{ id: items.wanderer, shown: "WEB-3", current: false }]);
    });

    it("goes on with links, the order, the arrangement, the automation and the record", async () => {
      const admin = browser("admin");
      // Linked to an item in the trash, which comes back with its link.
      expect((await read(items.copyOf)).values[link.related]).toBeNull();
      ok(await admin.post(`/api/pages/${items.inTrash}/restore`));
      expect((await read(items.copyOf)).values[link.related]).toEqual([items.inTrash]);
      expect((await read(items.inTrash)).values[link.related]).toEqual([items.copyOf]);
      // Its own older lines can be read again too.
      const before = recorded();
      expect(before.length).toBeGreaterThan(changes.length);
      expect((await admin.patch(`${url}/rows/${items.early}`, { values: { [link.parent]: [items.header] } })).json().error).toBe("link_loop");

      await change(items.brought, { before: items.offline });
      const placed = (await order(views.board)).filter((id) => orders.board.includes(id));
      expect(placed).toEqual([items.copyOf, items.early, items.header, items.wanderer, items.brought, items.offline, items.loose]);

      const { document } = ok(await admin.get(`${url}/presentation`));
      expect((await admin.put(`${url}/presentation`, { baseVersion: arranged - 1, document })).statusCode).toBe(409);
      expect(ok(await admin.put(`${url}/presentation`, { baseVersion: arranged, document }))).toEqual({ version: arranged + 1, document });

      await change(items.offline, { values: { [columns.stage]: "finished" } });
      await expect.poll(async () => (await read(items.offline)).values[columns.doneBy]).toBe("Boris");
      const now = recorded();
      expect(now.slice(0, before.length)).toEqual(before);
      expect(now.slice(before.length)).toContainEqual(
        expect.objectContaining({
          rowId: items.offline,
          source: "web",
          actorId: users.admin,
          cells: { [columns.stage]: ["in_testflight", "finished", expect.anything()] },
        }),
      );
    });

    it("continues an iPad's copy of the items, and makes a change that it sends again only once", async () => {
      const copyOfItems = deviceDatabase(app, device("admin"));
      const before = [recorded(), await order(views.board)];
      const { incarnation } = facts.document;
      const answer = ok(await anon().post(`${mobile}/commands`, { incarnation, commands: [ipad.command] }, device("admin")));
      expect(answer.outcomes).toEqual(ipad.outcomes);
      expect([recorded(), await order(views.board)]).toEqual(before);

      const frames = new Map(ipad.frames.map(({ key, frame }) => [key, frame as unknown as MobileDatabaseFrame]));
      let page = responsePage(await copyOfItems("changes", { databaseId: work }, ipad.cursor as MobileDatabaseCursor));
      applyPage(frames, page);
      while (page.more) applyPage(frames, (page = responsePage(await copyOfItems("changes", { databaseId: work }, page.cursor))));

      // Later edits: by the short way, on an index that began with the copy of the older release.
      const db = app.db.$client;
      const spied = vi.spyOn(projection, "projectDatabase");
      const assignee = db.prepare("SELECT id FROM database_properties WHERE database_id = ? AND type = 'person'").pluck().get(work) as string;
      const rows = db
        .prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND deleted_at IS NULL ORDER BY position")
        .pluck()
        .all(work) as string[];
      const account = db.prepare("SELECT account_id FROM mobile_database_index_heads WHERE database_id = ?").pluck().get(work) as string;
      for (const [at, row] of rows.slice(0, 5).entries()) {
        ok(await browser("admin").patch(`/api/databases/${work}/rows/${row}`, { values: { [assignee]: at % 2 ? [] : [users.editor] } }));
        spied.mockClear();
        page = responsePage(await copyOfItems("changes", { databaseId: work }, page.cursor));
        expect(spied.mock.calls.map((call) => (call[6] ? "short" : "long"))).toEqual(["short"]);
        applyPage(frames, page);
        const whole = withLocale("fr", () =>
          projection.projectDatabase(
            app.db,
            account,
            { databaseId: work },
            projection.selectionAccess(app.db, account, { databaseId: work }),
            Date.now(),
          ),
        );
        const fresh = whole.frames.map((frame) => [mobileDatabaseFrameKey(frame), JSON.parse(JSON.stringify(frame))] as const);
        expect(Object.fromEntries(frames)).toEqual(Object.fromEntries(fresh));
      }
      spied.mockRestore();
      expect(frames).toEqual((await collect(copyOfItems, { databaseId: work })).frames);
    });
  }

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

  // Only a migration that the release did not have can be interrupted: the newest release has none until the next one is written.
  const interruptions = [
    { when: "in the last migration of the database", tag: newest, shipped: lastMigration, untouched: true },
    { when: "between those and the last one for the iPad", tag: `mobile/${newestMobile}`, shipped: `mobile/${lastMobile}`, untouched: false },
  ];
  it.each(interruptions.filter(({ tag, shipped }) => tag !== shipped))(
    "starts again after the process dies $when",
    async ({ tag, untouched }) => {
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
    90_000,
  );
});

/**
 * The released versions put the titles of linked pages into the text for the search. After the upgrade a page is found by them
 * only for those who may read them, also while the texts wait to be made again.
 */
it.each([
  { version: "v0.4.0", facts: v040 as unknown as Facts },
  { version: "v0.5.0", facts: v050 as unknown as Facts },
])("searches the texts that $version stored, before and after they are made again", async ({ version, facts: { pages, cookies, generatedAt } }) => {
  const release = fileURLToPath(new URL(`./fixtures/release-${version}`, import.meta.url));
  vi.useFakeTimers({ toFake: ["Date"], now: generatedAt + 60_000 });
  const dir = makeTestTempDir("nibloft-release-search-");
  const file = path.join(dir, "nibloft.db");
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(path.join(release, "nibloft.db.gz"))));
  fs.copyFileSync(path.join(release, "nibloft.db.mobile-generation"), `${file}.mobile-generation`);
  fs.cpSync(path.join(release, "files"), dir, { recursive: true });
  const titles = readFile(file, (db) => {
    const title = db.prepare<[string], string>("SELECT title FROM pages WHERE id = ?").pluck();
    const [open, hidden] = [title.get(pages.child)!, title.get(pages.confidential)!];
    const content = body(line(text("Quokka "), { type: "pageLink", attrs: { pageId: pages.child } }, text(" and "), { type: "pageLink", attrs: { pageId: pages.confidential } }));
    storeText(db, pages.plan, content, `Quokka ${open} and ${hidden}`);
    return { open, hidden };
  });
  const config = loadConfig({ APP_SECRET: "release-fixture-secret", APP_URL: "http://localhost:3000", DATA_DIR: dir, DEMO_PAGE: "false", UPDATE_CHECK: "false" });
  // A server that was stopped when it had listed the texts.
  const first = openDb(file);
  listSearchTexts(first);
  const waiting = "SELECT count(*) FROM page_link_work";
  expect(first.$client.prepare("SELECT page_id FROM page_link_work").pluck().all()).toContain(pages.plan);
  first.$client.close();
  const app = await buildApp({ db: openDb(file), config, mailSender: async () => undefined });
  try {
    const finds = async (name: "admin" | "reader", q: string) => {
      const client = new Client(app);
      client.cookie = cookies[name];
      const answer = await client.get(`/api/search?${new URLSearchParams({ q })}`);
      expect(answer.statusCode, answer.body).toBe(200);
      return (answer.json().results as { id: string }[]).map(({ id }) => id).includes(pages.plan);
    };
    const check = async () => {
      for (const name of ["admin", "reader"] as const) {
        expect(await finds(name, "quokka"), name).toBe(true);
        expect(await finds(name, `quokka ${titles.open}`), name).toBe(true);
      }
      expect(await finds("admin", `quokka ${titles.hidden}`)).toBe(true);
      expect(await finds("reader", `quokka ${titles.hidden}`)).toBe(false);
    };
    await check();
    await expect.poll(() => app.db.$client.prepare(waiting).pluck().get(), { timeout: 20_000 }).toBe(0);
    await check();
    const stored = app.db.$client.prepare("SELECT content_json, content_text FROM pages WHERE content_json IS NOT NULL").all() as Record<string, string>[];
    for (const { content_json, content_text } of stored) expect(content_text ?? "").toBe(contentSearchText(JSON.parse(content_json!) as never));
  } finally {
    await app.close();
    vi.useRealTimers();
  }
});

/**
 * Links as the released versions stored them, with the title of their page, in texts of all kinds: they lose the title,
 * and nothing else changes for anybody who may see the pages.
 */
it("takes the titles out of links stored by v0.4.0, and shows them to those who may read them", async () => {
  const release = fileURLToPath(new URL("./fixtures/release-v0.4.0", import.meta.url));
  const { pages, publicLinks, devices, generatedAt } = v040 as unknown as Facts;
  vi.useFakeTimers({ toFake: ["Date"], now: generatedAt + 60_000 });
  const dir = makeTestTempDir("nibloft-release-links-");
  const file = path.join(dir, "nibloft.db");
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(path.join(release, "nibloft.db.gz"))));
  fs.copyFileSync(path.join(release, "nibloft.db.mobile-generation"), `${file}.mobile-generation`);
  fs.cpSync(path.join(release, "files"), dir, { recursive: true });
  const gone = "00000000-0000-4000-8000-00000000dead";
  // Titles nobody reads anywhere else, so that they are found wherever they stay.
  const old = (name: string) => `Titel-von-damals ${name}`;
  const targets = { child: pages.child, "other space": pages.confidential, trashed: pages.trashed, row: pages.supplier, own: pages.own, gone };
  const content = body(
    line(text("Links: "), ...Object.entries(targets).flatMap(([name, id]) => [titled(id, old(name)), text("; ")])),
    line(text("Mentions: "), ...Object.entries(targets).flatMap(([name, id]) => [titled(id, old(name), "pageMention"), text("; ")])),
    line(text("Broken: "), titled(null, "No page")),
  );
  const holders = [pages.plan, pages.child, pages.template, pages.trashed, pages.confidential, pages.synced, pages.supplier, pages.locked];
  const about = (db: Database.Database) => ({
    pages: db
      .prepare("SELECT id, parent_id, title, position, created_at, updated_at, updated_by, created_by, deleted_at FROM pages ORDER BY id")
      .all(),
    versions: db.prepare("SELECT id, page_id, title, authors, created_at FROM page_snapshots ORDER BY id").all(),
    links: db.prepare("SELECT id FROM pages WHERE instr(content_json, 'pageLink') ORDER BY id").pluck().all(),
  });
  const before = readFile(file, (db) => {
    for (const id of holders) storeText(db, id, content, "Links");
    db.prepare("UPDATE page_snapshots SET content = ?").run(JSON.stringify(content));
    expect(placesOf(db, "Titel-von-damals").sort()).toEqual(["page_snapshots.content", "pages.content_json", "pages.content_state"]);
    return about(db);
  });
  // The release's own texts hold some too.
  expect(before.links).toEqual(expect.arrayContaining(holders));
  expect(before.versions.length).toBeGreaterThan(0);

  const config = loadConfig({
    APP_SECRET: "release-fixture-secret",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  // A server that was stopped after its first page: the next one does the rest.
  const first = openDb(file);
  // The migration's own line, which its generator doesn't write: without it nothing would be cleaned in the background.
  expect(first.$client.prepare("SELECT page_id FROM page_link_work").pluck().all()).toEqual(expect.arrayContaining(before.links));
  expect(cleanPageLinks(first, holders[0]!)).toBe(true);
  first.$client.close();
  const app = await buildApp({ db: openDb(file), config, mailSender: async () => undefined });
  const { $client } = app.db;
  try {
    await app.ready();
    await expect.poll(() => $client.prepare("SELECT count(*) FROM page_link_work").pluck().get(), { timeout: 20_000 }).toBe(0);
    expect(placesOf($client, "Titel-von-damals")).toEqual([]);
    expect(about($client)).toEqual(before);
    expect($client.prepare("SELECT count(*) FROM row_changes").pluck().get()).toBe(0);
    const stored = $client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck();
    for (const id of before.links) expect(stored.get(id), id as string).not.toMatch(/"pageId":"[^"]*","title"|"title":"[^"]*","pageId":"/);
    const bare = JSON.parse(
      JSON.stringify(content, (key, value: unknown) =>
        key === "attrs" && (value as { pageId?: string }).pageId ? { pageId: (value as { pageId: string }).pageId } : value,
      ),
    ) as unknown;
    for (const id of holders) {
      expect(JSON.parse($client.prepare<[string], string>("SELECT content_json FROM pages WHERE id = ?").pluck().get(id)!), id).toEqual(bare);
      expect(readContent(app.collab, app.db, id), id).toEqual(bare);
    }

    const browser = (name: keyof Facts["cookies"]) => {
      const client = new Client(app);
      client.cookie = (v040 as unknown as Facts).cookies[name];
      return client;
    };
    const read = async (client: Client, url: string) => {
      const answer = await client.get(url);
      expect(answer.statusCode, `${url} ${answer.body}`).toBe(200);
      return answer.body;
    };
    const titleOf = (id: string) => $client.prepare<[string], string>("SELECT title FROM pages WHERE id = ?").pluck().get(id)!;
    const markdown = `/api/pages/${pages.plan}/content?format=markdown`;
    const [forAdmin, forReader, forVisitor] = await Promise.all([
      read(browser("admin"), markdown),
      read(browser("reader"), markdown),
      read(new Client(app), `/api/public/${publicLinks.open}/pages/${pages.plan}`),
    ]);
    for (const shown of [forAdmin, forReader, forVisitor]) {
      expect(shown).toContain(titleOf(pages.child));
      expect(shown).not.toContain(titleOf(pages.trashed));
      expect(shown).not.toContain(titleOf(pages.own));
    }
    for (const id of [pages.confidential]) {
      expect(forAdmin).toContain(titleOf(id));
      expect(forReader).not.toContain(titleOf(id));
      expect(forVisitor).not.toContain(titleOf(id));
    }
    const { versions } = JSON.parse(await read(browser("reader"), `/api/pages/${pages.plan}/history`)) as { versions: { id: string }[] };
    const version = await read(browser("reader"), `/api/pages/${pages.plan}/history/${versions[0]!.id}`);
    expect(version).toContain(titleOf(pages.child));
    expect(version).not.toContain(titleOf(pages.confidential));
    // The iPad gets the text with the ids alone.
    const copy = await new Client(app).request(
      "GET",
      `${mobile}/documents/snapshot?id=${pages.plan}`,
      undefined,
      bearer(Object.values(devices)[0]!.tokens.access_token),
    );
    expect(copy.statusCode, copy.body).toBe(200);
    const update = Buffer.from((copy.json() as { update: string }).update, "base64url");
    expect(update.includes(Buffer.from(pages.child))).toBe(true);
    for (const words of ["Titel-von-damals", titleOf(pages.child), titleOf(pages.confidential)]) expect(update.includes(Buffer.from(words)), words).toBe(false);
  } finally {
    await app.close();
    if ($client.open) $client.close();
    vi.useRealTimers();
    removeTestTempDirSync(dir);
  }
}, 60_000);
