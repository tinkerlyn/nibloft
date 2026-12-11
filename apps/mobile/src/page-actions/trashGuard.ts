import type { ReadTransaction, Task } from "../storage";

export class UnsentTrashDocument extends Error {}

export function* hasUnsentTrashDocument(tx: ReadTransaction, id: string): Task<boolean> {
  const [unsent] = yield* tx.all(
    `WITH RECURSIVE edges(id, parent_id) AS (
       SELECT json_extract(frame, '$.id'), json_extract(frame, '$.parentId') FROM sync_frames WHERE key LIKE 'page:%'
       UNION SELECT json_extract(command, '$.payload.id'), json_extract(command, '$.payload.parentId') FROM sync_outbox
       WHERE state IN ('queued', 'sent') AND json_extract(command, '$.type') IN ('page.create', 'page.move')
     ), descendants(id) AS (
       SELECT ? UNION SELECT edges.id FROM edges JOIN descendants ON edges.parent_id = descendants.id
     )
     SELECT 1 FROM document_updates JOIN descendants ON page_id = descendants.id
     WHERE origin = 'local' AND acknowledged = 0 LIMIT 1`,
    [id],
  );
  return !!unsent;
}

export function* assertTrashDocumentSaved(tx: ReadTransaction, id: string): Task<void> {
  if (yield* hasUnsentTrashDocument(tx, id)) throw new UnsentTrashDocument();
}
