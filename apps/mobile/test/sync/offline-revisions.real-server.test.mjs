import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { mobileApiPrefix } from "../../src/connection/client";
import { visibleCommand } from "../../src/policy/pending";
import { MOBILE_COMMAND_BATCH_MAX } from "../../src/reuse/contracts";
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
    const [{ waiting }] = await replica.read(`SELECT COUNT(*) AS waiting FROM sync_outbox WHERE state IN ('queued', 'sent') AND ${visibleCommand}`);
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
  [405, "method_not_allowed"],
])(
  "falls back to one request per row for the rest of the pass when the announced route answers %i %s",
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

/** Queue one edit on each row, then sync pass by pass, recording the selectors and answers of every batched read. */
async function passes(fixture, count, { refuseFirstCommandBatch = false, hook } = {}) {
  const { f, engine, replica, model, selection, rows, fields } = fixture;
  f.instance.setOffline(true);
  for (const [index, row] of rows.entries()) await model.setCells(selection, row, { [fields[0]]: index + 1 });
  f.instance.setOffline(false);
  const batches = [];
  let refused = false;
  f.intercept((path, body) => {
    if (path === batched) batches.push(JSON.parse(body).items.length);
    if (hook) {
      const replaced = hook(path, body);
      if (replaced) return replaced;
    }
    if (refuseFirstCommandBatch && path === commands && !refused && JSON.parse(body).commands.length > 1) {
      refused = true;
      return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "invalid_input", message: "Bad" }) };
    }
  });
  const from = f.requests.length;
  f.calls.length = 0;
  const states = [];
  for (let pass = 0; pass < count; pass++) {
    states.push(await engine.sync());
    const [{ waiting }] = await replica.read(`SELECT COUNT(*) AS waiting FROM sync_outbox WHERE state IN ('queued', 'sent') AND ${visibleCommand}`);
    if (!waiting) break;
  }
  const answered = f.requests
    .slice(from)
    .filter(({ path }) => path === batched)
    .map(({ status }) => status);
  const delivered = f.calls.flatMap(({ response }) => response.outcomes).filter(({ outcome }) => outcome === "applied").length;
  return { ...measure(f.requests, from), states, batches, answered, delivered };
}

it("sends at least as many commands one at a time as without batched revisions, and is not throttled", async () => {
  // A refused multi-command batch makes the engine send one command per request for the rest of the pass.
  const announced = await passes(await smallGrid(cleanup, 100, 1), 1, { refuseFirstCommandBatch: true });
  for (const stop of cleanup.splice(0).reverse()) await stop();
  const old = await smallGrid(cleanup, 100, 1);
  old.f.advertiseRevisionsBatch(false);
  await old.credentials.client.checkServerProfile(old.credentials.identity);
  const unannounced = await passes(old, 1, { refuseFirstCommandBatch: true });
  console.log("REVISIONS_METRICS " + JSON.stringify({ case: "one command at a time, 100 queued rows, one pass", announced, unannounced }));
  expect(unannounced.commandBatches).toBeGreaterThan(10);
  expect(announced.commandBatches).toBeGreaterThanOrEqual(unannounced.commandBatches);
  expect(announced.throttled).toBe(0);
  // Each one-command batch reads its own row directly: no selector is read for a command it cannot send.
  expect(announced.batches.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(MOBILE_COMMAND_BATCH_MAX);
}, 240_000);

it("reads no more selectors than the rows it sends when queued commands alternate between routes", async () => {
  const fixture = await smallGrid(cleanup, 40, 1);
  const { f, engine, replica, model, selection, rows, fields } = fixture;
  f.instance.setOffline(true);
  for (const [index, row] of rows.entries()) {
    await model.setCells(selection, row, { [fields[0]]: index + 1 });
    // A personal command goes to its own route, so it ends the command batch.
    await engine.enqueue({
      type: "savedSearch.create",
      payload: { id: randomUUID(), name: "Search " + index, query: "", filters: {} },
      dependsOn: [],
      base: {},
    });
  }
  f.instance.setOffline(false);
  const selectors = [];
  f.intercept((path, body) => {
    if (path === batched) selectors.push(JSON.parse(body).items.length);
  });
  const from = f.requests.length;
  f.calls.length = 0;
  await drain(engine, replica);
  expect(await engine.readNotSent()).toEqual([]);
  const sent = f.calls.flatMap(({ request }) => request.commands).filter(({ type }) => type === "row.setCells").length;
  const metrics = measure(f.requests, from);
  console.log(
    "REVISIONS_METRICS " +
      JSON.stringify({ case: "40 rows alternating with 40 personal commands", sent, selectors: selectors.reduce((sum, size) => sum + size, 0), ...metrics }),
  );
  expect(sent).toBe(40);
  // Reading personal changes after each personal write has its own budget; no revision read is throttled.
  expect(f.requests.slice(from).filter(({ path, status }) => status === 429 && path.includes("/revisions"))).toEqual([]);
  // Every batched read holds only the row of its own one-command batch.
  expect(Math.max(...selectors)).toBe(1);
  expect(selectors.reduce((sum, size) => sum + size, 0) + metrics.singleRevisions).toBeLessThanOrEqual(sent);
}, 240_000);

it("halves its batched reads when large rows make an answer too large, and keeps the smaller size for the pass", async () => {
  const fixture = await cells(cleanup);
  const { f, db, model, selection } = fixture;
  const texts = [];
  for (let i = 0; i < 3; i++) texts.push(ok(await f.browser.post(db + "/properties", { type: "text", name: "Long " + i })).property.id);
  const long = Object.fromEntries(texts.map((id) => [id, "x".repeat(20_000)]));
  const rows = [];
  for (let i = 0; i < 100; i++) rows.push(ok(await f.browser.post(db + "/rows", { title: "Large " + i, values: long })).row.id);
  const field = ok(await f.browser.post(db + "/properties", { type: "number", name: "Reading" })).property.id;
  await follow(model, selection);
  const started = performance.now();
  const result = await passes({ ...fixture, rows, fields: [field] }, 20);
  const seconds = Math.round(performance.now() - started) / 1000;
  console.log("REVISIONS_METRICS " + JSON.stringify({ case: "100 large rows", ...result, states: undefined, seconds }));
  expect(result.delivered).toBe(100);
  expect(result.throttled).toBe(0);
  expect(result.singleRevisions).toBe(0);
  // A pass refuses at most one too large batch, then asks for half as many rows until the end of the pass.
  expect(result.answered.filter((status) => status === 400).length).toBeLessThanOrEqual(result.states.length);
  expect(result.answered.filter((status) => status === 200).length).toBeGreaterThan(0);
}, 300_000);

it("reads the rows of one batch one by one after a server error, and keeps the batched route for the next batch", async () => {
  const fixture = await smallGrid(cleanup, 100, 1);
  const broken = fixture.rows[10];
  let failed = 0;
  const result = await passes(fixture, 20, {
    hook: (path, body) => {
      if (path !== batched || !JSON.parse(body).items.some(({ id }) => id === broken)) return;
      failed++;
      return { status: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "internal", message: "Failed" }) };
    },
  });
  console.log("REVISIONS_METRICS " + JSON.stringify({ case: "a server error on one batch", failed, ...result, states: undefined }));
  expect(result.delivered).toBe(100);
  expect(failed).toBeGreaterThan(0);
  // Only the rows of the failed batch were read one by one: the access check and the base of each, as on main.
  expect(result.singleRevisions).toBeGreaterThan(0);
  expect(result.singleRevisions).toBeLessThanOrEqual(failed * 2 * MOBILE_COMMAND_BATCH_MAX);
  // The next batch of the same pass asks for its rows together again.
  expect(result.batches.length).toBeGreaterThan(failed);
  expect(result.answered).toContain(200);
}, 240_000);

it.each([
  ["a reply of the wrong shape", (forged, incarnation) => ({ incarnation, rows: forged })],
  ["too few results", (forged, incarnation) => ({ incarnation, results: forged.slice(1) })],
  ["too many results", (forged, incarnation) => ({ incarnation, results: [...forged, forged[0]] })],
  ["results in another order", (forged, incarnation) => ({ incarnation, results: [...forged].reverse() })],
])(
  "uses nothing from %s and delivers every edit through single reads",
  async (_name, reply) => {
    const fixture = await smallGrid(cleanup);
    const session = await fixture.transport.session();
    // A real answer gives the shape and the restore generation. Its revisions are forged, so a command sent with a
    // base from the malformed reply would not apply.
    const real = await fixture.transport.revisionsBatch([fixture.rows[0]], session);
    const template = JSON.stringify(real.results[0].target).replace(
      /"(\d+\.\d+\.[0-9a-f]+)\.([0-9a-f]+)"/g,
      (_, head, tail) => `"${head}.${"0".repeat(tail.length)}"`,
    );
    let malformed = 0;
    fixture.f.intercept((path, body) => {
      if (path !== batched) return;
      malformed++;
      const forged = JSON.parse(body).items.map(({ id }) => ({ target: { ...JSON.parse(template), id } }));
      return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(reply(forged, real.incarnation)) };
    });
    const metrics = await deliverAll(fixture, 20);
    expect(malformed).toBeGreaterThan(0);
    // Each pass tries the route once, then reads its rows one by one.
    expect(malformed).toBeLessThanOrEqual(2);
    expect(metrics.singleRevisions).toBeGreaterThanOrEqual(20);
    expect(fixture.f.calls.flatMap(({ response }) => response.outcomes).filter(({ outcome }) => outcome !== "applied")).toEqual([]);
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
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read(`SELECT command->>'$.payload.id' AS target FROM sync_outbox WHERE NOT (${visibleCommand})`)).toEqual([{ target: lostRow }]);
  expect(ok(await browser.get(dbC + "/rows/" + lostRow)).row.values[lostField] ?? null).toBe(null);
  expect(metrics.throttled).toBe(0);
  expect(metrics.singleRevisions).toBe(0);
  expect(metrics.batchedRevisions).toBeLessThanOrEqual(2 * metrics.commandBatches);
}, 300_000);
