import { describe, expect, it } from "vitest";
import {
  INKS,
  STROKE_LIMITS,
  base64ToBytes,
  bytesToBase64,
  decodeStroke,
  encodeStroke,
  inkForRendering,
  strokeBounds,
  validateStrokeBytes,
  type Stroke,
  type StrokeErrorCode,
} from "../src/index";
import fixtures from "./fixtures/strokes.json";

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const channels = ["force", "altitude", "azimuth"] as const;
const dot: Stroke = { ink: "pen", color: "default", width: 2, t0: 0, blend: "normal", points: [{ x: 0, y: 0, w: 2, dt: 0 }] };

function seededRandom(seed: number) {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
}

function checkError(bytes: Uint8Array, code?: StrokeErrorCode) {
  const result = decodeStroke(bytes);
  if (result.ok) throw new Error("Expected invalid stroke bytes");
  if (code) expect(result.error.code).toBe(code);
  expect(result.error.offset).toBeGreaterThanOrEqual(0);
  expect(result.error.offset).toBeLessThanOrEqual(bytes.length);
  expect(validateStrokeBytes(bytes)).toEqual(result);
  expect(strokeBounds(bytes)).toEqual(result);
}

describe("canonical ink vectors", () => {
  it.each(fixtures)("$name is byte-for-byte interoperable", ({ hex, stroke }) => {
    const bytes = fromHex(hex);
    expect(toHex(encodeStroke(stroke as Stroke))).toBe(hex);
    expect(decodeStroke(bytes)).toEqual({ ok: true, stroke });
    expect(validateStrokeBytes(bytes)).toEqual({ ok: true });
    expect(strokeBounds(bytes)).toEqual({ ok: true, bounds: strokeBounds(stroke as Stroke) });
  });

  it("preserves future ink names with a pen rendering fallback", () => {
    const stroke = { ...dot, ink: "雪🖋" };
    expect(decodeStroke(encodeStroke(stroke))).toEqual({ ok: true, stroke });
    expect(inkForRendering(stroke.ink)).toBe("pen");
    expect(inkForRendering("highlighter")).toBe("highlighter");
  });

  it("round-trips each ink with each of the eight channel combinations", () => {
    for (const ink of INKS) {
      for (let mask = 0; mask < 8; mask++) {
        const points = [0, 1, 200].map((dt, index) => {
          const point = { x: 1 - index * 0.1, y: index, w: (index + 1) / 20, dt };
          const channelValues = Object.fromEntries(channels.flatMap((name, bit) => (mask & (1 << bit) ? [[name, (index + bit) * 51]] : [])));
          return { ...point, ...channelValues };
        });
        const stroke: Stroke = { ...dot, ink, points };
        expect(decodeStroke(encodeStroke(stroke))).toEqual({ ok: true, stroke });
      }
    }
  });

  it("rounds scaled ties away from zero and normalizes literal color spelling", () => {
    const bytes = encodeStroke({ ...dot, color: "#AABBCCDD", width: 0.125, points: [{ x: -0.25, y: 0.25, w: 1.125, dt: 0 }] });
    const expected: Stroke = { ...dot, color: "#aabbccdd", width: 0.15, points: [{ x: -0.3, y: 0.3, w: 1.15, dt: 0 }] };
    expect(decodeStroke(bytes)).toEqual({ ok: true, stroke: expected });
    expect(encodeStroke(expected)).toEqual(bytes);
    expect(encodeStroke({ ...dot, points: [{ ...dot.points[0], x: -0.049, y: -0 }] })).toEqual(encodeStroke(dot));
    expect(encodeStroke({ ...dot, points: [{ ...dot.points[0], w: 2.024 }] })).toEqual(encodeStroke(dot));
  });

  it("keeps ordinary 30-point pen strokes at about 3–4 bytes per sample", () => {
    const points = Array.from({ length: 30 }, (_, index) => ({ x: 10 + index * 0.2, y: 5 + index * 0.1, w: 2, dt: index * 8 }));
    expect(encodeStroke({ ...dot, t0: 1_800_000_000_000, points })).toHaveLength(105);
    const varying = points.map((point, index) => ({ ...point, w: 2 + (index % 2) * 0.05 }));
    expect(encodeStroke({ ...dot, t0: 1_800_000_000_000, points: varying }).length).toBeLessThanOrEqual(136);
  });
});

describe("decoder validation", () => {
  it.each([
    ["bad magic", "004901", "bad_magic"],
    ["unknown version", "4e4902", "unsupported_version"],
    ["reserved flag", "4e490180", "invalid_flags"],
    ["reserved ink", "4e49010006", "invalid_ink"],
    ["empty ink name", "4e490100ff00", "invalid_ink"],
    ["overlong UTF-8", "4e490100ff02c0af", "invalid_ink"],
    ["bad continuation", "4e490100ff03e99b01", "invalid_ink"],
    ["surrogate UTF-8", "4e490100ff03eda080", "invalid_ink"],
    ["out-of-range UTF-8", "4e490100ff04f4908080", "invalid_ink"],
    ["short-coded name in extension", "4e490100ff0370656e", "non_canonical"],
    ["reserved color", "4e4901000006", "invalid_color"],
    ["redundant varint", "4e4901400001a800", "invalid_varint"],
    ["unterminated 8-byte t0", "4e4901400001288080808080808080", "invalid_varint"],
    ["t0 above 53 bits", "4e4901400001288080808080808010", "out_of_range"],
    ["zero-point stroke", "4e4901400001280000", "point_count"],
    ["too many points", "4e49014000012800a19c01", "point_count"],
    ["coordinate above bound", "4e490140000128000182dac4090000", "out_of_range"],
    ["zero nominal width", "4e4901400001000001000000", "out_of_range"],
    ["zero observed width", "4e490100000101000100000100", "out_of_range"],
    ["redundant width deltas", "4e490100000128000100000000", "non_canonical"],
    ["trailing data", "4e490140000128000100000000", "trailing_bytes"],
  ] satisfies [string, string, StrokeErrorCode][])("rejects %s", (_, hex, code) => {
    checkError(fromHex(hex), code);
  });

  it("bounds count, coordinates, widths, channels, time, ink and byte length", () => {
    const { points, bytes, coordinate, width, timestamp, uint32 } = STROKE_LIMITS;
    const edge = [{ x: -coordinate, y: coordinate, w: width, dt: uint32, force: 255, altitude: 0, azimuth: 255 }];
    const large: Stroke = {
      ...dot,
      ink: "🖋".repeat(16),
      group: uint32,
      seed: uint32,
      t0: timestamp - uint32,
      points: Array.from({ length: points }, (_, index) => {
        if (index % 2 === 0) return edge[0];
        return { ...edge[0], x: coordinate, y: -coordinate, w: 0.05 };
      }),
    };
    expect(decodeStroke(encodeStroke(large))).toEqual({ ok: true, stroke: large });
    checkError(new Uint8Array(bytes + 1), "size_limit");
    for (const invalid of [
      { points: [] },
      { points: [...large.points, edge[0]] },
      { points: [{ ...edge[0], x: 1_000_000.1 }] },
      { points: [{ ...edge[0], y: Infinity }] },
      { points: [{ ...edge[0], w: 0.0249 }] },
      { points: [{ ...edge[0], w: NaN }] },
      { points: [{ ...edge[0], force: 256 }] },
      { points: [{ ...edge[0], altitude: 1.5 }] },
      { points: [edge[0], { ...edge[0], azimuth: undefined }] },
      { points: [edge[0], dot.points[0]] },
      { points: [{ ...edge[0], dt: uint32 + 1 }] },
      { points: [{ ...edge[0], dt: -1 }] },
      { t0: timestamp, points: edge },
      { t0: timestamp + 1 },
      { width: width + 1 },
      { group: uint32 + 1 },
      { seed: -1 },
      { ink: "é".repeat(33) },
      { ink: "\ud800" },
      { color: "#11223344\n" },
    ] satisfies Partial<Stroke>[]) {
      expect(() => encodeStroke({ ...dot, ...invalid })).toThrow(RangeError);
    }
    const overflow = encodeStroke({ ...dot, t0: STROKE_LIMITS.timestamp, points: dot.points });
    overflow[overflow.length - 1] = 1;
    checkError(overflow, "out_of_range");
  });

  it("survives seeded random, mutated and every truncated golden byte sequence", () => {
    const random = seededRandom(0xa6c59c32);
    for (const { hex } of fixtures) {
      const bytes = fromHex(hex);
      for (let length = 0; length < bytes.length; length++) checkError(bytes.slice(0, length), "truncated");
      for (let trial = 0; trial < 200; trial++) {
        const mutated = bytes.slice();
        mutated[Math.floor(random() * mutated.length)] = Math.floor(random() * 256);
        const result = decodeStroke(mutated);
        if (result.ok) expect(encodeStroke(result.stroke)).toEqual(mutated);
        else checkError(mutated);
      }
    }
    for (let trial = 0; trial < 2000; trial++) {
      const bytes = Uint8Array.from({ length: Math.floor(random() * 180) }, () => Math.floor(random() * 256));
      if (bytes.length > 3 && trial % 2 === 0) bytes.set([0x4e, 0x49, 1]);
      checkError(bytes);
    }
  });

  it("round-trips seeded random strokes within the quantization limits", () => {
    const random = seededRandom(0xb72aa40e);
    for (let trial = 0; trial < 200; trial++) {
      let dt = 0;
      const points = Array.from({ length: 1 + Math.floor(random() * 65) }, () => ({
        x: (random() * 2 - 1) * STROKE_LIMITS.coordinate,
        y: (random() * 2 - 1) * STROKE_LIMITS.coordinate,
        w: 0.05 + random() * 60,
        dt: (dt += Math.floor(random() * 160)),
        force: Math.floor(random() * 256),
        altitude: Math.floor(random() * 256),
        azimuth: Math.floor(random() * 256),
      }));
      const stroke: Stroke = {
        ...dot,
        ink: trial % 2 ? "watercolor" : INKS[trial % INKS.length],
        t0: Math.floor(random() * (2 ** 53 - STROKE_LIMITS.uint32)),
        points,
      };
      const bytes = encodeStroke(stroke);
      const result = decodeStroke(bytes);
      if (!result.ok) throw new Error(JSON.stringify(result));
      expect(encodeStroke(result.stroke)).toEqual(bytes);
      expect(result.stroke.t0).toBe(stroke.t0);
      expect(result.stroke.ink).toBe(stroke.ink);
      for (const [index, actual] of result.stroke.points.entries()) {
        const { x, y, w, ...samples } = points[index];
        expect(Math.abs(actual.x - x)).toBeLessThanOrEqual(0.050000001);
        expect(Math.abs(actual.y - y)).toBeLessThanOrEqual(0.050000001);
        expect(Math.abs(actual.w - w)).toBeLessThanOrEqual(0.025000001);
        expect(actual).toMatchObject(samples);
      }
    }
  });
});

describe("portable base64", () => {
  it.each([
    ["", ""],
    ["66", "Zg=="],
    ["666f", "Zm8="],
    ["666f6f", "Zm9v"],
    ["fffcff01", "//z/AQ=="],
  ])("converts %s to %s", (hex, base64) => {
    expect(bytesToBase64(fromHex(hex))).toBe(base64);
    expect(base64ToBytes(base64)).toEqual(fromHex(hex));
  });

  it("rejects bad padding, nonzero padding bits and oversized input", () => {
    for (const bad of ["Zg", "Zg= ", "Z=g=", "Zh==", "Zm9=", "====", "Zm9v====", "====Zm9v", "____"]) expect(base64ToBytes(bad)).toBeNull();
    expect(base64ToBytes("AAAA".repeat(STROKE_LIMITS.bytes / 3 + 1))).toBeNull();
    expect(() => bytesToBase64(new Uint8Array(STROKE_LIMITS.bytes + 1))).toThrow(RangeError);
  });
});
