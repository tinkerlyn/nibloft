import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { MobilePersonalCommand } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember } from "./fixtures/mobile-catalog.js";
import { edit } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1";
let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

const json = (r: LightMyRequestResponse, status = 200) => {
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const send = async (auth: ReturnType<typeof bearer>, ...commands: MobilePersonalCommand[]) =>
  json(await anon.post(prefix + "/personal/commands", { incarnation: mobileGeneration(app.db), commands }, auth)).outcomes;
const saved = async (auth: ReturnType<typeof bearer>) => json(await anon.request("GET", prefix + "/library/saved-searches", undefined, auth));

const create = (id: string, name: string) => edit("savedSearch.create", { id, name, query: "", filters: {} });

it("replays a rename across sign-in without overwriting a later browser name", async () => {
  const member = await catalogMember(app, admin, "Replayer");
  const first = await signIn(member);
  const id = randomUUID();
  await send(first, create(id, "Original"));
  const base = { search: (await saved(first)).searches[0].revision };
  const rename = edit("savedSearch.rename", { id, name: "From device" }, base);
  const original = await send(first, rename);
  expect(original[0]).toMatchObject({ outcome: "applied" });
  const stale = edit("savedSearch.rename", { id, name: "Stale intent" }, { search: (await saved(first)).searches[0].revision });
  json(await member.patch(`/api/search/saved/${id}`, { name: "Later browser name" }));
  // Same command (lost response, then the device signs in again and replays its queue).
  const second = await signIn(member);
  const replay = await send(second, rename);
  expect(replay).toEqual(original);
  const value = (await saved(second)).searches[0];
  expect(value.name).toBe("Later browser name");
  const conflict = await send(second, stale);
  expect(conflict[0]).toMatchObject({ outcome: "conflicted", current: { id, fields: { search: { revision: value.revision } } } });
  expect((await saved(second)).searches[0].name).toBe("Later browser name");
});

it("replays a create across sign-in as the original successful receipt", async () => {
  const member = await catalogMember(app, admin, "Replayer2");
  const first = await signIn(member);
  const id = randomUUID();
  const command = create(id, "Created once");
  const original = await send(first, command);
  expect(original[0]).toMatchObject({ outcome: "applied" });
  const second = await signIn(member);
  const replay = await send(second, command);
  expect(replay).toEqual(original);
  expect((await saved(second)).searches.map((s: { id: string }) => s.id)).toEqual([id]);
});

it("replays a reorder without restoring the previous order and reports stale order conflicts", async () => {
  const member = await catalogMember(app, admin, "Replayer3");
  const first = await signIn(member);
  const [a, b] = [randomUUID(), randomUUID()];
  await send(first, create(a, "A"), create(b, "B"));
  const older = { order: (await saved(first)).orderRevision };
  const reorder = edit("savedSearch.reorder", { id: "savedSearches", ids: [b, a] }, older);
  const original = await send(first, reorder);
  expect(original[0]).toMatchObject({ outcome: "applied" });
  await send(first, edit("savedSearch.reorder", { id: "savedSearches", ids: [a, b] }, { order: (await saved(first)).orderRevision }));
  const stale = edit("savedSearch.reorder", { id: "savedSearches", ids: [b, a] }, older);

  const second = await signIn(member);
  expect(await send(second, reorder)).toEqual(original);
  const value = await saved(second);
  expect(value.searches.map((s: { id: string }) => s.id)).toEqual([a, b]);
  expect((await send(second, stale))[0]).toMatchObject({ outcome: "conflicted", current: { fields: { order: { revision: value.orderRevision } } } });
});

it("refuses the 101st search and a case-insensitive duplicate name, like the browser limit", async () => {
  const member = await catalogMember(app, admin, "Limits");
  const auth = await signIn(member);
  const dup = await send(auth, create(randomUUID(), "Alpha"), create(randomUUID(), "ALPHA"));
  expect(dup[1]).toMatchObject({ outcome: "refused" });
  for (let i = 1; i < 100; i++) json(await member.post("/api/search/saved", { name: `S${i}` }), 201);
  const over = await send(auth, create(randomUUID(), "Over"));
  expect(over[0]).toMatchObject({ outcome: "refused" });
  expect((await saved(auth)).searches).toHaveLength(100);
});

it("delivers a browser-only rename on the next personal changes poll", async () => {
  const member = await catalogMember(app, admin, "Poller");
  const auth = await signIn(member);
  const search = json(await member.post("/api/search/saved", { name: "Before" }), 201);
  const snap = json(await anon.post(prefix + "/personal/snapshot", { includeSavedSearches: true }, auth));
  const frames = snap.changes.flatMap((c: { op: string; frame: { fingerprint: string } }) => (c.op === "upsert" ? [c.frame] : []));
  const baseline = Buffer.concat(frames.map((f: { fingerprint: string }) => Buffer.from(f.fingerprint, "base64url"))).toString("base64url");
  const personalClock = app.db.$client.prepare<[], number>("SELECT seq FROM mobile_personal_clock WHERE id = 1").pluck();
  const before = personalClock.get()!;
  json(await member.patch(`/api/search/saved/${search.id}`, { name: "After" }));
  expect(personalClock.get()).toBe(before + 1);
  const delta = json(await anon.post(prefix + "/personal/changes", { cursor: snap.cursor, baseline, includeSavedSearches: true }, auth));
  expect(JSON.stringify(delta.changes)).toContain("After");
});

it("reports a stale delete as a conflict and replays a successful delete across sign-in", async () => {
  const first = await signIn(admin);
  const id = randomUUID();
  await send(first, create(id, "Delete example"));
  const stale = edit("savedSearch.delete", { id }, { search: (await saved(first)).searches[0].revision });
  json(await admin.patch(`/api/search/saved/${id}`, { name: "Newer browser name" }));
  expect((await send(first, stale))[0]).toMatchObject({ outcome: "conflicted" });
  const remove = edit("savedSearch.delete", { id }, { search: (await saved(first)).searches[0].revision });
  const receipt = await send(first, remove);
  expect(receipt[0]).toMatchObject({ outcome: "applied" });
  const second = await signIn(admin);
  expect(await send(second, remove)).toEqual(receipt);
  expect((await saved(second)).searches).toEqual([]);
});

it("applies a queued first submission with an unchanged account revision after sign-in", async () => {
  const first = await signIn(admin);
  const id = randomUUID();
  await send(first, create(id, "Queued"));
  const command = edit("savedSearch.rename", { id, name: "Submitted after sign-in" }, { search: (await saved(first)).searches[0].revision });
  const second = await signIn(admin);
  expect((await send(second, command))[0]).toMatchObject({ outcome: "applied" });
  expect((await saved(second)).searches[0].name).toBe("Submitted after sign-in");
});
