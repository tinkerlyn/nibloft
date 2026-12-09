import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as Y from "yjs";
import { addWire, chunks, create, emptyWire, erase, fixture, SHEETS, STROKES, TARGET, type Operation, type Stroke } from "./common.js";
import { applyDelta, get, post, revisions, type Revisions } from "./revisions.js";
import { assertScenarios } from "./scenarios.js";
import { applyPull, edit, makeDoc, preparePull, pull, pushDiff, strokesOf, transmit, ysheets, type YSheets } from "./ysheet.js";

const SEED = 0x7f5a21c3;
const runs = Number(process.argv[2] ?? 20);
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 100, "pass run count 1–100");
const dir = mkdtempSync(join(os.tmpdir(), "nibloft-surface-sync-"));
const source = [...fixture(SEED)];
const sample = (seed: number, count: number, offset: number) => fixture(seed, 1, count, offset).next().value!;
const online = sample(0x5cca29ef, 60, 100_000).map((stroke, i) => create(stroke, 100_000 + i));
const incomingStrokes = sample(0x7b65354b, 200, 200_000);
const outgoing = sample(0x39c14e76, 200, 300_000).map((stroke, i) => create(stroke, 300_000 + i));
const erased = source[TARGET - 1]!.slice(0, 20);
const incoming = [...incomingStrokes.map((stroke, i) => create(stroke, 200_000 + i)), ...erased.map(({ id }, i) => erase(id, 210_000 + i))];
const fixtureOps = source.map((sheet, i) => sheet.map((stroke, j) => create(stroke, i * STROKES + j)));

const ms = (start: number) => performance.now() - start;

async function postOk(server: Revisions, sheet: number, ops: Operation[], actor: "alice" | "bob" = "alice") {
  const result = await post(server, sheet, ops, actor);
  assert.equal(result.status, 200, result.response.body);
  const { stamps } = result.response.json<{ stamps: { id: string }[] }>();
  assert.equal(stamps.length, ops.length);
  assert.ok(stamps.every(({ id }, index) => id === ops[index]!.id));
  return result;
}

function checkFixture(map: ReadonlyMap<string, Uint8Array> | Y.Map<Uint8Array>, expect: Stroke[]) {
  assert.equal(map.size, expect.length);
  for (const { id, ink } of expect) assert.deepEqual(Buffer.from(map.get(id)!), ink);
}

function checkCatchup(map: ReadonlyMap<string, Uint8Array> | Y.Map<Uint8Array>) {
  checkFixture(map, [...source[TARGET - 1]!.slice(20), ...incomingStrokes]);
}

async function batchesA(server: Revisions, sheet: number, operations: Operation[], actor: "alice" | "bob" = "alice") {
  const wire = emptyWire();
  for (const batch of chunks(operations)) addWire(wire, (await postOk(server, sheet, batch, actor)).wire);
  return wire;
}

function batchesY(server: YSheets, sheet: number, client: Y.Doc, operations: Operation[], actor: "alice" | "bob" = "alice") {
  return Promise.all([...chunks(operations)].map((batch, i) => transmit(server, sheet, edit(client, batch), i + 1, actor).durable));
}

async function runA(file: string) {
  let server = revisions(file, SHEETS);
  await server.app.ready();
  try {
    const start = performance.now();
    for (const [i, sheet] of fixtureOps.entries()) await batchesA(server, i + 1, sheet);
    const fillMs = ms(start);
    const fill = server.storage.stats();
    await server.close();
    server = revisions(file, SHEETS);
    await server.app.ready();
    const first = await get(server, TARGET);
    assert.equal(first.status, 200);
    const firstDecodeStart = performance.now();
    const opened = applyDelta(first.response);
    const clientMs = ms(firstDecodeStart);
    checkFixture(opened.cache, source[TARGET - 1]!);

    const strokes = [];
    for (const command of online) {
      const t = performance.now();
      const request = await postOk(server, 1, [command]);
      strokes.push({ durableMs: ms(t), wire: request.wire });
    }

    await batchesA(server, TARGET, incoming, "bob");
    const catchStart = performance.now();
    const delta = await get(server, TARGET, opened.cursor);
    assert.equal(delta.status, 200);
    const caught = applyDelta(delta.response, opened.cache);
    const catchMs = ms(catchStart);
    checkCatchup(caught.cache);
    const replayStart = performance.now();
    const replayWire = await batchesA(server, TARGET, outgoing);
    const replayMs = ms(replayStart);
    const after = await get(server, TARGET);
    checkFixture(applyDelta(after.response).cache, [
      ...source[TARGET - 1]!.slice(20),
      ...incomingStrokes,
      ...outgoing.map(({ changes }) => {
        const change = changes[0]!;
        assert.equal(change.kind, "create");
        return change.stroke;
      }),
    ]);
    return {
      fillMs,
      fill,
      open: { serverMs: first.serverMs, clientMs, unrelatedBytes: 0, wire: first.wire },
      online: strokes,
      catchUp: { ms: catchMs, wire: delta.wire },
      replay: { appliedMs: replayMs, durableMs: replayMs, wire: replayWire },
    };
  } finally {
    await server.close();
  }
}

async function onlineY(server: YSheets, client: Y.Doc, command: Operation, ticket: number) {
  const start = performance.now();
  const exchange = transmit(server, 1, edit(client, [command]), ticket);
  const appliedMs = ms(start);
  await exchange.durable;
  return { appliedMs, durableMs: ms(start), wire: exchange.wire };
}

async function runY(file: string, mode: "immediate" | "debounce", validationFile?: string) {
  let server = ysheets(file, SHEETS, { mode });
  const reader = makeDoc(70);
  const sender = makeDoc(71);
  const writer = makeDoc(72);
  try {
    const start = performance.now();
    const pending = fixtureOps.map(async (sheet, i) => {
      const client = makeDoc(i + 100);
      try {
        await batchesY(server, i + 1, client, sheet);
      } finally {
        client.destroy();
      }
    });
    await Promise.all(pending);
    const fillMs = ms(start);
    const stores = server.storeCount();
    const fill = server.storage.stats();
    server.close();
    if (validationFile) copyFileSync(file, validationFile);
    server = ysheets(file, SHEETS, { mode });

    const first = preparePull(server, TARGET, reader);
    const firstDecodeStart = performance.now();
    applyPull(reader, first.response);
    const clientMs = ms(firstDecodeStart);
    checkFixture(strokesOf(reader), source[TARGET - 1]!);

    pull(server, 1, sender);
    const writes = [];
    for (const [i, command] of (mode === "immediate" ? online : online.slice(0, 1)).entries()) writes.push(await onlineY(server, sender, command, i + 1));

    pull(server, TARGET, writer);
    await batchesY(server, TARGET, writer, incoming, "bob");
    const catchStart = performance.now();
    const catchWire = pull(server, TARGET, reader);
    const catchMs = ms(catchStart);
    checkCatchup(strokesOf(reader));

    edit(reader, outgoing); // Offline work already exists locally, as with the A outbox.
    const replayStart = performance.now();
    const replay = pushDiff(server, TARGET, reader);
    const appliedMs = ms(replayStart);
    await replay.durable;
    const durableMs = ms(replayStart);
    checkFixture(strokesOf(server.room(TARGET)), [
      ...source[TARGET - 1]!.slice(20),
      ...incomingStrokes,
      ...outgoing.map(({ changes }) => {
        const change = changes[0]!;
        assert.equal(change.kind, "create");
        return change.stroke;
      }),
    ]);

    return {
      fillMs,
      fill,
      stores,
      open: { serverMs: first.serverMs, clientMs, unrelatedBytes: 0, wire: first.wire },
      online: writes,
      catchUp: { ms: catchMs, wire: catchWire },
      replay: { appliedMs, durableMs, wire: replay.wire },
    };
  } finally {
    reader.destroy();
    sender.destroy();
    writer.destroy();
    server.close();
  }
}

async function staged(file: string) {
  const server = ysheets(file, SHEETS, { validator: "staged" });
  const client = makeDoc(75);
  const samples = [];
  try {
    pull(server, 1, client);
    for (const [i, command] of online.entries()) samples.push(await onlineY(server, client, command, i + 1));
  } finally {
    client.destroy();
    server.close();
  }
  return samples;
}

const churn = Array.from({ length: 5 }, (_, cycle) => {
  const offset = 400_000 + 1000 * cycle;
  const strokes = sample(0xe4adec58 + cycle, 1000, offset);
  return {
    add: strokes.map((stroke, i) => create(stroke, offset + i)),
    erase: strokes.slice(0, 500).map(({ id }, i) => erase(id, offset + 10_000 + i)),
    remaining: strokes.slice(500),
  };
});

function vacuum(db: Revisions["storage"]["db"]) {
  const start = performance.now();
  db.exec("VACUUM");
  db.pragma("wal_checkpoint(TRUNCATE)");
  return ms(start);
}

async function churnA(file: string) {
  const server = revisions(file, 1);
  try {
    for (const cycle of churn) {
      await batchesA(server, 1, cycle.add);
      await batchesA(server, 1, cycle.erase);
    }
    const before = server.storage.stats();
    const t = performance.now();
    server.compact();
    const compactMs = ms(t);
    const vacuumMs = vacuum(server.storage.db);
    const after = server.storage.stats();
    checkFixture(
      applyDelta((await get(server, 1)).response).cache,
      churn.flatMap((cycle) => cycle.remaining),
    );
    return { before, after, compactMs, vacuumMs };
  } finally {
    await server.close();
  }
}

async function churnY(file: string, gc: boolean) {
  const server = ysheets(file, 1, { gc });
  const client = makeDoc(80, gc);
  try {
    for (const cycle of churn) {
      await batchesY(server, 1, client, cycle.add);
      await batchesY(server, 1, client, cycle.erase);
    }
    const before = server.storage.stats();
    const t = performance.now();
    server.compact(1);
    const compactMs = ms(t);
    const vacuumMs = vacuum(server.storage.db);
    const after = server.storage.stats();
    const rebaseStart = performance.now();
    server.compact(1, true);
    const rebaseMs = ms(rebaseStart);
    const rebaseVacuumMs = vacuum(server.storage.db);
    const rebased = server.storage.stats();
    checkFixture(
      strokesOf(server.room(1)),
      churn.flatMap((cycle) => cycle.remaining),
    );
    return { before, after, rebased, compactMs, vacuumMs, rebaseMs, rebaseVacuumMs };
  } finally {
    client.destroy();
    server.close();
  }
}

async function debounceBurst(file: string) {
  const server = ysheets(file, 1, { mode: "debounce" });
  const client = makeDoc(90);
  try {
    const start = performance.now();
    const writes = [];
    for (const [i, command] of online.slice(0, 50).entries()) {
      if (i > 0) await delay(215);
      writes.push(onlineY(server, client, command, i + 1));
    }
    const samples = await Promise.all(writes);
    checkFixture(strokesOf(server.room(1)), sample(0x5cca29ef, 60, 100_000).slice(0, 50));
    return { intervalMs: 215, elapsedMs: ms(start), stores: server.storeCount(), samples };
  } finally {
    client.destroy();
    server.close();
  }
}

async function measureRound(index: number) {
  const file = (name: string) => join(dir, `${index}-${name}.sqlite`);
  type Test = "A" | "B/immediate" | "B/debounce";
  const methods: Test[] = ["A", "B/immediate", "B/debounce"];
  const metrics: Partial<Record<Test, Awaited<ReturnType<typeof runA>> | Awaited<ReturnType<typeof runY>>>> = {};
  // Rotate order to spread cache, process warmup and time-of-run effects.
  for (let i = 0; i < methods.length; i++) {
    const method = methods[(index + i) % methods.length]!;
    if (method === "A") metrics[method] = await runA(file("a"));
    else if (method === "B/immediate") metrics[method] = await runY(file("b-now"), "immediate", file("b-staged"));
    else metrics[method] = await runY(file("b-later"), "debounce");
  }
  const validation = await staged(file("b-staged"));
  const churn = {
    A: await churnA(file("churn-a")),
    "B/GC on": await churnY(file("churn-b-gc"), true),
    "B/GC off": await churnY(file("churn-b-nogc"), false),
  };
  return { metrics, validation, churn };
}

try {
  const versionFile = join(dir, "versions.sqlite");
  const probe = revisions(versionFile, 1);
  const sqlite = probe.storage.db.prepare("select sqlite_version()").pluck().get();
  const pragmas = Object.fromEntries(
    ["journal_mode", "foreign_keys", "busy_timeout", "synchronous", "page_size", "wal_autocheckpoint", "fullfsync"].map((key) => [
      key,
      probe.storage.db.pragma(key, { simple: true }),
    ]),
  );
  await probe.close();
  const reopened = revisions(versionFile, 1);
  pragmas.synchronousReopened = reopened.storage.db.pragma("synchronous", { simple: true });
  await reopened.close();
  const scenarios = await assertScenarios(dir);
  process.stderr.write(`Asserted ${scenarios.length} scenario outcomes\n`);
  const rounds = [];
  // A full warmup also exercises the cold-open and debounce path for the one-round smoke run.
  if (runs > 1) {
    await measureRound(0);
    process.stderr.write("Warmup excluded\n");
  }
  for (let i = 1; i <= runs; i++) {
    rounds.push(await measureRound(i));
    if (i === 1 || i % 5 === 0 || i === runs) process.stderr.write(`Completed ${i}/${runs} measured rounds\n`);
  }
  const burst = runs > 1 ? await debounceBurst(join(dir, "burst.sqlite")) : null;
  const payloads = source.flat().map(({ ink }) => ink);
  console.log(
    JSON.stringify({
      environment: {
        arch: process.arch,
        model: os.cpus()[0]?.model,
        logicalCpus: os.cpus().length,
        ram: os.totalmem(),
        os: os.version(),
        node: process.version,
        sqlite,
        pragmas,
      },
      fixture: {
        seed: SEED,
        sheets: SHEETS,
        strokesPerSheet: STROKES,
        bytes: payloads.reduce((sum, ink) => sum + ink.length, 0),
        points: payloads.reduce((sum, ink) => sum + ink.readUInt16LE(0), 0),
        long: payloads.filter((ink) => ink.readUInt16LE(0) >= 300).length,
      },
      rounds,
      burst,
      scenarios,
    }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
