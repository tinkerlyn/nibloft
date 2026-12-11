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
type Cursor = MobileLibraryLinksPage["cursor"];
type Pull = { auth: Auth; result: MobileLibraryLinksPage };
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const doc = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});
const raw = (auth: Auth, cursor?: Cursor, limit = 1) => anon.post(prefix + "/library/links", { cursor, limit }, auth);
const page = async (auth: Auth, cursor?: Cursor, limit = 1) => mobileLibraryLinksPageSchema.parse(json(await raw(auth, cursor, limit)));
const index = () => libraryLinkIndexer(app.db)(100_000, Infinity);

async function world(name: string, links = 6) {
  const member = await catalogMember(app, admin, name);
  const space = await member.personalWorkspace();
  const hub = await member.createPage(space, "Hub");
  const targets = [];
  for (let i = 0; i < links; i++) targets.push(await member.createPage(space, `T${i}`));
  app.db
    .update(pages)
    .set({ contentJson: doc(...targets) })
    .where(eq(pages.id, hub))
    .run();
  index();
  return { member, space, hub, targets };
}

async function start(auth: Auth, limit = 1): Promise<Pull> {
  return { auth, result: await page(auth, undefined, limit) };
}

async function holders(count: number, unfinished = false) {
  const pulls: Pull[] = [];
  for (let i = 0; pulls.length < count; i++) {
    const name = `Holder${i}`;
    const member = unfinished ? (await world(name)).member : await catalogMember(app, admin, name);
    for (let s = 0; s < 3 && pulls.length < count; s++) {
      const pull = await start(await signIn(member));
      expect(pull.result.more).toBe(unfinished);
      pulls.push(pull);
    }
  }
  return pulls;
}

const next = (pull: Pull) => page(pull.auth, pull.result.cursor);

function expectBusy(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(429);
  expect(mobileLibraryLinksErrorSchema.parse(response.json()).error).toBe("too_many_requests");
  expect(mobileLibraryLinksRetryAfterSchema.parse(response.headers["retry-after"])).toBe(60);
}

function expectReset(response: LightMyRequestResponse) {
  expect(response.statusCode).toBe(409);
  expect(mobileLibraryLinksErrorSchema.parse(response.json())).toMatchObject({ error: "library_links_reset", reason: "cursor_unavailable" });
}

it("admits a seventh account after three minutes when all 16 unfinished pulls only replay", async () => {
  const pulls = await holders(16, true);
  const answered = [];
  for (const pull of pulls) answered.push(await next(pull));
  const newcomer = await signIn(admin);
  const started = Date.now();
  vi.setSystemTime(started + 3 * 60_000 - 1);
  for (const [i, pull] of pulls.entries()) {
    expect(answered[i]!.more).toBe(true);
    expect(await next(pull)).toEqual(answered[i]);
  }
  expectBusy(await raw(newcomer));
  vi.setSystemTime(started + 3 * 60_000);
  expect(await page(newcomer)).toMatchObject({ more: false, changes: [] });
  expectReset(await raw(pulls[0]!.auth, answered[0]!.cursor));
  expect(await next(pulls[1]!)).toEqual(answered[1]);
});

it("keeps a quiet unfinished pull for three minutes and reuses its slot at the deadline", async () => {
  const pulls = await holders(16, true);
  const newcomer = await signIn(admin);
  const started = Date.now();
  vi.setSystemTime(started + 3 * 60_000 - 1);
  expectBusy(await raw(newcomer));
  vi.setSystemTime(started + 3 * 60_000);
  await page(newcomer);
  expectReset(await raw(pulls[0]!.auth, pulls[0]!.result.cursor));
});

it("keeps an advancing pull through 100 other starts and matches a fresh snapshot", async () => {
  const { member } = await world("Victim");
  const victim = await start(await signIn(member));
  const active = await holders(15, true);
  const newcomers = [await signIn(admin), await signIn(await catalogMember(app, admin, "Newcomer"))];
  const started = Date.now();
  const changes = [...victim.result.changes];
  let starts = 0;
  for (let part = 1; part <= 5; part++) {
    vi.setSystemTime(started + part * 61_000);
    expect(victim.result.more).toBe(true);
    for (const auth of newcomers) {
      for (let attempt = 0; attempt < 10; attempt++) {
        expectBusy(await raw(auth));
        starts++;
      }
    }
    for (const pull of active) pull.result = await next(pull);
    victim.result = await next(victim);
    changes.push(...victim.result.changes);
  }
  expect(starts).toBe(100);
  expect(victim.result.more).toBe(false);
  expect(changes).toHaveLength(6);
  expect(changes).toEqual((await page(victim.auth, undefined, 256)).changes);
});

it("admits a newcomer despite recent polls, taking the least progressed completed stream from the account with most slots", async () => {
  const lower = await catalogMember(app, admin, "TwoSlots");
  const { member: higher, hub, targets } = await world("ThreeSlots");
  const newcomer = await signIn(admin);
  const started = Date.now();
  const twoSlots = [await start(await signIn(lower)), await start(await signIn(lower))];
  vi.setSystemTime(started + 1_000);
  const first = await start(await signIn(higher), 256);
  vi.setSystemTime(started + 2_000);
  const second = await start(await signIn(higher), 256);
  vi.setSystemTime(started + 3_000);
  const third = await start(await signIn(higher), 256);
  vi.setSystemTime(started + 4_000);
  const others = await holders(11);

  vi.setSystemTime(started + 3 * 60_000 - 1_000);
  for (const pull of [...twoSlots, first, third, ...others]) {
    expect(await next(pull)).toMatchObject({ changes: [], cursor: pull.result.cursor });
  }
  vi.setSystemTime(started + 3 * 60_000);
  expect(await next(second)).toMatchObject({ changes: [], cursor: second.result.cursor });
  app.db
    .update(pages)
    .set({ contentJson: doc(...targets.slice(1)) })
    .where(eq(pages.id, hub))
    .run();
  index();
  vi.setSystemTime(started + 3 * 60_000 + 1_000);
  first.result = await next(first);
  expect(first.result.changes).toEqual([{ op: "remove", id: expect.any(String) }]);

  expect(await page(newcomer)).toMatchObject({ more: false, changes: [] });
  expectReset(await raw(second.auth, second.result.cursor));
  expect(await next(twoSlots[0]!)).toEqual(twoSlots[0]!.result);
  expect(await next(first)).toMatchObject({ changes: [], cursor: first.result.cursor });
  expect(await next(third)).toMatchObject({ changes: first.result.changes });
});

it("takes the oldest idle completed slot before considering a fair transfer", async () => {
  const singleton = await start(await signIn(await catalogMember(app, admin, "Singleton")));
  const started = Date.now();
  vi.setSystemTime(started + 1_000);
  const others = await holders(15);
  const newcomer = await signIn(admin);
  vi.setSystemTime(started + 3 * 60_000 + 1_000);
  for (const pull of others.slice(1)) expect(await next(pull)).toEqual(pull.result);
  await page(newcomer);
  expectReset(await raw(singleton.auth, singleton.result.cursor));
  expect(await next(others[0]!)).toEqual(others[0]!.result);
});

it("refuses a one-slot swap while a completed singleton keeps polling", async () => {
  const singleton = await start(await signIn(await catalogMember(app, admin, "Singleton")));
  const active = await holders(15, true);
  const newcomer = await signIn(admin);
  const started = Date.now();
  for (let minute = 1; minute <= 4; minute++) {
    vi.setSystemTime(started + minute * 60_000);
    expect(await next(singleton)).toEqual(singleton.result);
    expectBusy(await raw(newcomer));
    for (const pull of active) pull.result = await next(pull);
  }
});

it("recovers with one reset and backoff without the displaced and incoming devices evicting each other", async () => {
  const owner = await catalogMember(app, admin, "Incumbent");
  const displaced = await start(await signIn(owner));
  const sibling = await start(await signIn(owner));
  const [stalled, ...active] = await holders(14, true);
  const started = Date.now();
  let requests = 0;
  const send = async (auth: Auth, cursor?: Cursor) => {
    requests++;
    return raw(auth, cursor);
  };
  const newcomer = await signIn(admin);
  const incoming = mobileLibraryLinksPageSchema.parse(json(await send(newcomer)));
  expectReset(await send(displaced.auth, displaced.result.cursor));

  vi.setSystemTime(started + 60_000);
  expectBusy(await send(displaced.auth));
  expect(await next(sibling)).toEqual(sibling.result);
  for (const pull of active) pull.result = await next(pull);
  vi.setSystemTime(started + 3 * 60_000);
  const recovered = mobileLibraryLinksPageSchema.parse(json(await send(displaced.auth)));
  expectReset(await raw(stalled!.auth, stalled!.result.cursor));

  for (let minute = 3; minute <= 9; minute++) {
    vi.setSystemTime(started + minute * 60_000);
    expect(json(await send(newcomer, incoming.cursor))).toEqual(incoming);
    expect(json(await send(displaced.auth, recovered.cursor))).toEqual(recovered);
  }
  expect(requests).toBe(18);
  expect(await next(sibling)).toEqual(sibling.result);
});

it.each(["revoked device", "disabled account", "guests switched off"])("releases stream storage when a %s becomes ineligible", async (reason) => {
  const { member } = await world("Victim");
  const space = await admin.personalWorkspace();
  const root = await admin.createPage(space, "Shared root");
  const child = await admin.createPage(space, "Shared child", root);
  app.db
    .update(pages)
    .set({ contentJson: doc(child) })
    .where(eq(pages.id, root))
    .run();
  index();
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
  const { member } = await world("Victim");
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
  index();
  const { indexing: _indexing, ...complete } = pending;
  expect(await page(auth, first.cursor)).toEqual(complete);
});

it("keeps a revalidation in its removal phase and delivers later link edits as a delta", async () => {
  const { member, space, hub, targets } = await world("Revalidation", 3);
  const unrelated = await member.createPage(space, "Unrelated");
  const auth = await signIn(member);
  const original = await page(auth, undefined, 256);
  const [kept, ...removed] = original.changes;
  expect(kept).toMatchObject({ op: "upsert", link: { graph: "link", target: targets[0] } });
  if (kept?.op !== "upsert") throw new Error("Missing edge in fixture");
  const removals = removed.map((change) => {
    if (change.op !== "upsert") throw new Error("Missing edge in fixture");
    return { op: "remove", id: change.link.id };
  });
  expect(removals).toHaveLength(2);
  app.db
    .update(pages)
    .set({ contentJson: doc(kept.link.target) })
    .where(eq(pages.id, hub))
    .run();
  index();
  json(await member.delete(`/api/pages/${unrelated}`));
  const first = await page(auth, original.cursor);
  expect(first).toMatchObject({ revalidating: true, more: true, changes: removals.slice(0, 1) });

  // Change an already scanned link in place. The update trigger journals it for the next delta.
  app.db.$client.prepare("UPDATE mobile_library_links SET graph = 0 WHERE body_id = ? AND target_id = ?").run(hub, kept.link.target);
  const last = await page(auth, first.cursor);
  expect(last).toMatchObject({ revalidating: true, more: false, changes: removals.slice(1) });
  const delta = await page(auth, last.cursor);
  expect(delta).toMatchObject({ revalidating: false, more: false, changes: [{ op: "upsert", link: { ...kept.link, graph: null } }] });
});

it("keeps ended-session cleanup when a different account is refused at its limit", async () => {
  const { member } = await world("Victim");
  await page(await signIn(member), undefined, 256);
  const memberId = await member.id();
  const session = app.db.$client.prepare<[string], string>("SELECT id FROM mobile_device_sessions WHERE user_id = ?").pluck().get(memberId)!;
  const seen = app.db.$client.prepare<[string], number>("SELECT count(*) FROM temp.mobile_library_seen WHERE session = ?").pluck();
  expect(seen.get(session)).toBeGreaterThan(0);
  const existing = [];
  for (let i = 0; i < 3; i++) existing.push(await signIn(admin));
  for (const auth of existing) await page(auth);
  await page(existing[0]!);
  const fourth = await signIn(admin);
  app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), session);
  expectBusy(await raw(fourth));
  expect(seen.get(session)).toBe(0);
});
