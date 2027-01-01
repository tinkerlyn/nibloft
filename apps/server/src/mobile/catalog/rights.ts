import { PAGE_ROLES, roleRank } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { stageCatalogPages, type catalogBindings } from "./projection.js";

type Bindings = ReturnType<typeof catalogBindings>;
type PersonalBindings = Pick<Bindings, "userId" | "home" | "capture"> & { snapshotId: string };

const rank = `CASE role ${PAGE_ROLES.map((role) => `WHEN '${role}' THEN ${roleRank(role)}`).join(" ")} END`;
const ranks = `max(${rank}), max(${rank}) FILTER (WHERE NOT local_only)`;

/**
 * What one person was given: the pages shared with them (`direct`), and rows they reach through a share of the row their
 * access column points to. In a table of its own, as SQLite can't have that view inside the two large queries of
 * projection.ts. It is filled for each use and emptied after it, so nothing of it is ever old.
 *
 * Of the rows reached that way only those that can make a difference to a list of pages: with pages below them, or chosen by
 * that person. A project can have thousands of items.
 */
export function pageRights(db: Db) {
  const sql = db.$client;
  sql.exec(`
    CREATE TEMP TABLE IF NOT EXISTS mobile_page_rights (
      page_id TEXT PRIMARY KEY NOT NULL,
      rank INTEGER NOT NULL,
      foreign_rank INTEGER,
      direct INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
  const clear = sql.prepare("DELETE FROM mobile_page_rights");
  const shared = sql.prepare(`
    INSERT INTO mobile_page_rights(page_id, rank, foreign_rank, direct)
    SELECT page_id, ${ranks}, 1 FROM effective_page_permissions WHERE user_id = @userId GROUP BY page_id
  `);
  // From the projects to their items: a small part of a tracker.
  const chosen = sql
    .prepare<[PersonalBindings], string>(
      `
    SELECT s.row_id FROM (SELECT page_id FROM mobile_page_rights WHERE direct) given CROSS JOIN row_scopes s
    WHERE s.scope_row_id = given.page_id AND (
      EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = s.row_id)
      OR s.row_id IN (@home, @capture)
      OR EXISTS (SELECT 1 FROM mobile_page_rights itself WHERE itself.page_id = s.row_id)
      OR EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = @userId AND f.page_id = s.row_id)
      OR EXISTS (SELECT 1 FROM page_visits v WHERE v.user_id = @userId AND v.page_id = s.row_id)
      OR EXISTS (SELECT 1 FROM mobile_catalog_dependencies d WHERE d.snapshot_id = @snapshotId AND d.page_id = s.row_id)
    )
  `,
    )
    .pluck();
  // A list to look in: joined to it, SQLite works out the rights of everybody. A row shared itself has the better of its roles.
  const through = sql.prepare(`
    INSERT INTO mobile_page_rights(page_id, rank, foreign_rank, direct)
    SELECT page_id, ${ranks}, 0 FROM effective_page_access
    WHERE user_id = @userId AND page_id IN (SELECT value FROM json_each(@rows)) GROUP BY page_id
    ON CONFLICT(page_id) DO UPDATE SET rank = excluded.rank, foreign_rank = excluded.foreign_rank
  `);
  return <T>(bindings: PersonalBindings, work: () => T): T => {
    try {
      shared.run(bindings);
      const rows = chosen.all(bindings);
      if (rows.length) through.run({ userId: bindings.userId, rows: JSON.stringify(rows) });
      return work();
    } finally {
      clear.run();
    }
  };
}

/**
 * Rows that somebody reads through a project alone. Until a device has a copy of a part of a database (C28.8) it can't open
 * them, so it isn't told of them either: no frame, star, recent visit or link. What is below them keeps its place.
 */
const withheld = (wholeDatabase: string) => `id IN (SELECT page_id FROM mobile_page_rights WHERE NOT direct) AND NOT EXISTS (${wholeDatabase})`;

/**
 * Rises with each change of the item itself that moves one of its proofs: its title, icon, cover, database, or its way to
 * the trash and back. It follows the item alone. Each of these times only ever grows.
 */
const ownVersion = `${["title", "icon", "parentId", "deletedAt"]
  .map((field) => `coalesce(p.field_clock ->> '${field}', 0)`)
  .join(" + ")} + p.mobile_cover_version`;

/** Fills `mobile_catalog_projection` with the pages that a person's catalog is made of. The caller reads and clears it. */
export function catalogPages(db: Db, sidebar = false, ancestorBudget?: string, candidateBudget?: string) {
  const sql = db.$client;
  const withRights = pageRights(db);
  const stage = sql.prepare(stageCatalogPages(ancestorBudget, candidateBudget, sidebar));
  const withhold = sql.prepare(`
    DELETE FROM mobile_catalog_projection AS item
    WHERE ${withheld("SELECT 1 FROM mobile_catalog_projection whole WHERE whole.id = item.parent_id")}
  `);
  // Somebody who has an item by itself, without its database, isn't sent its place among the others (`hasItemAlone`).
  const place = sql.prepare(`
    UPDATE mobile_catalog_projection AS item SET position = 0, edit_version = (SELECT ${ownVersion} FROM pages p WHERE p.id = item.id)
    WHERE kind = 'row' AND NOT EXISTS (SELECT 1 FROM mobile_catalog_projection whole WHERE whole.id = item.parent_id)
  `);
  return (bindings: Bindings & { snapshotId: string }) =>
    withRights(bindings, () => {
      stage.run(bindings);
      withhold.run();
      place.run();
    });
}

/** Of the pages in `mobile_library_reach` of one session. */
export const withholdLibraryRows = `
  UPDATE mobile_library_reach AS item SET allowed = 0 WHERE session = @session
    AND ${withheld("SELECT 1 FROM mobile_library_reach whole WHERE whole.session = @session AND whole.id = item.parent AND whole.allowed")}`;
