/**
 * A File page's PDF outline (table of contents), as the native module reads it from the local file
 * (modules/study-ink/ios/PDFNavigation.swift `PDFOutlineNode`), turned into the rows of a list. Like the browser's
 * reader (apps/web/src/reader/SidePanel.tsx): the top level is open, deeper levels open on demand. The current
 * section's parents open by themselves so that it shows.
 */

export type NativeOutlineNode = {
  title: string;
  /** From 0; absent for an entry that goes nowhere in this file (a web link). */
  page?: number | null;
  /** The destination in page space, when the PDF names one. */
  x?: number | null;
  y?: number | null;
  children?: NativeOutlineNode[];
};

export type OutlineRow = {
  /** The path of indexes from the top, e.g. "0.2.1": stable for one file. */
  key: string;
  title: string;
  /** From 1 at the top. */
  level: number;
  page: number | null;
  x: number | null;
  y: number | null;
  parent: string | null;
  hasChildren: boolean;
};

const MAX_LEVEL = 12;

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The parsed native JSON; anything malformed is an empty outline rather than an error. */
export function parseOutline(json: string): NativeOutlineNode[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as NativeOutlineNode[]) : [];
  } catch {
    return [];
  }
}

/** Every entry in reading order, with its level and parent. */
export function outlineRows(nodes: readonly NativeOutlineNode[]): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const walk = (list: readonly NativeOutlineNode[], level: number, parent: string | null) => {
    list.forEach((node, index) => {
      if (!node || typeof node !== "object") return;
      const key = parent === null ? String(index) : `${parent}.${index}`;
      const children = level < MAX_LEVEL && Array.isArray(node.children) ? node.children : [];
      const page = num(node.page);
      rows.push({
        key,
        title: typeof node.title === "string" ? node.title.replace(/\s+/g, " ").trim() : "",
        level,
        page: page !== null && page >= 0 ? Math.floor(page) : null,
        x: num(node.x),
        y: num(node.y),
        parent,
        hasChildren: children.length > 0,
      });
      walk(children, level + 1, key);
    });
  };
  walk(nodes, 1, null);
  return rows;
}

/**
 * The section the page on screen is in: the last entry, in reading order, that starts on or before that page. Among
 * entries on the same page the last (deepest, latest) wins, as a reader expects from a heading further down the page.
 */
export function currentSection(rows: readonly OutlineRow[], page: number): string | null {
  let found: string | null = null;
  let best = -1;
  for (const row of rows) {
    if (row.page === null || row.page > page) continue;
    if (row.page >= best) {
      best = row.page;
      found = row.key;
    }
  }
  return found;
}

/** The keys of a row's parents, from the top. */
export function ancestors(rows: readonly OutlineRow[], key: string | null): string[] {
  if (key === null) return [];
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const out: string[] = [];
  for (let parent = byKey.get(key)?.parent ?? null; parent !== null; parent = byKey.get(parent)?.parent ?? null) out.unshift(parent);
  return out;
}

/**
 * The rows shown: the top level, and the children of every open row whose parents are open too. `toggled` holds the
 * rows the reader opened or closed against the default (top level open, the current section's parents open).
 */
export function visibleRows(rows: readonly OutlineRow[], toggled: ReadonlySet<string>, current: string | null): OutlineRow[] {
  const path = new Set(ancestors(rows, current));
  const open = (row: OutlineRow) => (row.level === 1 || path.has(row.key)) !== toggled.has(row.key);
  const shown = new Set<string>();
  const out: OutlineRow[] = [];
  for (const row of rows) {
    if (row.parent !== null && !shown.has(row.parent)) continue;
    out.push(row);
    if (row.hasChildren && open(row)) shown.add(row.key);
  }
  return out;
}

export function isOpen(row: OutlineRow, rows: readonly OutlineRow[], toggled: ReadonlySet<string>, current: string | null) {
  return (row.level === 1 || ancestors(rows, current).includes(row.key)) !== toggled.has(row.key);
}

/** Where a tap on an entry goes, for the native view (`goTo`); null for one that goes nowhere in the file. */
export function destination(row: OutlineRow, token: number): string | null {
  if (row.page === null) return null;
  return JSON.stringify({ token, page: row.page, ...(row.x !== null ? { x: row.x } : {}), ...(row.y !== null ? { y: row.y } : {}) });
}
