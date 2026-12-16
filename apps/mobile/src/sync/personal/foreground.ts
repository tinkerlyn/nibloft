import { recentWindow } from "../../downloads/model";
import { readableRows } from "../../downloads/store";
import type { ReadTransaction, Replica, Task } from "../../storage";
import type { CommandContext } from "../types";

export type DiscussionAccess = CommandContext & { source: string; epoch: number; pinned: number; wifi: number };
export type PageCheck = ((tx: ReadTransaction) => Task<() => undefined>) & { signal?: AbortSignal };
export class DiscussionCancelled extends Error {}

// All tables read by foreground and background checks, including projection-only row grants.
// Unrelated native commits (e.g. search indexing) need not delay transport.
const pageCheckTables = new Set([
  "sync_catalog",
  "sync_recovery",
  "download_settings",
  "sync_outbox",
  "download_pins",
  "sync_frames",
  "database_selections",
  "database_frames",
]);

export function pageDispatch(replica: Replica, check: PageCheck) {
  return () => replica.prepareDispatch(check, pageCheckTables);
}

// A projected row can be loaded explicitly or pinned directly. It never inherits
// the database's space pin. Keep the granting projection's identity through commit.
export function* discussionAccess(tx: ReadTransaction, id: string, now: number): Task<DiscussionAccess | undefined> {
  const [access] = yield* tx.all<DiscussionAccess>(
    `SELECT c.session, c.watermark->>'incarnation' AS generation, d.grant_epoch AS epoch, d.wifi,
       CASE WHEN f.key IS NOT NULL THEN ''
         ELSE (SELECT json_array(s.registration, s.fence, s.position) ${readableRows} AND r.subject = ? LIMIT 1) END AS source,
       EXISTS (SELECT 1 FROM download_pins p WHERE (p.dormant_at IS NULL OR p.dormant_at > ?)
         AND ((p.kind = 'page' AND p.id = ?) OR
              (p.kind = 'space' AND p.id = f.frame->>'workspaceId' AND EXISTS (SELECT 1 FROM sync_frames WHERE key = 'space:' || p.id)))) AS pinned
     FROM sync_catalog c CROSS JOIN download_settings d LEFT JOIN sync_frames f ON f.key = 'page:' || ?
     WHERE c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND (f.key IS NULL OR f.frame->>'kind' <> 'database')`,
    [id, now - recentWindow, id, id],
  );
  return access?.source != null ? access : undefined;
}

export function discussionCheck(id: string, initial: DiscussionAccess, signal: AbortSignal, allowed: (wifiOnly: boolean) => boolean): PageCheck {
  function* check(tx: ReadTransaction) {
    const current = yield* discussionAccess(tx, id, Date.now());
    if (
      !current ||
      current.session !== initial.session ||
      current.generation !== initial.generation ||
      current.epoch !== initial.epoch ||
      current.source !== initial.source ||
      (initial.pinned && !current.pinned)
    )
      throw new DiscussionCancelled();
    const live = (): undefined => {
      if (signal.aborted || !allowed(!!current.wifi)) throw new DiscussionCancelled();
    };
    live();
    return live;
  }
  return Object.assign(check, { signal });
}
