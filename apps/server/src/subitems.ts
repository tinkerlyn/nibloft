import { and, eq, inArray, sql } from "drizzle-orm";
import {
  MAX_CHAIN_DEPTH,
  daysBetween,
  dependencyProps,
  roleProperty,
  shiftDate,
  t,
  type CellValue,
  type DatabaseProperty,
  type DateValue,
} from "@nibloft/shared";
import { kindOfRole, LINK_KINDS } from "@nibloft/shared/link-kinds";
import { LINK_ROLES } from "@nibloft/shared/property-meanings";
import { pages } from "./db/schema.js";
import type { DbLike } from "./db/index.js";
import { HttpError } from "./http.js";
import { tidying } from "./row-changes.js";

/**
 * Links between the rows of one database: relations of a database to itself with a role. Here: refusing links that a
 * kind doesn't allow, and moving the rows a row blocks when its dates move. The kinds themselves are switched on and off
 * in link-kinds.ts. A sub-item leaves its previous parent through `syncTwin`, as the parent column takes one row.
 */

type Props = Record<string, CellValue>;

const idsOf = (props: Props | undefined, propId: string): string[] => {
  const v = props?.[propId];
  return Array.isArray(v) ? (v as string[]) : [];
};

/** The other column of a pair of columns with a role, which goes with it when it is deleted. "Related" has none. */
export function roleTwin(properties: DatabaseProperty[], prop: DatabaseProperty): DatabaseProperty | undefined {
  if (prop.type !== "relation" || !prop.config.role) return undefined;
  return properties.find((p) => p.id !== prop.id && p.id === prop.config.twinPropertyId && p.config.role);
}

const LOOP_ERRORS = { subItems: "error.subItemLoop", dependencies: "error.dependencyLoop", duplicates: "error.duplicateLoop" } as const;

/**
 * Refuses links of a row that its kinds don't allow: to itself, or closing a loop (a row inside its own sub-items, a task
 * that ends up waiting for itself). That a cell takes one entry is checked with its value (`validateValues`).
 */
export function checkRoleLinks(db: DbLike, databaseId: string, properties: DatabaseProperty[], rowId: string, values: Props) {
  for (const p of properties) {
    const role = p.type === "relation" ? p.config.role : undefined;
    const targets = role ? idsOf(values, p.id) : [];
    if (!role || !targets.length) continue;
    if (targets.includes(rowId)) throw new HttpError(400, "self_link", t("error.selfLink", { name: p.name }));
    if (LINK_ROLES[role].loops) continue;
    const kind = kindOfRole(role) as keyof typeof LOOP_ERRORS;
    const [one, other] = LINK_KINDS[kind].map((side) => roleProperty(properties, side));
    if (!one) continue;
    // Every loop that this write closes goes through the row. One column of the pair is followed for both.
    const loop =
      p.id === one.id
        ? reachable(db, databaseId, { one, other, rowId, values }, targets).has(rowId)
        : ((above) => targets.some((id) => above.has(id)))(reachable(db, databaseId, { one, other, rowId, values }, [rowId]));
    if (loop) throw new HttpError(400, "link_loop", t(LOOP_ERRORS[kind]));
  }
}

interface LinksOnceWritten {
  /** The column followed, and the one on the other side. */
  one: DatabaseProperty;
  other: DatabaseProperty | undefined;
  /** The row being written, and its new cells. */
  rowId: string;
  values: Props;
}

/** These rows and all that can be reached from them by the links of a column, as they are once the row is written. */
function reachable(db: DbLike, databaseId: string, { one, other, rowId, values }: LinksOnceWritten, from: string[]): Set<string> {
  const seen = new Set(from);
  const sources = other && other.id in values ? new Set(idsOf(values, other.id)) : undefined;
  for (let wave = from; wave.length; ) {
    // From the ids to the rows: SQLite would otherwise read the whole database for each wave.
    const rows = db.all<{ id: string; links: string | null }>(sql`
      SELECT p.id, json_extract(p.props, ${`$."${one.id}"`}) AS links FROM json_each(${JSON.stringify(wave)}) j CROSS JOIN pages p
      WHERE p.id = j.value AND p.parent_id = ${databaseId} AND p.kind = 'row' AND p.template = 0 AND p.deleted_at IS NULL
    `);
    const stored = new Map(rows.map((r) => [r.id, r.links ? (JSON.parse(r.links) as string[]) : []]));
    const next = new Set<string>();
    for (const id of wave) {
      let links = id === rowId && one.id in values ? idsOf(values, one.id) : (stored.get(id) ?? []);
      // Written from the other side: these rows link to the row from now on, and no others.
      if (sources && id !== rowId) links = [...links.filter((x) => x !== rowId), ...(sources.has(id) ? [rowId] : [])];
      for (const x of links) if (!seen.has(x)) next.add(x);
    }
    wave = [...next];
    for (const id of wave) seen.add(id);
  }
  return seen;
}

const endDay = (v: CellValue | undefined): string | null => {
  if (!v || typeof v !== "object" || Array.isArray(v) || !("start" in v)) return null;
  const d = v as DateValue;
  return (d.end || d.start).slice(0, 10);
};

/**
 * When "move the rows it blocks" is on and a row's date moved, the rows it blocks (and the rows they block, and so
 * on) move by as many days, so the gaps between them stay. Each row moves once. Returns the ids of the rows moved.
 *
 * `movable`: which rows whoever moved the date may change, if not all. Another one stays where it is, and with it what waits for it.
 * A row that moved because of a hidden one in between would tell of that one.
 */
export function shiftDependents(
  db: DbLike,
  databaseId: string,
  properties: DatabaseProperty[],
  rowId: string,
  before: Props,
  after: Props,
  movable: () => ((rowId: string) => boolean) | undefined = () => undefined,
): string[] {
  return tidying("date_shift", () => moveDates(db, databaseId, properties, rowId, before, after, movable));
}

function moveDates(
  db: DbLike,
  databaseId: string,
  properties: DatabaseProperty[],
  rowId: string,
  before: Props,
  after: Props,
  movable: () => ((rowId: string) => boolean) | undefined,
): string[] {
  const deps = dependencyProps(properties);
  if (!deps?.blocks.config.shiftDependents) return [];
  const moved: string[] = [];
  for (const date of properties.filter((p) => p.type === "date")) {
    const from = endDay(before[date.id]);
    const to = endDay(after[date.id]);
    if (!from || !to || from === to) continue;
    const days = daysBetween(from, to);
    const mayMove = movable();
    const seen = new Set([rowId]);
    let wave = idsOf(after, deps.blocks.id);
    for (let depth = 0; wave.length && depth < MAX_CHAIN_DEPTH; depth++) {
      const nextWave: string[] = [];
      const found = db
        .select({ id: pages.id, props: pages.props })
        .from(pages)
        .where(
          and(
            inArray(
              pages.id,
              wave.filter((id) => !seen.has(id)),
            ),
            eq(pages.parentId, databaseId),
          ),
        )
        .all();
      for (const r of found) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        if (mayMove && !mayMove(r.id)) continue;
        const props = { ...(r.props ?? {}) } as Props;
        const v = props[date.id] as DateValue | undefined;
        if (v?.start) {
          props[date.id] = { start: shiftDate(v.start, days), end: v.end ? shiftDate(v.end, days) : null };
          db.update(pages).set({ props, updatedAt: new Date() }).where(eq(pages.id, r.id)).run();
          if (!moved.includes(r.id)) moved.push(r.id);
        }
        nextWave.push(...idsOf(props, deps.blocks.id));
      }
      wave = nextWave;
    }
  }
  return moved;
}
