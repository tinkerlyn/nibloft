import { statSync } from "node:fs";
import Database from "better-sqlite3";

export const SHEETS = 50;
export const STROKES = 1000;
export const BATCH = 50;
export const TARGET = 7;
export const MAX_FRAME = 1_100_000;
export const INITIAL_EPOCH = "before-restore";
export const ONE_PAGE = 1;
export const EXACT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;

export const itemId = (i: number) => `711eb10f-830c-43ee-8732-${i.toString(16).padStart(12, "0")}`;
export const opId = (i: number) => `8ba9ed12-ef6d-430d-8fe1-${i.toString(16).padStart(12, "0")}`;

export type Stroke = { id: string; ink: Buffer };
export type Change = { kind: "create"; stroke: Stroke } | { kind: "move"; stroke: Stroke; rev: number } | { kind: "erase"; id: string; rev: number };
export type Operation = { id: string; changes: Change[] };
export type Actor = "alice" | "bob" | "viewer";
export type Wire = { tx: number; rx: number; bodyTx: number; bodyRx: number };
export type Gate = { locked: boolean };
export const editor = (actor: Actor, gate: Gate) => actor !== "viewer" && !gate.locked;

export const create = (stroke: Stroke, n: number): Operation => ({ id: opId(n), changes: [{ kind: "create", stroke }] });
export const erase = (id: string, n: number): Operation => ({ id: opId(n), changes: [{ kind: "erase", id, rev: 1 }] });

export const emptyWire = (): Wire => ({ tx: 0, rx: 0, bodyTx: 0, bodyRx: 0 });
export function addWire(total: Wire, sample: Wire) {
  total.tx += sample.tx;
  total.rx += sample.rx;
  total.bodyTx += sample.bodyTx;
  total.bodyRx += sample.bodyRx;
}

export function* chunks<T>(values: readonly T[], size = BATCH) {
  for (let i = 0; i < values.length; i += size) yield values.slice(i, i + size);
}

export function* fixture(seed: number, sheets = SHEETS, count = STROKES, offset = 0): Generator<Stroke[], undefined> {
  // xorshift32. Jitter a short, correlated path and brush pressure rather than filling random bytes.
  let state = seed;
  const rand = (limit: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
  for (let sheet = 0; sheet < sheets; sheet++) {
    yield Array.from({ length: count }, (_, i) => {
      const points = i === 197 || i === 811 ? 300 + rand(1701) : 14 + rand(33);
      const stride = 3 + rand(5);
      const ink = Buffer.allocUnsafe(12 + points * stride);
      ink.writeUInt16LE(points, 0);
      ink[2] = stride;
      ink[3] = rand(3);
      ink.writeUInt16LE(rand(4096), 4);
      ink.writeUInt16LE(rand(6144), 6);
      ink.writeUInt32LE([0xff132536, 0xff143d9b, 0xffebad32][rand(3)]!, 8);
      let dx = rand(9) - 4;
      let dy = rand(9) - 4;
      let pressure = rand(96) + 60;
      for (let p = 12; p < ink.length; p += stride) {
        dx = Math.max(-12, Math.min(12, dx + rand(5) - 2));
        dy = Math.max(-12, Math.min(12, dy + rand(5) - 2));
        pressure = Math.max(12, Math.min(240, pressure + rand(15) - 7));
        ink.writeInt8(dx, p);
        ink.writeInt8(dy, p + 1);
        ink[p + 2] = pressure;
        if (stride >= 4) ink[p + 3] = 4 + rand(13);
        if (stride >= 5) ink[p + 4] = 64 + rand(32);
        if (stride >= 6) ink[p + 5] = 64 + rand(32);
        if (stride >= 7) ink[p + 6] = 20 + rand(10);
      }
      return { id: itemId(offset + sheet * count + i), ink };
    });
  }
}

export function validInk(bytes: Uint8Array) {
  if (bytes.length < 15 || bytes.length > 14_012) return false;
  const points = bytes[0]! + 256 * bytes[1]!;
  const stride = bytes[2]!;
  return points >= 1 && points <= 2000 && stride >= 3 && stride <= 7 && bytes[3]! <= 2 && bytes.length === 12 + points * stride;
}

export function open(file: string) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (process.env.NIBLOFT_BENCH_FULL === "1") db.pragma("synchronous = FULL");
  return db;
}

export class Storage {
  walPeak = 0;

  constructor(
    readonly file: string,
    readonly db = open(file),
  ) {}

  observeWal() {
    this.walPeak = Math.max(this.walPeak, statSync(this.file + "-wal", { throwIfNoEntry: false })?.size ?? 0);
  }

  stats() {
    this.observeWal();
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    let objects: Record<string, number> | null = null;
    try {
      const rows = this.db.prepare("SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name").all() as { name: string; bytes: number }[];
      objects = Object.fromEntries(rows.map(({ name, bytes }) => [name, bytes]));
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("no such table: dbstat")) throw error;
    }
    return { main: statSync(this.file).size, walPeak: this.walPeak, objects };
  }
}
