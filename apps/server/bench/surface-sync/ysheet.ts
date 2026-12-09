import assert from "node:assert/strict";
import { useDebounce } from "@hocuspocus/server";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { EXACT_UUID, INITIAL_EPOCH, MAX_FRAME, Storage, editor, emptyWire, validInk, type Actor, type Gate, type Operation, type Wire } from "./common.js";

const FIELD = "strokes";
const SYNC = 0;
const APPLIED = 8;
const DURABLE = 9;

export function makeDoc(client: number, gc = true) {
  const doc = new Y.Doc({ gc });
  doc.clientID = 0x68120f00 + client;
  doc.getMap(FIELD);
  return doc;
}

export const strokesOf = (doc: Y.Doc) => doc.getMap<Uint8Array>(FIELD);

export function edit(doc: Y.Doc, operations: Operation[]) {
  // For a connected writer, send the transaction's incremental update (especially for delete-only updates).
  let update: Uint8Array | undefined;
  const capture = (bytes: Uint8Array) => (update = bytes);
  doc.on("update", capture);
  try {
    doc.transact(() => {
      const strokes = strokesOf(doc);
      for (const { changes } of operations) {
        for (const change of changes) {
          if (change.kind === "erase") strokes.delete(change.id);
          else {
            const { buffer, byteOffset, byteLength } = change.stroke.ink;
            strokes.set(change.stroke.id, new Uint8Array(buffer, byteOffset, byteLength));
          }
        }
      }
    });
  } finally {
    doc.off("update", capture);
  }
  assert.ok(update, "expected a local update");
  return update;
}

type Mode = "immediate" | "debounce";
type Validator = "binary" | "staged";

export function ysheets(
  file: string,
  count: number,
  {
    mode = "immediate",
    gc = true,
    epoch = INITIAL_EPOCH,
    validator = "binary",
    beforeCommit,
  }: {
    mode?: Mode;
    gc?: boolean;
    epoch?: string;
    validator?: Validator;
    beforeCommit?: () => void;
  } = {},
) {
  const storage = new Storage(file);
  const { db } = storage;
  db.exec("CREATE TABLE IF NOT EXISTS sheet_docs (sheet INTEGER PRIMARY KEY, state BLOB NOT NULL)");
  const load = db.prepare("SELECT state FROM sheet_docs WHERE sheet = ?");
  const put = db.prepare("INSERT INTO sheet_docs VALUES (?, ?) ON CONFLICT(sheet) DO UPDATE SET state = excluded.state");
  const docs = new Map<number, Y.Doc>();
  const gate: Gate = { locked: false };
  const debounce = useDebounce();
  let stores = 0;

  function room(sheet: number, incarnation = epoch) {
    assert.equal(incarnation, epoch, "reset_required");
    assert.ok(sheet >= 1 && sheet <= count && Number.isInteger(sheet), "sheet_missing");
    let doc = docs.get(sheet);
    if (!doc) {
      doc = makeDoc(1, gc);
      const state = load.get(sheet) as { state: Buffer } | undefined;
      if (state) Y.applyUpdateV2(doc, state.state);
      docs.set(sheet, doc);
    }
    return doc;
  }

  const write = db.transaction((sheet: number, state: Uint8Array) => {
    put.run(sheet, Buffer.from(state.buffer, state.byteOffset, state.byteLength));
    beforeCommit?.();
  });

  function store(sheet: number, doc: Y.Doc) {
    // Encode from the integrated document to keep Yjs's payload GC. mergeUpdatesV2 alone cannot GC erased values.
    write.immediate(sheet, Y.encodeStateAsUpdateV2(doc));
    storage.observeWal();
    stores++;
  }

  const waiting = new Map<number, { resolve(): void; reject(error: unknown): void }[]>();
  function commit(sheet: number, doc: Y.Doc) {
    if (mode === "immediate") {
      store(sheet, doc);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiters = waiting.get(sheet) ?? [];
      waiters.push({ resolve, reject });
      waiting.set(sheet, waiters);
      // The same version of the helper and intervals used by collab.ts.
      void debounce.debounce(
        String(sheet),
        async () => {
          waiting.delete(sheet);
          try {
            store(sheet, doc);
            for (const waiter of waiters) waiter.resolve();
          } catch (error) {
            for (const waiter of waiters) waiter.reject(error);
          }
        },
        1500,
        10_000,
      );
    });
  }

  function evict(sheet: number) {
    assert.ok(!waiting.has(sheet), "flush pending work before evicting");
    docs.get(sheet)?.destroy();
    docs.delete(sheet);
  }

  function receive(sheet: number, frame: Uint8Array, actor: Actor, incarnation: string) {
    assert.ok(editor(actor, gate), "read_only");
    assert.ok(frame.byteLength <= MAX_FRAME, "frame_too_large");
    const decoder = decoding.createDecoder(frame);
    const ticket = decoding.readVarUint(decoder);
    assert.equal(decoding.readVarUint(decoder), SYNC);
    const type = decoding.readVarUint(decoder);
    assert.ok(type === sync.messageYjsUpdate || type === sync.messageYjsSyncStep2);
    const update = decoding.readVarUint8Array(decoder);
    assert.ok(!decoding.hasContent(decoder));
    const doc = room(sheet, incarnation);
    inspectUpdate(update);
    if (validator === "staged") validateInIsolation(doc, update);
    Y.applyUpdate(doc, update);
    const durable = commit(sheet, doc).then(() => statusFrame(DURABLE, ticket));
    return { applied: statusFrame(APPLIED, ticket), durable };
  }

  function compact(sheet: number, rebase = false) {
    const next = makeDoc(3);
    const previous = room(sheet);
    if (rebase) {
      next.transact(() => {
        for (const [id, ink] of [...strokesOf(previous)].sort(([a], [b]) => a.localeCompare(b))) strokesOf(next).set(id, ink);
      });
    } else {
      Y.applyUpdateV2(next, Y.encodeStateAsUpdateV2(previous));
    }
    store(sheet, next);
    next.destroy();
    evict(sheet);
  }

  function close() {
    assert.equal(waiting.size, 0, "flush pending work before closing");
    for (const sheet of docs.keys()) evict(sheet);
    db.close();
  }

  return { room, receive, storage, evict, close, compact, gate, epoch, storeCount: () => stores };
}

export type YSheets = ReturnType<typeof ysheets>;

function inspectUpdate(update: Uint8Array) {
  const { structs } = Y.decodeUpdate(update);
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    if (typeof struct.parent === "string") {
      assert.equal(struct.parent, FIELD, "invalid_root");
      assert.ok(struct.parentSub && EXACT_UUID.test(struct.parentSub), "invalid_item_id");
    }
    if (struct.content instanceof Y.ContentDeleted) continue; // Already erased on the sender.
    assert.ok(struct.content instanceof Y.ContentBinary && validInk(struct.content.content), "bad_ink");
  }
}

function validateInIsolation(doc: Y.Doc, update: Uint8Array) {
  const staged = makeDoc(2, doc.gc);
  try {
    Y.applyUpdateV2(staged, Y.encodeStateAsUpdateV2(doc));
    Y.applyUpdate(staged, update);
    // Inspect the materialized state even when a struct inherited its parent and key from its origin.
    assert.ok(staged.share.size === 1 && staged.share.has(FIELD), "invalid_root");
    assert.ok(!staged.store.pendingDs && !staged.store.pendingStructs, "missing_dependencies");
    for (const [id, ink] of strokesOf(staged)) {
      assert.ok(EXACT_UUID.test(id) && ink instanceof Uint8Array && validInk(ink), "invalid_item");
    }
  } finally {
    staged.destroy();
  }
}

function syncFrame(write: (encoder: encoding.Encoder) => void, ticket?: number) {
  const encoder = encoding.createEncoder();
  if (ticket !== undefined) encoding.writeVarUint(encoder, ticket);
  encoding.writeVarUint(encoder, SYNC);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

function statusFrame(kind: number, ticket: number) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, kind);
  encoding.writeVarUint(encoder, ticket);
  return encoding.toUint8Array(encoder);
}

function checkedAck(frame: Uint8Array, kind: number, ticket: number) {
  const decoder = decoding.createDecoder(frame);
  assert.equal(decoding.readVarUint(decoder), kind);
  assert.equal(decoding.readVarUint(decoder), ticket);
  assert.ok(!decoding.hasContent(decoder));
}

function syncBody(frame: Uint8Array, type: number) {
  const decoder = decoding.createDecoder(frame);
  assert.equal(decoding.readVarUint(decoder), SYNC);
  assert.equal(decoding.readVarUint(decoder), type);
  const body = decoding.readVarUint8Array(decoder);
  assert.ok(!decoding.hasContent(decoder));
  return body;
}

function countFrame(wire: Wire, frame: Uint8Array, direction: "tx" | "rx") {
  const size = frame.byteLength;
  const header = 2 + (size < 126 ? 0 : size < 65_536 ? 2 : 8) + (direction === "tx" ? 4 : 0);
  wire[direction] += size + header;
  wire[direction === "tx" ? "bodyTx" : "bodyRx"] += size;
}

export function preparePull(server: YSheets, sheet: number, client: Y.Doc, epoch = INITIAL_EPOCH) {
  const request = syncFrame((enc) => sync.writeSyncStep1(enc, client));
  const start = performance.now();
  const vector = syncBody(request, sync.messageYjsSyncStep1);
  const response = syncFrame((enc) => sync.writeSyncStep2(enc, server.room(sheet, epoch), vector));
  const serverMs = performance.now() - start;
  const wire = emptyWire();
  countFrame(wire, request, "tx");
  countFrame(wire, response, "rx");
  return { response, wire, serverMs };
}

export function applyPull(client: Y.Doc, response: Uint8Array) {
  Y.applyUpdate(client, syncBody(response, sync.messageYjsSyncStep2));
}

export function pull(server: YSheets, sheet: number, client: Y.Doc, epoch = INITIAL_EPOCH) {
  const { response, wire } = preparePull(server, sheet, client, epoch);
  applyPull(client, response);
  return wire;
}

export function transmit(server: YSheets, sheet: number, raw: Uint8Array, ticket = 1, actor: Actor = "alice", epoch = INITIAL_EPOCH) {
  const wire = emptyWire();
  const frame = syncFrame((enc) => sync.writeUpdate(enc, raw), ticket);
  return sendFrame(server, sheet, frame, wire, ticket, actor, epoch);
}

function sendFrame(server: YSheets, sheet: number, frame: Uint8Array, wire: Wire, ticket: number, actor: Actor, epoch: string) {
  countFrame(wire, frame, "tx");
  const { applied, durable } = server.receive(sheet, frame, actor, epoch);
  checkedAck(applied, APPLIED, ticket);
  countFrame(wire, applied, "rx");
  return {
    applied,
    wire,
    durable: durable.then((ack) => {
      checkedAck(ack, DURABLE, ticket);
      countFrame(wire, ack, "rx");
    }),
  };
}

export function pushDiff(server: YSheets, sheet: number, client: Y.Doc, actor: Actor = "alice", epoch = INITIAL_EPOCH) {
  const room = server.room(sheet, epoch);
  const wire = emptyWire();
  const step1 = syncFrame((enc) => sync.writeSyncStep1(enc, room));
  countFrame(wire, step1, "rx");
  const frame = syncFrame((enc) => sync.writeSyncStep2(enc, client, syncBody(step1, sync.messageYjsSyncStep1)), 1);
  return sendFrame(server, sheet, frame, wire, 1, actor, epoch);
}
