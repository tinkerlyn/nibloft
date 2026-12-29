import { holdsOne, type DatabaseProperty } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import type { Entry } from "../../sync/outbox";
import { linkEdits, linkEntries, overlayRow, rowCommands, type LinkEdit, type RowOverlay } from "./overlay";
import { frameBodies, frameKey, selectionFromKey, type ProjectionState } from "./replica";
import type { RowFrame } from "./types";

type Links = { edits: Record<string, LinkEdit>; /** The column takes one entry: an added link replaces the one there. */ one?: true };
/** By row and column, what edits of the rows on the other side of a relation change in its cell. */
export type Reciprocal = Map<string, Record<string, Links>>;
/** The edits of the row itself, and its cells without them. */
type Own = { entries: readonly Entry[]; raw?: RowFrame };

/**
 * A row, with its own edits in it, once the edits on the other sides of its links are in it too. A link can be made on one
 * row and taken away on the other before either is sent: whatever was done last holds.
 */
export function applyReciprocal(frame: RowFrame | undefined, changes: Record<string, Links> | undefined, { entries, raw }: Own): RowFrame | undefined {
  if (!frame || !changes) return frame;
  const values = { ...frame.row.values };
  for (const [property, { edits, one }] of Object.entries(changes)) {
    const own = linkEdits(entries, property, raw?.row.values);
    const written = Math.max(-1, ...[...own.values()].map(({ at }) => at));
    // One entry: any later choice here replaces what was linked from the other side.
    const holds = ([id, { at }]: [string, LinkEdit]) => at > (one ? written : (own.get(id)?.at ?? -1));
    const later = Object.entries(edits).filter(holds).sort(([, a], [, b]) => a.at - b.at);
    const [added, removed] = [true, false].map((linked) => later.flatMap(([id, edit]) => (edit.linked === linked ? [id] : [])));
    const all = [...new Set([...linkEntries(values[property]).filter((id) => !removed!.includes(id)), ...added!])];
    const linked = one && added!.length ? added!.slice(-1) : all;
    values[property] = linked.length ? linked : null;
  }
  return { ...frame, row: { ...frame.row, values } };
}

const rowsOf = function* (tx: ReadTransaction, key: string, ids: readonly string[]): Task<Map<string, RowFrame>> {
  const frames = yield* frameBodies(tx, key, ids.map((id) => frameKey("row", id)));
  return new Map(frames.flatMap((f) => (f.type === "row" ? [[f.row.id, f] as const] : [])));
};

/** The rows whose unsent edits write one of these columns. */
const writing = (overlays: readonly RowOverlay[], columns: ReadonlySet<string>) =>
  overlays.filter(({ entries }) =>
    entries.some(
      ({ command, state }) =>
        (state === "queued" || state === "sent" || state === "applied") &&
        (command.type === "row.create" || command.type === "row.setCells") &&
        [command.payload.values, command.type === "row.create" ? command.payload.links : undefined].some(
          (cells) => cells && Object.keys(cells).some((id) => columns.has(id)),
        ),
    ),
  );

/** Mirror local twin links from source rows with a current projection grant. */
export function* reciprocalEdits(tx: ReadTransaction, state: ProjectionState, properties: DatabaseProperty[], account: string): Task<Reciprocal> {
  const sources = new Map<string, DatabaseProperty[]>();
  for (const prop of properties) {
    if (prop.type !== "relation" || !prop.config.databaseId || !prop.config.twinPropertyId) continue;
    const peers = sources.get(prop.config.databaseId);
    if (peers) peers.push(prop);
    else sources.set(prop.config.databaseId, [prop]);
  }
  const changes: Reciprocal = new Map();
  const change = (row: string, prop: DatabaseProperty, target: string, edit: LinkEdit) => {
    let patch = changes.get(row);
    if (!patch) changes.set(row, (patch = Object.create(null) as Record<string, Links>));
    const { edits } = (patch[prop.id] ??= { edits: {}, ...(holdsOne(prop) && { one: true as const }) });
    if (!edits[target] || edits[target].at <= edit.at) edits[target] = edit;
  };
  if (!sources.size) return changes;
  const databaseId = selectionFromKey(state.key).databaseId;
  const here = yield* rowCommands(tx, databaseId, state);
  for (const [source, peers] of sources) {
    const [scope] = yield* tx.all<{ key: string }>(
      `SELECT key FROM database_selections WHERE database_id = ? AND session = ? AND generation = ?
         AND row_scope IS NULL AND state IS NOT NULL ORDER BY owner_page IS NOT NULL, registration LIMIT 1`,
      [source, state.session, state.generation],
    );
    if (!scope) continue;
    const overlays = scope.key === state.key ? here : yield* rowCommands(tx, source, { ...state, key: scope.key });
    const there = writing(overlays, new Set(peers.map(({ config }) => config.twinPropertyId!)));
    const own = writing(here, new Set(peers.flatMap((prop) => (holdsOne(prop) ? [] : [prop.id]))));
    if (!there.length && !own.length) continue;
    const [schema] = yield* frameBodies(tx, scope.key, ["schema"]);
    if (schema?.type !== "schema") continue;
    const rows = yield* rowsOf(tx, scope.key, there.map(({ target }) => target));
    for (const { target, entries } of there) {
      const prior = rows.get(target);
      const current = overlayRow(schema.properties, prior, entries, account);
      if (!current) continue;
      for (const prop of peers) {
        const name = prop.config.twinPropertyId!;
        const before = linkEntries(prior?.row.values[name]);
        const now = linkEntries(current.row.values[name]);
        for (const [id, { at }] of linkEdits(entries, name, prior?.row.values)) {
          const linked = now.includes(id);
          // Taken away without ever having been here: the link was made on the other row, and isn't sent either.
          if (linked !== before.includes(id) || !linked) change(id, prop, target, { linked, at });
        }
      }
    }
    for (const prop of peers) {
      const single = schema.properties.find(({ id }) => id === prop.config.twinPropertyId);
      if (single && holdsOne(single) && !holdsOne(prop)) yield* moves(prop, single, { there, own });
    }

    /** A row that takes one entry leaves the one it was linked with: that one's cell loses it, whichever side was written. */
    function* moves(prop: DatabaseProperty, single: DatabaseProperty, edited: { there: RowOverlay[]; own: RowOverlay[] }): Task<void> {
      const claims = new Map<string, { holder: string; at: number }[]>();
      const claim = (row: string, holder: string, at: number) => claims.set(row, [...(claims.get(row) ?? []), { holder, at }]);
      const raw = yield* rowsOf(tx, state.key, edited.own.map(({ target }) => target));
      for (const { target, entries } of edited.own) {
        for (const [id, { linked, at }] of linkEdits(entries, prop.id, raw.get(target)?.row.values)) if (linked) claim(id, target, at);
      }
      for (const { target, entries } of edited.there) {
        for (const [id, { linked, at }] of linkEdits(entries, single.id, rows.get(target)?.row.values)) if (linked) claim(target, id, at);
      }
      if (!claims.size) return;
      const stored = yield* rowsOf(tx, scope!.key, [...claims.keys()]);
      for (const [row, holders] of claims) {
        const last = holders.reduce((a, b) => (b.at >= a.at ? b : a));
        const former = [...linkEntries(stored.get(row)?.row.values[single.id]), ...holders.map(({ holder }) => holder)];
        for (const holder of new Set(former)) if (holder !== last.holder) change(holder, prop, row, { linked: false, at: last.at });
      }
    }
  }
  return changes;
}
