// Server-side backlink tracking for offline two-way relation edits (#356).
import { randomBytes } from "node:crypto";
import { MOBILE_COMMAND_RETENTION_MS, mobileCommandResultsSchema, mobileCommandRevisionSchema, type MobileCommandTarget } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commandTime } from "../src/mobile/commands/revisions.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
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

it("keeps the original receipt immutable and expires the backlink proof with it", async () => {
  const { dbA, dbB, rel, twin, A, B, C } = await setup();
  const field = "p:" + rel;
  const first = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [C] } }, bases(await revise(A), field));
  const saved = mobileCommandResultsSchema.parse(ok(await send([first])));
  expect(saved.outcomes[0]?.outcome).toBe("applied");
  const inverse = command("row.setCells", { id: B, databaseId: dbB, values: { [twin]: [A] } }, bases(await revise(B), "p:" + twin));
  expect(ok(await send([inverse]))).toMatchObject({ outcomes: [{ outcome: "applied" }] });
  expect(ok(await send([first]))).toEqual(saved);

  const firstTime = commandTime(first.id);
  const proofIds = () => app.db.$client.prepare("SELECT command_id FROM mobile_command_receipts WHERE issued_at = ?").pluck().all(firstTime);
  expect(proofIds()).toEqual(expect.arrayContaining([first.id, expect.stringMatching(/^relation:/)]));
  advanceCommandRetention(app.db, firstTime + MOBILE_COMMAND_RETENTION_MS);
  expect(proofIds()).toEqual([]);
  const last = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [B] } }, { [field]: { commandId: first.id } }, [first.id]);
  expect(ok(await send([last]))).toMatchObject({ outcomes: [{ outcome: "blocked", reason: "dependency_missing" }] });
  expect((await revise(A)).fields[field]?.value).toEqual([C, B]);
});

it("checks legacy signed two-way cells on first delivery and replays unchanged receipts", async () => {
  const { dbA, rel, A, B, C } = await setup();
  const field = "p:" + rel;
  const number = ok<{ property: { id: string } }>(await owner.post(web(dbA, "/properties"), { name: "Count", type: "number" })).property.id;
  const original = await revise(A);
  const edit = (values: Record<string, unknown>) => ({
    ...command("row.setCells", { id: A, databaseId: dbA, values }, bases(original, ...Object.keys(values).map((id) => "p:" + id))),
    id: uuidAt(Date.now() + 30_000),
  });
  const frozen = edit({ [rel]: [B], [number]: 7 });
  const direct = edit({ [number]: 8 });
  const patch = async (values: Record<string, unknown>) => ok(await owner.patch(web(dbA, "/rows/" + A), { values }));
  await patch({ [rel]: [C], [number]: 2 });
  const result = ok(await send([frozen, direct]));
  expect(result).toMatchObject({ outcomes: [{ outcome: "conflicted", current: { fields: { [field]: { value: [C] } } } }, { outcome: "applied" }] });
  expect((await revise(A)).fields).toMatchObject({ [field]: { value: [C] }, ["p:" + number]: { value: 8 } });
  await patch({ [rel]: [B], [number]: 3 });
  expect(ok(await send([frozen, direct]))).toEqual(result);
  expect((await revise(A)).fields["p:" + number]?.value).toBe(3);
});

it("allows a legacy inverse-first extension only through the verified backlink", async () => {
  const { dbA, dbB, rel, twin, A, B, C } = await setup();
  const inverse = command("row.setCells", { id: B, databaseId: dbB, values: { [twin]: [A] } }, bases(await revise(B), "p:" + twin));
  const extension = command("row.setCells", { id: A, databaseId: dbA, values: { [rel]: [B, C] } }, bases(await revise(A), "p:" + rel));
  expect(ok(await send([inverse, extension]))).toMatchObject({ outcomes: [{ outcome: "applied" }, { outcome: "applied" }] });
  expect((await revise(A)).fields["p:" + rel]?.value).toEqual([B, C]);
});

// "Related" is one column that is its own other side: the row written and the row tidied up have the same field.
async function relatedRows() {
  const db = await database();
  const { properties } = ok<{ properties: { id: string; config: { role?: string } }[] }>(await owner.put(web(db, "/structure"), { related: true }));
  const field = properties.find((p) => p.config.role === "related")!.id;
  const [A, B, C] = [await row(db, "A"), await row(db, "B"), await row(db, "C")];
  const set = (id: string, targets: string[], base: Record<string, unknown>, dependsOn: string[] = []) =>
    command("row.setCells", { id, databaseId: db, values: { [field]: targets } }, base, dependsOn);
  const cells = async () => Promise.all([A, B, C].map(async (id) => ((await revise(id)).fields["p:" + field]?.value ?? []) as string[]));
  return { db, field, A, B, C, set, cells };
}

it("applies both halves of a related link made offline, and a further row on either", async () => {
  const { field, A, B, C, set, cells } = await relatedRows();
  const p = "p:" + field;
  const [a, b] = [await revise(A), await revise(B)];
  const first = set(A, [B], bases(a, p));
  const other = set(B, [A], bases(b, p));
  const further = set(B, [A, C], { [p]: { commandId: other.id } }, [other.id]);
  const more = set(A, [B, C], { [p]: { commandId: first.id } }, [first.id]);
  const { outcomes } = mobileCommandResultsSchema.parse(ok(await send([first, other, further, more])));
  expect(outcomes.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "applied", "applied"]);
  expect((await cells()).map((ids) => [...ids].sort())).toEqual([[B, C].sort(), [A, C].sort(), [A, B].sort()]);
});

it("two people link A to B and B to A at the same time: one link, also when one of them wrote without knowing", async () => {
  const { db, field, A, B, C, set, cells } = await relatedRows();
  const p = "p:" + field;
  const b = await revise(B);
  // The other person, on the web, between this device's last sync and its sending.
  ok(await owner.patch(web(db, `/rows/${A}`), { values: { [field]: [B] } }));
  const same = mobileCommandResultsSchema.parse(ok(await send([set(B, [A], bases(b, p))]))).outcomes[0]!;
  expect(["applied", "conflicted"]).toContain(same.outcome);
  expect(await cells()).toEqual([[B], [A], []]);
  // Another row, chosen without knowing of A: said to be a conflict, and A isn't lost.
  expect(ok(await send([set(B, [C], bases(b, p))]))).toMatchObject({ outcomes: [{ outcome: "conflicted", current: { fields: { [p]: { value: [A] } } } }] });
  expect(await cells()).toEqual([[B], [A], []]);
});
