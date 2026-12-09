import { describe, expect, it } from "vitest";
import {
  applyMergePatch,
  canonicalJson,
  compareByOrder,
  derivedItemId,
  isCanonicalId,
  isOrderKey,
  isStrictBase64,
  keyBetween,
  transformBounds,
  validateOperation,
  validatePaper,
  validatePayload,
} from "../src/index.ts";

const id = "0193a8f3-0a41-7e52-b133-4d8e3f607182";
const scopeId = "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60";
const stroke = { id, scopeId, type: "stroke", order: "a0", payload: { data: "AA==" } };
const create = { op: "create", item: stroke };
const operation = { opId: id, incarnation: "a".repeat(32), generation: 1, baseSeq: 0, mutations: [create] };

describe("surface protocol validation", () => {
  it("accepts canonical UUIDs, order keys and strict padded base64", () => {
    expect(isCanonicalId(id)).toBe(true);
    for (const bad of [id.toUpperCase(), id.replaceAll("-", ""), id.replace("-b133", "-7133"), id + "\n"]) {
      expect(isCanonicalId(bad)).toBe(false);
    }
    expect(isOrderKey("0aZ")).toBe(true);
    expect(isOrderKey("a0\n")).toBe(false);
    for (const data of ["AA==", "AAA=", "AAAA", "Zg==", "Zm8=", "Zm9v"]) expect(isStrictBase64(data)).toBe(true);
    for (const data of ["AA", "AB==", "AAB=", "AA==\n", "_w==", "AA-A", "====", " AA="]) expect(isStrictBase64(data)).toBe(false);
  });

  it("checks mutation shape, duplicate namespaces and revision fences", () => {
    expect(validateOperation(operation)).toMatchObject({ ok: true });
    expect(validateOperation({ ...operation, mutations: [create, create] })).toMatchObject({ ok: false, path: "mutations.1.item.id" });
    expect(
      validateOperation({
        ...operation,
        mutations: [create, { op: "addScope", scope: { id, kind: "sheet", order: "a0", height: 1414.2, paper: { kind: "ruled" } } }],
      }),
    ).toMatchObject({ ok: true });
    expect(validateOperation({ ...operation, mutations: [{ op: "update", id, payload: { data: "BA==" } }] })).toMatchObject({
      ok: false,
      path: "mutations.0.baseRev",
    });
    expect(validateOperation({ ...operation, mutations: [{ op: "update", id, baseRev: 1, payload: {} }] })).toMatchObject({
      ok: false,
      path: "mutations.0.payload",
    });
    expect(validateOperation({ ...operation, mutations: [{ op: "duplicateScope", id, sourceId: scopeId, order: "a0" }] })).toMatchObject({
      ok: false,
      path: "mutations.0.op",
    });
    expect(validateOperation({ ...operation, mutations: Array(2001).fill(create) })).toMatchObject({ ok: false, path: "mutations", code: "too_large" });
  });

  it("checks geometry, Unicode, JSON depth, unknown fields and byte limits", () => {
    const text = { x: 0, y: -3, text: "😀\t\n", size: 12, color: "#123abcd0" };
    expect(validatePayload("text", { ...text, extra: [null, { data: 2 }] })).toMatchObject({ ok: true });
    expect(validatePayload("text", { ...text, text: "\uD800" })).toMatchObject({ ok: false, path: "text" });
    expect(validatePayload("text", { ...text, text: "\r" })).toMatchObject({ ok: false, path: "text" });
    expect(validatePayload("text", { ...text, extra: "😀".repeat(8192) })).toMatchObject({ ok: false, code: "too_large" });
    expect(validatePayload("stroke", { data: "AAAA".repeat(128001) })).toMatchObject({ ok: false, path: "data", code: "too_large" });
    expect(validatePayload("stroke", { data: "AA==", transform: [1, 0, 0, 0, 0, 0] })).toMatchObject({ ok: false, path: "transform" });
    expect(validatePayload("shape", { shape: "line", from: [0, 0], to: [1, 1], stroke: { color: "red", width: 1 }, fill: "blue" })).toMatchObject({
      ok: false,
      path: "fill",
    });
    expect(validatePaper({ kind: "future", extra: true })).toMatchObject({ ok: true });
    expect(validatePaper({ kind: "ruled", background: null })).toMatchObject({ ok: false, path: "background" });
    expect(validatePaper({ kind: "grid", margin: 4 })).toMatchObject({ ok: false, path: "margin" });
    expect(validatePaper({ kind: "blank", extra: " ".repeat(2048) })).toMatchObject({ ok: false, code: "too_large" });
    expect(validatePaper(JSON.parse('{"kind":"blank","extra":{"__proto__":{}}}'))).toMatchObject({ ok: false, path: "extra" });
    expect(validatePaper({ kind: "blank", extra: [[[[[[[[0]]]]]]]] })).toMatchObject({ ok: false });
  });
});

describe("surface protocol helpers", () => {
  it("implements fractional indexing and sorts ties by id", () => {
    expect(keyBetween(null, null)).toBe("a0");
    expect(keyBetween("a0", "a1")).toBe("a0V");
    expect(keyBetween("a0", "a0V")).toBe("a0G");
    expect(keyBetween("az", null)).toBe("b00");
    expect(keyBetween(null, "a0")).toBe("Zz");
    expect(keyBetween(null, "Z0")).toBe("Yzz");
    expect(keyBetween("Zz", null)).toBe("a0");
    expect(() => keyBetween("0", "1")).toThrow(RangeError);
    expect(() => keyBetween("a0", "a0")).toThrow(RangeError);
    expect(compareByOrder({ order: "a0", id }, { order: "a0", id: scopeId })).toBe(1);
    expect(compareByOrder({ order: "a0", id }, { order: "Zz", id })).toBe(1);
  });

  it("merges objects and replaces arrays without touching the original", () => {
    const target = { keep: true, nested: { a: 1, b: 2 }, array: [1, 2] };
    expect(applyMergePatch(target, { nested: { a: null, c: 3 }, array: [4] })).toEqual({ keep: true, nested: { b: 2, c: 3 }, array: [4] });
    expect(target.nested).toEqual({ a: 1, b: 2 });
    const unsafe = applyMergePatch({}, JSON.parse('{"__proto__":{"bad":true},"nested":{"constructor":1}}'));
    expect(unsafe).toEqual({ nested: {} });
    expect(Object.getPrototypeOf(unsafe)).toBe(Object.prototype);
  });

  it("canonicalizes own keys in UTF-16 order and derives the SHA-256 UUIDv8", () => {
    expect(canonicalJson({ 2: 2, 10: 1, z: -0, a: [{ z: true, a: "😀" }] })).toBe('{"10":1,"2":2,"a":[{"a":"😀","z":true}],"z":0}');
    expect(derivedItemId(scopeId, id)).toBe("0caba8eb-271d-832a-8e36-d9246115aafe");
    expect(derivedItemId("00000000-0000-4000-8000-000000000001", id)).toBe("7d9e1f87-cc64-8e91-9e4c-1e30c035cbe4");
  });

  it("rounds transformed corners outward", () => {
    expect(transformBounds({ minX: 0.1, minY: -1.2, maxX: 3.2, maxY: 4.1 }, [0, 1, -2, 0, 1, -2])).toEqual([-8, -2, 4, 2]);
  });
});
