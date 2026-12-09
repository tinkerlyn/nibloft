import {
  SURFACE_LIMITS,
  type Affine,
  type KnownItemType,
  type MergePatch,
  type OrderKey,
  type Paper,
  type SurfaceBounds,
  type SurfaceColor,
  type SurfaceId,
  type SurfaceLimits,
  type SurfaceOperation,
  type SurfacePayload,
} from "./protocol.ts";
import { strictBase64Size } from "./transport.ts";

export type Validation<T> = { ok: true; value: T } | { ok: false; path: string; message: string; code?: "too_large" };

type JsonObject = Record<string, unknown>;
type Problem = Extract<Validation<never>, { ok: false }>;
const good = <T>(value: T): Validation<T> => ({ ok: true, value });
const errorPath = (path: string) => (path.length <= 256 ? path : path.slice(0, 255).replace(/[\uD800-\uDBFF]$/, "") + "…");
const bad = (path: string, message: string): Problem => ({ ok: false, path: errorPath(path), message });
const tooLarge = (path: string): Problem => ({ ok: false, path, message: "Size limit exceeded.", code: "too_large" });
const child = (path: string, key: string | number) => errorPath(path ? path + "." + key : String(key));
const at = (path: string, error: Problem): Problem => ({ ...error, path: error.path ? child(path, error.path) : path });

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORDER = /^[0-9A-Za-z]{1,64}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/;
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.exec(value)?.[0] === value;

export const isCanonicalId = (value: unknown): value is SurfaceId => matches(ID, value);
export const isOrderKey = (value: unknown): value is OrderKey => matches(ORDER, value);
export const isSurfaceColor = (value: unknown): value is SurfaceColor => matches(TOKEN, value) || matches(COLOR, value);
export const isStrictBase64 = (value: unknown): value is string => typeof value === "string" && strictBase64Size(value) !== null;

function isObject(value: unknown): value is JsonObject {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

const safeInt = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const within = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const coordinate = (value: unknown) => within(value, -1_000_000, 1_000_000);
const fontSize = (value: unknown) => within(value, 1, 1000);
const validHeight = (value: unknown) => within(value, 100, 10_000) && Math.round(value * 100) / 100 === value;
const validUnicode = (value: string) => !/[\uD800-\uDFFF]/u.test(value);

function inertJson(value: unknown, path = "", depth = 1): Problem | undefined {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : bad(path, "Expected a finite number.");
  if (typeof value === "string") return validUnicode(value) ? undefined : bad(path, "Invalid Unicode.");
  if (!Array.isArray(value) && !isObject(value)) return bad(path, "Expected a JSON value.");
  if (depth > 8) return bad(path, "JSON is nested too deeply.");
  for (const [key, member] of Object.entries(value)) {
    if (UNSAFE.has(key) || !validUnicode(key)) return bad(path, "Invalid property name.");
    const problem = inertJson(member, child(path, key), depth + 1);
    if (problem) return problem;
  }
}

function utf8Size(value: string) {
  let bytes = 0;
  for (const scalar of value) {
    const code = scalar.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function objectInput(value: unknown, allowed?: string[]): Problem | undefined {
  if (!isObject(value)) return bad("", "Expected an object.");
  const extra = allowed && Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined) return bad(extra, "Unexpected property.");
}

type Check = (value: unknown) => boolean;
const choice =
  (...choices: string[]): Check =>
  (value) =>
    typeof value === "string" && choices.includes(value);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const absent: Check = (value) => value === undefined;
const tuple =
  (...checks: Check[]): Check =>
  (value) =>
    Array.isArray(value) && value.length === checks.length && checks.every((check, index) => check(value[index]));

function fields(value: JsonObject, checks: Record<string, Check>): Problem | undefined {
  for (const [field, check] of Object.entries(checks)) {
    if (!check(hasOwn(value, field) ? value[field] : undefined)) return bad(field, "Invalid field value.");
  }
}

function textContent(value: unknown, limit: number) {
  if (typeof value !== "string" || /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\uD800-\uDFFF]/u.test(value)) return false;
  let length = 0;
  for (const _ of value) {
    if (++length > limit) return false;
  }
  return true;
}

const affine = (value: unknown): value is Affine =>
  Array.isArray(value) &&
  value.length === 6 &&
  [0, 1, 2, 3].every((index) => within(value[index], -100, 100)) &&
  coordinate(value[4]) &&
  coordinate(value[5]) &&
  Math.abs(value[0] * value[3] - value[1] * value[2]) >= 0.0001;

export function validatePaper(paper: unknown): Validation<Paper> {
  if (!isObject(paper)) return bad("", "Expected a paper object.");
  const problem =
    inertJson(paper) ??
    fields(paper, {
      kind: (value) => matches(TOKEN, value),
      spacing: optional((value) => within(value, 5, 500)),
      color: optional(isSurfaceColor),
      margin: paper.kind === "ruled" ? optional((value) => within(value, 0, 1000)) : absent,
      background: absent,
    });
  if (problem) return problem;
  return utf8Size(JSON.stringify(paper)) > SURFACE_LIMITS.paperJsonBytes ? tooLarge("") : good(paper as Paper);
}

export function validatePayload(type: KnownItemType, payload: unknown, limits = SURFACE_LIMITS): Validation<SurfacePayload> {
  if (!isObject(payload)) return bad("", "Expected a payload object.");
  const problem = inertJson(payload);
  if (problem) return problem;
  const { data, ...strokeMetadata } = payload;
  if (utf8Size(JSON.stringify(type === "stroke" ? strokeMetadata : payload)) > limits.payloadJsonBytes) return tooLarge("");
  const text = (value: unknown) => textContent(value, limits.textChars);
  const width = (value: unknown) => within(value, 1, 100_000);
  let invalid: Problem | undefined;
  switch (type) {
    case "stroke": {
      if (typeof data !== "string") return bad("data", "Expected padded base64.");
      if (data.length > Math.ceil(limits.strokeBytes / 3) * 4) return tooLarge("data");
      const size = strictBase64Size(data);
      if (!size) return bad("data", "Expected padded base64.");
      if (size > limits.strokeBytes) return tooLarge("data");
      invalid = fields(payload, { transform: optional(affine) });
      break;
    }
    case "text":
      invalid = fields(payload, {
        x: coordinate,
        y: coordinate,
        text,
        size: fontSize,
        color: isSurfaceColor,
        width: optional(width),
        align: optional(choice("left", "center", "right")),
      });
      break;
    case "sticky":
      invalid = fields(payload, { rect: tuple(coordinate, coordinate, width, width), text, color: isSurfaceColor, size: optional(fontSize) });
      break;
    case "shape": {
      const shape = payload.shape;
      if (!choice("line", "arrow", "rect", "ellipse")(shape)) return bad("shape", "Unknown shape.");
      if (!isObject(payload.stroke)) return bad("stroke", "Expected a stroke style.");
      const invalidStroke = fields(payload.stroke, { color: isSurfaceColor, width: (value) => within(value, 0.1, 500) });
      if (invalidStroke) return at("stroke", invalidStroke);
      const point = tuple(coordinate, coordinate);
      const edge = (value: unknown) => within(value, 0, 1_000_000);
      invalid =
        shape === "line" || shape === "arrow"
          ? fields(payload, { from: point, to: point, rect: absent, fill: absent, heads: shape === "arrow" ? optional(choice("end", "both")) : absent })
          : fields(payload, { rect: tuple(coordinate, coordinate, edge, edge), from: absent, to: absent, fill: optional(isSurfaceColor), heads: absent });
      break;
    }
  }
  return invalid ?? good(payload);
}

const checkRev: Check = (value) => safeInt(value, 1);
const checkSeq: Check = (value) => safeInt(value, 0);

function validateMutation(value: unknown): { problem?: Problem; target?: string } {
  if (!isObject(value)) return { problem: bad("", "Expected a mutation object.") };
  const existing = { id: isCanonicalId, baseRev: checkRev };
  const changes = { order: optional(isOrderKey), payload: optional(isObject) };
  const sheetChanges = { order: optional(isOrderKey), height: optional(validHeight), paper: optional(isObject) };
  const shape = (checks: Record<string, Check>) => objectInput(value, ["op", ...Object.keys(checks)]) ?? fields(value, checks);
  const patch = (key: string) => {
    const member = value[key];
    if (member === undefined) return;
    const problem = inertJson(member);
    return problem && at(key, problem);
  };
  switch (value.op) {
    case "create":
    case "addScope": {
      const isItem = value.op === "create";
      const field = isItem ? "item" : "scope";
      const problem = shape({ [field]: isObject });
      if (problem) return { problem };
      const member = value[field] as JsonObject;
      const checks: Record<string, Check> = isItem
        ? {
            id: isCanonicalId,
            scopeId: isCanonicalId,
            type: (type: unknown) => typeof type === "string" && type.length > 0 && validUnicode(type),
            order: isOrderKey,
            payload: isObject,
          }
        : { id: isCanonicalId, kind: choice("sheet"), order: isOrderKey, height: validHeight, paper: isObject };
      const invalid = objectInput(member, Object.keys(checks)) ?? fields(member, checks);
      return invalid ? { problem: at(field, invalid) } : { target: field + ":" + member.id };
    }
    case "update":
    case "updateScope": {
      const isItem = value.op === "update";
      const updates = isItem ? changes : sheetChanges;
      const patchField = isItem ? "payload" : "paper";
      const problem = shape({ ...existing, ...updates }) ?? patch(patchField);
      if (problem) return { problem };
      const patchValue = value[patchField] as JsonObject | undefined;
      if (!Object.keys(updates).some((key) => key !== patchField && value[key] !== undefined) && !Object.keys(patchValue ?? {}).length)
        return { problem: bad(patchField, "Expected a change.") };
      return { target: (isItem ? "item:" : "scope:") + value.id };
    }
    case "delete":
    case "deleteScope":
    case "restoreScope": {
      const problem = shape(value.op === "deleteScope" ? { ...existing, baseItemSeq: checkSeq } : existing);
      return problem ? { problem } : { target: (value.op === "delete" ? "item:" : "scope:") + value.id };
    }
    case "duplicateScope":
      return { problem: bad("op", "Sheet duplication is unavailable.") };
    default:
      return { problem: bad("op", "Unknown mutation.") };
  }
}

export function validateOperation(value: unknown, limits: SurfaceLimits = SURFACE_LIMITS): Validation<SurfaceOperation> {
  const shape = objectInput(value, ["opId", "incarnation", "generation", "baseSeq", "mutations"]);
  if (shape) return shape;
  const operation = value as JsonObject;
  const invalid = fields(operation, {
    opId: isCanonicalId,
    incarnation: (value) => matches(/^[0-9a-f]{32}$/, value),
    generation: checkRev,
    baseSeq: checkSeq,
    mutations: (value) => Array.isArray(value) && value.length > 0,
  });
  if (invalid) return invalid;
  const mutations = operation.mutations as unknown[];
  if (mutations.length > limits.mutationsPerOperation) return tooLarge("mutations");
  const targets = new Set<string>();
  for (let index = 0; index < mutations.length; index++) {
    const { problem, target } = validateMutation(mutations[index]);
    const path = "mutations." + index;
    if (problem) return at(path, problem);
    if (target && targets.has(target)) {
      const mutation = mutations[index] as JsonObject;
      const field = mutation.op === "create" ? "item.id" : mutation.op === "addScope" ? "scope.id" : "id";
      return bad(child(path, field), "Duplicate target.");
    }
    if (target) targets.add(target);
  }
  return good(value as SurfaceOperation);
}

export function applyMergePatch(target: JsonObject, patch: MergePatch): JsonObject {
  const result = Object.fromEntries(Object.entries(target).filter(([key]) => !UNSAFE.has(key)));
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE.has(key)) continue;
    if (value === null) delete result[key];
    else if (isObject(value)) {
      const previous = hasOwn(result, key) ? result[key] : undefined;
      result[key] = applyMergePatch(isObject(previous) ? previous : {}, value);
    } else result[key] = value;
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map((member) => canonicalJson(member)).join(",") + "]";
  if (isObject(value)) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key]))
        .join(",") +
      "}"
    );
  }
  const primitive = JSON.stringify(value);
  if (primitive === undefined) throw new TypeError("Expected a JSON value.");
  return primitive;
}

export function transformBounds(
  { minX, minY, maxX, maxY }: { minX: number; minY: number; maxX: number; maxY: number },
  [a, b, c, d, tx, ty]: Affine = [1, 0, 0, 1, 0, 0],
): SurfaceBounds {
  const xs = [a * minX + c * minY + tx, a * minX + c * maxY + tx, a * maxX + c * minY + tx, a * maxX + c * maxY + tx];
  const ys = [b * minX + d * minY + ty, b * minX + d * maxY + ty, b * maxX + d * minY + ty, b * maxX + d * maxY + ty];
  return [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];
}
