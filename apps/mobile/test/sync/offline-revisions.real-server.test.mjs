import { afterEach, expect, it } from "vitest";
import { mobileApiPrefix } from "../../src/connection/client";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

// Archive issue 245: replaying many offline database edits asked for signed field
// revisions one row at a time. These cases rebuild that measurement against a real server.

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const single = mobileApiPrefix + "/commands/revisions";
const batched = mobileApiPrefix + "/commands/revisions/batch";
const commands = mobileApiPrefix + "/commands";
const EDITS = 200;

/** Sync until the outbox is empty, waiting out any retry time the engine sets, as the app does. */
async function drain(engine, replica, limitMs = 240_000) {
  const started = performance.now();
  for (;;) {
    const state = await engine.sync();
    const [{ waiting }] = await replica.read("SELECT COUNT(*) AS waiting FROM sync_outbox WHERE state IN ('queued', 'sent')");
    if (!waiting) return performance.now() - started;
    if (performance.now() - started > limitMs) throw new Error("The outbox did not drain: " + JSON.stringify(state));
    const wait = state.phase === "retry" ? Math.max(0, state.retryAt - Date.now()) : 0;
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 65_000)));
  }
}

function measure(requests, from) {
  const sent = requests.slice(from);
  return {
    singleRevisions: sent.filter(({ path }) => path === single).length,
    batchedRevisions: sent.filter(({ path }) => path === batched).length,
    commandBatches: sent.filter(({ path }) => path === commands).length,
    throttled: sent.filter(({ status }) => status === 429).length,
    total: sent.length,
  };
}

async function grid(browser, db, count, titlePrefix) {
  const rows = [];
  for (let i = 0; i < count; i++) rows.push(ok(await browser.post(db + "/rows", { title: titlePrefix + " " + i })).row.id);
  return rows;
}

async function numbers(browser, db, count) {
  const ids = [];
  for (let i = 0; i < count; i++) ids.push(ok(await browser.post(db + "/properties", { type: "number", name: "Reading " + i })).property.id);
  return ids;
}

it.each([
  [20, 10],
  [100, 2],
  [200, 1],
])(
  "sends 200 offline cell edits across %i rows and %i fields with few revision requests and no throttling",
  async (ROWS, FIELDS) => {
    const { f, engine, model, replica, db, selection } = await cells(cleanup);
    const rows = await grid(f.browser, db, ROWS, "Station");
    const fields = await numbers(f.browser, db, FIELDS);
    await follow(model, selection);

    f.instance.setOffline(true);
    for (let i = 0; i < EDITS; i++) {
      const row = rows[i % ROWS];
      const field = fields[Math.floor(i / ROWS) % FIELDS];
      await model.setCells(selection, row, { [field]: i + 1 });
    }
    const [{ queued }] = await replica.read("SELECT COUNT(*) AS queued FROM sync_outbox WHERE state = 'queued'");
    expect(queued).toBe(EDITS);
    const from = f.requests.length;
    f.calls.length = 0;
    f.instance.setOffline(false);
    const elapsed = await drain(engine, replica);

    const metrics = { case: `200 cell edits, ${ROWS} rows x ${FIELDS} fields`, ...measure(f.requests, from), seconds: Math.round(elapsed) / 1000 };
    console.log("REVISIONS_METRICS " + JSON.stringify(metrics));
    expect(await engine.readNotSent()).toEqual([]);
    for (let i = EDITS - ROWS * 1; i < EDITS; i++) {
      // The last pass over the grid wrote the final value of each cell it touched.
      const row = rows[i % ROWS];
      const field = fields[Math.floor(i / ROWS) % FIELDS];
      expect(ok(await f.browser.get(db + "/rows/" + row)).row.values[field]).toBe(i + 1);
    }
    expect(f.calls.flatMap(({ response }) => response.outcomes).filter(({ outcome }) => outcome === "applied")).toHaveLength(EDITS);
    expect(metrics.throttled).toBe(0);
    // One planning pass reads the bases of a whole command batch in one request.
    expect(metrics.singleRevisions).toBe(0);
    expect(metrics.batchedRevisions).toBeLessThanOrEqual(2 * metrics.commandBatches);
  },
  300_000,
);

/** Queue `count` edits on `rows` x `fields` of one database while the device is offline. */
async function queueGrid(model, selection, rows, fields, count, offset = 0) {
  for (let i = 0; i < count; i++)
    await model.setCells(selection, rows[i % rows.length], { [fields[Math.floor(i / rows.length) % fields.length]]: offset + i + 1 });
}

async function smallGrid(cleanup, rowCount = 10, fieldCount = 2) {
  const fixture = await cells(cleanup);
  const rows = await grid(fixture.f.browser, fixture.db, rowCount, "Station");
  const fields = await numbers(fixture.f.browser, fixture.db, fieldCount);
  await follow(fixture.model, fixture.selection);
  return { ...fixture, rows, fields };
}

async function deliverAll({ f, engine, replica, model, selection, rows, fields }, count) {
  f.instance.setOffline(true);
  await queueGrid(model, selection, rows, fields, count);
  const from = f.requests.length;
  f.calls.length = 0;
  f.instance.setOffline(false);
  await drain(engine, replica);
  expect(await engine.readNotSent()).toEqual([]);
  expect(f.calls.flatMap(({ response }) => response.outcomes).filter(({ outcome }) => outcome === "applied")).toHaveLength(count);
  return measure(f.requests, from);
}

it("asks one row at a time when the server does not announce batched revisions", async () => {
  const fixture = await smallGrid(cleanup);
  fixture.f.advertiseRevisionsBatch(false);
  await fixture.credentials.client.checkServerProfile(fixture.credentials.identity);
  const metrics = await deliverAll(fixture, 20);
  expect(metrics.batchedRevisions).toBe(0);
  expect(metrics.singleRevisions).toBeGreaterThanOrEqual(20);
}, 60_000);

it("keeps an app without batched revisions working against this server", async () => {
  const fixture = await smallGrid(cleanup);
  // The transport of an app from before this change has neither method.
  delete fixture.transport.revisionsBatch;
  delete fixture.transport.supportsRevisionsBatch;
  const metrics = await deliverAll(fixture, 20);
  expect(metrics.batchedRevisions).toBe(0);
  expect(metrics.singleRevisions).toBeGreaterThanOrEqual(20);
}, 60_000);

it.each([
  [403, "mobile_route_not_allowed"],
  [404, "not_found"],
  [400, "batch_too_large"],
])(
  "falls back to one request per row when the announced route answers %i %s",
  async (status, error) => {
    const fixture = await smallGrid(cleanup);
    let refused = 0;
    fixture.f.intercept((path) => {
      if (path !== batched) return;
      refused++;
      return { status, headers: { "content-type": "application/json" }, body: JSON.stringify({ error, message: "Refused" }) };
    });
    const metrics = await deliverAll(fixture, 20);
    // Each pass tries the route once, then reads its rows one by one.
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThanOrEqual(2);
    expect(metrics.singleRevisions).toBeGreaterThanOrEqual(20);
  },
  60_000,
);

it("waits out a throttled batch instead of switching to single requests", async () => {
  const fixture = await smallGrid(cleanup);
  const { f, engine, replica, model, selection, rows, fields } = fixture;
  f.instance.setOffline(true);
  await queueGrid(model, selection, rows, fields, 20);
  f.instance.setOffline(false);
  const from = f.requests.length;
  f.intercept((path) => {
    if (path !== batched) return;
    return {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
      body: JSON.stringify({ error: "too_many_requests", message: "Wait" }),
    };
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(measure(f.requests, from).singleRevisions).toBe(0);
  const [{ waiting }] = await replica.read("SELECT COUNT(*) AS waiting FROM sync_outbox WHERE state = 'queued'");
  expect(waiting).toBe(20);
  f.intercept(undefined);
  await drain(engine, replica);
  expect(await engine.readNotSent()).toEqual([]);
  expect(measure(f.requests, from).singleRevisions).toBe(0);
}, 120_000);

it("sends edits across two databases with page titles and icons, and holds only the row the account lost while offline", async () => {
  const { f, engine, model, replica, db, selection, workspaceId, credentials } = await cells(cleanup, { member: true });
  const { browser } = f;
  const userId = credentials.identity.userId;
  const rowsA = await grid(browser, db, 20, "North");
  const fieldsA = await numbers(browser, db, 4);
  const second = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Second log" })).database;
  const dbB = "/api/databases/" + second.id;
  const rowsB = await grid(browser, dbB, 20, "South");
  const fieldsB = await numbers(browser, dbB, 4);
  // A database outside the shared space, shared on its own and taken back while the device is offline.
  const personal = await browser.personalWorkspace();
  const lost = ok(await browser.post("/api/databases", { workspaceId: personal, parentId: null, title: "Borrowed" })).database;
  const dbC = "/api/databases/" + lost.id;
  const [lostRow] = await grid(browser, dbC, 1, "Borrowed row");
  const [lostField] = await numbers(browser, dbC, 1);
  ok(await browser.put("/api/pages/" + lost.id + "/shares", { userId, role: "editor" }));
  const titled = [];
  for (let i = 0; i < 10; i++) titled.push(await browser.createPage(workspaceId, "Page " + i));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, selection, { databaseId: second.id }, { databaseId: lost.id });
  // The app keeps title and icon bases from the catalog. Read them while online.
  const titles = await Promise.all(titled.slice(0, 5).map((id) => engine.revisions(id)));
  const icons = await Promise.all(titled.slice(5).map((id) => engine.revisions(id, "icon")));

  f.instance.setOffline(true);
  await queueGrid(model, selection, rowsA, fieldsA, 80);
  await model.setCells({ databaseId: lost.id }, lostRow, { [lostField]: 99 });
  await queueGrid(model, { databaseId: second.id }, rowsB, fieldsB, 80, 1000);
  for (const seen of titles) {
    await engine.enqueue(
      {
        type: "page.rename",
        payload: { id: seen.target.id, title: "Renamed " + seen.target.id.slice(0, 4) },
        base: { title: seen.target.fields.title.revision },
        dependsOn: [],
      },
      {},
      seen,
    );
  }
  for (const seen of icons) {
    await engine.enqueue(
      { type: "page.setIcon", payload: { id: seen.target.id, icon: "🌊" }, base: { icon: seen.target.fields.icon.revision }, dependsOn: [] },
      { fields: { icon: "🌊" } },
      seen,
    );
  }
  ok(await browser.delete("/api/pages/" + lost.id + "/shares/" + userId));
  const from = f.requests.length;
  f.calls.length = 0;
  f.instance.setOffline(false);
  const elapsed = await drain(engine, replica);
  const metrics = { case: "mixed: 2 databases, 5 titles, 5 icons, 1 lost row", ...measure(f.requests, from), seconds: Math.round(elapsed) / 1000 };
  console.log("REVISIONS_METRICS " + JSON.stringify(metrics));

  expect(f.calls.flatMap(({ response }) => response.outcomes).filter(({ outcome }) => outcome === "applied")).toHaveLength(170);
  for (const id of titled.slice(0, 5)) expect(ok(await browser.get("/api/pages/" + id)).page.title).toBe("Renamed " + id.slice(0, 4));
  for (const id of titled.slice(5)) expect(ok(await browser.get("/api/pages/" + id)).page.icon).toBe("🌊");
  expect(ok(await browser.get(dbB + "/rows/" + rowsB[19])).row.values[fieldsB[3]]).toBe(1080);
  expect(ok(await browser.get(db + "/rows/" + rowsA[19])).row.values[fieldsA[3]]).toBe(80);
  // The lost row is listed under Changes not sent, as with single requests.
  const held = await engine.readNotSent();
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({ reason: "access_changed", command: { type: "row.setCells", payload: { id: lostRow } } });
  expect(ok(await browser.get(dbC + "/rows/" + lostRow)).row.values[lostField] ?? null).toBe(null);
  expect(metrics.throttled).toBe(0);
  expect(metrics.singleRevisions).toBe(0);
  expect(metrics.batchedRevisions).toBeLessThanOrEqual(2 * metrics.commandBatches);
}, 300_000);
