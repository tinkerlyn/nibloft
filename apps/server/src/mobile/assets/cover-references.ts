import { setImmediate as nextTurn } from "node:timers/promises";
import type { Db } from "../../db/index.js";

const REFERENCE_ROWS_PER_READ = 64;
const REFERENCE_READ_BUDGET_MS = 3;
const MAX_CHANGED_ROWS = 256;
const MAX_CHANGED_BYTES = 4 * 1024 * 1024;

type ReferenceRow = { cover: string | null; body: string | null; props: string | null };

const sources = [
  { table: "pages", cover: "cover", body: "content_json", props: "props" },
  { table: "page_snapshots", cover: null, body: "content", props: null },
].map(({ table, cover, body, props }) => {
  const columns = [cover, body, props];
  const fields = columns.map((column) => (column === null ? "NULL" : `p.${column}`));
  const projection = `${fields[0]} AS cover, ${fields[1]} AS body, ${fields[2]} AS props`;
  // An UPDATE that only moves a row behind the cursor can also hide a reference.
  const watches = [...columns.filter((column) => column !== null), "rowid", "_rowid_", "oid"];
  return {
    table,
    projection,
    watches: watches.join(", "),
    bytes: fields.map((field) => `coalesce(octet_length(${field}), 0)`).join(" + "),
    changedJoin: `FROM temp.cover_expiry_changed AS c CROSS JOIN main.${table} AS p WHERE c.source = '${table}' AND p.rowid = c.row_id`,
  };
});

// Deletes can only remove references. An insert also records reuse of a deleted rowid.
// The extra key above the limit tells the write phase to defer without reading the rows.
const startTracking = `
  CREATE TEMP TABLE cover_expiry_changed (source TEXT NOT NULL, row_id INTEGER NOT NULL, PRIMARY KEY (source, row_id)) WITHOUT ROWID;
  ${sources
    .map(({ table, watches }) =>
      Object.entries({ insert: "INSERT", update: `UPDATE OF ${watches}` })
        .map(
          ([name, event]) => `
    CREATE TEMP TRIGGER cover_expiry_${table}_${name} AFTER ${event} ON main.${table}
    WHEN (SELECT count(*) FROM cover_expiry_changed) <= ${MAX_CHANGED_ROWS}
    BEGIN
      INSERT INTO cover_expiry_changed VALUES ('${table}', NEW.rowid) ON CONFLICT DO NOTHING;
    END;
  `,
        )
        .join("\n"),
    )
    .join("\n")}
`;

const stopTracking = `
  ${sources
    .map(
      ({ table }) => `
    DROP TRIGGER IF EXISTS temp.cover_expiry_${table}_insert;
    DROP TRIGGER IF EXISTS temp.cover_expiry_${table}_update;
  `,
    )
    .join("\n")}
  DROP TABLE IF EXISTS temp.cover_expiry_changed;
`;

export function startCoverReferenceTracking(db: Db) {
  db.$client.exec(startTracking);
}

export function stopCoverReferenceTracking(db: Db) {
  db.$client.exec(stopTracking);
}

function referenceMatcher(ids: string[]) {
  const wanted = new Set(ids);
  const referenced = new Set<string>();
  const matches = new RegExp(ids.map((id) => id.replace(/[^a-z0-9]/gi, "\\$&")).join("|"), "g");
  return {
    referenced,
    add({ cover, body, props }: ReferenceRow) {
      const coverId = cover?.startsWith("/api/attachments/") ? cover.slice(17) : undefined;
      if (coverId && wanted.has(coverId)) referenced.add(coverId);
      for (const value of [body, props]) {
        if (!value) continue;
        matches.lastIndex = 0;
        for (let match = matches.exec(value); match; match = matches.exec(value)) {
          referenced.add(match[0]);
          matches.lastIndex = match.index + 1;
        }
      }
    },
  };
}

export async function referencedDrafts(db: Db, ids: string[]) {
  const { add, referenced } = referenceMatcher(ids);
  for (const { table, projection } of sources) {
    const select = `SELECT p.rowid, ${projection} FROM main.${table} AS p`;
    const first = db.$client.prepare<[], ReferenceRow & { rowid: bigint }>(`${select} ORDER BY p.rowid LIMIT ${REFERENCE_ROWS_PER_READ}`).safeIntegers();
    const next = db.$client
      .prepare<[bigint], ReferenceRow & { rowid: bigint }>(`${select} WHERE p.rowid > ? ORDER BY p.rowid LIMIT ${REFERENCE_ROWS_PER_READ}`)
      .safeIntegers();
    let after: bigint | undefined;
    for (;;) {
      await nextTurn();
      const deadline = performance.now() + REFERENCE_READ_BUDGET_MS;
      const rows = after === undefined ? first.iterate() : next.iterate(after);
      let exhausted = true;
      let count = 0;
      for (const row of rows) {
        after = row.rowid;
        count++;
        add(row);
        if (referenced.size === ids.length) return referenced;
        if (performance.now() >= deadline) {
          exhausted = false;
          break;
        }
      }
      // Releasing the iterator before yielding allows other requests to write on this connection.
      if (exhausted && count < REFERENCE_ROWS_PER_READ) break;
    }
  }
  return referenced;
}

const changedBytes = sources.map(({ bytes, changedJoin }) => `SELECT ${bytes} AS bytes ${changedJoin}`).join(" UNION ALL ");
const changedRows = sources.map(({ projection, changedJoin }) => `SELECT ${projection} ${changedJoin}`).join(" UNION ALL ");

/** Checks the current contents of changed rows while the write lock is held. */
export function changedCoverReferences(db: Db, ids: string[]): Set<string> | undefined {
  const sqlite = db.$client;
  const count = sqlite.prepare<[], number>("SELECT count(*) FROM temp.cover_expiry_changed").pluck().get()!;
  if (count > MAX_CHANGED_ROWS) return;
  if (count === 0) return new Set();
  // octet_length reads the stored byte count without copying a large text field into JavaScript.
  const bytes = sqlite.prepare<[], number>(`SELECT coalesce(sum(bytes), 0) FROM (${changedBytes})`).pluck().get()!;
  if (bytes > MAX_CHANGED_BYTES) return;
  const { add, referenced } = referenceMatcher(ids);
  for (const row of sqlite.prepare<[], ReferenceRow>(changedRows).iterate()) add(row);
  return referenced;
}
