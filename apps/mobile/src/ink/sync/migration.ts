import type { Migration } from "../../storage/migrations";

/**
 * Notebook and Whiteboard ink (docs/SURFACE_SYNC.md). Confirmed items mirror the server; pending operations are the
 * durable gesture journal. The local view is the confirmed items with the pending operations applied in order.
 */
export const surfaceInkMigration: Migration = {
  owner: "Surface",
  id: 700,
  statements: [
    `CREATE TABLE surface_ink_items (
      page_id TEXT NOT NULL,
      id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      type TEXT NOT NULL,
      ord TEXT NOT NULL,
      rev INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (page_id, id)
    ) STRICT`,
    `CREATE TABLE surface_ink_heads (
      page_id TEXT PRIMARY KEY,
      manifest TEXT NOT NULL,
      etag TEXT
    ) STRICT`,
    `CREATE TABLE surface_ink_cursors (
      page_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      incarnation TEXT NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY (page_id, scope_id)
    ) STRICT`,
    `CREATE TABLE surface_ink_ops (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      op_id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      mutations TEXT NOT NULL,
      frozen TEXT,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX surface_ink_ops_page ON surface_ink_ops(page_id, state, sequence)",
  ],
};

// Build 6 could acknowledge strokes without ever committing the sheet's first
// item read. Preserve the local drawing even when the head cannot establish
// which strokes are still live. Only a proven base allows further gestures.
export const legacyAuthoredSheetsMigration: Migration = {
  owner: "Surface",
  id: 702,
  statements: [
    `UPDATE surface_ink_heads AS head
      SET manifest = json_patch(head.manifest, json_object(
        'authoredSheets', json(nullif(recovered.authored, '[]')),
        'incompleteSheets', json(nullif(recovered.incomplete, '[]'))
      ))
      FROM (
        WITH candidates AS (
          SELECT h.page_id, h.manifest, s.key, s.value AS sheet, s.value->>'createdBy' = account.account_id AS owned,
            (SELECT count(*) FROM surface_ink_items i WHERE i.page_id = h.page_id AND i.scope_id = s.value->>'id') AS saved,
            (SELECT count(*) FROM surface_ink_items i
              WHERE i.page_id = h.page_id AND i.scope_id = s.value->>'id' AND i.type = 'stroke' AND i.rev = 1) AS first_revisions
          FROM surface_ink_heads h
          CROSS JOIN replica_metadata account
          CROSS JOIN json_each(CASE WHEN json_valid(h.manifest) THEN h.manifest ELSE '{}' END, '$.scopes') s
          WHERE CASE WHEN json_valid(h.manifest) AND s.type = 'object' THEN
            h.manifest->>'pageType' = 'notebook' AND h.manifest->>'pageId' = h.page_id
            AND h.manifest->'authoredSheets' IS NULL
            AND s.value->>'kind' = 'sheet' AND s.value->'deletedAt' = 'null'
            AND NOT EXISTS (
              SELECT 1 FROM surface_ink_cursors c
              WHERE c.page_id = h.page_id AND c.scope_id = s.value->>'id'
            )
          END
        ), classified AS (
          SELECT *, coalesce(
            owned AND sheet->>'rev' = 1 AND sheet->>'seq' > 0
            AND saved > 0 AND saved = first_revisions AND saved = sheet->>'itemCount'
            AND sheet->>'itemSeq' BETWEEN (sheet->>'seq') + saved AND manifest->>'seq'
            AND EXISTS (
              SELECT 1 FROM surface_ink_cursors c
              WHERE c.page_id = candidates.page_id AND c.cursor < candidates.sheet->>'seq'
                AND c.incarnation = candidates.manifest->>'$.epoch.incarnation'
                AND c.generation = candidates.manifest->>'$.epoch.generation'
            )
            AND (
              -- The latest structural and item events on siblings are distinct.
              -- If they fill the gap, the target could only have had creates.
              (sheet->>'itemSeq') - (sheet->>'seq') - saved = (
                SELECT coalesce(sum(CASE WHEN sibling.type = 'object' AND sibling.key <> candidates.key THEN
                  CASE WHEN sibling.value->>'seq' BETWEEN (sheet->>'seq') + 1 AND sheet->>'itemSeq' THEN 1 ELSE 0 END
                  + CASE WHEN sibling.value->>'itemSeq' BETWEEN (sheet->>'seq') + 1 AND sheet->>'itemSeq' THEN 1 ELSE 0 END
                END), 0)
                FROM json_each(manifest, '$.scopes') sibling
              )
              -- A scope revision and a live item each require a sequence. If
              -- the lower bound is tight, every item event was a create.
              OR manifest->>'seq' = (
                SELECT sum(CASE WHEN sibling.type = 'object' THEN (sibling.value->>'rev') + (sibling.value->>'itemCount') END)
                FROM json_each(manifest, '$.scopes') sibling
              )
            ), 0
          ) AS complete
          FROM candidates
          WHERE (owned AND saved > 0) OR EXISTS (
            SELECT 1 FROM surface_ink_ops op
            CROSS JOIN json_each(CASE WHEN json_valid(op.mutations) THEN op.mutations ELSE '[]' END) mutation
            WHERE op.page_id = candidates.page_id AND op.state = 'queued'
              AND NOT EXISTS (SELECT 1 FROM ink_recovery r WHERE r.kind = 'surface' AND r.sequence = op.sequence)
              AND CASE WHEN mutation.type = 'object' THEN
                mutation.value->>'op' = 'create' AND mutation.value->>'$.item.scopeId' = candidates.sheet->>'id'
              END
          )
        )

        SELECT page_id,
          json_group_array(sheet->>'id') FILTER (WHERE complete) AS authored,
          json_group_array(sheet->>'id') FILTER (WHERE NOT complete) AS incomplete
        FROM classified
        GROUP BY page_id
      ) AS recovered
      WHERE head.page_id = recovered.page_id`,
  ],
};

/** File (PDF) ink annotations (docs/READER.md, apps/server/src/mobile/annotations). */
export const fileInkMigration: Migration = {
  owner: "Annotations",
  id: 1400,
  statements: [
    `CREATE TABLE file_ink_annotations (
      page_id TEXT NOT NULL,
      id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (page_id, id)
    ) STRICT`,
    `CREATE TABLE file_ink_reads (
      page_id TEXT PRIMARY KEY,
      incarnation TEXT NOT NULL,
      cursor TEXT,
      file_id TEXT NOT NULL,
      file_sha256 TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE file_ink_commands (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('create', 'change', 'delete')),
      value TEXT,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX file_ink_commands_page ON file_ink_commands(page_id, state, sequence)",
  ],
};

const activeCommand = "sequence NOT IN (SELECT sequence FROM ink_recovery WHERE kind = 'file')";

/**
 * Each queued PDF command records the revision it was made against (`base_rev`), or waits for the queued command it
 * follows (`after`, a sequence): the previous one for the same annotation, or the delete that a create restoring the
 * annotation undoes. A waiting command takes its base from that command's acknowledgement and fails with it.
 *
 * Builds up to 11 recorded neither (archive issue 382). Their queued commands are rebuilt once, here:
 *
 * - A change or delete follows the previous queued command for the same annotation. One made after an edit of the same
 *   annotation that the server refused goes to recovery with it, as for new ink: every stroke is its own annotation,
 *   so this only holds back an erase or change of that annotation, never new handwriting, and the alternative would
 *   apply it over someone else's change. The exception is the first queued change after the refusal: it may have been
 *   made on the drawing the old build pulled since. It is marked (`base_rev` 0) for the PDF engine, which keeps it on
 *   its first load only when it is plainly an erase of the confirmed drawing and not of the refused edit's.
 * - The first change or delete of each annotation takes the confirmed revision on this iPad. That is the revision the
 *   gesture saw unless the old build pulled a newer one while the command stayed queued; then the command is sent
 *   against the newer revision, as those builds did.
 * - A first delete of an annotation this iPad no longer has is done: the web deleted it, or this delete was applied
 *   and its reply lost before a pull. A first change with no confirmed annotation has nothing to be checked against
 *   and goes to recovery, with what follows it.
 * - Those builds journalled the undo of an erase as a plain create. Each queued create is marked (`base_rev` 0) for the
 *   PDF engine, which links it on its first load to the erase it undoes, queued or failed, by the strokes they share.
 *
 * Commands already failed and detached journals keep their state. The index on `after` stays, for settling and
 * failing what follows a command; the one on annotations serves these statements only.
 */
export const fileInkBaseMigration: Migration = {
  owner: "Annotations",
  id: 1401,
  statements: [
    "ALTER TABLE file_ink_commands ADD COLUMN base_rev INTEGER",
    'ALTER TABLE file_ink_commands ADD COLUMN "after" INTEGER',
    "CREATE INDEX file_ink_commands_annotation ON file_ink_commands(page_id, annotation_id, sequence)",
    `UPDATE file_ink_commands AS c SET "after" = (
      SELECT max(p.sequence) FROM file_ink_commands p
      WHERE p.page_id = c.page_id AND p.annotation_id = c.annotation_id AND p.sequence < c.sequence
        AND p.state = 'queued' AND p.${activeCommand}
    ) WHERE c.state = 'queued' AND c.type <> 'create' AND c.${activeCommand}`,
    `UPDATE file_ink_commands AS c SET state = 'failed', error = 'dependency_failed'
      WHERE c.state = 'queued' AND c.type <> 'create' AND NOT (c.type = 'change' AND c."after" IS NULL) AND c.${activeCommand} AND EXISTS (
        SELECT 1 FROM file_ink_commands p
        WHERE p.page_id = c.page_id AND p.annotation_id = c.annotation_id AND p.state = 'failed'
          AND p.sequence < c.sequence AND p.sequence > coalesce(c."after", 0)
      )`,
    `UPDATE file_ink_commands AS c SET base_rev = (
      SELECT a.revision FROM file_ink_annotations a WHERE a.page_id = c.page_id AND a.id = c.annotation_id
    ) WHERE c.state = 'queued' AND c.type <> 'create' AND c."after" IS NULL AND c.${activeCommand}`,
    `DELETE FROM file_ink_commands
      WHERE state = 'queued' AND type = 'delete' AND "after" IS NULL AND base_rev IS NULL AND ${activeCommand}`,
    `UPDATE file_ink_commands SET state = 'failed', error = 'no_base'
      WHERE state = 'queued' AND type = 'change' AND "after" IS NULL AND base_rev IS NULL AND ${activeCommand}`,
    `UPDATE file_ink_commands AS c SET base_rev = 0
      WHERE c.state = 'queued' AND c.type = 'change' AND c."after" IS NULL AND c.${activeCommand} AND EXISTS (
        SELECT 1 FROM file_ink_commands p
        WHERE p.page_id = c.page_id AND p.annotation_id = c.annotation_id AND p.state = 'failed' AND p.sequence < c.sequence
      )`,
    'CREATE INDEX file_ink_commands_after ON file_ink_commands("after") WHERE "after" IS NOT NULL',
    `UPDATE file_ink_commands SET state = 'failed', error = 'dependency_failed' WHERE state = 'queued' AND sequence IN (
      WITH RECURSIVE refused(sequence) AS (
        SELECT sequence FROM file_ink_commands WHERE state = 'failed'
        UNION SELECT c.sequence FROM file_ink_commands c JOIN refused r ON c."after" = r.sequence
      ) SELECT sequence FROM refused
    )`,
    `UPDATE file_ink_commands SET base_rev = 0 WHERE state = 'queued' AND type = 'create' AND ${activeCommand}`,
    "DROP INDEX file_ink_commands_annotation",
  ],
};

// Both journals contain only authored work. A refusal stops replay, but is still unsent.
export const pendingSurfaceInk = {
  owner: "Surface",
  query: "SELECT 1 FROM surface_ink_ops LIMIT 1",
  salvage: [{ table: "surface_ink_ops", columns: ["sequence", "op_id", "page_id", "mutations", "frozen", "state", "error", "created_at"] }],
};

export const pendingFileInk = {
  owner: "Annotations",
  query: "SELECT 1 FROM file_ink_commands LIMIT 1",
  salvage: [{ table: "file_ink_commands", columns: ["sequence", "id", "page_id", "annotation_id", "type", "value", "state", "error", "created_at"] }],
};
