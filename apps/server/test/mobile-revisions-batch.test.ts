import { randomUUID } from "node:crypto";
import {
  MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE,
  MOBILE_COMMAND_REVISIONS_BATCH_MAX,
  MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES,
  mobileCommandResultsSchema,
  mobileCommandRevisionsBatchSchema,
  type MobileCommandRevisionBatchItem,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { pages } from "../src/db/schema.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogGuest, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Archive issue 245: the batched form of GET /commands/revisions. Every item must answer
// exactly as its single request would, and nothing else.

const mobile = "/api/mobile/v1";
type Auth = Record<string, string>;
const FIELDS = [undefined, "location", "lifecycle", "icon", "cover"] as const;

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let space: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

const singleRequest = (auth: Auth, { id, field }: MobileCommandRevisionBatchItem) =>
  anon.request("GET", `${mobile}/commands/revisions?id=${encodeURIComponent(id)}${field ? "&field=" + field : ""}`, undefined, auth);
const batchRequest = (auth: Auth, items: unknown) => anon.post(mobile + "/commands/revisions/batch", { items }, auth);

/** What the single request answers, in the shape of a batch result. */
async function single(auth: Auth, item: MobileCommandRevisionBatchItem) {
  const response = await singleRequest(auth, item);
  const { incarnation, ...body } = response.json();
  if (response.statusCode === 200) return { incarnation, result: { target: body } };
  return { incarnation: undefined, result: { status: response.statusCode, ...body } };
}

async function batch(auth: Auth, items: MobileCommandRevisionBatchItem[]) {
  return mobileCommandRevisionsBatchSchema.parse(ok(await batchRequest(auth, items)));
}

async function device(browser: Client) {
  return bearer((await signInDevice(anon, browser)).access_token);
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  space = await catalogSpace(admin, "Batched revisions");
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

/** Pages and rows in every state a selector can meet, granted to a member at different roles. */
async function grants() {
  const member = await catalogMember(app, admin, "Member");
  const userId = await member.id();
  const share = async (id: string, role: string) => ok(await admin.put(`/api/pages/${id}/shares`, { userId, role }));
  const full = await admin.createPage(space, "Full page");
  const editor = await admin.createPage(space, "Editor page");
  const viewer = await admin.createPage(space, "Viewer page");
  const hidden = await admin.createPage(space, "Hidden page");
  const trashed = await admin.createPage(space, "Trashed page");
  const database = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Readings" })).database.id as string;
  const { property } = ok(await admin.post(`/api/databases/${database}/properties`, { type: "text", name: "Note" }));
  const row = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Shared row", values: { [property.id]: "kept" } })).row.id as string;
  const hiddenRow = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Hidden row" })).row.id as string;
  await share(full, "full");
  await share(editor, "editor");
  await share(viewer, "viewer");
  await share(trashed, "full");
  await share(row, "editor");
  ok(await admin.delete("/api/pages/" + trashed));
  app.db.insert(pages).values({ id: "internal-block", workspaceId: space, parentId: full, kind: "block", title: "Block" }).run();
  const ids = { full, editor, viewer, hidden, trashed, row, hiddenRow, block: "internal-block", unknown: randomUUID() };
  return { member, auth: await device(member), ids };
}

it("answers every selector exactly as its single request, whatever the grant or state", async () => {
  const { auth, ids } = await grants();
  const items = Object.values(ids).flatMap((id) => FIELDS.map((field) => (field ? { id, field } : { id })));
  const expected = [];
  let incarnation: string | undefined;
  for (const item of items) {
    const answer = await single(auth, item);
    incarnation ??= answer.incarnation;
    expected.push(answer.result);
  }
  const answered = await batch(auth, items);
  expect(answered.incarnation).toBe(incarnation);
  expect(answered.results).toEqual(expected);
  // The matrix covers allowed reads and every refusal the single route gives.
  const statuses = new Set(expected.map((result) => ("status" in result ? result.status : 200)));
  expect([...statuses].sort()).toEqual([200, 404, 409]);
});

it("gives an unknown page and a page the account may not read the same answer", async () => {
  const { auth, ids } = await grants();
  const { results } = await batch(auth, [{ id: ids.hidden }, { id: ids.unknown }, { id: ids.hiddenRow }, { id: ids.block }]);
  expect(results[0]).toEqual({ status: 404, error: "not_found", message: expect.any(String) });
  for (const result of results.slice(1)) expect(result).toEqual(results[0]);
});

it("never lets a refused or missing selector change what the others answer", async () => {
  const { auth, ids } = await grants();
  const alone = await batch(auth, [{ id: ids.row }, { id: ids.editor, field: "icon" }]);
  const mixed = await batch(auth, [
    { id: ids.hidden },
    { id: ids.row },
    { id: ids.trashed },
    { id: ids.unknown, field: "lifecycle" },
    { id: ids.editor, field: "icon" },
    { id: ids.viewer, field: "location" },
  ]);
  expect(mixed.results[1]).toEqual(alone.results[0]);
  expect(mixed.results[4]).toEqual(alone.results[1]);
  expect(mixed.results.map((result) => ("status" in result ? result.status : 200))).toEqual([404, 200, 409, 404, 200, 404]);
});

it("applies a command sent with a batched base exactly as with a single-fetched one: applied, replayed, then a conflict on a stale base", async () => {
  const { auth, ids } = await grants();
  const [{ target: fromBatch }] = (await batch(auth, [{ id: ids.row }])).results as unknown as [
    { target: { id: string; fields: Record<string, { revision: string }> } },
  ];
  const fromSingle = (await single(auth, { id: ids.row })).result as { target: typeof fromBatch };
  // The signed base is the same string either way, so the command cannot tell them apart.
  expect(fromBatch).toEqual(fromSingle.target);
  const { incarnation } = await batch(auth, [{ id: ids.row }]);
  const rowPage = app.db.$client.prepare<[string], { parent_id: string }>("SELECT parent_id FROM pages WHERE id = ?").get(ids.row)!;
  const property = Object.keys(fromBatch.fields).find((field) => field.startsWith("p:") && field !== "p:title" && !field.endsWith("title"))!;
  const write = (value: string) => ({
    id: timeOrderedId(),
    type: "row.setCells",
    payload: { id: ids.row, databaseId: rowPage.parent_id, values: { [property.slice(2)]: value } },
    base: { [property]: fromBatch.fields[property]!.revision },
    dependsOn: [],
  });
  const first = write("from the iPad");
  const send = async (command: ReturnType<typeof write>) =>
    mobileCommandResultsSchema.parse(ok(await anon.post(mobile + "/commands", { incarnation, commands: [command] }, auth))).outcomes[0]!;
  // Made offline before a browser edit of the same cell, sent after it.
  const late = write("made before the browser edit");
  const applied = await send(first);
  expect(applied).toMatchObject({ outcome: "applied" });
  expect(await send(first)).toEqual(applied);
  await new Promise((resolve) => setTimeout(resolve, 5));
  ok(await admin.patch(`/api/databases/${rowPage.parent_id}/rows/${ids.row}`, { values: { [property.slice(2)]: "from the browser" } }));
  // The stale batched base loses to the newer browser edit, as a single-fetched base would.
  const stale = await send(late);
  expect(stale).toMatchObject({ outcome: "conflicted" });
  expect((await batch(auth, [{ id: ids.row }])).results[0]).toEqual((await single(auth, { id: ids.row })).result);
});

it("answers a guest exactly as single requests do", async () => {
  const shared = await admin.createPage(space, "Shared with a guest");
  const other = await admin.createPage(space, "Not shared");
  const guest = await catalogGuest(app, admin, shared);
  const auth = await device(guest);
  const items = [{ id: shared }, { id: shared, field: "icon" as const }, { id: other }, { id: shared, field: "location" as const }];
  const expected = [];
  for (const item of items) expected.push((await single(auth, item)).result);
  expect((await batch(auth, items)).results).toEqual(expected);
  expect(expected.map((result) => ("status" in result ? result.status : 200))).toEqual([404, 200, 404, 404]);
});

it("refuses more selectors than the limit, repeated selectors and malformed ones with 400, never a shorter answer", async () => {
  const { auth, ids } = await grants();
  const many = Array.from({ length: MOBILE_COMMAND_REVISIONS_BATCH_MAX + 1 }, () => ({ id: randomUUID() }));
  expect((await batchRequest(auth, many)).statusCode).toBe(400);
  expect((await batch(auth, many.slice(1))).results).toHaveLength(MOBILE_COMMAND_REVISIONS_BATCH_MAX);
  for (const items of [
    [],
    [{ id: ids.full }, { id: ids.full }],
    [
      { id: ids.full, field: "icon" },
      { id: ids.full, field: "icon" },
    ],
    [{ id: ids.full, kind: "propertyOrder" }],
    [{ id: ids.full, field: "title" }],
    [{ id: "" }],
  ]) {
    expect((await batchRequest(auth, items)).json(), JSON.stringify(items)).toMatchObject({ error: "invalid_input" });
  }
  // Two selectors on one page with different fields are not repeats.
  expect((await batch(auth, [{ id: ids.full }, { id: ids.full, field: "icon" }])).results).toHaveLength(2);
});

/** Counts the per-item target reads: each reads its page's field order once. */
function countItemReads() {
  const prepare = app.db.$client.prepare.bind(app.db.$client);
  let reads = 0;
  const spy = vi.spyOn(app.db.$client, "prepare").mockImplementation(((source: string) => {
    if (source.includes("mobile_command_field_order")) reads++;
    return prepare(source);
  }) as typeof app.db.$client.prepare);
  return { reads: () => reads, restore: () => spy.mockRestore() };
}

it("refuses an answer over the size bound with 400 as soon as it passes it, reading no further rows, and charges nothing for it", async () => {
  const member = await catalogMember(app, admin, "Writer");
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "editor" }));
  const auth = await device(member);
  const database = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Long notes" })).database.id as string;
  const values: Record<string, string> = {};
  for (let i = 0; i < 15; i++) {
    const { property } = ok(await admin.post(`/api/databases/${database}/properties`, { type: "text", name: "Note " + i }));
    values[property.id] = "x".repeat(2000);
  }
  const rows: string[] = [];
  for (let i = 0; i < MOBILE_COMMAND_REVISIONS_BATCH_MAX; i++) {
    rows.push(ok(await admin.post(`/api/databases/${database}/rows`, { title: "Row " + i, values })).row.id);
  }
  const start = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => start);
  // One row's result is about as large as its single answer, so this many fit under the bound.
  const rowBytes = Buffer.byteLength((await singleRequest(auth, { id: rows[0]! })).body);
  const fit = Math.floor(MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES / rowBytes);
  expect(fit).toBeLessThan(MOBILE_COMMAND_REVISIONS_BATCH_MAX - 10);
  const counter = countItemReads();
  const response = await batchRequest(
    auth,
    rows.map((id) => ({ id })),
  );
  counter.restore();
  expect(response.statusCode, response.body.slice(0, 200)).toBe(400);
  expect(response.json()).toMatchObject({ error: "batch_too_large" });
  // The row that passed the bound is the last one read.
  expect(counter.reads()).toBeGreaterThan(0);
  expect(counter.reads()).toBeLessThanOrEqual(fit + 1);
  const answered = await batch(
    auth,
    rows.slice(0, 10).map((id) => ({ id })),
  );
  expect(answered.results.every((result) => "target" in result)).toBe(true);
  expect(answered.results[0]).toEqual((await single(auth, { id: rows[0]! })).result);
  // The refused hundred were not charged: the rest of the minute's selectors are still there.
  const unknown = () => Array.from({ length: MOBILE_COMMAND_REVISIONS_BATCH_MAX }, () => ({ id: randomUUID() }));
  for (
    let spent = 10;
    spent + MOBILE_COMMAND_REVISIONS_BATCH_MAX <= MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE;
    spent += MOBILE_COMMAND_REVISIONS_BATCH_MAX
  ) {
    ok(await batchRequest(auth, unknown()));
  }
});

it("counts every answered selector against a per-session minute budget, refuses the excess with 429 and Retry-After, and charges nothing for a refusal", async () => {
  const { auth, member } = await grants();
  const start = Date.now();
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const full = () => Array.from({ length: MOBILE_COMMAND_REVISIONS_BATCH_MAX }, () => ({ id: randomUUID() }));
  for (let spent = 0; spent < MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE; spent += MOBILE_COMMAND_REVISIONS_BATCH_MAX) {
    ok(await batchRequest(auth, full()));
    now += 1000;
  }
  const refused = await batchRequest(auth, [{ id: randomUUID() }]);
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toMatchObject({ error: "too_many_requests" });
  // The first hundred leave the window 60 seconds after they were counted.
  expect(Number(refused.headers["retry-after"])).toBe(60 - (now - start) / 1000);
  // Another device of the same account has its own budget, so one long queue cannot stop it.
  const other = await device(member);
  ok(await batchRequest(other, full()));
  // Single requests keep their own session budget.
  expect((await singleRequest(auth, { id: randomUUID() })).statusCode).toBe(404);
  now = start + 60_000;
  ok(await batchRequest(auth, full()));
  expect((await batchRequest(auth, [{ id: randomUUID() }])).statusCode).toBe(429);
  now = start + 61_000;
  ok(await batchRequest(auth, [{ id: randomUUID() }]));
});

it("needs a device session, checks it again inside the transaction, and counts nothing for an ended one", async () => {
  const { auth, ids, member } = await grants();
  expect((await anon.post(mobile + "/commands/revisions/batch", { items: [{ id: ids.full }] })).statusCode).toBe(401);
  expect((await member.post(mobile + "/commands/revisions/batch", { items: [{ id: ids.full }] })).statusCode).toBe(401);
  // Ended after admission, before the transaction reads anything.
  const userId = await member.id();
  const transaction = app.db.transaction.bind(app.db);
  const revoke = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE user_id = ?").run(Date.now(), userId);
    return transaction(operation, config);
  });
  const revoked = await batchRequest(auth, [{ id: ids.full }]);
  revoke.mockRestore();
  expect(revoked.statusCode).toBe(401);
  expect(revoked.json()).toMatchObject({ error: "session_revoked" });
  // An ended session is refused before its selectors are counted: once restored, it has its whole budget.
  const full = () => Array.from({ length: MOBILE_COMMAND_REVISIONS_BATCH_MAX }, () => ({ id: randomUUID() }));
  for (let i = 0; i < 6; i++) expect((await batchRequest(auth, full())).statusCode).toBe(401);
  app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = NULL WHERE user_id = ?").run(userId);
  for (let spent = 0; spent < MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE; spent += MOBILE_COMMAND_REVISIONS_BATCH_MAX)
    ok(await batchRequest(auth, full()));
  expect((await batchRequest(auth, [{ id: randomUUID() }])).statusCode).toBe(429);
});
