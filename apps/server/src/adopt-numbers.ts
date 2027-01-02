import type { CellValue } from "@nibloft/shared";
import { NEXT_NUMBER_MAX } from "@nibloft/shared/property-meanings";
import { ADOPT_NAMED_MAX, type AdoptCount, type AdoptNumbers, type KeyRefusal } from "@nibloft/shared/tracker-adopt";
import { and, eq, ne, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { databaseProperties, itemKeys, pages } from "./db/schema.js";
import { nextNumber, projectKey } from "./item-keys.js";
import type { FormerKey, KeptKey } from "./wished-keys.js";

/**
 * Which numbers the items of an adopted database keep (docs/TRACKER_CONTRACTS.md, "Using existing databases"). Worked out in one
 * place: the comparison shows it, and the step `numbers` does it. Two rules come before all others: an ID that has found an item
 * goes on finding the same one, and no item that is added later gets an ID that was there before.
 */

export interface NumberedRow {
  id: string;
  title: string;
  cells: Record<string, CellValue>;
  trashed: boolean;
  locked: boolean;
}

/** The number that a cell brings, for an item of a project with this key: 12, "12", "#12" and "WEB-12" are the same. */
function numberIn(value: CellValue | undefined, prefix: string): number | KeyRefusal {
  const text = textOf(value);
  const [, named, digits] = /^(?:(.+)-)?0*([1-9]\d*)$/.exec(text) ?? [];
  if (!digits || Number(digits) > NEXT_NUMBER_MAX) return "format";
  return named && named !== prefix ? "project" : Number(digits);
}
const textOf = (value: CellValue | undefined) =>
  String(value ?? "")
    .trim()
    .replace(/^#\s*/, "")
    .toUpperCase();
/** A whole ID that somebody wrote in the cell. */
function idIn(value: CellValue | undefined): { key: string; prefix: string; number: number } | undefined {
  const [, named, digits] = /^([^-]+)-0*([1-9]\d*)$/.exec(textOf(value)) ?? [];
  const prefix = projectKey(named);
  return prefix && Number(digits) <= NEXT_NUMBER_MAX ? { key: `${prefix}-${Number(digits)}`, prefix, number: Number(digits) } : undefined;
}

/** From here on a number can stand apart from the others of its project, and if there are no others. */
const STRAY = 1000;
const STRAY_ALONE = 100_000;
/**
 * The numbers that are far above the rest, from a date or a typing mistake: more than ten times the one before, and not more of them
 * than there are others. `numbers` in ascending order.
 */
export function strayNumbers(numbers: readonly number[]): readonly number[] {
  if (numbers.length && numbers[0]! >= STRAY_ALONE) return numbers;
  const at = numbers.findIndex((number, i) => i > 0 && number >= STRAY && number > 10 * numbers[i - 1]! && numbers.length - i <= i);
  return at < 0 ? [] : numbers.slice(at);
}

/** The keys a column has given out, with what it showed before its number until now: nobody else gets one of them. */
export function keysThere(db: DbLike, column: { id: string; config: { prefix?: string } } | undefined) {
  const held = new Map<string, { pageId: string | null; projectId: string | null }>();
  if (!column) return held;
  const all = db
    .select({ key: itemKeys.key, number: itemKeys.number, pageId: itemKeys.pageId, projectId: itemKeys.projectId })
    .from(itemKeys)
    .where(eq(itemKeys.propertyId, column.id))
    .all();
  for (const { key, pageId, projectId } of all) held.set(key, { pageId, projectId });
  const prefix = column.config.prefix?.toUpperCase();
  for (const { key, number, pageId } of prefix ? all : [])
    if (key === String(number) && !held.has(`${prefix}-${number}`)) held.set(`${prefix}-${number}`, { pageId, projectId: null });
  return held;
}

/**
 * What the IDs of the other databases of a space begin with, those in the trash included. A project with such a key would give its items
 * IDs that mean other items already.
 */
export function prefixesElsewhere(db: DbLike, workspaceId: string, columnId: string | undefined): Set<string> {
  const columns = db
    .select({ id: databaseProperties.id, config: databaseProperties.config })
    .from(databaseProperties)
    .innerJoin(pages, eq(pages.id, databaseProperties.databaseId))
    .where(and(eq(pages.workspaceId, workspaceId), eq(databaseProperties.type, "unique_id"), ne(databaseProperties.id, columnId ?? "")))
    .all();
  return new Set(
    columns.flatMap(({ id, config }) => {
      const { prefix, numberBy } = config as { prefix?: string; numberBy?: unknown };
      // Without "-": a number that the column shows with its own prefix.
      const found = db
        .selectDistinct({
          prefix: sql<string>`substr(${itemKeys.key}, 1, instr(${itemKeys.key}, '-') - 1)`,
          plain: sql<number>`instr(${itemKeys.key}, '-') = 0`,
        })
        .from(itemKeys)
        .where(eq(itemKeys.propertyId, id))
        .all();
      return found.flatMap((one) => (one.plain ? (prefix && !numberBy ? [prefix.toUpperCase()] : []) : [one.prefix]));
    }),
  );
}

interface Given {
  /** In the order in which they get numbers. */
  rows: readonly NumberedRow[];
  databaseId: string;
  /** The ID column that is there. */
  column?: { id: string; config: { prefix?: string } };
  /** The column whose numbers are kept. */
  from: string | null;
  /** The project that an item has, or is given before it gets its number. */
  projectOf: (row: NumberedRow) => string | undefined;
  /** The one that a locked item would have got. Its number waits for it. */
  waitsFor: (row: NumberedRow) => string | undefined;
  /** Those that can give IDs, and the key of each. One in the trash still gives them to the items it has. */
  projects: readonly { id: string; title: string; key: string; trashed?: boolean }[];
  /** Projects whose stray numbers aren't kept. */
  leaveOut: ReadonlySet<string>;
  elsewhere: ReadonlySet<string>;
}

/**
 * The numbers that items keep, by their project. Of two that claim one, the one in the trash gives way, and then the later one. Those
 * that can't keep theirs get the next number, as items without one do. An ID that isn't kept and is somebody's goes on finding them.
 */
export function planNumbers(db: DbLike, { rows, databaseId, column, from, projectOf, waitsFor, projects, leaveOut, elsewhere }: Given) {
  const held = keysThere(db, column);
  const keyOf = new Map(projects.map(({ id, key }) => [id, key]));
  const kept = new Map<string, KeptKey>();
  const former = new Map<string, FormerKey>();
  const refused: AdoptNumbers["refused"]["rows"] = [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const placeOf = (row: NumberedRow) => projectOf(row) ?? waitsFor(row);
  const ordered = from ? [...rows].sort((a, b) => Number(a.trashed) - Number(b.trashed)) : [];
  for (const row of ordered) {
    const value = row.cells[from!];
    const projectId = placeOf(row);
    const prefix = projectId && keyOf.get(projectId);
    if (value === undefined || value === null || value === "" || !prefix) continue;
    const number = numberIn(value, prefix);
    const key = `${prefix}-${number}`;
    const holder = held.get(key);
    const problem = typeof number === "string" ? number : holder && holder.pageId !== row.id ? "taken" : kept.has(key) ? "twice" : undefined;
    if (!problem) kept.set(key, { pageId: row.id, prefix, number: number as number, projectId, ...(!projectOf(row) && { waits: true as const }) });
    else if (!row.trashed) refused.push({ id: row.id, title: row.title, text: String(value), problem });
  }

  const ofProject = new Map<string, KeptKey[]>();
  for (const one of kept.values()) ofProject.set(one.projectId, [...(ofProject.get(one.projectId) ?? []), one]);
  const strays = new Map<string, KeptKey[]>();
  for (const [projectId, keys] of ofProject) {
    const numbers = new Set(strayNumbers(keys.map(({ number }) => number).sort((a, b) => a - b)));
    if (!numbers.size) continue;
    const found = keys.filter(({ number }) => numbers.has(number));
    strays.set(projectId, found);
    if (!leaveOut.has(projectId)) continue;
    for (const { pageId, prefix, number } of found) {
      kept.delete(`${prefix}-${number}`);
      former.set(`${prefix}-${number}`, { pageId, prefix, number });
    }
    ofProject.set(
      projectId,
      keys.filter((one) => !numbers.has(one.number)),
    );
  }
  // "WEB-12" in an item of another project, or of none: it is the old ID of this one, and of nobody else.
  for (const row of ordered) {
    const written = idIn(row.cells[from!]);
    if (written && !elsewhere.has(written.prefix) && ![held, kept, former].some((keys) => keys.has(written.key)))
      former.set(written.key, { pageId: row.id, prefix: written.prefix, number: written.number });
  }

  const has = new Set([...kept.values()].map(({ pageId }) => pageId));
  // A column that counted by project before gives an item back what it had there.
  const returns = new Set(
    [...held].flatMap(([key, { pageId, projectId }]) =>
      pageId && projectId && keyOf.get(projectId) === key.replace(/-\d+$/, "") ? [`${pageId} ${projectId}`] : [],
    ),
  );
  const without = new Map<string, number>();
  for (const row of rows) {
    const projectId = projectOf(row);
    if (projectId && !row.trashed && !has.has(row.id) && !returns.has(`${row.id} ${projectId}`)) without.set(projectId, (without.get(projectId) ?? 0) + 1);
  }
  const counts = projects.flatMap(({ id, title, key, trashed }): AdoptCount[] => {
    if (trashed) return [];
    const numbers = (ofProject.get(id) ?? []).map(({ number }) => number);
    const highest = numbers.length ? numbers.reduce((a, b) => Math.max(a, b)) : null;
    let next = Math.max(column ? nextNumber(db, databaseId, column.id, key).next : 1, (highest ?? 0) + 1);
    const free = () => {
      while ([held, kept, former].some((keys) => keys.has(`${key}-${next}`))) next++;
    };
    for (let left = without.get(id) ?? 0; left > 0; left--) (free(), next++);
    free();
    const stray = strays.get(id);
    const count: AdoptCount = {
      ...{ id, title, key, highest, next },
      ...(stray && {
        stray: {
          total: stray.length,
          rows: stray.slice(0, ADOPT_NAMED_MAX).map(({ pageId, number }) => ({
            id: pageId,
            title: byId.get(pageId)!.title,
            number,
            ...(byId.get(pageId)!.trashed && { where: "trash" as const }),
          })),
        },
      }),
    };
    return [count];
  });
  return { kept: [...kept.values()], former: [...former.values()], refused, counts };
}
