import { holdsOne, type CellValue, type DatabaseProperty } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { overlayRow, rowCommands } from "./overlay";
import { frameBodies, frameKey, type ProjectionState } from "./replica";
import type { RowFrame } from "./types";

type Links = { add: string[]; remove: string[]; /** The column takes one entry: an added link replaces the one there. */ one?: true };
export type Reciprocal = Map<string, Record<string, Links>>;

const ids = (v: CellValue | undefined): string[] => (Array.isArray(v) ? v.filter((id): id is string => typeof id === "string") : []);

export function applyReciprocal(frame: RowFrame | undefined, changes?: Record<string, Links>): RowFrame | undefined {
  if (!frame || !changes) return frame;
  const values = { ...frame.row.values };
  for (const [property, { add, remove, one }] of Object.entries(changes)) {
    const all = [...new Set([...ids(values[property]).filter((id) => !remove.includes(id)), ...add])];
    const linked = one && add.length ? all.slice(-1) : all;
    values[property] = linked.length ? linked : null;
  }
  return { ...frame, row: { ...frame.row, values } };
}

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
  for (const [source, peers] of sources) {
    const [scope] = yield* tx.all<{ key: string }>(
      `SELECT key FROM database_selections WHERE database_id = ? AND session = ? AND generation = ?
         AND row_scope IS NULL AND state IS NOT NULL ORDER BY owner_page IS NOT NULL, registration LIMIT 1`,
      [source, state.session, state.generation],
    );
    if (!scope) continue;
    const overlays = yield* rowCommands(tx, source, { ...state, key: scope.key });
    const edits = overlays.filter(({ entries }) =>
      entries.some(
        ({ command, state }) =>
          (state === "queued" || state === "sent" || state === "applied") &&
          (command.type === "row.create" || command.type === "row.setCells") &&
          peers.some(({ config }) => Object.hasOwn(command.payload.values ?? {}, config.twinPropertyId!)),
      ),
    );
    if (!edits.length) continue;
    const frames = yield* frameBodies(tx, scope.key, ["schema", ...edits.map(({ target }) => frameKey("row", target))]);
    const schema = frames.find((entry) => entry.type === "schema");
    if (!schema) continue;
    const rows = new Map(frames.flatMap((f) => (f.type === "row" ? [[f.row.id, f] as const] : [])));
    for (const { target, entries } of edits) {
      const prior = rows.get(target);
      const current = overlayRow(schema.properties, prior, entries, account);
      if (!current) continue;
      for (const prop of peers) {
        const name = prop.config.twinPropertyId!;
        const old = ids(prior?.row.values[name]);
        const next = ids(current.row.values[name]);
        for (const id of new Set([...old, ...next])) {
          const action = next.includes(id) ? (old.includes(id) ? undefined : "add") : "remove";
          if (!action) continue;
          let patch = changes.get(id);
          if (!patch) changes.set(id, (patch = Object.create(null) as Record<string, Links>));
          (patch[prop.id] ??= { add: [], remove: [], ...(holdsOne(prop) && { one: true as const }) })[action].push(target);
        }
      }
    }
  }
  return changes;
}
