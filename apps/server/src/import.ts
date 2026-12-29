import { randomUUID } from "node:crypto";
import { and, eq, isNull, placeholder } from "drizzle-orm";
import {
  controllingColumn,
  hasConditions,
  namedOption,
  OPTION_COLORS,
  type CellValue,
  type DatabaseProperty,
  type OfferContext,
  type PropertyConfig,
  type PropertyType,
  type SelectOption,
} from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { parseDate, parseNumber, TRUE_WORDS } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages, users } from "./db/schema.js";

export const IMPORT_MAX_ROWS = 5000;
/** Columns an import creates; what the ones after them hold goes together in one more, as lines of text. */
export const IMPORT_MAX_COLUMNS = 1000;

// prettier-ignore
const BOOLEAN_WORDS = new Set([
  "oui", "non", "yes", "no", "true", "false", "vrai", "faux", "ja", "nein", "wahr", "falsch",
  "sí", "si", "verdadero", "falso", "vero", "✓", "✔",
]);

/** Parses CSV (RFC 4180), guessing the separator (",", ";" from French spreadsheets, or tab). */
export const parseCsv = (text: string): string[][] => parseCsvLines(text).map(({ cells }) => cells);

/** With the number each line has in a spreadsheet, from 1: empty lines count, line breaks inside a cell don't. */
export function parseCsvLines(text: string): { cells: string[]; line: number }[] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const count = (c: string) => firstLine.split(c).length;
  const sep = [",", ";", "\t"].reduce((best, c) => (count(c) > count(best) ? c : best), ",");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') ((field += '"'), i++);
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === sep) (row.push(field), (field = ""));
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      ((row = []), (field = ""));
    } else field += c;
  }
  if (field !== "" || row.length) (row.push(field), rows.push(row));
  return rows.map((cells, i) => ({ cells, line: i + 1 })).filter(({ cells }) => cells.some((f) => f.trim() !== ""));
}

const IMPORTABLE = new Set([
  "title",
  "text",
  "number",
  "currency",
  "percent",
  "date",
  "select",
  "status",
  "multi_select",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "relation",
]);

export interface ImportPlan {
  /** Columns to create (as text), by header index. */
  /** Columns to create, by header index, typed after their values (number, amount, date, checkbox or text). */
  newColumns: { index: number; name: string; type: PropertyType; config: PropertyConfig }[];
  ignored: string[];
  /** Options added to select columns, by property id. */
  options: Map<string, SelectOption[]>;
  rows: { title: string; values: Record<string, CellValue> }[];
  /** Cells longer than their column takes, cut there: the row's number from 0, the column's name, the cell's length and the most it takes. */
  cut: { row: number; column: string; length: number; most: number }[];
  /** Cells that name several people or rows for a column that takes one: the row's number from 0, the column's name. */
  several: { row: number; column: string }[];
  /** With `keepKeys`: the ID columns the file has a column for, and what it says in them: the row's number from 0, the text. */
  keys: { column: DatabaseProperty; cells: { row: number; key: string }[] }[];
}

/** Adds the rows or the pages of an import one by one. Prepared once: preparing it takes longer than running it. */
export function preparePageInsert(tx: DbLike, kind: "page" | "row", workspaceId: string, createdBy: string) {
  const [id, parentId, title, icon, position] = ["id", "parentId", "title", "icon", "position"].map((name) => placeholder(name));
  // An empty value given to a placeholder of a JSON column is stored as the text "null".
  const props = kind === "row" ? placeholder("props") : null;
  const insert = tx.insert(pages).values({ id, workspaceId, parentId, kind, title, icon, position, createdBy, props }).prepare();
  return (page: { id: string; parentId: string | null; title: string; icon: string | null; position: number; props?: Record<string, CellValue> }) =>
    insert.run({ ...page });
}

/**
 * Turns CSV rows into row values for a database. Columns are matched by name; when no column has the
 * title column's name, the first one is the title. Unknown options are created; people and related
 * rows are found by name (unknown ones are left out). With `createColumns`, a second column of the same name and cells
 * without a column name get columns of their own, unless `namedOnly`.
 */
export function planImport(
  db: DbLike,
  properties: DatabaseProperty[],
  csv: string[][],
  /**
   * canLink: whether the user may fill a relation column (sees the other database, may edit it for two-way links).
   * namedOnly: a second column of the same name and cells without a column name are ignored and named as such.
   * keepKeys: what the file says in ID columns are the keys its rows are to have. Otherwise these columns are ignored. Either
   * way, when it is said, such a column isn't taken for the title. Left out, the first column can be: the iPad app expects it.
   * sent: the columns with the options this person gets. No other is found by its name.
   */
  opts: { createColumns: boolean; namedOnly?: boolean; keepKeys?: boolean; sent?: DatabaseProperty[]; canLink: (prop: DatabaseProperty) => boolean },
): ImportPlan {
  const [header = [], ...lines] = csv;
  const byName = new Map(properties.map((p) => [p.name.trim().toLowerCase(), p]));
  const title = properties.find((p) => p.type === "title")!;
  const titleIndex = header.findIndex((h) => h.trim().toLowerCase() === title.name.trim().toLowerCase());
  const plan: ImportPlan = { newColumns: [], ignored: [], options: new Map(), rows: [], cut: [], several: [], keys: [] };
  const known = (h: string) => byName.get(h.trim().toLowerCase());
  const isId = (h: string) => known(h)?.type === "unique_id";
  let titleAt = Math.max(titleIndex, 0);
  if (titleIndex < 0 && opts.keepKeys !== undefined && isId(header[0] ?? "")) {
    // "ID, Status, Summary": the first column that is none of the database's, else the first that holds no keys.
    const other = header.findIndex((h) => h.trim() && !known(h));
    titleAt = Math.max(other >= 0 ? other : header.findIndex((h) => !isId(h)), 0);
  }
  const imported = lines.slice(0, IMPORT_MAX_ROWS);

  const names = header.map((h) => h.trim());
  // Columns without a name: those with something in them are known by their number.
  for (const line of imported) for (let i = 0; i < line.length; i++) if (!names[i] && i !== titleAt && line[i]!.trim()) names[i] = `#${i + 1}`;
  const taken = new Set<DatabaseProperty>();
  const copies = new Map<string, number>();
  /** A name no other column has, of 100 characters at most: "Name (2)" for the second "Name". */
  const freeName = (name: string) => {
    let free = name.slice(0, 100);
    for (let n = copies.get(name.toLowerCase()) ?? 1; byName.has(free.toLowerCase());) {
      copies.set(name.toLowerCase(), ++n);
      free = `${name.slice(0, 90)} (${n})`;
    }
    return free;
  };
  const targets: (DatabaseProperty | "new" | "rest" | null)[] = Array.from(names, (name, i) => {
    if (i === titleAt) return title;
    if (!name) return null;
    const prop = byName.get(name.toLowerCase());
    if (prop && prop.type !== "title" && !taken.has(prop)) {
      taken.add(prop);
      if (IMPORTABLE.has(prop.type)) return prop;
      if (opts.keepKeys && prop.type === "unique_id") {
        plan.keys.push({ column: prop, cells: [] });
        return prop;
      }
      plan.ignored.push(prop.name);
      return null;
    }
    if (!opts.createColumns || (opts.namedOnly && (!header[i]?.trim() || byName.has(name.toLowerCase())))) {
      plan.ignored.push(name);
      return null;
    }
    if (plan.newColumns.length > IMPORT_MAX_COLUMNS) return "rest";
    const rest = plan.newColumns.length === IMPORT_MAX_COLUMNS;
    const free = freeName(rest ? `#${i + 1}…` : name);
    if (!rest) names[i] = free;
    plan.newColumns.push({ index: i, name: free, type: "text", config: {} });
    for (const known of [name, free]) byName.set(known.toLowerCase(), title);
    return rest ? "rest" : "new";
  });

  // People and related rows, found by name.
  let people: Map<string, string> | null = null;
  const personId = (name: string) => {
    people ??= new Map(
      db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .all()
        .flatMap((u) => [
          [u.name.toLowerCase(), u.id],
          [u.email.toLowerCase(), u.id],
        ]),
    );
    return people.get(name.toLowerCase());
  };
  const relatedRows = new Map<string, Map<string, string>>();
  const relatedId = (prop: DatabaseProperty, name: string) => {
    const dbId = prop.config.databaseId;
    if (!dbId || !opts.canLink(prop)) return undefined;
    let map = relatedRows.get(dbId);
    if (!map) {
      const rows = db
        .select({ id: pages.id, title: pages.title })
        .from(pages)
        .where(and(eq(pages.parentId, dbId), eq(pages.kind, "row"), eq(pages.template, false), isNull(pages.deletedAt)))
        .all();
      relatedRows.set(dbId, (map = new Map(rows.reverse().map((r) => [r.title.trim().toLowerCase(), r.id]))));
    }
    return map.get(name.toLowerCase());
  };
  const offeredByRow = new Set(properties.filter(hasConditions));
  /** Ids of a column's options, by name in lower case. */
  const optionIds = new Map<string, Map<string, string>>();
  /** Options with a condition are looked up for the row they are for (`offered`): several may have the same name. */
  const option = (prop: DatabaseProperty, name: string, offered?: OfferContext) => {
    const found = offered && namedOption(opts.sent?.find((p) => p.id === prop.id) ?? prop, name, offered);
    if (found) return found.id;
    let list = plan.options.get(prop.id);
    if (!list) plan.options.set(prop.id, (list = [...(prop.config.options ?? [])]));
    let ids = optionIds.get(prop.id);
    // Reversed: of two options with the same name, the first one is kept.
    if (!ids)
      optionIds.set(prop.id, (ids = new Map((offeredByRow.has(prop) ? [] : list).map((o): [string, string] => [o.name.toLowerCase(), o.id]).reverse())));
    let id = ids.get(name.toLowerCase());
    if (!id) {
      const o = { id: randomUUID().slice(0, 8), name: name.slice(0, 100), color: OPTION_COLORS[list.length % OPTION_COLORS.length]! };
      list.push(o);
      id = o.id;
      const key = o.name.toLowerCase();
      if (!ids.has(key)) ids.set(key, id);
    }
    return id;
  };
  const split = (s: string) => [
    ...new Set(
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];

  /** The cells of each new column, by its index. */
  const cells = new Map<number, { row: number; raw: string }[]>(plan.newColumns.map((c) => [c.index, []]));
  const restColumn = plan.newColumns[IMPORT_MAX_COLUMNS];
  const cutAt = (raw: string, most: number, column: string) => {
    if (raw.length > most) plan.cut.push({ row: plan.rows.length, column, length: raw.length, most });
    return raw.slice(0, most);
  };
  for (const line of imported) {
    const values: Record<string, CellValue> = {};
    let rowTitle = "";
    const rest: string[] = [];
    const later: { target: DatabaseProperty; raw: string }[] = [];
    // The cells the row has, and not the columns: a wide header above short rows is read once.
    for (let i = 0; i < line.length; i++) {
      const target = targets[i];
      const raw = line[i]!.trim();
      if (!target || !raw) continue;
      if (target === "rest") rest.push(`${names[i]}: ${raw}`);
      else if (target === "new") cells.get(i)!.push({ row: plan.rows.length, raw: cutAt(raw, 20000, names[i]!) });
      else if (target.type === "unique_id") {
        plan.keys.find(({ column }) => column === target)!.cells.push({ row: plan.rows.length, key: raw });
      } else if (offeredByRow.has(target)) later.push({ target, raw });
      else {
        const value = convert(target, raw);
        if (target.type === "title") rowTitle = String(value ?? "");
        else if (value !== null) values[target.id] = value;
      }
    }
    // Once the row is known, and those that the options of another depend on first.
    const waits = ({ target }: { target: DatabaseProperty }) => later.some((other) => other.target.id === controllingColumn(target, properties));
    for (const { target, raw } of [...later.filter((cell) => !waits(cell)), ...later.filter(waits)]) {
      const value = convert(target, raw, { properties, values });
      if (value !== null) values[target.id] = value;
    }
    if (rest.length) cells.get(restColumn!.index)!.push({ row: plan.rows.length, raw: cutAt(rest.join("\n"), 20000, restColumn!.name) });
    plan.rows.push({ title: rowTitle, values });
  }
  // New columns take the type their values share.
  for (const c of plan.newColumns) {
    const own = cells.get(c.index)!;
    const raws = own.map(({ raw }) => raw);
    const every = (test: (v: string) => boolean) => raws.length > 0 && raws.every(test);
    if (every((v) => parseNumber(v) !== null)) {
      Object.assign(
        c,
        raws.some((v) => /[€$£]/.test(v))
          ? {
              type: "currency",
              config: { currency: raws.some((v) => v.includes("$")) ? "USD" : raws.some((v) => v.includes("£")) ? "GBP" : "EUR", decimals: 2 },
            }
          : { type: "number" },
      );
    } else if (every((v) => BOOLEAN_WORDS.has(v.toLowerCase()))) c.type = "checkbox";
    else if (every((v) => !!parseDate(v.split(/→|->/)[0]!))) c.type = "date";
    const prop = { id: `new:${c.index}`, name: c.name, type: c.type, config: c.config, position: 0 } as DatabaseProperty;
    for (const { row, raw } of own) plan.rows[row]!.values[prop.id] = c.type === "text" ? raw : convert(prop, raw);
  }
  return plan;

  function checked(prop: DatabaseProperty, found: string[]): CellValue {
    const ids = [...new Set(found)];
    if (ids.length > 1 && holdsOne(prop)) plan.several.push({ row: plan.rows.length, column: prop.name });
    return ids.length ? ids : null;
  }

  function convert(prop: DatabaseProperty, raw: string, offered?: OfferContext): CellValue {
    switch (prop.type) {
      case "title":
        return cutAt(raw, 500, prop.name);
      case "text":
      case "url":
      case "email":
      case "phone":
        return cutAt(raw, prop.type === "text" ? 20000 : 2000, prop.name);
      case "number":
      case "currency":
      case "percent":
        return parseNumber(raw);
      case "checkbox":
        return TRUE_WORDS.has(raw.toLowerCase());
      case "date": {
        const [start, end] = raw.split(/→|->/).map(parseDate);
        return start ? { start, end: end ?? null } : null;
      }
      case "select":
      case "status":
        return option(prop, raw, offered);
      case "multi_select":
        return split(raw).map((n) => option(prop, n, offered));
      case "person": {
        const ids = split(raw)
          .map(personId)
          .filter((x): x is string => !!x);
        return checked(prop, ids);
      }
      case "relation": {
        const ids = split(raw)
          .map((n) => relatedId(prop, n))
          .filter((x): x is string => !!x);
        return checked(prop, ids);
      }
      default:
        return null;
    }
  }
}
