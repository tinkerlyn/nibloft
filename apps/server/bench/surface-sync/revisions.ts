import { createHash } from "node:crypto";
import Fastify, { type InjectOptions } from "fastify";
import { z } from "zod";
import { BATCH, EXACT_UUID, INITIAL_EPOCH, MAX_FRAME, ONE_PAGE, Storage, editor, validInk, type Actor, type Operation, type Wire } from "./common.js";

const token = z.string().regex(EXACT_UUID);
const rev = z.number().int().positive();
const ink = z
  .string()
  .max(18_684)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
const batch = z.strictObject({
  epoch: z.string().max(64),
  generation: rev,
  operations: z
    .array(
      z.strictObject({
        id: token,
        changes: z
          .array(
            z.discriminatedUnion("kind", [
              z.strictObject({ kind: z.literal("create"), id: token, ink }),
              z.strictObject({ kind: z.literal("move"), id: token, ink, rev }),
              z.strictObject({ kind: z.literal("erase"), id: token, rev }),
            ]),
          )
          .min(1)
          .max(3),
      }),
    )
    .min(1)
    .max(BATCH),
});

type Batch = z.infer<typeof batch>;
type Stamp = { id: string; first: number; last: number };
export type Cursor = { epoch: string; generation: number; seq: number };
type Stored = { id: string; ink: Buffer | null; rev: number; seq: number; deletedAt: number | null };
type Delta = { cursor: Cursor; items: (Omit<Stored, "ink"> & { ink: string | null })[] };

class HttpFault extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function revisions(file: string, sheets: number, epoch = INITIAL_EPOCH, beforeCommit?: () => void) {
  const storage = new Storage(file);
  const { db } = storage;
  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS sheets (page INTEGER NOT NULL REFERENCES pages(id), id INTEGER NOT NULL, PRIMARY KEY (page, id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS items (
      page INTEGER NOT NULL, sheet INTEGER NOT NULL, id TEXT NOT NULL, ink BLOB, rev INTEGER NOT NULL, seq INTEGER NOT NULL, deleted_at INTEGER,
      PRIMARY KEY (page, sheet, id), FOREIGN KEY (page, sheet) REFERENCES sheets(page, id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS items_by_sheet_seq ON items (page, sheet, seq);
    CREATE TABLE IF NOT EXISTS receipts (
      page INTEGER NOT NULL REFERENCES pages(id), generation INTEGER NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      hash BLOB NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
      PRIMARY KEY (page, generation, actor, id)
    ) WITHOUT ROWID;
  `);
  db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO pages(id) VALUES (?)").run(ONE_PAGE);
    const insert = db.prepare("INSERT OR IGNORE INTO sheets(page, id) VALUES (?, ?)");
    for (let sheet = 1; sheet <= sheets; sheet++) insert.run(ONE_PAGE, sheet);
  })();

  const head = db.prepare("SELECT seq, generation FROM pages WHERE id = ?");
  const inSheet = db.prepare("SELECT 1 FROM sheets WHERE page = ? AND id = ?");
  const findItem = db.prepare("SELECT rev, deleted_at AS deletedAt FROM items WHERE page = ? AND sheet = ? AND id = ?");
  const insertItem = db.prepare("INSERT INTO items(page, sheet, id, ink, rev, seq) VALUES (?, ?, ?, ?, 1, ?)");
  const updateItem = db.prepare("UPDATE items SET ink = ?, rev = rev + 1, seq = ?, deleted_at = ? WHERE page = ? AND sheet = ? AND id = ?");
  const findReceipt = db.prepare("SELECT hash, first, last FROM receipts WHERE page = ? AND generation = ? AND actor = ? AND id = ?");
  const insertReceipt = db.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?)");
  const advance = db.prepare("UPDATE pages SET seq = ? WHERE id = ?");
  const fields = "id, ink, rev, seq, deleted_at AS deletedAt";
  const snapshot = db.prepare(`SELECT ${fields} FROM items WHERE page = ? AND sheet = ? AND deleted_at IS NULL ORDER BY seq`);
  const changes = db.prepare(`SELECT ${fields} FROM items WHERE page = ? AND sheet = ? AND seq > ? ORDER BY seq`);
  const gate = { locked: false };
  const pageHead = () => head.get(ONE_PAGE) as Omit<Cursor, "epoch">;

  function checkSheet(sheet: number) {
    if (!inSheet.get(ONE_PAGE, sheet)) throw new HttpFault(404, "sheet_missing");
  }

  const write = db.transaction((sheet: number, actor: Actor, request: Batch) => {
    if (!editor(actor, gate)) throw new HttpFault(403, "read_only");
    checkSheet(sheet);
    let { seq } = pageHead();
    if (request.epoch !== epoch || request.generation !== pageHead().generation) throw new HttpFault(409, "reset_required");
    const start = seq;
    const stamps = request.operations.map(({ id, changes }) => {
      const hash = createHash("sha256")
        .update(JSON.stringify([sheet, changes]))
        .digest();
      const saved = findReceipt.get(ONE_PAGE, request.generation, actor, id) as (Omit<Stamp, "id"> & { hash: Buffer }) | undefined;
      if (saved) {
        if (!hash.equals(saved.hash)) throw new HttpFault(409, "receipt_mismatch");
        return { id, first: saved.first, last: saved.last };
      }
      const first = seq + 1;
      const touched = new Set<string>();
      for (const change of changes) {
        if (touched.has(change.id)) throw new HttpFault(400, "duplicate_item_in_operation");
        touched.add(change.id);
        const row = findItem.get(ONE_PAGE, sheet, change.id) as Pick<Stored, "rev" | "deletedAt"> | undefined;
        if (change.kind === "create" ? row !== undefined : !row || row.deletedAt !== null || row.rev !== change.rev) {
          throw new HttpFault(409, "item_conflict");
        }
        let bytes: Buffer | null = null;
        if (change.kind !== "erase") {
          bytes = Buffer.from(change.ink, "base64");
          if (!validInk(bytes) || bytes.toString("base64") !== change.ink) throw new HttpFault(400, "bad_ink");
        }
        seq++;
        if (change.kind === "create") insertItem.run(ONE_PAGE, sheet, change.id, bytes, seq);
        else updateItem.run(bytes, seq, change.kind === "erase" ? Date.now() : null, ONE_PAGE, sheet, change.id);
      }
      insertReceipt.run(ONE_PAGE, request.generation, actor, id, hash, first, seq);
      return { id, first, last: seq };
    });
    if (seq !== start) advance.run(seq, ONE_PAGE);
    beforeCommit?.();
    return { stamps };
  });

  const app = Fastify({ bodyLimit: MAX_FRAME, logger: false, exposeHeadRoutes: false });
  app.setErrorHandler<{ statusCode?: number; message: string }>((error, _req, reply) => {
    reply.code(error.statusCode ?? 500).send({ error: error.message });
  });
  const actorOf = (value: string | string[] | undefined): Actor => {
    if (value !== "alice" && value !== "bob" && value !== "viewer") throw new HttpFault(403, "forbidden");
    return value;
  };

  app.post<{ Params: { sheet: string } }>("/sheets/:sheet/ops", (req) => {
    const actor = actorOf(req.headers["x-actor"]);
    const request = batch.safeParse(req.body);
    if (!request.success) throw new HttpFault(400, "invalid_batch");
    const result = write.immediate(Number(req.params.sheet), actor, request.data);
    storage.observeWal();
    return result;
  });

  const read = db.transaction((sheet: number, query: Partial<Cursor>): Delta => {
    checkSheet(sheet);
    const cursor = { epoch, ...pageHead() };
    const since = query.seq;
    if (since !== undefined && (query.epoch !== epoch || query.generation !== cursor.generation || since > cursor.seq)) {
      throw new HttpFault(409, "reset_required");
    }
    const rows = (since === undefined ? snapshot.all(ONE_PAGE, sheet) : changes.all(ONE_PAGE, sheet, since)) as Stored[];
    return { cursor, items: rows.map((row) => ({ ...row, ink: row.ink?.toString("base64") ?? null })) };
  });

  app.get<{ Params: { sheet: string }; Querystring: { epoch?: string; generation?: string; seq?: string } }>("/sheets/:sheet", (req) => {
    actorOf(req.headers["x-actor"]);
    const { epoch, generation, seq } = req.query;
    if (seq !== undefined && !/^\d{1,15}$/.test(seq)) throw new HttpFault(400, "invalid_cursor");
    return read(Number(req.params.sheet), { epoch, generation: Number(generation), seq: seq === undefined ? undefined : Number(seq) });
  });

  function compact() {
    db.transaction(() => {
      db.prepare("UPDATE pages SET generation = generation + 1 WHERE id = ?").run(ONE_PAGE);
      db.prepare("DELETE FROM items WHERE page = ? AND deleted_at IS NOT NULL").run(ONE_PAGE);
      db.prepare("DELETE FROM receipts WHERE page = ?").run(ONE_PAGE);
    }).immediate();
    storage.observeWal();
  }

  async function close() {
    await app.close();
    db.close();
  }

  return { app, storage, gate, compact, close };
}

export type Revisions = ReturnType<typeof revisions>;
const byteLength = Buffer.byteLength;

export function makeWrite(operations: Operation[], cursor: Pick<Cursor, "epoch" | "generation">): Batch {
  return {
    epoch: cursor.epoch,
    generation: cursor.generation,
    operations: operations.map(({ id, changes }) => ({
      id,
      changes: changes.map((change) => {
        if (change.kind === "erase") return change;
        const { stroke, ...rest } = change;
        return { ...rest, id: stroke.id, ink: stroke.ink.toString("base64") };
      }),
    })),
  };
}

export async function exchange(server: Revisions, method: "GET" | "POST", url: string, actor: Actor, body?: string) {
  const headers: NonNullable<InjectOptions["headers"]> = { host: "localhost", "x-actor": actor, connection: "keep-alive" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(byteLength(body));
  }
  const headerSize = (headers: Record<string, unknown>) =>
    Object.entries(headers).reduce((size, [name, value]) => size + byteLength(`${name}: ${value}\r\n`), 2);
  const start = performance.now();
  const response = await server.app.inject({ method, url, headers, payload: body });
  const serverMs = performance.now() - start;
  const bodyTx = body === undefined ? 0 : byteLength(body);
  const bodyRx = response.rawPayload.byteLength;
  const wire: Wire = {
    bodyTx,
    bodyRx,
    tx: byteLength(`${method} ${url} HTTP/1.1\r\n`) + headerSize(headers) + bodyTx,
    rx: byteLength(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`) + headerSize(response.headers) + bodyRx,
  };
  return { status: response.statusCode, response, wire, serverMs };
}

export const initialCursor: Cursor = { generation: 1, epoch: INITIAL_EPOCH, seq: 0 };

export function post(server: Revisions, sheet: number, operations: Operation[], actor: Actor = "alice", cursor = initialCursor) {
  return exchange(server, "POST", `/sheets/${sheet}/ops`, actor, JSON.stringify(makeWrite(operations, cursor)));
}

export function get(server: Revisions, sheet: number, cursor?: Cursor) {
  const query = cursor ? `?${new URLSearchParams({ epoch: cursor.epoch, generation: String(cursor.generation), seq: String(cursor.seq) })}` : "";
  return exchange(server, "GET", `/sheets/${sheet}${query}`, "alice");
}

export function applyDelta(response: { json(): unknown }, cache = new Map<string, Buffer>()) {
  const { items, cursor } = response.json() as Delta;
  for (const item of items) {
    if (item.ink === null) cache.delete(item.id);
    else cache.set(item.id, Buffer.from(item.ink, "base64"));
  }
  return { cache, cursor };
}
