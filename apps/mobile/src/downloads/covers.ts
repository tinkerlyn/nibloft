import type { ReadTransaction, Task, WriteTransaction } from "../storage/transaction";

/**
 * The attachment a saved cover points to, by path only. The ID never selects bytes: it only decides whether the page's
 * manifest must be asked again, and the server's manifest stays the authority on what the device may download.
 */
function coverAttachment(observation: string): string | undefined {
  try {
    const value = (JSON.parse(observation) as { target?: { fields?: { cover?: { value?: { cover?: unknown } } } } }).target?.fields?.cover?.value?.cover;
    if (typeof value !== "string") return;
    const path = /^https?:\/\/[^/]+(\/.*)$/i.exec(value)?.[1] ?? value;
    return /^\/(?:api\/attachments|file)\/([A-Za-z0-9-]{1,64})(?:[?#].*)?$/.exec(path)?.[1];
  } catch {
    return;
  }
}

/**
 * A cover changes, and a file is attached to an item, without a new body version, so the body check never asks for the manifest again,
 * and the page's offline copy lacks the picture or file. The pages among `pageIds` whose saved cover points to an attachment that their
 * downloaded copy does not have, or whose list of files (`database_page_files`) names one: their manifest must be asked again. Reads
 * only, so a read transaction can answer it before a writer turn is taken; the answer is a hint until it is decided again inside the
 * write.
 */
export function* coversDue(tx: ReadTransaction, pageIds: readonly string[]): Task<string[]> {
  // One statement for both: this runs with every batch of changed pages. `observation` null: a file of the list is missing.
  const rows = yield* tx.all<{ page_id: string; observation: string | null }>(
    `SELECT r.page_id, r.observation FROM sidebar_revisions r JOIN download_pages p USING (page_id)
     WHERE r.page_id IN (SELECT value FROM json_each(?1)) AND r.generation = p.generation AND p.manifest = 1 AND p.manifest_due = 0
     UNION ALL
     SELECT p.page_id, NULL FROM database_page_files f JOIN download_pages p USING (page_id)
     WHERE p.page_id IN (SELECT value FROM json_each(?1)) AND p.manifest = 1 AND p.manifest_due = 0
       AND EXISTS (SELECT 1 FROM json_each(f.list, '$.files') file
         WHERE NOT EXISTS (SELECT 1 FROM download_assets a WHERE a.page_id = p.page_id AND a.asset_id = file.value->>'id'))`,
    [JSON.stringify(pageIds)],
  );
  const due = new Set<string>();
  for (const { page_id: pageId, observation } of rows) {
    if (observation !== null) {
      const id = coverAttachment(observation);
      if (!id || (yield* tx.all("SELECT 1 FROM download_assets WHERE page_id = ? AND asset_id = ?", [pageId, id])).length) continue;
    }
    due.add(pageId);
  }
  return [...due];
}

/**
 * When a page's saved cover points to an attachment its downloaded copy does not have, ask for the manifest again. The
 * manifest then lists the picture and the queue fetches it like any page image. Decides from the rows as the write
 * sees them. Returns the pages marked.
 */
export function* refreshCoverManifests(tx: WriteTransaction, pageIds: readonly string[]): Task<string[]> {
  const due = yield* coversDue(tx, pageIds);
  for (const pageId of due) {
    yield* tx.run({ table: "download_pages", key: pageId }, "UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0 WHERE page_id = ?", [pageId]);
  }
  return due;
}
