import { atLeast, roleOfRow, type DatabaseData, type DatabaseRow } from "@nibloft/shared";

/**
 * Whether somebody may change this row. Not the same for all rows of a database: of one they may only read, or have a part of,
 * they can be an editor of some rows. New rows, and the order by hand, take the role on the database itself (`editable`).
 */
export const mayChange = (data: DatabaseData, row: DatabaseRow): boolean => atLeast(roleOfRow(data, row), "editor");
