import {
  applyMergePatch,
  canonicalJson,
  compareByOrder,
  keyBetween,
  type MergePatch,
  type Paper,
  type SurfaceMutation,
  type SurfaceScope,
} from "../../reuse/surface";

/**
 * The rules of a Notebook's sheet operations, as the browser applies them (apps/web/src/surface/notebook: SheetMenu,
 * paper.ts, NotebookSurface `actions`, history.ts `replacePatch`), so that the iPad and the browser make the same
 * order keys and the same paper from the same notebook. The server decides: its order keys and tombstones are the only
 * ordering rule, and a pull always replaces what the iPad projected.
 */

export const PAPER_KINDS = ["blank", "ruled", "grid", "dotted"] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];

export const DEFAULT_SPACING: Record<Exclude<PaperKind, "blank">, number> = { ruled: 33.33, grid: 23.81, dotted: 23.81 };
export const DEFAULT_PAPER: Paper = { kind: "ruled", spacing: DEFAULT_SPACING.ruled };

/** The kind a paper is drawn as: an unknown kind is drawn as blank (and kept). */
export const paperKind = (paper: Paper | null | undefined): PaperKind =>
  PAPER_KINDS.includes(paper?.kind as PaperKind) ? (paper!.kind as PaperKind) : "blank";

/** A paper of a kind with its default spacing. */
export const paperOf = (kind: PaperKind): Paper => (kind === "blank" ? { kind } : { kind, spacing: DEFAULT_SPACING[kind] });

/**
 * The paper a sheet gets when someone picks `kind`, as the browser makes it: the kind with its default spacing, the
 * margin only on ruled paper, and every field this app does not know kept as it was. `undefined` when nothing changes.
 */
export function chosenPaper(current: Paper | null | undefined, kind: PaperKind): Paper | undefined {
  const { kind: _kind, spacing: _spacing, margin, ...extensions } = current ?? DEFAULT_PAPER;
  const paper: Paper = { ...extensions, ...paperOf(kind), ...(kind === "ruled" && margin !== undefined ? { margin } : {}) };
  return canonicalJson(paper) === canonicalJson(current ?? null) ? undefined : paper;
}

/** A merge patch that turns `current` into exactly `wanted`: fields it lacks are removed with null. */
export function replacePatch(current: object | null | undefined, wanted: object | null): MergePatch {
  const before = (current ?? null) as Record<string, unknown> | null;
  const removed = Object.keys(before ?? {}).filter((key) => !Object.hasOwn(wanted ?? {}, key));
  const patch: [string, unknown][] = removed.map((key) => [key, null]);
  for (const [key, value] of Object.entries(wanted ?? {})) {
    const previous = before && Object.hasOwn(before, key) ? before[key] : undefined;
    if (Object.is(previous, value)) continue;
    const replacement =
      value && typeof value === "object" && !Array.isArray(value)
        ? replacePatch(previous && typeof previous === "object" && !Array.isArray(previous) ? previous : null, value)
        : value;
    patch.push([key, replacement]);
  }
  return Object.fromEntries(patch) as MergePatch;
}

/** A key above `key`; a key made outside the generator still gets one above it, as in the browser. */
function keyAfter(key: string | null): string {
  try {
    return keyBetween(key, null);
  } catch {
    if (key !== null && key.length < 64) return `${key}V`;
    throw new RangeError("No order key above this one");
  }
}

/** A key between two neighbours, or just above `a` when they cannot be split (equal or foreign keys), as in the browser. */
export function keyBetweenLoose(a: string | null, b: string | null): string {
  try {
    return keyBetween(a, b);
  } catch {
    return keyAfter(a);
  }
}

/** The order key that moves `sheets[from]` to position `to` among the live sheets (in order), or null for no move. */
export function moveOrder(sheets: readonly SurfaceScope[], from: number, to: number): string | null {
  const sheet = sheets[from];
  if (!sheet || to < 0 || to >= sheets.length || from === to) return null;
  const others = sheets.filter((_, index) => index !== from);
  return keyBetweenLoose(others[to - 1]?.order ?? null, others[to]?.order ?? null);
}

/** The order key of a new sheet right after `sheets[index]` (the end when `index` is the last). */
export function insertOrder(sheets: readonly SurfaceScope[], index: number): string {
  return keyBetweenLoose(sheets[index]?.order ?? null, sheets[index + 1]?.order ?? null);
}

/** Apply queued sheet mutations to the sheets this iPad last read, predicting the revision each one gets (a new sheet's is 1). */
export function applyScopeMutations(scopes: Map<string, SurfaceScope>, mutations: readonly SurfaceMutation[], now: string): void {
  for (const mutation of mutations) {
    if (mutation.op === "addScope") {
      if (scopes.has(mutation.scope.id)) continue;
      scopes.set(mutation.scope.id, { ...mutation.scope, rev: 1, seq: 0, itemSeq: 0, itemCount: 0, createdAt: now, updatedAt: now, deletedAt: null });
      continue;
    }
    if (mutation.op !== "updateScope" && mutation.op !== "deleteScope" && mutation.op !== "restoreScope") continue;
    const current = scopes.get(mutation.id);
    // A sheet the server no longer has, or one in another state than the change expects: the server will refuse it,
    // so the iPad shows what the server has.
    if (!current || current.kind !== "sheet") continue;
    if (mutation.op === "restoreScope" ? current.deletedAt === null : current.deletedAt !== null) continue;
    const next: SurfaceScope = { ...current, rev: current.rev + 1 };
    if (mutation.op === "deleteScope") next.deletedAt = now;
    else if (mutation.op === "restoreScope") next.deletedAt = null;
    else {
      if (mutation.order !== undefined) next.order = mutation.order;
      if (mutation.height !== undefined) next.height = mutation.height;
      if (mutation.paper) next.paper = applyMergePatch((current.paper ?? {}) as Record<string, unknown>, mutation.paper) as Paper;
    }
    scopes.set(mutation.id, next);
  }
}

/** Live sheets in notebook order. */
export const liveSheets = (scopes: Iterable<SurfaceScope>) =>
  [...scopes].filter((scope) => scope.kind === "sheet" && scope.deletedAt === null).sort(compareByOrder);

/**
 * What the iPad saw on a sheet when someone deleted it: the items drawn on it, by id. Kept with the queued delete and
 * never sent (`wireMutation`). Before the delete is first sent it is checked against a complete read of the sheet:
 * only if nobody else changed the sheet meanwhile does the delete go out, with the `itemSeq` of that read. A delete
 * of a sheet with unsent strokes thus waits for them, and a classmate's fresh writing is never thrown away unseen.
 */
export type DeleteExpectation = { items: string[] };
export type LocalMutation = SurfaceMutation & { expect?: DeleteExpectation };

/** A mutation as the server receives it: without what only this iPad needs. */
export function wireMutation(mutation: LocalMutation): SurfaceMutation {
  if (!("expect" in mutation)) return mutation;
  const { expect: _expect, ...wire } = mutation;
  return wire as SurfaceMutation;
}

export function sameItemSet(a: Iterable<string>, b: readonly string[]): boolean {
  const left = new Set(a);
  return left.size === b.length && b.every((id) => left.has(id));
}
