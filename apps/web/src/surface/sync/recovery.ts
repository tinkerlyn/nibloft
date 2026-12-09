import { canonicalJson, keyBetween, type Affine, type SurfaceItem, type SurfaceMutation, type SurfaceScope } from "@nibloft/surface";
import { isLive, type Gesture, type PageState, type Row } from "./model";

const identity: Affine = [1, 0, 0, 1, 0, 0];

function multiply([a, b, c, d, x, y]: Affine, [e, f, g, h, z, w]: Affine): Affine {
  return [a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h, a * z + c * w + x, b * z + d * w + y];
}

function moveAgain(before: Affine, after: Affine, current: Affine) {
  const [a, b, c, d, x, y] = before;
  const det = a * d - b * c;
  const inverse: Affine = [d / det, -b / det, -c / det, a / det, (c * y - d * x) / det, (b * x - a * y) / det];
  return multiply(multiply(after, inverse), current);
}

type RecoveryView = {
  scope(id: string): SurfaceScope | undefined;
  scopes: readonly SurfaceScope[];
  row(id: string, scopeId?: string): Row | undefined;
  loaded(id: string): boolean;
};

const sameItem = (current: Row | undefined, wanted: Row | undefined) =>
  isLive(wanted)
    ? isLive(current) &&
      current.scopeId === wanted.scopeId &&
      current.type === wanted.type &&
      current.order === wanted.order &&
      canonicalJson(current.payload) === canonicalJson(wanted.payload)
    : !isLive(current);

const sameScope = (current: SurfaceScope, wanted: SurfaceScope) =>
  current.kind === wanted.kind &&
  !!current.deletedAt === !!wanted.deletedAt &&
  current.order === wanted.order &&
  current.height === wanted.height &&
  canonicalJson(current.paper) === canonicalJson(wanted.paper);

export function confirmsEffect(entry: Gesture, scope: SurfaceScope, rows: ReadonlyMap<string, Row>) {
  const confirms = (current: { rev: number } | undefined, after: { rev: number }, equal: () => boolean) =>
    !!current && (current.rev > after.rev || (current.rev === after.rev && equal()));
  return (
    entry.items
      .filter(({ scopeId }) => scopeId === scope.id)
      .every(({ after }) => confirms(rows.get(after.id), after, () => sameItem(rows.get(after.id), after))) &&
    entry.scopes.filter(({ after }) => after.id === scope.id).every(({ after }) => confirms(scope, after, () => sameScope(scope, after)))
  );
}

export function hasExactRecovery(entry: Gesture, state: PageState) {
  const scopes = state.manifest?.scopes;
  if (!scopes) return false;
  const findScope = (id: string) => scopes.find((scope) => scope.id === id);
  const read = (scopeId: string) => {
    const scope = findScope(scopeId);
    const body = state.reads.get(scopeId);
    return scope && body && body.cursor >= scope.itemSeq ? body : undefined;
  };
  return matchesRecovery(entry, {
    scope: findScope,
    loaded: (id) => !!read(id),
    row: (id, scopeId) => (scopeId ? read(scopeId)?.rows.get(id) : undefined),
  });
}

function matchesRecovery(entry: Gesture, view: Omit<RecoveryView, "scopes">) {
  if (!entry.touched.length || !entry.touched.every(view.loaded)) return false;
  // Absence from a full read is not evidence that a delete happened. Likewise, a matching update alone cannot
  // resolve a lost receipt. A matching client-issued create id can identify the otherwise uncertain operation.
  const hasCreate = entry.items.some(({ before, after, scopeId }) => !before && isLive(after) && !!view.row(after.id, scopeId));
  if (entry.uncertain && !entry.receipt && !hasCreate) return false;
  return (
    entry.items.every(({ before, after, scopeId }) => {
      const current = view.row(after.id, scopeId);
      return !!current && sameItem(current, after) && (before || !isLive(after) || (isLive(current) && current.createdBy === after.createdBy));
    }) &&
    entry.scopes.every(({ after }) => {
      const current = view.scope(after.id);
      return !!current && sameScope(current, after);
    })
  );
}

/**
 * "same": the drawing already shows this edit, there is nothing to apply. "changed": the edit is known to have applied
 * (a receipt, or one of its client-made create ids is on the server) and the drawing now differs. Undefined: unknown.
 */
export function recoveryDifference(entry: Gesture, view: RecoveryView): "same" | "changed" | undefined {
  if (entry.touched.some((id) => view.scope(id) && !view.loaded(id))) return;
  // A create id is made once by this client: finding it on the server proves the whole atomic operation committed.
  const applied = !!entry.receipt || entry.operation.mutations.some((m) => m.op === "create" && view.row(m.item.id, m.item.scopeId) !== undefined);
  if (matchesRecovery(entry, view)) return "same";
  return applied ? "changed" : undefined;
}

/** Rebuilds the prior intent after the user has seen the current drawing and explicitly chosen to apply it again. */
export function reapplyGesture(entry: Gesture, view: RecoveryView): SurfaceMutation[] {
  const mutations: SurfaceMutation[] = [];
  // An edit that applied (receipt) or may have applied (sent, outcome unknown) is applied again only where the
  // target is still as it was before the edit: reapplying its delta over a later state would apply it twice.
  const strict = !!entry.receipt || !!entry.uncertain;
  for (const mutation of entry.operation.mutations) {
    if (mutation.op === "update" || mutation.op === "delete") {
      const current = view.row(mutation.id);
      if (strict) {
        const effect = entry.items.find(({ after }) => after.id === mutation.id);
        if (!effect?.before) return [];
        if (sameItem(current, effect.after)) continue;
        if (!sameItem(current, effect.before)) return [];
      }
      if (!isLive(current) || !view.loaded(current.scopeId) || view.scope(current.scopeId)?.deletedAt !== null) return [];
      if (mutation.op === "delete") {
        mutations.push({ ...mutation, baseRev: current.rev });
        continue;
      }

      // A text conflict recovers a separate copy. A move reapplies its delta to the current transform.
      if ((current.type === "text" || current.type === "sticky") && mutation.payload && "text" in mutation.payload) return [];
      let payload = mutation.payload;
      if (current.type === "stroke" && payload && "transform" in payload) {
        const effect = entry.items.find(({ after }) => after.id === mutation.id);
        if (!effect?.before || !isLive(effect.after)) return [];
        const transform = (item: SurfaceItem) => (item.payload.transform as Affine | undefined) ?? identity;
        payload = { ...payload, transform: moveAgain(transform(effect.before), transform(effect.after), transform(current)) };
      }
      mutations.push({ ...mutation, ...(payload ? { payload } : {}), baseRev: current.rev });
    } else if (mutation.op === "updateScope" || mutation.op === "deleteScope" || mutation.op === "restoreScope") {
      const scope = view.scope(mutation.id);
      if (strict) {
        const effect = entry.scopes.find(({ after }) => after.id === mutation.id);
        const like = (s: SurfaceScope | undefined, wanted: SurfaceScope | undefined) =>
          !!s &&
          !!wanted &&
          !!s.deletedAt === !!wanted.deletedAt &&
          s.order === wanted.order &&
          s.height === wanted.height &&
          canonicalJson(s.paper) === canonicalJson(wanted.paper);
        if (!effect?.before) return [];
        if (like(scope, effect.after)) continue;
        if (!like(scope, effect.before)) return [];
      }
      if (!scope || !!scope.deletedAt !== (mutation.op === "restoreScope")) return [];
      if (mutation.op === "deleteScope") {
        if (!view.loaded(scope.id)) return [];
        mutations.push({ ...mutation, baseRev: scope.rev, baseItemSeq: scope.itemSeq });
      } else if (mutation.op === "updateScope" && mutation.order) {
        const siblings = view.scopes.filter((s) => s.kind === scope.kind && !s.deletedAt && s.id !== scope.id);
        const above = siblings.findIndex((s) => s.order >= mutation.order!);
        const before = above < 0 ? siblings.at(-1) : siblings[above - 1];
        const after = above < 0 ? undefined : siblings[above];
        try {
          mutations.push({ ...mutation, baseRev: scope.rev, order: keyBetween(before?.order ?? null, after?.order ?? null) });
        } catch {
          return [];
        }
      } else {
        mutations.push({ ...mutation, baseRev: scope.rev });
      }
    } else {
      return [];
    }
  }
  return mutations;
}
