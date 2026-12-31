import { atLeast, COMPUTED_TYPES, type DatabaseProperty, type DatabaseViewInfo } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { sql } from "drizzle-orm";
import { storedPresentation } from "./stored-presentation.js";
import { threadsGiven } from "./comments.js";
import { readPart, viewsDiffer } from "./database-part.js";
import { canReadAs, columnsToCompute, listProperties, listViews, storedInputs, toProperty, toViewInfo } from "./databases.js";
import type { Db } from "./db/index.js";
import type { Edit, LiveEvent } from "./events.js";
import {
  databaseAccess,
  databasesWithProjects,
  getChain,
  getPageChains,
  historyStart,
  isTrashed,
  kept,
  pageRolesForReaders,
  pageRolesFromChains,
  projectReaders,
  projectsOfRows,
  sharedAmong,
  untrashed,
} from "./permissions.js";

/**
 * What is told, by live events, to the people who read a part of a database through its access column
 * (docs/TRACKER_CONTRACTS.md, "Access to rows"). A message holds nothing but the id of the database, and still says that
 * something happened. So it goes only to those for whom something changed that they may see: a hidden item, column, view or
 * comment that changes, comes or goes is told to nobody but the people who can see it.
 *
 * Those who read the whole database are told by events.ts, as of any other. That part does nothing here while no database has an access column: its
 * triggers then only look into an empty table.
 */

/** The edits that made a change, or null when something else made it too (events.ts, `answeredTo`). */
type Edits = Set<Edit> | null;
/** Of a burst that shows people the whole past of more items, nobody is told: they see it the next time they look. */
const MAX_OPENED = 20;

/** What a row held before, as far as it matters who can read the change: a cell may name rows that somebody can't. */
interface CellChange {
  edits: Edits;
  /** Something changed that everybody sees who can read the row: its title, icon or cover, or it went to the trash or came back. */
  shown: boolean;
  /** Its cells as they were. Not there: the same as now. */
  cells?: Record<string, unknown>;
}
interface RowChange extends CellChange {
  /** Where it stood among the others. Not there: the same as now. Making room for another row moves it too. */
  position?: number;
  /** It was changed, and not only its project written anew. */
  changed: boolean;
  /** Made in this burst: whoever can read it has never seen it elsewhere. */
  made: boolean;
  /** The project it belonged to before, null for none. Not there: the same as now. */
  was?: string | null;
}
interface DatabaseChange {
  rows: Map<string, RowChange>;
  /** The columns and views as they were before; null: they weren't there. */
  columns: Map<string, DatabaseProperty | null>;
  views: Map<string, { page: string; block: string; before: DatabaseViewInfo | null }>;
  /** Of the title, the icon or the lock. */
  itself: boolean;
  /** Projects that changed: their names stand in the column of their items, and rollups there read their cells. */
  projects: Map<string, CellChange>;
  /** Of everything but the rows. */
  edits: Edits;
}
interface CommentChange {
  /** When the newest of the comments that changed was written, and by whom each was. */
  newest: number;
  authors: Set<string>;
  threads: Set<string>;
}
type Tell = (userId: string, event: LiveEvent, edits?: Edits) => void;

const values = <T>(map: Map<string, T>, key: string, make: () => T) => {
  let value = map.get(key);
  if (value === undefined) map.set(key, (value = make()));
  return value;
};
/** A list as it was, from what it is and what is known of the entries that changed. */
const before = <T extends { id: string; position: number }>(now: T[], changed: Iterable<[string, T | null]>) => {
  const list = new Map(now.map((entry) => [entry.id, entry]));
  for (const [id, was] of changed) {
    if (was) list.set(id, was);
    else list.delete(id);
  }
  return [...list.values()].sort((a, b) => a.position - b.position);
};
const once = <T>(make: () => T) => {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `wake`: has `deliver` called soon. `edit`: the one being answered, if it is of this database. `max`: as many edits a message names. */
export function createPartEvents(db: Db, { wake, edit, max }: { wake: () => void; edit: (databaseId: string) => Edit | null; max: number }) {
  const sqlite = db.$client;
  const databases = new Map<string, DatabaseChange>();
  // Pages that went to the trash or came back, or went to another space, with all below them; and projects that may have become none, or one.
  const carried = new Set<string>();
  const placedProjects = new Set<string>();
  // Databases that got or lost an access column, with the database of the projects.
  const accessChanged = new Map<string, Set<string>>();
  const opened = new Set<string>();
  const commented = new Map<string, CommentChange>();

  const changeOf = (databaseId: string) =>
    values<DatabaseChange>(databases, databaseId, () => ({
      rows: new Map(),
      columns: new Map(),
      views: new Map(),
      itself: false,
      projects: new Map(),
      edits: new Set(),
    }));
  const withEdit = (edits: Edits, databaseId: string): Edits => {
    const made = edit(databaseId);
    return made && edits && edits.size < max ? edits.add(made) : null;
  };
  const other = (databaseId: string) => {
    const change = changeOf(databaseId);
    change.edits = withEdit(change.edits, databaseId);
    return change;
  };
  const rowOf = (databaseId: string, rowId: string) =>
    values<RowChange>(changeOf(databaseId).rows, rowId, () => ({ edits: new Set(), shown: false, changed: false, made: false }));
  const note = (change: CellChange, databaseId: string, shown: number, cells: string | null) => {
    change.edits = withEdit(change.edits, databaseId);
    if (shown) change.shown = true;
    if (cells !== null) change.cells ??= JSON.parse(cells) as Record<string, unknown>;
  };

  const noted: Record<string, (...given: never[]) => void> = {
    made(databaseId: string, rowId: string) {
      const row = rowOf(databaseId, rowId);
      note(row, databaseId, 1, null);
      row.changed = row.made = true;
    },
    // `cells`, `position`: what it had before, or null if that is the same.
    row(databaseId: string | null, rowId: string | null, shown: number, cells: string | null, position: number | null) {
      if (!databaseId || !rowId) return;
      const row = rowOf(databaseId, rowId);
      note(row, databaseId, shown, cells);
      row.changed = true;
      if (position !== null) row.position ??= position;
    },
    // Written by the triggers of row-scopes.ts, in the statement that changes the row. The first is what was before.
    pointer(databaseId: string, rowId: string, project: string | null) {
      const row = rowOf(databaseId, rowId);
      if (row.was === undefined) row.was = project;
    },
    itself(databaseId: string) {
      other(databaseId).itself = true;
    },
    column(databaseId: string, id: string, name: string | null, type: string, config: string, position: number) {
      const { columns } = other(databaseId);
      if (!columns.has(id))
        columns.set(id, name === null ? null : toProperty({ id, name, type, config: JSON.parse(config), position } as Parameters<typeof toProperty>[0]));
    },
    view(databaseId: string, id: string, page: string, block: string, name: string | null, type: string, config: string, position: number) {
      const { views } = other(databaseId);
      if (!views.has(id))
        views.set(id, {
          page,
          block,
          before: name === null ? null : toViewInfo({ id, name, type, config: JSON.parse(config), position } as Parameters<typeof toViewInfo>[0]),
        });
    },
    project(databaseId: string, rowId: string, shown: number, cells: string | null) {
      note(
        values(changeOf(databaseId).projects, rowId, () => ({ edits: new Set<Edit>(), shown: false })),
        databaseId,
        shown,
        cells,
      );
    },
    carried(pageId: string) {
      carried.add(pageId);
    },
    placed(rowId: string) {
      placedProjects.add(rowId);
    },
    access(databaseId: string, projectsId: string) {
      values(accessChanged, databaseId, () => new Set<string>()).add(projectsId);
    },
    opened(rowId: string) {
      opened.add(rowId);
    },
    comment(pageId: string, at: number, author: string) {
      const change = values(commented, pageId, () => ({ newest: 0, authors: new Set<string>(), threads: new Set<string>() }));
      change.newest = Math.max(change.newest, at);
      change.authors.add(author);
    },
    thread(pageId: string, threadId: string) {
      values(commented, pageId, () => ({ newest: 0, authors: new Set<string>(), threads: new Set<string>() })).threads.add(threadId);
    },
  };
  sqlite.function("nibloft_part_changed", { deterministic: false, varargs: true }, (kind: string, ...given: unknown[]) => {
    (noted[kind] as (...given: unknown[]) => void)(...given);
    wake();
    return null;
  });

  const differ = (columns: string[]) => `(${columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ")})`;
  const followed = (id: string) => `EXISTS (SELECT 1 FROM main.access_columns WHERE database_id = ${id})`;
  const tell = (kind: string, ...given: string[]) => `SELECT nibloft_part_changed('${kind}'${given.map((value) => `, ${value}`).join("")})`;
  const cells = ["title", "icon", "cover", "cover_position", "props", "position", "parent_id", "deleted_at", "template"];
  const shownChanged = differ([...cells.filter((name) => name !== "props" && name !== "position"), "kind"]);
  const was = (column: string) => `CASE WHEN OLD.${column} IS NOT NEW.${column} THEN coalesce(OLD.${column}, '{}') END`;
  const own = ["title", "icon", "locked", "default_template_id"];
  const parts = { column: { table: "database_properties", place: "" }, view: { table: "database_views", place: ", #.owner_page_id, #.owner_block_id" } };
  const shown = ["name", "type", "config", "position"];
  const live = "(OLD.deleted_at IS NULL OR NEW.deleted_at IS NULL)";
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS part_row_insert AFTER INSERT ON main.pages WHEN NEW.kind = 'row' AND ${followed("NEW.parent_id")}
      BEGIN ${tell("made", "NEW.parent_id", "NEW.id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_row_update AFTER UPDATE OF ${cells}, kind ON main.pages
      WHEN 'row' IN (OLD.kind, NEW.kind) AND ${live} AND ${differ([...cells, "kind"])}
        AND EXISTS (SELECT 1 FROM main.access_columns WHERE database_id IN (OLD.parent_id, NEW.parent_id))
      BEGIN ${tell("row", "OLD.parent_id", "OLD.id", shownChanged, was("props"), was("position"))},
        nibloft_part_changed('row', CASE WHEN NEW.parent_id IS NOT OLD.parent_id THEN NEW.parent_id END, NEW.id, 1, NULL, NULL); END;
    -- Before: what it points to goes with it.
    CREATE TEMP TRIGGER IF NOT EXISTS part_row_delete BEFORE DELETE ON main.pages WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL AND ${followed("OLD.parent_id")}
      BEGIN ${tell("row", "OLD.parent_id", "OLD.id", "1", "NULL", "NULL")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_scope_insert AFTER INSERT ON main.row_scopes BEGIN ${tell("pointer", "NEW.database_id", "NEW.row_id", "NULL")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_scope_delete AFTER DELETE ON main.row_scopes BEGIN ${tell("pointer", "OLD.database_id", "OLD.row_id", "OLD.scope_row_id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_history_opened AFTER UPDATE OF since ON main.row_scopes WHEN OLD.since <> 0 AND NEW.since = 0
      BEGIN ${tell("opened", "NEW.row_id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_database_update AFTER UPDATE OF ${own} ON main.pages WHEN NEW.kind = 'database' AND ${differ(own)} AND ${followed("NEW.id")}
      BEGIN SELECT CASE WHEN ${differ(["title", "icon", "locked"])} THEN nibloft_part_changed('itself', NEW.id) END,
        -- Whoever may read the template that new items begin with, or began with, hears of it as of a change to that template.
        CASE WHEN OLD.default_template_id IS NOT NEW.default_template_id THEN nibloft_part_changed('row', NEW.id, OLD.default_template_id, 1, NULL, NULL) END,
        CASE WHEN OLD.default_template_id IS NOT NEW.default_template_id THEN nibloft_part_changed('row', NEW.id, NEW.default_template_id, 1, NULL, NULL) END; END;
    ${Object.entries(parts)
      .map(([kind, { table, place }]) => {
        const of = (row: string, was: string) => `BEGIN ${tell(kind, `${row}.database_id`, `${row}.id${place.replaceAll("#", row)}`, was)}; END;`;
        const old = "OLD.name, OLD.type, OLD.config, OLD.position";
        const none = "NULL, NULL, NULL, NULL";
        // A view of the database itself is shown to nobody who has only a part of it.
        const when = (row: string) => `${followed(`${row}.database_id`)}${kind === "view" ? ` AND ${row}.owner_page_id IS NOT NULL` : ""}`;
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS part_${kind}_insert AFTER INSERT ON main.${table} WHEN ${when("NEW")} ${of("NEW", none)}
    CREATE TEMP TRIGGER IF NOT EXISTS part_${kind}_update AFTER UPDATE OF ${shown} ON main.${table} WHEN ${differ(shown)} AND ${when("NEW")} ${of("NEW", old)}
    CREATE TEMP TRIGGER IF NOT EXISTS part_${kind}_delete AFTER DELETE ON main.${table} WHEN ${when("OLD")} ${of("OLD", old)}`;
      })
      .join("")}
    CREATE TEMP TRIGGER IF NOT EXISTS part_project_update AFTER UPDATE OF title, icon, props ON main.pages
      WHEN NEW.kind = 'row' AND NEW.deleted_at IS NULL AND ${differ(["title", "icon", "props"])}
        AND EXISTS (SELECT 1 FROM main.access_columns WHERE scope_database_id = NEW.parent_id)
      BEGIN SELECT nibloft_part_changed('project', database_id, NEW.id, ${differ(["title", "icon"])}, ${was("props")}) FROM main.access_columns WHERE scope_database_id = NEW.parent_id; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_project_placed AFTER UPDATE OF deleted_at, parent_id, workspace_id, template, kind ON main.pages
      WHEN 'row' IN (OLD.kind, NEW.kind) AND ${differ(["deleted_at", "parent_id", "workspace_id", "template", "kind"])}
        AND EXISTS (SELECT 1 FROM main.access_columns WHERE scope_database_id IN (OLD.parent_id, NEW.parent_id))
      BEGIN ${tell("placed", "NEW.id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_page_carried AFTER UPDATE OF deleted_at, workspace_id ON main.pages
      WHEN NEW.kind <> 'block' AND ${differ(["deleted_at", "workspace_id"])} AND EXISTS (SELECT 1 FROM main.access_columns)
      BEGIN ${tell("carried", "NEW.id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_access_insert AFTER INSERT ON main.access_columns BEGIN ${tell("access", "NEW.database_id", "NEW.scope_database_id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_access_delete AFTER DELETE ON main.access_columns BEGIN ${tell("access", "OLD.database_id", "OLD.scope_database_id")}; END;
    -- Which comments changed: events.ts tells of each page that some did, and asks givenComments about those who came to it later.
    ${(["INSERT", "UPDATE", "DELETE"] as const)
      .map((op) => {
        const row = op === "DELETE" ? "OLD" : "NEW";
        return `
    CREATE TEMP TRIGGER IF NOT EXISTS part_comment_${op.toLowerCase()} AFTER ${op} ON main.comments WHEN EXISTS (SELECT 1 FROM main.row_scopes)
      BEGIN SELECT nibloft_part_changed('comment', page_id, ${row}.created_at, ${row}.author_id) FROM main.comment_threads WHERE id = ${row}.thread_id; END;`;
      })
      .join("")}
    ${(["INSERT", "DELETE"] as const)
      .map(
        (op) => `
    CREATE TEMP TRIGGER IF NOT EXISTS part_reaction_${op.toLowerCase()} AFTER ${op} ON main.comment_reactions WHEN EXISTS (SELECT 1 FROM main.row_scopes)
      BEGIN SELECT nibloft_part_changed('comment', t.page_id, c.created_at, c.author_id)
        FROM main.comments c JOIN main.comment_threads t ON t.id = c.thread_id WHERE c.id = ${op === "DELETE" ? "OLD" : "NEW"}.comment_id; END;`,
      )
      .join("")}
    CREATE TEMP TRIGGER IF NOT EXISTS part_thread_update AFTER UPDATE OF resolved_at, anchor_start, anchor_end, quote ON main.comment_threads
      WHEN ${differ(["resolved_at", "anchor_start", "anchor_end", "quote"])} AND EXISTS (SELECT 1 FROM main.row_scopes)
      BEGIN ${tell("thread", "NEW.page_id", "NEW.id")}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS part_thread_delete BEFORE DELETE ON main.comment_threads WHEN EXISTS (SELECT 1 FROM main.row_scopes)
      BEGIN SELECT nibloft_part_changed('comment', OLD.page_id, created_at, author_id) FROM main.comments WHERE thread_id = OLD.id; END;
  `);

  const take = () => {
    const taken = {
      databases: new Map(databases),
      carried: new Set(carried),
      placed: new Set(placedProjects),
      accessChanged: new Map(accessChanged),
      opened: opened.size > MAX_OPENED ? [] : [...opened],
      commented: new Map(commented),
    };
    for (const each of [databases, carried, placedProjects, accessChanged, opened, commented]) each.clear();
    return taken;
  };
  type Taken = ReturnType<typeof take>;

  /** Those who can open more, or less, than before: because of what became of a project, or of the database it gives a part of. */
  function whoseAccessChanged(users: string[], { carried, placed, accessChanged }: Taken): Set<string> {
    const told = new Set<string>();
    const pairs = databasesWithProjects(db).map((pair) => ({ ...pair, anew: false }));
    for (const [databaseId, among] of accessChanged) for (const projectsId of among) pairs.push({ databaseId, projectsId, anew: true });
    if (carried.size || accessChanged.size) {
      const chains = getPageChains(
        db,
        pairs.flatMap(({ databaseId, projectsId }) => [databaseId, projectsId]),
      );
      for (const { databaseId, projectsId, anew } of pairs) {
        const above = [databaseId, projectsId].map((id) => chains.get(id) ?? []);
        if (!anew && !above.flat().some(({ id }) => carried.has(id))) continue;
        // One that was closed to them before, and still is, by something else in the trash: nothing changed for them.
        if (above.some((chain) => !chain.length || isTrashed(untrashed(chain, carried)))) continue;
        for (const userId of projectReaders(db, users, projectsId, above[0]![0]!.workspaceId, carried).keys()) told.add(userId);
      }
    }
    if (placed.size) {
      const shared = sharedAmong(db, users, placed);
      const chains = new Map([...getPageChains(db, placed)].map(([id, chain]) => [id, untrashed(chain, new Set([...placed, ...carried]))]));
      const role = pageRolesFromChains(db, shared.keys(), chains);
      for (const [userId, ids] of shared) if ([...ids].some((id) => role(userId, id))) told.add(userId);
    }
    return told;
  }

  /**
   * Whether somebody who can read these rows sees that they changed. Another row that links to one, or is taken out of its
   * cell, is only theirs to know of if they can read it; and where a row stands says nothing if their own are in the same order.
   */
  function seesChange(userId: string, databaseId: string, columns: () => DatabaseProperty[], canRead: () => ReturnType<typeof canReadAs>) {
    const readable = (column: DatabaseProperty, value: unknown) =>
      ((value ?? []) as string[]).filter((id) => column.config.databaseId && canRead().row(column.config.databaseId, id));
    const order = once(() => {
      const access = databaseAccess(db, userId, databaseId);
      return placesOf(access?.kind === "part" ? access.rows.keys() : []);
    });
    return {
      cells: (was: Record<string, unknown> | undefined, now: Record<string, unknown> | undefined, counts = (_: DatabaseProperty) => true) =>
        !!was &&
        columns().some((column) => {
          const [before, after] = [was[column.id], now?.[column.id]];
          if (same(before ?? null, after ?? null) || !counts(column)) return false;
          return column.type !== "relation" || !same(readable(column, before), readable(column, after));
        }),
      order: (rows: ReadonlyMap<string, RowChange>) => {
        const inOrder = (places: Place[]) => [...places].sort((a, b) => a.position - b.position || a.created - b.created).map(({ id }) => id);
        const before = order().map((place) => ({ ...place, position: rows.get(place.id)?.position ?? place.position }));
        return !same(inOrder(order()), inOrder(before));
      },
    };
  }
  type Place = { id: string; position: number; created: number };
  const placesOf = (ids: Iterable<string>) =>
    kept<[string], Place>(db, "SELECT id, position, created_at AS created FROM pages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(
      JSON.stringify([...ids]),
    );
  const cellsOf = (ids: Iterable<string>) =>
    new Map(
      kept<[string], { id: string; props: string | null }>(db, "SELECT id, props FROM pages WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify([...ids]))
        .map(({ id, props }) => [id, JSON.parse(props ?? "{}") as Record<string, unknown>]),
    );

  /**
   * Whether a column came, went, or has another name or type that everybody with a part is sent: one with cells of its own that
   * the layout doesn't limit (`narrowDatabase`). Then it takes no reading of what each of them has.
   */
  function sentToAll(databaseId: string, { columns }: DatabaseChange, all: DatabaseProperty[]) {
    const limited = storedPresentation(db, databaseId).document?.properties ?? {};
    return [...columns].some(([id, was]) => {
      const now = all.find((column) => column.id === id) ?? null;
      const own = [was, now].every((column) => !column || !COMPUTED_TYPES.includes(column.type));
      return own && !Object.hasOwn(limited, id) && (was?.name !== now?.name || was?.type !== now?.type);
    });
  }

  /** What changed of the columns and the layout, for somebody who has this part of the database now. */
  function columnsFor(now: ReturnType<typeof readPart>, { columns }: DatabaseChange, layout?: PresentationDocument | null) {
    const { all } = now;
    const was = readPart(db, now.userId, now.access, now.canRead, { columns: before(all, columns), ...(layout !== undefined && { document: layout }) });
    let differs = !same(was.properties, now.properties);
    if (!differs) {
      const worked = now.properties.flatMap(({ id, type }) => (type === "formula" || type === "rollup" ? [id] : []));
      const change = new Set(
        [...columns].flatMap(([id, one]) => (same({ ...one, position: 0 }, { ...all.find((each) => each.id === id), position: 0 }) ? [] : [id])),
      );
      // The text of a formula isn't sent, nor what it reads: the results are, and may be others now.
      differs = change.size > 0 && [...columnsToCompute(all, worked), ...storedInputs(all, worked)].some((id) => change.has(id));
    }
    return { columns: differs, layout: !same(was.document, now.document) };
  }

  /** Whether they are shown other views of this database now, on a page they can open. */
  function viewsFor(part: () => ReturnType<typeof readPart>, { views }: DatabaseChange, databaseId: string, opens: (pageId: string) => boolean) {
    const places = new Map<string, [string, DatabaseViewInfo | null][]>();
    for (const [id, { page, block, before }] of views) values(places, `${page} ${block}`, () => []).push([id, before]);
    return [...places].some(([place, changed]) => {
      const [pageId, blockId] = place.split(" ") as [string, string];
      if (!opens(pageId)) return false;
      const now = listViews(db, databaseId, { pageId, blockId });
      return viewsDiffer(part(), before(now, changed), now);
    });
  }

  function tellOfDatabase(
    users: string[],
    databaseId: string,
    projectsId: string,
    change: DatabaseChange | undefined,
    layout: PresentationDocument | null | undefined,
    told: Set<string>,
    tell: Tell,
  ) {
    const chain = getChain(db, databaseId);
    if (!chain.length || isTrashed(chain)) return;
    const readers = projectReaders(db, users, projectsId, chain[0]!.workspaceId);
    if (!readers.size) return;
    const onWhole = pageRolesFromChains(db, readers.keys(), new Map([[databaseId, chain]]));
    // Those are told by events.ts, of everything.
    for (const userId of readers.keys()) if (atLeast(onWhole(userId, databaseId), "viewer")) readers.delete(userId);
    if (!readers.size) return;
    const rows = new Map([...(change?.rows ?? [])].filter(([, row]) => row.changed));
    const present = rows.size ? projectsOfRows(db, rows.keys()) : new Map<string, { project: string; databaseId: string }>();
    const shared = rows.size ? sharedAmong(db, readers.keys(), rows.keys()) : new Map<string, ReadonlySet<string>>();
    const hosts = new Set([...(change?.views.values() ?? [])].map(({ page }) => page));
    const projectsChanged = [...(change?.projects ?? [])];
    const cells = once(() =>
      cellsOf([...[...rows].filter(([, row]) => row.cells).map(([id]) => id), ...projectsChanged.filter(([, one]) => one.cells).map(([id]) => id)]),
    );
    const columns = once(() => listProperties(db, databaseId));
    const projectColumns = once(() => listProperties(db, projectsId));
    // The rollups over the projects, and what each reads of one.
    const toAll = once(() => sentToAll(databaseId, change!, columns()));
    const rollups = once(() =>
      columns().flatMap(({ id, type, config }) => {
        const relation = type === "rollup" && columns().find((column) => column.id === config.relationPropertyId);
        return relation && relation.config.databaseId === projectsId && config.targetPropertyId
          ? [{ id, reads: storedInputs(projectColumns(), [config.targetPropertyId]) }]
          : [];
      }),
    );
    const onHost = hosts.size ? pageRolesForReaders(db, readers.keys(), hosts) : () => null;
    for (const [userId, projects] of readers) {
      if (told.has(userId)) continue;
      const canRead = once(() => canReadAs(db, userId));
      const sees = seesChange(userId, databaseId, columns, canRead);
      const access = once(() => {
        const found = databaseAccess(db, userId, databaseId);
        return found?.kind === "part" ? found : null;
      });
      const part = once(() => access() && readPart(db, userId, access()!, canRead()));
      const edits: Edits[] = [];
      const elsewhere: Edits[] = [];
      let moved = false;
      for (const [id, row] of rows) {
        const found = present.get(id);
        const now = found?.databaseId === databaseId ? found.project : null;
        const [is, was] = [now, row.was === undefined || row.made ? now : row.was].map((project) => project !== null && projects.has(project));
        const byItself = !!shared.get(userId)?.has(id);
        if (!is && !was && !byItself) continue;
        if (is !== was && !byItself) moved = true;
        if (row.made || row.shown || is !== was || sees.cells(row.cells, cells().get(id))) edits.push(row.edits);
        else if (row.position !== undefined) elsewhere.push(row.edits);
      }
      if (elsewhere.length && sees.order(rows)) edits.push(...elsewhere);
      // It is theirs now, or no more: its page too, and the pages below it.
      if (moved) {
        told.add(userId);
        tell(userId, { type: "access" });
        continue;
      }
      if (change?.itself) edits.push(change.edits);
      for (const [id, one] of projectsChanged) {
        if (!projects.has(id)) continue;
        const reads = (column: string) => rollups().some((rollup) => rollup.reads.has(column) && part()?.properties.some((sent) => sent.id === rollup.id));
        const inProjects = seesChange(userId, projectsId, projectColumns, canRead);
        if (one.shown || inProjects.cells(one.cells, cells().get(id), (column) => reads(column.id))) edits.push(one.edits);
      }
      let arranged = false;
      if (change?.columns.size && layout === undefined && toAll()) edits.push(change.edits);
      else if ((change?.columns.size || layout !== undefined) && part()) {
        const differs = columnsFor(part()!, change ?? changeOfNothing, layout);
        if (differs.columns) edits.push(change?.edits ?? null);
        arranged = differs.layout;
      }
      const opens = (pageId: string) => !!onHost(userId, pageId) || opensPart(userId, pageId);
      if (change?.views.size && part() && viewsFor(() => part()!, change, databaseId, opens)) edits.push(change.edits);
      if (arranged) tell(userId, { type: "presentation", pageId: databaseId, databaseId });
      if (!edits.length) continue;
      const all = edits.some((made) => !made) ? null : new Set(edits.flatMap((made) => [...made!]));
      tell(userId, { type: "database", pageId: databaseId }, all && all.size <= max ? all : null);
    }
  }
  const changeOfNothing: DatabaseChange = { rows: new Map(), columns: new Map(), views: new Map(), itself: false, projects: new Map(), edits: null };
  /** A section of a database's row pages is on "the page" of that database. */
  const opensPart = (userId: string, pageId: string) => {
    const access = databaseAccess(db, userId, pageId);
    return access?.kind === "part" && access.opens;
  };

  return {
    take,
    /** `users`: those connected. `layouts`: of the databases whose layout changed, what it was. */
    deliver(taken: Taken, users: string[], layouts: ReadonlyMap<string, PresentationDocument | null>, tell: Tell) {
      const told = whoseAccessChanged(users, taken);
      for (const userId of told) tell(userId, { type: "access" });
      if (!taken.databases.size && !layouts.size) return;
      for (const { databaseId, projectsId } of databasesWithProjects(db)) {
        const change = taken.databases.get(databaseId);
        if (change || layouts.has(databaseId)) tellOfDatabase(users, databaseId, projectsId, change, layouts.get(databaseId), told, tell);
      }
    },
    /**
     * Who of the readers of a page is given one of the comments that changed there: whoever came to an item later isn't told of
     * the earlier ones, and so not that one of them was changed or deleted.
     */
    givenComments(taken: Taken, pageId: string, above: string[]): (userId: string) => boolean {
      if (!projectsOfRows(db, above).size) return () => true;
      const change = taken.commented.get(pageId);
      return (userId) => {
        const start = historyStart(db, userId, pageId);
        if (start === 0) return true;
        if (start === null || !change) return false;
        if (change.newest >= start || change.authors.has(userId)) return true;
        return (
          change.threads.size > 0 &&
          !!db.get(
            sql`SELECT 1 FROM comment_threads WHERE id IN (SELECT value FROM json_each(${JSON.stringify([...change.threads])})) AND ${threadsGiven(userId, start)}`,
          )
        );
      };
    },
  };
}
