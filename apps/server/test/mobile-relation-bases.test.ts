// Server-side backlink tracking for offline two-way relation edits (#356).
import { randomBytes, randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, mobileCommandRevisionSchema, type MobileCommandTarget } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance; let owner: Client; let anon: Client; let headers: Record<string, string>; let space: string; let incarnation: string;
let clock = Date.now();
function uuidAt(time: number) {
  const c = time.toString(16).padStart(12, "0"); const e = randomBytes(9).toString("hex");
  return `${c.slice(0, 8)}-${c.slice(8)}-7${e.slice(0, 3)}-8${e.slice(3, 6)}-${e.slice(6)}`;
}
const command = (type: string, payload: Record<string, unknown>, base: Record<string, unknown> = {}, dependsOn: string[] = []) =>
  ({ id: uuidAt(clock++), type, payload, base, dependsOn });
function ok<T>(r: LightMyRequestResponse) { expect(r.statusCode, r.body).toBe(200); return r.json<T>(); }
const send = (commands: unknown[]) => anon.post(PATH, { incarnation, commands }, headers);
const revise = async (id: string) => mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `${PATH}/revisions?${new URLSearchParams({ id })}`, undefined, headers)));
const web = (id: string, s = "") => `/api/databases/${id}${s}`;
const database = async () => ok<{ database: { id: string } }>(await owner.post("/api/databases", { workspaceId: space, title: "T" })).database.id;
const row = async (db: string, title: string) => ok<{ row: { id: string } }>(await owner.post(web(db, "/rows"), { title, values: {} })).row.id;
const bases = (s: MobileCommandTarget, ...f: string[]) => Object.fromEntries(f.map((x) => [x, s.fields[x]!.revision]));

beforeEach(async () => {
  app = await makeApp(); owner = await setupAdmin(app); anon = new Client(app); space = await owner.personalWorkspace();
  headers = bearer((await signInDevice(anon, owner)).access_token);
  incarnation = ok<{ watermark: { incarnation: string } }>(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark.incarnation;
});
afterEach(async () => { await app.close(); });

async function setup() {
  const dbA = await database(); const dbB = await database();
  const prop = ok<{ property: { id: string; config: { twinPropertyId: string } } }>(await owner.post(web(dbA, "/properties"), { name: "Rel", type: "relation", config: { databaseId: dbB }, twoWay: true })).property;
  const props = ok<{ properties: { id: string; type: string; config: { twinPropertyId?: string } }[] }>(await owner.get(web(dbB, "/properties"))).properties;
  const twin = props.find((p) => p.type === "relation")!;
  const A = await row(dbA, "A"); const B = await row(dbB, "B"); const C = await row(dbB, "C");
  return { dbA, dbB, rel: prop.id, twin: twin.id, A, B, C };
}

it("tracks a backlink write so a dependent edit on the same relation applies", async () => {
  const { dbA, dbB, rel, twin, A, B, C } = await setup();
  const a = await revise(A); const b = await revise(B);
  const A1 = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [C] } }, bases(a, "p:" + rel));
  const B1 = command("row.setCells", { id: B, databaseId: dbB, values: { [twin]: [A] } }, bases(b, "p:" + twin));
  const A2 = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [C, B] } }, { ["p:" + rel]: { commandId: A1.id } }, [A1.id]);
  const r = mobileCommandResultsSchema.parse(ok(await send([A1, B1, A2])));
  expect(r.outcomes.map((o) => o.outcome)).toEqual(["applied", "applied", "applied"]);
});

it("keeps applying the batch when a tracked row is trashed before its twin changes", async () => {
  const { dbA, dbB, rel, twin, A, B, C } = await setup();
  const a0 = await revise(A);
  ok(await send([command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [B] } }, bases(a0, "p:" + rel))]));
  const a = await revise(A); const b = await revise(B);
  const A1 = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [B, C] } }, bases(a, "p:" + rel));
  const T = command("page.trash", { id: A }, bases(a, "lifecycle"));
  const B1 = command("row.setCells", { id: B, databaseId: dbB, values: { [twin]: [] } }, bases(b, "p:" + twin));
  const res = await send([A1, T, B1]);
  expect(res.statusCode, res.body).toBe(200);
  const r = mobileCommandResultsSchema.parse(res.json());
  expect(r.outcomes.map((o) => o.outcome)).toEqual(["applied", "applied", "applied"]);
});
