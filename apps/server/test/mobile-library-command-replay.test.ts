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
type Auth = ReturnType<typeof bearer>;
type Search = { id: string; name: string; revision: string; order: number };
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const send = async (auth: Auth, ...commands: MobilePersonalCommand[]) =>
  json(await anon.post(prefix + "/personal/commands", { incarnation: mobileGeneration(app.db), commands }, auth)).outcomes;
const list = async (auth: Auth) =>
  json(await anon.request("GET", prefix + "/library/saved-searches", undefined, auth)) as { searches: Search[]; orderRevision: string };
const createSearch = (id: string, name: string) => edit("savedSearch.create", { id, name, query: "", filters: {} });
const rev = async (auth: Auth, id: string) => (await list(auth)).searches.find((s) => s.id === id)!.revision;

it("lost-reply rename replayed under a new session returns the stored receipt and does not overwrite a later browser rename", async () => {
  const member = await catalogMember(app, admin, "A");
  const first = await signIn(member);
  const id = randomUUID();
  await send(first, createSearch(id, "Original"));
  const rename = edit("savedSearch.rename", { id, name: "From device" }, { search: await rev(first, id) });
  const applied = (await send(first, rename))[0];
  expect(applied).toMatchObject({ outcome: "applied" });
  json(await member.patch(`/api/search/saved/${id}`, { name: "Later browser name" }));
  const second = await signIn(member);
  expect((await send(second, rename))[0]).toEqual(applied);
  expect((await list(second)).searches[0]!.name).toBe("Later browser name");
});

it("create replayed under a new session is the stored applied receipt; same id with other bytes is id_reused", async () => {
  const member = await catalogMember(app, admin, "B");
  const first = await signIn(member);
  const id = randomUUID();
  const create = createSearch(id, "Once");
  const applied = (await send(first, create))[0];
  const second = await signIn(member);
  expect((await send(second, create))[0]).toEqual(applied);
  const changed = { ...create, payload: { ...create.payload, name: "Different" } } as MobilePersonalCommand;
  expect((await send(second, changed))[0]).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect((await list(second)).searches.map((s) => s.name)).toEqual(["Once"]);
});

it("an old reorder replayed after a newer one does not restore the old order", async () => {
  const member = await catalogMember(app, admin, "C");
  const first = await signIn(member);
  const [a, b] = [randomUUID(), randomUUID()];
  await send(first, createSearch(a, "A"), createSearch(b, "B"));
  const old = edit("savedSearch.reorder", { id: "savedSearches", ids: [b, a] }, { order: (await list(first)).orderRevision });
  expect((await send(first, old))[0]).toMatchObject({ outcome: "applied" });
  expect((await send(first, edit("savedSearch.reorder", { id: "savedSearches", ids: [a, b] }, { order: (await list(first)).orderRevision })))[0]).toMatchObject(
    { outcome: "applied" },
  );
  const second = await signIn(member);
  await send(second, old);
  expect((await list(second)).searches.map((s) => s.id)).toEqual([a, b]);
});

it("a different account replaying the same command id on the same device gets its own fresh outcome", async () => {
  const one = await catalogMember(app, admin, "D1");
  const two = await catalogMember(app, admin, "D2");
  const id = randomUUID();
  const create = createSearch(id, "Mine");
  expect((await send(await signIn(one), create))[0]).toMatchObject({ outcome: "applied" });
  // Same command id and same search id: the search id already exists (owned by D1), so D2 is refused, and learns nothing else.
  const other = (await send(await signIn(two), create))[0];
  expect(other.outcome).toBe("refused");
  expect((await list(await signIn(two))).searches).toEqual([]);
});

it("two devices with the same base cannot both rename; a rename of a deleted search is target_deleted", async () => {
  const member = await catalogMember(app, admin, "E");
  const [d1, d2] = [await signIn(member), await signIn(member)];
  const id = randomUUID();
  await send(d1, createSearch(id, "Base"));
  const base = await rev(d1, id);
  expect((await send(d1, edit("savedSearch.rename", { id, name: "One" }, { search: base })))[0]).toMatchObject({ outcome: "applied" });
  expect((await send(d2, edit("savedSearch.rename", { id, name: "Two" }, { search: base })))[0]).toMatchObject({ outcome: "conflicted" });
  const late = edit("savedSearch.rename", { id, name: "Late" }, { search: await rev(d1, id) });
  expect((await member.delete(`/api/search/saved/${id}`)).statusCode).toBe(204);
  expect((await send(d2, late))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
});

it("browser rename bumps the search revision, so a device rename on the old base conflicts", async () => {
  const member = await catalogMember(app, admin, "F");
  const auth = await signIn(member);
  const id = randomUUID();
  await send(auth, createSearch(id, "X"));
  const base = await rev(auth, id);
  json(await member.patch(`/api/search/saved/${id}`, { name: "Y" }));
  expect((await send(auth, edit("savedSearch.rename", { id, name: "Z" }, { search: base })))[0]).toMatchObject({ outcome: "conflicted" });
});

it("cap and case-insensitive duplicates within one batch", async () => {
  const member = await catalogMember(app, admin, "G");
  const auth = await signIn(member);
  const dup = await send(auth, createSearch(randomUUID(), "Alpha"), createSearch(randomUUID(), " ALPHA "));
  expect(dup[1]).toMatchObject({ outcome: "refused" });
  for (let i = 1; i < 100; i++) json(await member.post("/api/search/saved", { name: `S${i}` }), 201);
  const over = await send(auth, createSearch(randomUUID(), "Over"));
  expect(over[0]).toMatchObject({ outcome: "refused" });
  expect((await list(auth)).searches).toHaveLength(100);
});
