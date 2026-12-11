import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mobileLibraryLinksErrorSchema, mobileLibraryLinksPageSchema, mobileLibraryLinksRetryAfterSchema, type MobileLibraryLinksPage } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages, users } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogGuest, catalogMember } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";

const prefix = "/api/mobile/v1";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});
const json = (r: LightMyRequestResponse, status = 200) => {
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
type Auth = ReturnType<typeof bearer>;
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const doc = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});
const raw = (auth: Auth, cursor?: MobileLibraryLinksPage["cursor"], limit = 1) => anon.post(prefix + "/library/links", { cursor, limit }, auth);
const page = async (auth: Auth, cursor?: MobileLibraryLinksPage["cursor"], limit = 1) =>
  mobileLibraryLinksPageSchema.parse(json(await raw(auth, cursor, limit)));

async function victimWorld() {
  const victim = await catalogMember(app, admin, "Victim");
  const space = await victim.personalWorkspace();
  const hub = await victim.createPage(space, "Hub");
  const targets = [];
  for (let i = 0; i < 6; i++) targets.push(await victim.createPage(space, `T${i}`));
  app.db
    .update(pages)
    .set({ contentJson: doc(...targets) })
    .where(eq(pages.id, hub))
    .run();
  libraryLinkIndexer(app.db)(100_000, Infinity);
  return victim;
}
async function holders(count: number, accounts: number) {
  const out: { auth: Auth; cursor?: MobileLibraryLinksPage["cursor"] }[] = [];
  for (let i = 0; i < accounts; i++) {
    const member = await catalogMember(app, admin, `Holder${i}`);
    for (let s = 0; s < 3 && out.length < count; s++) out.push({ auth: await signIn(member) });
  }
  return out;
}

function expectBusy(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(429);
  expect(mobileLibraryLinksErrorSchema.parse(response.json()).error).toBe("too_many_requests");
  expect(mobileLibraryLinksRetryAfterSchema.parse(response.headers["retry-after"])).toBeGreaterThan(0);
}

it("finishes an in-progress pull after 16 other starts even when its cursor is least recently used", async () => {
  const victim = await signIn(await victimWorld());
  const others = await holders(16, 6);
  for (const o of others.slice(0, 15)) o.cursor = (await page(o.auth)).cursor;
  const first = await page(victim);
  expect(first.more).toBe(true);
  vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
  for (const o of others.slice(0, 15)) o.cursor = (await page(o.auth, o.cursor)).cursor;
  expectBusy(await raw(others[15]!.auth));
  let next = first;
  const ids = [];
  for (let count = 0; count < 6; count++) {
    ids.push(...next.changes.map((change) => (change.op === "upsert" ? change.link.id : change.id)));
    if (!next.more) break;
    next = await page(victim, next.cursor);
  }
  expect(next.more).toBe(false);
  expect(new Set(ids).size).toBe(6);
});

it("finishes a pull while six other accounts keep retrying admission", async () => {
  const victim = await signIn(await victimWorld());
  const others = await holders(16, 6);
  for (const o of others.slice(0, 15)) o.cursor = (await page(o.auth)).cursor;
  let cursor: MobileLibraryLinksPage["cursor"] | undefined;
  for (let part = 0; part < 6; part++) {
    const next = await page(victim, cursor);
    expect(next.changes).toHaveLength(1);
    expect(next.more).toBe(part < 5);
    cursor = next.cursor;
    for (const o of others.slice(0, 15)) await page(o.auth, o.cursor);
    expectBusy(await raw(others[15]!.auth));
  }
});

it("evicts only the least recently used completed stream after three idle minutes", async () => {
  const active = await holders(16, 6);
  const newcomer = await signIn(admin);
  const started = Date.now();
  for (const holder of active) holder.cursor = (await page(holder.auth)).cursor;
  vi.setSystemTime(started + 60_000);
  const first = await page(active[0]!.auth, active[0]!.cursor);
  vi.setSystemTime(started + 3 * 60_000 - 1);
  expectBusy(await raw(newcomer));
  vi.setSystemTime(started + 4 * 60_000 + 1);
  expect(await page(newcomer)).toMatchObject({ more: false, changes: [] });
  expect(await page(active[0]!.auth, first.cursor)).toEqual(first);
  const reset = await raw(active[1]!.auth, active[1]!.cursor);
  expect(reset.statusCode).toBe(409);
  expect(mobileLibraryLinksErrorSchema.parse(reset.json())).toMatchObject({ error: "library_links_reset", reason: "cursor_unavailable" });
});

it.each(["revoked device", "disabled account", "guests switched off"])("releases stream storage when a %s becomes ineligible", async (reason) => {
  const member = await victimWorld();
  const space = await admin.personalWorkspace();
  const root = await admin.createPage(space, "Shared root");
  const child = await admin.createPage(space, "Shared child", root);
  app.db
    .update(pages)
    .set({ contentJson: doc(child) })
    .where(eq(pages.id, root))
    .run();
  libraryLinkIndexer(app.db)(100_000, Infinity);
  const browser = reason === "guests switched off" ? await catalogGuest(app, admin, root) : member;
  const auth = await signIn(browser);
  const count = (table: string) => (app.db.$client.prepare(`SELECT count(*) AS n FROM temp.${table}`).get() as { n: number }).n;
  await page(auth, undefined, 256);
  expect(count("mobile_library_seen")).toBeGreaterThan(0);
  expect(count("mobile_library_reach")).toBeGreaterThan(0);
  if (reason === "guests switched off") {
    saveInstanceSettings(app.db, { ...getInstanceSettings(app.db), allowGuests: false });
  } else if (reason === "disabled account") {
    app.db
      .update(users)
      .set({ disabled: true })
      .where(eq(users.id, await browser.id()))
      .run();
  } else {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ?").run(Date.now());
  }
  vi.advanceTimersByTime(61_000);
  expect(count("mobile_library_seen")).toBe(0);
  expect(count("mobile_library_reach")).toBe(0);
});

it("replays the same operations with the current indexing status", async () => {
  const member = await victimWorld();
  const auth = await signIn(member);
  const first = await page(auth);
  const source = first.changes[0];
  expect(source?.op).toBe("upsert");
  if (source?.op !== "upsert") throw new Error("Missing edge in fixture");
  app.db
    .update(pages)
    .set({ contentJson: doc(source.link.target) })
    .where(eq(pages.id, source.link.source))
    .run();
  const pending = await page(auth, first.cursor);
  expect(pending.indexing).toBe(true);
  libraryLinkIndexer(app.db)(100_000, Infinity);
  const { indexing: _indexing, ...complete } = pending;
  expect(await page(auth, first.cursor)).toEqual(complete);
});

it("keeps ended-session cleanup when a different account is refused at its limit", async () => {
  const member = await victimWorld();
  await page(await signIn(member), undefined, 256);
  const memberId = await member.id();
  const session = app.db.$client.prepare<[string], string>("SELECT id FROM mobile_device_sessions WHERE user_id = ?").pluck().get(memberId)!;
  const seen = app.db.$client.prepare<[string], number>("SELECT count(*) FROM temp.mobile_library_seen WHERE session = ?").pluck();
  expect(seen.get(session)).toBeGreaterThan(0);
  for (let i = 0; i < 3; i++) await page(await signIn(admin));
  const fourth = await signIn(admin);
  app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), session);
  expectBusy(await raw(fourth));
  expect(seen.get(session)).toBe(0);
});
