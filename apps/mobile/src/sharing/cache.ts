import type { PageRole } from "../reuse/sharing";
import type { ReadTransaction, Replica, Task } from "../storage";
import { parseShareList } from "./client";
import { canReadShares, type ShareList } from "./model";
import type { ShareAttempt } from "./operation";

export type ShareSnapshot = { list: ShareList; readAt: number };
export type ShareContext = { role: PageRole; session: string; generation: string; frame: string; reset: string | null; catalogSeq?: number };

function* readContext(tx: ReadTransaction, pageId: string): Task<ShareContext | undefined> {
  const [context] = yield* tx.all<ShareContext>(
    `SELECT json_extract(frame, '$.role') AS role, session, reset,
            json_extract(watermark, '$.incarnation') AS generation, json_extract(watermark, '$.seq') AS catalogSeq, frame
       FROM sync_catalog JOIN sync_frames ON key = ?
      WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)`,
    ["page:" + pageId],
  );
  if (canReadShares(context?.role)) return context;
}

export const needsCatalogRefresh = (reset: string | null) => reset !== null && reset !== "access_changed";

export function sameSharingScope(a: ShareContext, b: ShareContext) {
  return a.role === b.role && a.session === b.session && a.generation === b.generation && a.frame === b.frame;
}

export class SharingCache {
  /** One unresolved receipted write per page in this account's live replica. */
  readonly pendingWrites = new Map<string, ShareAttempt>();

  constructor(
    private readonly replica: Replica,
    private readonly available: () => boolean = () => true,
  ) {}

  subscribe(pageId: string, listener: () => void) {
    return this.replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table, key }) => table === "sync_catalog" || table === "sync_recovery" || (table === "sync_frames" && (!key || key === "page:" + pageId)),
        )
      )
        listener();
    });
  }

  async context(pageId: string) {
    if (!this.available()) return;
    const context = await this.replica.readSnapshot((tx) => readContext(tx, pageId));
    if (this.available()) return context;
  }

  async read(pageId: string): Promise<ShareSnapshot | undefined> {
    if (!this.available()) return;
    const snapshot = await this.replica.readSnapshot(function* (tx) {
      const current = yield* readContext(tx, pageId);
      if (!current || needsCatalogRefresh(current.reset)) return;
      const [row] = yield* tx.all<{ read_at: number; share_list: string }>(
        "SELECT read_at, share_list FROM sharing_snapshots WHERE page_id = ? AND role = ? AND session = ? AND generation = ?",
        [pageId, current.role, current.session, current.generation],
      );
      if (row) return { list: parseShareList(JSON.parse(row.share_list)), readAt: row.read_at };
    });
    if (this.available()) return snapshot;
  }

  async save(pageId: string, context: ShareContext, snapshot: ShareSnapshot, signal?: AbortSignal) {
    const { team: _team, ...grants } = snapshot.list;
    const available = this.available;
    if (!available()) return false;
    const saved = await this.replica.write(function* (tx) {
      const current = yield* readContext(tx, pageId);
      // The requested page must still have the same catalog frame and access scope.
      if (signal?.aborted || !available() || !current || needsCatalogRefresh(current.reset) || !sameSharingScope(current, context)) return false;
      yield* tx.run(
        { table: "sharing_snapshots", key: pageId },
        `INSERT INTO sharing_snapshots VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(page_id) DO UPDATE SET role = excluded.role, session = excluded.session,
         generation = excluded.generation, read_at = excluded.read_at, share_list = excluded.share_list`,
        [pageId, context.role, context.session, context.generation, snapshot.readAt, JSON.stringify(grants)],
      );
      return true;
    });
    return saved && available();
  }

  clear(pageId: string) {
    return this.replica.write((tx) => tx.run({ table: "sharing_snapshots", key: pageId }, "DELETE FROM sharing_snapshots WHERE page_id = ?", [pageId]));
  }
}
