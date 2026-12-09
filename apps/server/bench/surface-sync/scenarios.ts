import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { chunks, create, erase, fixture, itemId, opId, type Operation, type Stroke } from "./common.js";
import { applyDelta, get, initialCursor, post, revisions, type Revisions } from "./revisions.js";
import { edit, makeDoc, pull, pushDiff, strokesOf, transmit, ysheets, type YSheets } from "./ysheet.js";

export type Outcome = {
  case: string;
  design: string;
  lost: number;
  duplicated: number;
  revived: number;
  detail: string;
};

const x = itemId(10);
const child1 = itemId(11);
const child2 = itemId(12);
const z = itemId(13);
const ink = fixture(0xe4a5b421, 1, 3).next().value![0]!.ink;
const stroke = (id: string, value = ink): Stroke => ({ id, ink: value });
const sort = (ids: Iterable<string>) => [...ids].sort();

function piece(first: number, last: number) {
  const stride = ink[2]!;
  const header = Buffer.from(ink.subarray(0, 12));
  header.writeUInt16LE(last - first, 0);
  let x = header.readUInt16LE(4);
  let y = header.readUInt16LE(6);
  for (let i = 0; i < first; i++) {
    x += ink.readInt8(12 + i * stride);
    y += ink.readInt8(13 + i * stride);
  }
  header.writeUInt16LE(x, 4);
  header.writeUInt16LE(y, 6);
  return Buffer.concat([header, ink.subarray(12 + first * stride, 12 + last * stride)]);
}

async function live(server: Revisions) {
  const snapshot = await get(server, 1);
  assert.equal(snapshot.status, 200);
  return applyDelta(snapshot.response);
}

function checkY(server: YSheets, ids: string[]) {
  assert.deepEqual(sort(strokesOf(server.room(1)).keys()), sort(ids));
}

async function checkA(server: Revisions, ids: string[]) {
  assert.deepEqual(sort((await live(server)).cache.keys()), sort(ids));
}

async function expectPost(server: Revisions, commands: Operation[], status = 200, actor: "alice" | "bob" = "alice") {
  const result = await post(server, 1, commands, actor);
  assert.equal(result.status, status, result.response.body);
  return result;
}

export async function assertScenarios(dir: string): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  let file = 0;
  const fresh = () => join(dir, `case-${file++}.sqlite`);
  const result = (caseName: string, design: string, detail: string, { lost = 0, revived = 0 } = {}) => {
    outcomes.push({ case: caseName, design, lost, duplicated: 0, revived, detail });
  };

  const seed = create(stroke(x), 1);
  const wipe = erase(x, 2);
  const changed = Buffer.from(ink);
  changed[4] ^= 0x40; // Move its starting position.
  const move: Operation = { id: opId(3), changes: [{ kind: "move", stroke: stroke(x, changed), rev: 1 }] };
  const points = ink.readUInt16LE(0);
  const mid = Math.floor(points / 2);
  const split: Operation = {
    id: opId(4),
    changes: [
      ...wipe.changes,
      { kind: "create", stroke: stroke(child1, piece(0, mid - 1)) },
      { kind: "create", stroke: stroke(child2, piece(mid + 1, points)) },
    ],
  };

  for (const reverse of [false, true]) {
    const order = reverse ? "2→1" : "1→2";
    const a = revisions(fresh(), 1);
    const b = ysheets(fresh(), 1);
    const clients = [makeDoc(10), makeDoc(11)];
    const allIds: string[] = [];
    const commands = clients.map((client, i) => {
      const fixtureStrokes = fixture(0x71434f53 + i, 1, 100, 1000 * (i + 1)).next().value!;
      allIds.push(...fixtureStrokes.map(({ id }) => id));
      const ops = fixtureStrokes.map((entry, n) => create(entry, (i + 1) * 1000 + n));
      edit(client, ops);
      return ops;
    });
    try {
      for (const i of reverse ? [1, 0] : [0, 1]) {
        const actor = i ? "bob" : "alice";
        for (const batch of chunks(commands[i]!)) await expectPost(a, batch, 200, actor);
        await pushDiff(b, 1, clients[i]!, actor).durable;
      }
      await checkA(a, allIds);
      checkY(b, allIds);
      for (const client of clients) {
        pull(b, 1, client);
        assert.deepEqual(sort(strokesOf(client).keys()), sort(allIds));
      }
      result(`a. Unique additions ${order}`, "A", "All 200 retained");
      result(`a. Unique additions ${order}`, "B", "All 200 retained");
    } finally {
      for (const client of clients) client.destroy();
      await a.close();
      b.close();
    }

    for (const [label, pair] of [
      ["b. Erase vs move", [wipe, move]],
      ["c. Split vs erase", [split, wipe]],
    ] as const) {
      const a = revisions(fresh(), 1);
      const b = ysheets(fresh(), 1);
      const initializer = makeDoc(20);
      const clients = [makeDoc(21), makeDoc(22)];
      try {
        await expectPost(a, [seed]);
        await transmit(b, 1, edit(initializer, [seed])).durable;
        for (const [i, client] of clients.entries()) {
          pull(b, 1, client);
          edit(client, [pair[i]!]);
        }
        // In the erase-then-split order the other client has already deleted the source.
        // Put both creates first to ensure the HTTP transaction really rolls them back.
        const first = reverse ? pair[1] : pair[0];
        let second = reverse ? pair[0] : pair[1];
        if (second === split) second = { ...split, changes: [...split.changes.slice(1), split.changes[0]!] };
        await expectPost(a, [first], 200, reverse ? "bob" : "alice");
        const rejected = await expectPost(a, [second], 409, reverse ? "alice" : "bob");
        assert.deepEqual(rejected.response.json(), { error: "item_conflict" });
        const firstClient = reverse ? 1 : 0;
        await pushDiff(b, 1, clients[firstClient]!, reverse ? "bob" : "alice").durable;
        checkY(b, first === split ? [child1, child2] : first === wipe ? [] : [x]);
        await pushDiff(b, 1, clients[1 - firstClient]!, reverse ? "alice" : "bob").durable;

        if (first === move) {
          await checkA(a, [x]);
          assert.deepEqual((await live(a)).cache.get(x), changed);
          result(`${label} ${order}`, "A", "Move committed, stale erase rejected");
        } else if (first === split) {
          await checkA(a, [child1, child2]);
          result(`${label} ${order}`, "A", "Both children committed, whole erase rejected");
        } else {
          await checkA(a, []);
          result(`${label} ${order}`, "A", "Erase committed, stale operation rejected");
        }
        if (pair[0] === wipe) {
          checkY(b, [x]);
          assert.deepEqual(Buffer.from(strokesOf(b.room(1)).get(x)!), changed);
          result(`${label} ${order}`, "B", "Move survives; the erase only saw the prior value", { lost: 1, revived: reverse ? 0 : 1 });
        } else {
          checkY(b, [child1, child2]);
          result(`${label} ${order}`, "B", "X absent, both children converge; whole-erase intent cannot cover unseen children", { lost: 1 });
        }
        for (const client of clients) {
          pull(b, 1, client);
          assert.deepEqual(sort(strokesOf(client).keys()), sort(strokesOf(b.room(1)).keys()));
        }
      } finally {
        for (const client of [initializer, ...clients]) client.destroy();
        await a.close();
        b.close();
      }
    }
  }

  const aFile = fresh();
  const a = revisions(aFile, 1);
  const receipt = (await expectPost(a, [seed])).response.json();
  await a.close(); // Drop the reply at the client boundary and reopen from SQLite.
  const restartedA = revisions(aFile, 1);
  try {
    assert.deepEqual((await expectPost(restartedA, [seed])).response.json(), receipt);
    assert.deepEqual((await live(restartedA)).cursor, { ...initialCursor, seq: 1 });
    await checkA(restartedA, [x]);
    assert.deepEqual((await expectPost(restartedA, [create(stroke(z), 1)], 409)).response.json(), { error: "receipt_mismatch" });
    result("d. Ack dropped after commit", "A", "Identical receipt after reopen; changed bytes under same UUID rejected");
  } finally {
    await restartedA.close();
  }

  const bFile = fresh();
  const b = ysheets(bFile, 1);
  const writer = makeDoc(30);
  const update = edit(writer, [seed]);
  writer.destroy();
  await transmit(b, 1, update).durable;
  b.close();
  const restartedB = ysheets(bFile, 1);
  try {
    const beforeRetry = Y.encodeStateAsUpdateV2(restartedB.room(1));
    await transmit(restartedB, 1, update).durable;
    assert.deepEqual(Y.encodeStateAsUpdateV2(restartedB.room(1)), beforeRetry);
    checkY(restartedB, [x]);
    result("d. Ack dropped after commit", "B", "Same binary update reapplied with one live stroke");
  } finally {
    restartedB.close();
  }

  for (const design of ["A", "B/immediate", "B/debounce"] as const) {
    for (const phase of ["before", "after"] as const) {
      const dbPath = fresh();
      const worker = fileURLToPath(new URL("./fault-child.ts", import.meta.url));
      const child = spawnSync(process.execPath, ["--import", "tsx", worker, design, phase, dbPath], { encoding: "utf8", timeout: 10_000 });
      assert.equal(child.signal, "SIGKILL", `${child.error ?? ""} ${child.stdout} ${child.stderr}`);
      const expected = phase === "after" ? ["durable"] : design === "B/debounce" ? ["applied"] : [];
      assert.deepEqual(child.stdout.trim().split("\n").filter(Boolean), expected);
      const ids = phase === "after" ? [itemId(17)] : [];
      if (design === "A") {
        const server = revisions(dbPath, 1);
        try {
          await checkA(server, ids);
          assert.equal((await live(server)).cursor.seq, ids.length);
          assert.equal(server.storage.db.prepare("SELECT count(*) FROM receipts").pluck().get(), ids.length);
        } finally {
          await server.close();
        }
      } else {
        const server = ysheets(dbPath, 1);
        try {
          checkY(server, ids);
        } finally {
          server.close();
        }
      }
      if (phase === "after") {
        result("e. SIGKILL after durable response", design, "Stroke recovered from SQLite");
      } else {
        const appliedLoss = design === "B/debounce";
        result(
          "e. SIGKILL before commit",
          design,
          appliedLoss ? "Applied status observed; stroke lost inside debounce; durable acknowledgement pending" : "Transaction rolled back; no acknowledgement",
          { lost: Number(appliedLoss) },
        );
      }
    }
  }

  const aExpiry = revisions(fresh(), 1);
  const bExpiryFile = fresh();
  let bExpiry = ysheets(bExpiryFile, 1);
  const original = makeDoc(40);
  const speculative = makeDoc(42);
  try {
    await expectPost(aExpiry, [seed]);
    await expectPost(aExpiry, [wipe]);
    aExpiry.compact();
    assert.deepEqual((await expectPost(aExpiry, [seed], 409)).response.json(), { error: "reset_required" });
    assert.equal((await get(aExpiry, 1, initialCursor)).status, 409);
    await checkA(aExpiry, []);
    result("f. Old create after expiry/GC", "A", "Prior generation rejected after purge, fresh snapshot empty");

    const originalUpdate = edit(original, [seed]);
    const distinctUpdate = edit(speculative, [seed]);
    await transmit(bExpiry, 1, originalUpdate).durable;
    await transmit(bExpiry, 1, edit(original, [wipe])).durable;
    bExpiry.close();
    bExpiry = ysheets(bExpiryFile, 1);
    await transmit(bExpiry, 1, originalUpdate).durable;
    checkY(bExpiry, []);
    result("f. Old create after expiry/GC", "B", "Original struct retry stays deleted after GC and reload");
    await transmit(bExpiry, 1, distinctUpdate).durable;
    checkY(bExpiry, [x]);
    result("f. Recreated key, distinct struct after GC", "B", "Offline update assigning the same logical ID with a new Yjs struct is accepted", { revived: 1 });
  } finally {
    await aExpiry.close();
    bExpiry.close();
    original.destroy();
    speculative.destroy();
  }

  const aBackup = fresh();
  const bBackup = fresh();
  const aSource = revisions(fresh(), 1);
  const bSource = ysheets(fresh(), 1);
  const ahead = makeDoc(50);
  let cursor = initialCursor;
  try {
    await expectPost(aSource, [seed]);
    await transmit(bSource, 1, edit(ahead, [seed])).durable;
    await aSource.storage.db.backup(aBackup);
    await bSource.storage.db.backup(bBackup);
    const later = [wipe, create(stroke(z), 5)];
    await expectPost(aSource, later);
    cursor = (await live(aSource)).cursor;
    await transmit(bSource, 1, edit(ahead, later)).durable;
    checkY(bSource, [z]);
  } finally {
    await aSource.close();
    bSource.close();
  }

  const oldA = revisions(aBackup, 1);
  assert.equal((await get(oldA, 1, cursor)).status, 409); // Ahead check detects this numeric gap even before rotation.
  await oldA.close();
  const restoredA = revisions(aBackup, 1, "after-restore");
  const restoredB = ysheets(bBackup, 1, { epoch: "after-restore" });
  try {
    assert.equal((await get(restoredA, 1, cursor)).status, 409);
    assert.equal((await get(restoredA, 1, { ...cursor, seq: 1 })).status, 409);
    await expectPost(restoredA, [create(stroke(z), 5)], 409);
    await checkA(restoredA, [x]);
    result("g. Restore older backup", "A", "Rotated external epoch blocks cached cursors and replays; newest stroke absent from backup", { lost: 1 });

    assert.throws(() => pull(restoredB, 1, ahead), /reset_required/);
    assert.throws(() => pushDiff(restoredB, 1, ahead), /reset_required/);
    checkY(restoredB, [x]);
    result("g. Restore older backup", "B/epoch", "External epoch also works for Yjs; newest stroke absent from backup", { lost: 1 });

    await pushDiff(restoredB, 1, ahead, "alice", "after-restore").durable;
    pull(restoredB, 1, ahead, "after-restore");
    checkY(restoredB, [z]);
    assert.deepEqual(sort(strokesOf(ahead).keys()), [z]);
    result("g. Restore older backup", "B/plain", "Unfenced sync brings back post-backup Z and reapplies deletion of X", { lost: 1, revived: 1 });
  } finally {
    ahead.destroy();
    await restoredA.close();
    restoredB.close();
  }

  const deniedA = revisions(fresh(), 1);
  const deniedB = ysheets(fresh(), 1, { validator: "staged" });
  const deniedClient = makeDoc(60);
  try {
    const good = edit(deniedClient, [seed]);
    await post(deniedA, 1, [seed], "viewer").then(({ status }) => assert.equal(status, 403));
    assert.throws(() => transmit(deniedB, 1, good, 1, "viewer"), /read_only/);
    deniedA.gate.locked = deniedB.gate.locked = true;
    await expectPost(deniedA, [seed], 403);
    assert.throws(() => transmit(deniedB, 1, good), /read_only/);
    deniedA.gate.locked = deniedB.gate.locked = false;
    const malformed = create(stroke(z, Buffer.from([1, 2, 3])), 6);
    await expectPost(deniedA, [seed, malformed], 400); // No partial success even across the envelope.
    assert.equal((await live(deniedA)).cursor.seq, 0);
    assert.equal(deniedA.storage.db.prepare("SELECT count(*) FROM receipts").pluck().get(), 0);
    assert.throws(() => transmit(deniedB, 1, edit(deniedClient, [malformed])), /bad_ink/);
    assert.throws(() => transmit(deniedB, 1, edit(deniedClient, [create(stroke(child1), 7)])), /missing_dependencies/);
    await checkA(deniedA, []);
    checkY(deniedB, []);
    assert.equal(deniedB.storeCount(), 0);
    result("Validation", "A", "Viewer, lock and malformed-batch checks rejected before commit; transaction empty");
    result("Validation", "B/staged", "Viewer, lock, malformed payload and unresolved dependency rejected before live apply");
  } finally {
    deniedClient.destroy();
    await deniedA.close();
    deniedB.close();
  }

  return outcomes;
}
