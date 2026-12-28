import { readFileSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DATABASE_EVALUATOR_REVISION,
  mobileDatabaseRows,
  evaluateDatabaseRows,
  mobileDatabaseInputs,
  registerFormulaFunction,
  type DatabaseData,
  type DatabaseRow,
  type MobileDatabaseFrame,
  type MobileDatabasePage,
  type PageRole,
} from "@nibloft/shared";
import { groups, groupMembers, pageGroupPermissions, pagePermissions, users, workspaceMembers } from "../src/db/schema.js";
import { inviteUser, makeApp, type Client } from "./helpers.js";
import { collect, deviceDatabase, fixture, seedDatabase } from "./mobile-database-fixture.js";

let app: FastifyInstance;
let seed: Awaited<ReturnType<typeof seedDatabase>>;
let unregister: () => void;
const oldZone = process.env.TZ;

beforeEach(async () => {
  process.env.TZ = fixture.timeZone;
  const now = new Date(fixture.clock);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  unregister = registerFormulaFunction("mobileFixtureDouble", {
    min: 1,
    max: 1,
    help: "",
    run: ([value]) => (typeof value === "number" ? value * 2 : null),
  });
  app = await makeApp();
  seed = await seedDatabase(app);
});

afterEach(async () => {
  unregister();
  if (app) {
    await app.close();
    app.db.$client.close();
  }
  vi.useRealTimers();
  if (oldZone === undefined) delete process.env.TZ;
  else process.env.TZ = oldZone;
});

const framesOf = <T extends MobileDatabaseFrame["type"]>(frames: Map<string, MobileDatabaseFrame>, type: T) =>
  [...frames.values()].filter((f): f is Extract<MobileDatabaseFrame, { type: T }> => f.type === type);

async function reader(name: string, role: "admin" | "member" | "guest" = "member") {
  const account = await inviteUser(app, seed.owner, { name, email: `${name}@example.test`, password: "fixture-password", locale: "en" });
  const userId = await account.id();
  app.db.update(users).set({ role }).where(eq(users.id, userId)).run();
  const headers = await seed.headers(account);
  return { account, userId, read: deviceDatabase(app, headers) };
}

function grant(userId: string, pageId: string, role: PageRole = "viewer") {
  app.db
    .insert(pagePermissions)
    .values({ pageId, userId, role })
    .onConflictDoUpdate({ target: [pagePermissions.pageId, pagePermissions.userId], set: { role } })
    .run();
}

function checkEvaluator(frames: Map<string, MobileDatabaseFrame>, page: MobileDatabasePage, browserRows: DatabaseRow[]) {
  const schema = framesOf(frames, "schema")[0]!;
  const rows = mobileDatabaseRows(frames.values());
  expect(rows.map((f) => f.row.id)).toEqual(browserRows.map((r) => r.id));
  const result = evaluateDatabaseRows({
    ...mobileDatabaseInputs(frames.values()),
    databaseId: schema.databaseId,
    properties: schema.properties,
    rows: rows.map((f) => f.row),
    locale: page.locale,
    timeZone: page.timeZone,
    now: () => page.evaluatedAt,
    functions: () => undefined,
  });
  expect(page.evaluatorRevision).toBe(DATABASE_EVALUATOR_REVISION);
  for (const [i, frame] of rows.entries()) {
    const browser = browserRows[i]!;
    expect({ ...frame.row, values: undefined, cover: undefined }).toEqual({ ...browser, values: undefined, cover: undefined });
    for (const p of schema.properties) {
      if (p.type === "formula" || p.type === "rollup") {
        const actual = frame.computed[p.id] ?? { value: null };
        expect(actual.value, p.id).toEqual(browser.values[p.id]);
        expect(frame.row.values).not.toHaveProperty(p.id);
        const offline = result.rows.get(frame.row.id)!;
        if (p.id === "plugin") expect(actual.partial).toBe("plugin-function");
        else if (p.id === "dep-depth" && offline.incomplete?.[p.id]) expect(actual.partial).toBe("unavailable");
        else {
          expect(actual.partial, p.id).toBeUndefined();
          expect(offline.values[p.id], p.id).toEqual(browser.values[p.id]);
        }
      } else {
        // Nothing twice: an empty cell is left out, and a relation has its value in the row alone.
        const value = browser.values[p.id] ?? null;
        expect(Object.hasOwn(frame.row.values, p.id), p.id).toBe(value !== null);
        expect(frame.row.values[p.id] ?? null, p.id).toEqual(value);
        expect(frame.computed).not.toHaveProperty(p.id);
      }
    }
  }
}

async function browserData(browser: Client, suffix = "") {
  const result = await browser.get(`/api/databases/source${suffix}`);
  expect(result.statusCode, result.body).toBe(200);
  return (result.json().database ?? { ...result.json(), rows: [result.json().row] }) as DatabaseData;
}

it("matches every server-derived cell across the role matrix and supplies reusable wire fixtures", async () => {
  const cases: Record<string, unknown> = {};
  async function check(name: string, browser: Client, read: ReturnType<typeof deviceDatabase>, selector: Record<string, string> = {}, suffix = "") {
    const { frames, page } = await collect(read, { ...selector, limit: "4" });
    const data = await browserData(browser, suffix);
    const schema = framesOf(frames, "schema")[0]!;
    expect(schema.role).toBe(data.role);
    expect(schema.properties).toEqual(data.properties);
    expect(Object.fromEntries(framesOf(frames, "relatedRow").map(({ raw, label }) => [raw.id, label]))).toEqual(data.related);
    checkEvaluator(frames, page, data.rows);
    if (!selector.rowId) expect(framesOf(frames, "view").map((f) => f.view)).toEqual(data.views);
    const values = data.rows[0]!.values;
    if (fixture.expected[name]) expect(values).toMatchObject(fixture.expected[name]);
    const staged = [...frames.values()];
    expect(JSON.stringify(staged)).not.toMatch(/Unused field sentinel|Unused target field|deleted-target|missing-target|Deleted target/);
    if (!["owner", "placement", "otherPlacement"].includes(name)) {
      expect(JSON.stringify(staged)).not.toMatch(/hidden-row|Hidden row title|Private price|771706/);
    }
    if (["owner", "guest", "rowOnly", "placement"].includes(name))
      cases[name] = {
        selector,
        frames: staged,
        locale: page.locale,
        timeZone: page.timeZone,
        evaluatedAt: page.evaluatedAt,
        evaluatorRevision: page.evaluatorRevision,
      };
    return frames;
  }
  const ownerRead = deviceDatabase(app, await seed.headers(seed.owner));
  await check("owner", seed.owner, ownerRead);
  const admin = await reader("admin-reader", "admin");
  expect((await admin.read()).statusCode).toBe(404);
  grant(admin.userId, "source");
  grant(admin.userId, "target");
  await check("admin", admin.account, admin.read);

  const member = await reader("member-reader");
  app.db.insert(workspaceMembers).values({ workspaceId: "shared-space", userId: member.userId, role: "viewer" }).run();
  await check("member", member.account, member.read);
  for (const role of ["viewer", "commenter", "editor"] as const) {
    const { account, userId, read } = await reader(role);
    grant(userId, "source", role);
    grant(userId, "target");
    await check(role, account, read);
  }
  const guest = await reader("guest-reader", "guest");
  grant(guest.userId, "source");
  grant(guest.userId, "target");
  await check("guest", guest.account, guest.read);
  const groupGuest = await reader("group-guest", "guest");
  app.db.insert(groups).values({ id: "reader-group", name: "Reader group" }).run();
  app.db.insert(groupMembers).values({ groupId: "reader-group", userId: groupGuest.userId }).run();
  app.db
    .insert(pageGroupPermissions)
    .values(["source", "target"].map((pageId) => ({ pageId, groupId: "reader-group", role: "commenter" as const })))
    .run();
  await check("group", groupGuest.account, groupGuest.read);

  const rowOnly = await reader("row-only", "guest");
  grant(rowOnly.userId, "shared-row");
  grant(rowOnly.userId, "target-row");
  const shared = await check("rowOnly", rowOnly.account, rowOnly.read, { rowId: "shared-row" }, "/rows/shared-row");
  expect([...shared.values()].map(({ type }) => type)).toEqual(["schema", "presentation", "row"]);
  expect(framesOf(shared, "schema")[0]).not.toHaveProperty("database");
  expect((await rowOnly.read()).statusCode).toBe(404);
  expect((await rowOnly.read("projection", { rowId: "sibling-row" })).statusCode).toBe(404);
  expect((await rowOnly.read("projection", { databaseId: "target", rowId: "shared-row" })).statusCode).toBe(404);
  app.db.$client.prepare("UPDATE pages SET template = 1 WHERE id = 'shared-row'").run();
  await check("sharedTemplate", rowOnly.account, rowOnly.read, { rowId: "shared-row" }, "/rows/shared-row");
  app.db.$client.prepare("UPDATE pages SET template = 0 WHERE id = 'shared-row'").run();

  await check("placement", seed.owner, ownerRead, { pageId: "host", blockId: "block-a" }, "?page=host&block=block-a");
  await check("otherPlacement", seed.owner, ownerRead, { pageId: "host", blockId: "block-b" }, "?page=host&block=block-b");
  const bytes = JSON.stringify(cases, undefined, 2) + "\n";
  const file = new URL("./fixtures/mobile-database-projection-v2.json", import.meta.url);
  if (process.env.NIBLOFT_RECORD_DATABASE_PROJECTION === "1") writeFileSync(file, bytes);
  else expect(bytes).toBe(readFileSync(file, "utf8"));
}, 30_000);

it("reports unavailable when an offline edit starts using an omitted related field", async () => {
  const { frames, page } = await collect(deviceDatabase(app, await seed.headers(seed.owner)));
  const { properties, databaseId } = framesOf(frames, "schema")[0]!;
  const { rows } = evaluateDatabaseRows({
    ...mobileDatabaseInputs(frames.values()),
    databaseId,
    properties: properties.map((p) => (p.id === "lookup" ? { ...p, config: { expression: 'prop("Links").prop("Unused target field")' } } : p)),
    rows: framesOf(frames, "row").map((f) => f.row),
    locale: page.locale,
    timeZone: page.timeZone,
    now: () => page.evaluatedAt,
    functions: () => undefined,
  });
  expect(rows.get("shared-row")?.incomplete?.lookup).toEqual({ kind: "unavailable" });
});

it("enforces source and host access independently and does not create inherited views", async () => {
  const { read, userId, account } = await reader("placement-guest", "guest");
  const selector = { pageId: "host", blockId: "block-a" };
  grant(userId, "host", "editor");
  expect((await account.get("/api/databases/source?page=host&block=block-a")).statusCode).toBe(404);
  expect((await read("projection", selector)).statusCode).toBe(404);
  grant(userId, "source");
  const { frames, page } = await collect(read, selector);
  expect(framesOf(frames, "schema")[0]?.linked).toMatchObject({ canEditViews: true, inherited: false });
  app.db.delete(pagePermissions).where(eq(pagePermissions.pageId, "host")).run();
  expect((await read("changes", selector, page.cursor)).json()).toMatchObject({ error: "database_projection_reset", reason: "grants_changed" });
  expect((await read("projection", selector)).statusCode).toBe(404);
  expect((await account.get("/api/databases/source?page=host&block=block-a")).statusCode).toBe(404);

  const owner = deviceDatabase(app, await seed.headers(seed.owner));
  const unsaved = await collect(owner, { ...selector, blockId: "unsaved" });
  expect(framesOf(unsaved.frames, "schema")[0]?.linked).toMatchObject({ inherited: true });
  expect(framesOf(unsaved.frames, "view")[0]?.view.id).toBe("main-view");
  expect(app.db.$client.prepare("SELECT count(*) FROM database_views").pluck().get()).toBe(3);
});

it("compares randomized row visibility and derived data against browser responses", async () => {
  const accounts = await Promise.all(["guest", "member", "admin"].map((role) => reader(`random-${role}`, role as "guest" | "member" | "admin")));
  let rng = 176;
  const flip = () => {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return (rng >>> 30) % 2 !== 0;
  };
  for (let i = 0; i < 10; i++) {
    for (const { account, userId, read } of accounts) {
      app.db.delete(pagePermissions).where(eq(pagePermissions.userId, userId)).run();
      for (const id of ["source", "target", "hidden", "shared-row", "host"]) if (flip()) grant(userId, id, flip() ? "viewer" : "commenter");
      const suffix = flip() ? "/rows/shared-row" : flip() ? "?page=host&block=block-a" : "";
      const selector: Record<string, string> = suffix.startsWith("/rows") ? { rowId: "shared-row" } : suffix ? { pageId: "host", blockId: "block-a" } : {};
      const web = await account.get(`/api/databases/source${suffix}`);
      const projected = await read("projection", selector);
      expect(projected.statusCode, projected.body).toBe(web.statusCode);
      if (web.statusCode !== 200) continue;
      const data = (web.json().database ?? { ...web.json(), rows: [web.json().row] }) as DatabaseData;
      const { frames, page } = await collect(read, selector);
      checkEvaluator(frames, page, data.rows);
      const related = framesOf(frames, "relatedRow");
      expect(related.map(({ raw }) => raw.id).sort()).toEqual(Object.keys(data.related).sort());
      for (const entry of related) {
        expect(entry.label).toEqual(data.related[entry.raw.id]);
        const target = await account.get(`/api/databases/${entry.databaseId}/rows/${entry.raw.id}`);
        expect(target.statusCode).toBe(200);
        const browser = target.json().row as DatabaseRow;
        for (const [id, value] of Object.entries(entry.raw.values)) {
          // A shallow input never ships IDs that the source browser projection omitted.
          if (id === "target-deep") expect(value === null || (value as string[]).every((id) => Object.hasOwn(data.related, id))).toBe(true);
          else expect(value).toEqual(browser.values[id]);
        }
      }
      if (!data.related["hidden-row"]) expect(JSON.stringify([...frames.values()])).not.toMatch(/hidden-row|Hidden row title|771706/);
    }
  }
}, 30_000);
