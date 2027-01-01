import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { MobileCatalogEntry } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pageGroupPermissions, pageVisits } from "../src/db/schema.js";
import { writeContent } from "../src/collab.js";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { CATALOG_DIGEST_INTERVAL_MS } from "../src/mobile/changes/store.js";
import { catalogProjectionDigest } from "../src/mobile/catalog/positions.js";
import { catalogRelevance } from "../src/mobile/changes/relevance.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { baselineOf } from "./fixtures/mobile-changes.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";
import { body, line, titled } from "./stored-links.js";

/**
 * Somebody can be given one item of a database, without the database. They are sent what belongs to the item. Its place among
 * the other items is for whoever has the database.
 */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>;
type Page = Extract<MobileCatalogEntry, { type: "page" }>;
let app: FastifyInstance;
let tracker: LeakTracker;
const headers = {} as Record<Account, Record<string, string>>;
const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
/** The server compares a list again only after a while, and a list can be read anew ten times a minute. */
let later = 0;
const now = Date.now;

/** S has an item, G a project, each shared with them alone; H has the same item through a group. T reads both databases. */
const alone = ["S", "H"] as const;
beforeAll(async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now() + later);
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  const { page, ids } = tracker;
  app.db.insert(pageGroupPermissions).values({ pageId: page.alone, groupId: "of-a", role: "editor" }).run();
  await writeContent(app.collab, app.db, page.alone, body(line(titled(page.elsewhere, "Note"))));
  await writeContent(app.collab, app.db, page.elsewhere, body(line(titled(page.alone, "Item"))));
  for (const account of ["S", "H", "G", "T"] as const) {
    headers[account] = await tracker.device(account);
    const shared = account === "G" ? page.a : page.alone;
    app.db.insert(pageVisits).values({ userId: ids[account], pageId: shared, visitedAt: new Date() }).run();
    ok(await tracker.client[account].put(`/api/favorites/${shared}`, {}));
  }
  app.db.$client.exec("UPDATE mobile_device_sessions SET access_expires_at = absolute_expires_at");
});
beforeEach(() => usePartialDatabases(false));
afterAll(async () => {
  usePartialDatabases(false);
  vi.restoreAllMocks();
  await app.close();
});

const mobile = (account: Account, method: "GET" | "POST", path: string, payload?: Json) => {
  later += Math.max(7_000, CATALOG_DIGEST_INTERVAL_MS);
  return app.inject({ method, url: `/api/mobile/v1${path}`, payload, headers: headers[account] });
};
const forms = [
  { query: "", body: {} },
  { query: "&sidebarVersion=1", body: { sidebarVersion: 1 } },
  { query: "&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1", body: { sidebarVersion: 2, libraryMetadata: 1, extendedRevisions: true } },
];
type Form = (typeof forms)[number];
const newest = forms[2]!;
const list = async (account: Account, form = newest) =>
  ok(await mobile(account, "GET", `/catalog/snapshot?limit=500${form.query}`)) as Json & { entries: Json[] };
const changes = async (account: Account, form: Form, { watermark, entries }: Json) =>
  ok(
    await mobile(account, "POST", "/catalog/changes", {
      ...form.body,
      fingerprintVersion: 1,
      limit: 500,
      watermark,
      baseline: baselineOf(entries as MobileCatalogEntry[]),
    }),
  );
const entryOf = (entries: Json[], id: string) => entries.find((entry) => entry.type === "page" && entry.id === id) as Page | undefined;
const stored = (id: string) => app.db.$client.prepare("SELECT position FROM pages WHERE id = ?").pluck().get(id) as number;

/** Gives all items of the database new numbers. */
function replace(id: string) {
  const before = stored(id);
  catalogReorder(app.db, (tx) => {
    tx.run(sql`UPDATE pages SET position = position * 2 + 5 WHERE kind = 'row' AND parent_id = (SELECT parent_id FROM pages WHERE id = ${id})`);
  });
  expect(stored(id)).not.toBe(before);
}

function uuidNow() {
  const clock = Date.now().toString(16).padStart(12, "0");
  const rest = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${rest.slice(0, 3)}-8${rest.slice(3, 6)}-${rest.slice(6)}`;
}
async function send(account: Account, type: string, payload: Json, base: Json = {}) {
  const { incarnation } = (await list(account)).watermark;
  return ok(await mobile(account, "POST", "/commands", { incarnation, commands: [{ id: uuidNow(), type, payload, base, dependsOn: [] }] })).outcomes[0] as Json;
}
const proofs = async (account: Account, id: string) => ok(await mobile(account, "GET", `/commands/revisions?id=${id}`));

describe("the list of pages on a device", () => {
  it.each(forms)("has the same entry of a single item wherever it is among the others (form %#)", async (form) => {
    const { page } = tracker;
    for (const [account, id] of [...alone.map((one) => [one, page.alone] as const), ["G", page.a] as const]) {
      const before = await list(account, form);
      expect(entryOf(before.entries, id)).toMatchObject({ position: 0, parentId: null });
      replace(id);
      expect((await changes(account, form, before)).changes, account).toEqual([]);
      const after = await list(account, form);
      expect(after.entries).toEqual(before.entries);
      expect(after.watermark).toEqual(before.watermark);
    }
  });

  it("is compared again after an item got another place only for whoever has its database", async () => {
    const { page } = tracker;
    const relevant = catalogRelevance(app.db);
    const seq = () => app.db.$client.prepare("SELECT CAST(max(seq) AS TEXT) FROM mobile_catalog_changes").pluck().get() as string;
    const since = seq();
    replace(page.alone);
    expect(seq()).not.toBe(since);
    const asked = (account: Account) => {
      const { principal } = deviceCredential(app.db, headers[account].authorization!.slice("Bearer ".length));
      return relevant(principal!, since, seq(), 2);
    };
    for (const account of alone) expect(asked(account), account).toBe(false);
    expect(asked("T")).toBe(true);
  });

  it("has the place of an item for whoever reads its database", async () => {
    const { page } = tracker;
    for (const form of forms) {
      const before = await list("T", form);
      replace(page.alone);
      const told = (await changes("T", form, before)).changes.find((change: Json) => change.entry?.id === page.alone);
      expect(told.entry.position).toBe(stored(page.alone));
      expect(entryOf((await list("T", form)).entries, page.alone)).toEqual(told.entry);
      if (form.query) expect(told.entry.editVersion).toBeGreaterThan(entryOf(before.entries, page.alone)!.editVersion!);
    }
  });

  it("has a new edit version of a single item after each change of the item itself", async () => {
    const { page, client } = tracker;
    const edits = [
      () => client.O.patch(`/api/pages/${page.alone}`, { title: "Item shared alone, renamed" }),
      () => client.O.patch(`/api/pages/${page.alone}`, { icon: "🧭" }),
      () => client.O.patch(`/api/pages/${page.alone}`, { cover: "gradient:sunset" }),
      async () => {
        ok(await client.O.delete(`/api/pages/${page.alone}`));
        return client.O.post(`/api/pages/${page.alone}/restore`);
      },
    ];
    for (const edit of edits) {
      const before = await list("S");
      later += 10;
      ok(await edit());
      const told = (await changes("S", newest, before)).changes.find((change: Json) => change.entry?.id === page.alone);
      expect(told.entry.editVersion).toBeGreaterThan(entryOf(before.entries, page.alone)!.editVersion!);
      const asked = ok(await mobile("S", "POST", "/catalog/revisions", { ids: [page.alone], extendedRevisions: true })).pages[0].fields;
      expect(told.revisions).toEqual(Object.fromEntries(Object.entries(asked).map(([field, state]) => [field, (state as Json).revision])));
    }
  });

  it("puts a device right that has an entry from before, without a new copy", async () => {
    const { page } = tracker;
    const current = await list("S");
    const old = current.entries.map((entry) => (entry.id === page.alone ? { ...entry, position: 41, editVersion: 7 } : entry));
    // As the older server noted what it had sent.
    const digest = catalogProjectionDigest(true);
    for (const entry of old) digest.add(JSON.stringify(entry), entry as MobileCatalogEntry);
    const noted = digest.finish();
    const { changes: rows } = app.db.$client
      .prepare(
        `UPDATE mobile_catalog_reader_positions SET digest = ?, core_digest = ? WHERE user_id = ? AND seq = ? AND frame_count = ?
           AND ordinal = (SELECT max(ordinal) FROM mobile_catalog_reader_positions same WHERE same.user_id = mobile_catalog_reader_positions.user_id
             AND same.projection = mobile_catalog_reader_positions.projection)`,
      )
      .run(noted.digest, noted.coreDigest, tracker.ids.S, current.watermark.seq, noted.count);
    expect(rows).toBeGreaterThan(0);
    app.db.$client.exec(fs.readFileSync(new URL("../migrations/mobile/0043_s27_single_items.sql", import.meta.url), "utf8"));
    const told = await changes("S", newest, { watermark: current.watermark, entries: old });
    expect(told.changes.filter((change: Json) => change.type === "upsert").map((change: Json) => change.entry)).toEqual([entryOf(current.entries, page.alone)]);
    expect(told.changes.find((change: Json) => change.entry).revisions.title).toBeTruthy();
  });
});

describe("what a device is told when it asks or edits", () => {
  it("is the same for a single item wherever it is among the others", async () => {
    const { page } = tracker;
    const ask = async (account: Account) => [
      await proofs(account, page.alone),
      ok(await mobile(account, "POST", "/commands/revisions/batch", { items: [{ id: page.alone }, { id: page.alone, field: "icon" }] })),
      ok(await mobile(account, "POST", "/catalog/revisions", { ids: [page.alone], extendedRevisions: true })),
    ];
    for (const account of alone) {
      const before = await ask(account);
      expect(before[0]!.fields.location.value.position).toBe(0);
      replace(page.alone);
      expect(await ask(account), account).toEqual(before);
    }
    replace(page.alone);
    expect((await proofs("T", page.a)).fields.location.value.position).toBe(stored(page.a));
  });

  it("takes an edit of a single item that got another place meanwhile, and finds a conflict with another edit", async () => {
    const { page, client } = tracker;
    const seen = (await proofs("S", page.alone)).fields.title.revision;
    replace(page.alone);
    const applied = await send("S", "page.rename", { id: page.alone, title: "From the device" }, { title: seen });
    expect(applied).toMatchObject({ outcome: "applied", target: { fields: { title: { value: "From the device" }, location: { value: { position: 0 } } } } });

    const { revision } = applied.target.fields.title;
    later += 10;
    ok(await client.O.patch(`/api/pages/${page.alone}`, { title: "From the web" }));
    replace(page.alone);
    const refused = await send("S", "page.rename", { id: page.alone, title: "Too late" }, { title: revision });
    expect(refused).toMatchObject({ outcome: "conflicted", current: { fields: { title: { value: "From the web" } } } });
    const { current } = refused;
    replace(page.alone);
    expect((await send("S", "page.rename", { id: page.alone, title: "Too late" }, { title: revision })).current.revision).toBe(current.revision);
    expect(await send("S", "page.rename", { id: page.alone, title: "After looking" }, { title: current.fields.title.revision })).toMatchObject({
      outcome: "applied",
    });
  });

  it("takes a cell of a single item that got another place meanwhile", async () => {
    const { page, column } = tracker;
    const field = `p:${column.estimate}`;
    const { revision } = (await proofs("S", page.alone)).fields[field];
    replace(page.alone);
    const applied = await send("S", "row.setCells", { id: page.alone, databaseId: page.items, values: { [column.estimate]: 8 } }, { [field]: revision });
    expect(applied).toMatchObject({ outcome: "applied", target: { fields: { [field]: { value: 8 } } } });
  });

  it("has nothing new in the copy of a single item that got another place", async () => {
    const { page } = tracker;
    const query = new URLSearchParams({ databaseId: page.items, rowId: page.alone });
    const before = ok(await mobile("S", "GET", `/database/projection?${query}`));
    replace(page.alone);
    query.set("generation", before.cursor.generation);
    query.set("position", before.cursor.position);
    const told = ok(await mobile("S", "GET", `/database/changes?${query}`));
    expect(told).toMatchObject({ more: false, changes: [], cursor: before.cursor });
  });

  it("lets nobody with a single item move it", async () => {
    const { page, client } = tracker;
    const rowPosition = new URLSearchParams({ kind: "rowPosition", databaseId: page.items, id: page.alone });
    expect((await mobile("S", "GET", `/commands/revisions?${rowPosition}`)).statusCode).toBe(404);
    expect((await client.S.post(`/api/databases/${page.items}/rows/${page.alone}/move`, { after: null })).statusCode).toBe(404);
  });
});

it("answers the browser the same for a single item wherever it is among the others", async () => {
  const { page, client } = tracker;
  const { key } = ok(await client.S.get(`/api/pages/${page.elsewhere}/links?ids=${page.alone}`)).items[page.alone];
  const ask = async (account: Account, id: string) =>
    Promise.all(
      [
        `/api/pages/${id}`,
        "/api/pages/shared",
        "/api/favorites",
        "/api/recent",
        `/api/pages/${page.elsewhere}/backlinks`,
        `/api/pages/${page.elsewhere}/links?ids=${id}`,
        `/api/items/by-keys?keys=${encodeURIComponent(key)}`,
      ].map(async (url) => {
        const { statusCode, body: text } = await client[account].get(url);
        return { url, statusCode, text };
      }),
    );
  for (const [account, id] of [...alone.map((one) => [one, page.alone] as const), ["G", page.a] as const]) {
    const before = await ask(account, id);
    const without = before.filter(({ text }) => !text.includes(id)).map(({ url }) => url);
    expect(
      without.every((url) => account !== "S" && (url.includes(page.elsewhere) || (account === "G" && url.includes("by-keys")))),
      `${account}: ${without.join()}`,
    ).toBe(true);
    const heard = tracker.stream(account);
    replace(id);
    expect(heard.heard(), account).toEqual([]);
    expect(await ask(account, id), account).toEqual(before);
  }
  expect(ok(await client.T.get(`/api/pages/${page.alone}`)).page.position).toBe(stored(page.alone));
  expect(ok(await client.S.patch(`/api/pages/${page.alone}`, { icon: "⭐" })).page.position).toBe(0);
});

it("does the same for a project that is shared together with its items", async () => {
  const { page } = tracker;
  await tracker.followProjects();
  for (const account of ["G", "H"] as const) {
    const before = await list(account);
    expect(entryOf(before.entries, page.a)).toMatchObject({ position: 0, kind: "row" });
    replace(page.a);
    replace(page.alone);
    expect((await changes(account, newest, before)).changes, account).toEqual([]);
    expect((await list(account)).entries).toEqual(before.entries);
  }
});
