import { INKS, STROKE_LIMITS, roundMagnitude, type Bounds, type InkPoint, type PaletteColor, type Stroke, type StrokeColor } from "./model.ts";
import { decodeUtf8, encodeUtf8 } from "./utf8.ts";

const MAGIC = [0x4e, 0x49] as const;
const VERSION = 1;
const EXTENDED_INK = 255;
const PALETTE_CODES = ["default", "red", "blue", "green", "yellow"] as const satisfies readonly PaletteColor[];
const CHANNELS = ["force", "altitude", "azimuth"] as const;
const GROUP = 1 << 3;
const SEED = 1 << 4;
const MULTIPLY = 1 << 5;
const NOMINAL_WIDTH = 1 << 6;
const RESERVED = 1 << 7;
const COORDINATE_TICKS = STROKE_LIMITS.coordinate * 10;
const WIDTH_TICKS = STROKE_LIMITS.width * 20;

export type StrokeErrorCode =
  | "size_limit"
  | "truncated"
  | "bad_magic"
  | "unsupported_version"
  | "invalid_flags"
  | "invalid_ink"
  | "invalid_color"
  | "invalid_varint"
  | "out_of_range"
  | "point_count"
  | "non_canonical"
  | "trailing_bytes";

export type StrokeError = { code: StrokeErrorCode; offset: number };
type Failure = { ok: false; error: StrokeError };
export type DecodeStrokeResult = { ok: true; stroke: Stroke } | Failure;
export type ValidateStrokeResult = { ok: true } | Failure;
export type StrokeBoundsResult = { ok: true; bounds: Bounds } | Failure;

class InvalidBytes {
  declare readonly error: StrokeError;

  constructor(error: StrokeError) {
    this.error = error;
  }
}

class Reader {
  declare offset: number;
  declare readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.offset = 0;
    this.bytes = bytes;
  }

  fail(code: StrokeErrorCode, offset = this.offset): never {
    throw new InvalidBytes({ code, offset });
  }

  byte(): number {
    if (this.offset >= this.bytes.length) this.fail("truncated");
    return this.bytes[this.offset++];
  }

  unsigned(maximum: number): number {
    const start = this.offset;
    let value = 0;
    let scale = 1;
    // 53-bit values need at most eight 7-bit groups. Arithmetic keeps all 53 bits.
    for (let index = 0; index < 8; index++) {
      const byte = this.byte();
      value += (byte & 127) * scale;
      if (value > maximum) this.fail("out_of_range", start);
      if (byte < 128) {
        if (index > 0 && byte === 0) this.fail("invalid_varint", start);
        return value;
      }
      scale *= 128;
    }
    return this.fail("invalid_varint", start);
  }

  signed(maximum: number): number {
    const value = this.unsigned(maximum * 2);
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }
}

class Writer {
  declare offset: number;
  declare readonly bytes: Uint8Array;

  constructor(capacity: number) {
    this.offset = 0;
    this.bytes = new Uint8Array(capacity);
  }

  byte(value: number): void {
    this.bytes[this.offset++] = value;
  }

  unsigned(value: number): void {
    while (value >= 128) {
      this.byte((value % 128) + 128);
      value = Math.floor(value / 128);
    }
    this.byte(value);
  }

  signed(value: number): void {
    this.unsigned(value < 0 ? -2 * value - 1 : 2 * value);
  }
}

function uint(value: number, maximum: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new RangeError(`Invalid ${field}`);
  return value;
}

function widthTicks(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > STROKE_LIMITS.width) throw new RangeError("Invalid width");
  const ticks = roundMagnitude(value * 20);
  if (ticks === 0) throw new RangeError("Width rounds to zero");
  return ticks;
}

function coordinateTicks(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > STROKE_LIMITS.coordinate) throw new RangeError("Invalid coordinate");
  return roundMagnitude(value * 10);
}

function writeInk(writer: Writer, ink: string): void {
  const code = INKS.findIndex((known) => known === ink);
  if (code >= 0) {
    writer.byte(code);
    return;
  }
  if (typeof ink !== "string" || ink.length === 0 || ink.length > STROKE_LIMITS.inkBytes) throw new RangeError("Invalid ink identifier");
  const bytes = encodeUtf8(ink);
  if (bytes.length > STROKE_LIMITS.inkBytes) throw new RangeError("Ink identifier is too long");
  writer.byte(EXTENDED_INK);
  writer.byte(bytes.length);
  for (const byte of bytes) writer.byte(byte);
}

function writeColor(writer: Writer, color: StrokeColor): void {
  const code = PALETTE_CODES.findIndex((token) => token === color);
  if (code >= 0) {
    writer.byte(code + 1);
    return;
  }
  if (color.length !== 9 || !/^#[0-9a-f]{8}$/i.test(color)) throw new RangeError("Invalid color");
  writer.byte(0);
  for (let index = 1; index <= 7; index += 2) writer.byte(Number.parseInt(color.slice(index, index + 2), 16));
}

export function encodeStroke(stroke: Stroke): Uint8Array {
  const count = stroke.points.length;
  if (count < 1 || count > STROKE_LIMITS.points) throw new RangeError("Invalid point count");
  if (stroke.blend !== "normal" && stroke.blend !== "multiply") throw new RangeError("Invalid blend");
  const nominal = widthTicks(stroke.width);
  const t0 = uint(stroke.t0, STROKE_LIMITS.timestamp, "t0");
  let flags = stroke.blend === "multiply" ? MULTIPLY : 0;
  if (stroke.group !== undefined) flags |= GROUP;
  if (stroke.seed !== undefined) flags |= SEED;
  if (stroke.points.every((point) => widthTicks(point.w) === nominal)) flags |= NOMINAL_WIDTH;
  for (const [index, channel] of CHANNELS.entries()) {
    if (stroke.points[0][channel] !== undefined) flags |= 1 << index;
  }

  // At most 100 header bytes and 19 bytes per point in v1.
  const writer = new Writer(100 + count * 19);
  for (const byte of MAGIC) writer.byte(byte);
  writer.byte(VERSION);
  writer.byte(flags);
  writeInk(writer, stroke.ink);
  writeColor(writer, stroke.color);
  writer.unsigned(nominal);
  if (stroke.group !== undefined) writer.unsigned(uint(stroke.group, STROKE_LIMITS.uint32, "group"));
  writer.unsigned(t0);
  if (stroke.seed !== undefined) writer.unsigned(uint(stroke.seed, STROKE_LIMITS.uint32, "seed"));
  writer.unsigned(count);

  let x = 0;
  let y = 0;
  let w = nominal;
  let dt = 0;
  for (const point of stroke.points) {
    const nextX = coordinateTicks(point.x);
    const nextY = coordinateTicks(point.y);
    const nextW = widthTicks(point.w);
    const nextDt = uint(point.dt, Math.min(STROKE_LIMITS.uint32, STROKE_LIMITS.timestamp - t0), "dt");
    if (nextDt < dt) throw new RangeError("Point times must be monotonic");
    writer.signed(nextX - x);
    writer.signed(nextY - y);
    if (!(flags & NOMINAL_WIDTH)) writer.signed(nextW - w);
    writer.unsigned(nextDt - dt);
    for (const [index, channel] of CHANNELS.entries()) {
      const value = point[channel];
      if ((value !== undefined) !== Boolean(flags & (1 << index))) throw new RangeError(`Inconsistent ${channel} channel`);
      if (value !== undefined) writer.byte(uint(value, 255, channel));
    }
    x = nextX;
    y = nextY;
    w = nextW;
    dt = nextDt;
  }
  return writer.bytes.slice(0, writer.offset);
}

function readInk(reader: Reader): string {
  const start = reader.offset;
  const code = reader.byte();
  if (code < INKS.length) return INKS[code];
  if (code !== EXTENDED_INK) reader.fail("invalid_ink", start);
  const length = reader.byte();
  if (length < 1 || length > STROKE_LIMITS.inkBytes) reader.fail("invalid_ink", start);
  if (reader.offset + length > reader.bytes.length) reader.fail("truncated", reader.bytes.length);
  const ink = decodeUtf8(reader.bytes, reader.offset, reader.offset + length);
  if (ink === undefined) reader.fail("invalid_ink", start);
  if (INKS.some((known) => known === ink)) reader.fail("non_canonical", start);
  reader.offset += length;
  return ink;
}

function readColor(reader: Reader): StrokeColor {
  const start = reader.offset;
  const code = reader.byte();
  if (code === 0) {
    let color = "#";
    for (let index = 0; index < 4; index++) color += reader.byte().toString(16).padStart(2, "0");
    return color as StrokeColor;
  }
  if (code <= PALETTE_CODES.length) return PALETTE_CODES[code - 1];
  return reader.fail("invalid_color", start);
}

function scan(bytes: Uint8Array, points?: InkPoint[], bounds?: Bounds): Omit<Stroke, "points"> {
  const reader = new Reader(bytes);
  if (bytes.length > STROKE_LIMITS.bytes) reader.fail("size_limit", 0);
  for (const byte of MAGIC) {
    if (reader.byte() !== byte) reader.fail("bad_magic", reader.offset - 1);
  }
  if (reader.byte() !== VERSION) reader.fail("unsupported_version", 2);
  const flags = reader.byte();
  if (flags & RESERVED) reader.fail("invalid_flags", 3);
  const ink = readInk(reader);
  const color = readColor(reader);
  const widthOffset = reader.offset;
  const nominal = reader.unsigned(WIDTH_TICKS);
  if (nominal === 0) reader.fail("out_of_range", widthOffset);
  const group = flags & GROUP ? reader.unsigned(STROKE_LIMITS.uint32) : undefined;
  const t0 = reader.unsigned(STROKE_LIMITS.timestamp);
  const seed = flags & SEED ? reader.unsigned(STROKE_LIMITS.uint32) : undefined;
  const countOffset = reader.offset;
  // Counts up to the eight-group maximum of 2^56 − 1 are reported as bad counts, not as range errors.
  const count = reader.unsigned(Infinity);
  if (count < 1 || count > STROKE_LIMITS.points) reader.fail("point_count", countOffset);
  const maxDt = Math.min(STROKE_LIMITS.uint32, STROKE_LIMITS.timestamp - t0);
  const implicitWidth = Boolean(flags & NOMINAL_WIDTH);
  let variedWidth = false;
  let x = 0;
  let y = 0;
  let w = nominal;
  let dt = 0;
  for (let index = 0; index < count; index++) {
    const start = reader.offset;
    x += reader.signed(2 * COORDINATE_TICKS);
    y += reader.signed(2 * COORDINATE_TICKS);
    if (!implicitWidth) w += reader.signed(WIDTH_TICKS - 1);
    dt += reader.unsigned(maxDt);
    if (Math.abs(x) > COORDINATE_TICKS || Math.abs(y) > COORDINATE_TICKS || w < 1 || w > WIDTH_TICKS || dt > maxDt) {
      reader.fail("out_of_range", start);
    }
    if (w !== nominal) variedWidth = true;
    const force = flags & 1 ? reader.byte() : undefined;
    const altitude = flags & 2 ? reader.byte() : undefined;
    const azimuth = flags & 4 ? reader.byte() : undefined;
    if (points) {
      const point: InkPoint = { x: x / 10, y: y / 10, w: w / 20, dt };
      if (force !== undefined) point.force = force;
      if (altitude !== undefined) point.altitude = altitude;
      if (azimuth !== undefined) point.azimuth = azimuth;
      points.push(point);
    }
    if (bounds) growBounds(bounds, x / 10, y / 10, w / 40);
  }
  if (!implicitWidth && !variedWidth) reader.fail("non_canonical", 3);
  if (reader.offset !== bytes.length) reader.fail("trailing_bytes");
  const header: Omit<Stroke, "points"> = { ink, color, width: nominal / 20, blend: flags & MULTIPLY ? "multiply" : "normal", t0 };
  if (group !== undefined) header.group = group;
  if (seed !== undefined) header.seed = seed;
  return header;
}

function withReaderErrors<T>(operation: () => T): T | Failure {
  try {
    return operation();
  } catch (error) {
    if (error instanceof InvalidBytes) return { ok: false, error: error.error };
    throw error;
  }
}

export function decodeStroke(bytes: Uint8Array): DecodeStrokeResult {
  return withReaderErrors(() => {
    const points: InkPoint[] = [];
    const header = scan(bytes, points);
    return { ok: true, stroke: { ...header, points } } as const;
  });
}

export function validateStrokeBytes(bytes: Uint8Array): ValidateStrokeResult {
  return withReaderErrors(() => {
    scan(bytes);
    return { ok: true } as const;
  });
}

function growBounds(bounds: Bounds, x: number, y: number, radius: number): void {
  bounds.minX = Math.min(bounds.minX, x - radius);
  bounds.minY = Math.min(bounds.minY, y - radius);
  bounds.maxX = Math.max(bounds.maxX, x + radius);
  bounds.maxY = Math.max(bounds.maxY, y + radius);
}

export function strokeBounds(stroke: Stroke): Bounds;
export function strokeBounds(bytes: Uint8Array): StrokeBoundsResult;
export function strokeBounds(stroke: Stroke | Uint8Array): Bounds | StrokeBoundsResult {
  const bounds: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  if ("points" in stroke) {
    for (const { x, y, w } of stroke.points) growBounds(bounds, x, y, w / 2);
    return bounds;
  }
  return withReaderErrors(() => {
    scan(stroke, undefined, bounds);
    return { ok: true, bounds } as const;
  });
}
