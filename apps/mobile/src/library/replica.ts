import { backlinkExcerpt, documentLinkedIds, documentLinksTo, type PageGraph } from "../reuse/discovery";
import type { ReadTransaction, Replica, Task } from "../storage";
import type { PageFrame } from "../sync/types";
import { readReferenceDocument } from "./document";

export type DiscoveryPage = {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  workspaceId: string;
  kind: PageFrame["kind"];
  pageType: string | null;
  createdAt: string | null;
  updatedAt: null;
  workspaceName: string | null;
  workspaceKind: "personal" | "shared" | null;
  downloaded: 0 | 1;
};

export type GraphLink = PageGraph["links"][number];
export type BacklinkRow = { page: DiscoveryPage; excerpt: string };
export const linkPageSize = 24;
export const graphPageSize = 8;
const catalogBatchSize = 256;
const home = "(SELECT frame ->> 'homePageId' FROM sync_frames WHERE key = 'sidebar')";
const pageKeys = "f.key >= 'page:' AND f.key < ('page' || char(59))";
const libraryPage = `${pageKeys} AND f.frame ->> 'kind' <> 'row' AND json_type(f.frame, '$.tree') = 'object'
  AND substr(f.key, 6) IS NOT ${home}`;
const generation = "c.watermark ->> 'incarnation'";
const availableBody = "d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'";
const scope = `SELECT reset FROM sync_catalog WHERE singleton = 1 AND NOT EXISTS (SELECT 1 FROM sync_recovery)`;

// The catalog carries creation time only for the tree. Other date and author metadata stays absent.
const projection = `f.frame ->> 'id' AS id, f.frame ->> 'title' AS title, f.frame ->> 'icon' AS icon,
  f.frame ->> 'parentId' AS parentId, f.frame ->> 'workspaceId' AS workspaceId, f.frame ->> 'kind' AS kind,
  f.frame ->> 'pageType' AS pageType, strftime('%Y-%m-%dT%H:%M:%fZ', (f.frame ->> 'tree') ->> 'createdAt' / 1000.0, 'unixepoch') AS createdAt,
  NULL AS updatedAt, w.frame ->> 'kind' AS workspaceKind, CASE WHEN w.frame ->> 'kind' <> 'personal' THEN w.frame ->> 'name' END AS workspaceName,
  EXISTS (SELECT 1 FROM download_pages d WHERE d.page_id = f.frame ->> 'id' AND d.generation = ${generation}
    AND ${availableBody} AND (d.kind <> 'file' OR (d.manifest AND EXISTS (
      SELECT 1 FROM download_assets a WHERE a.page_id = d.page_id AND a.verified AND NOT a.grant_pending
    )))) AS downloaded`;
const pageJoins = `JOIN sync_catalog c ON c.singleton = 1
  LEFT JOIN sync_frames w ON w.key = 'space:' || (f.frame ->> 'workspaceId')`;

type LinkRow = { source: string; target: string; kind: GraphLink["kind"] };
type PageBatch<T> = { status: "ready"; rows: T[]; next: number | null } | { status: "unavailable" | "updating"; rows: []; next: null };
const unavailable = { status: "unavailable", rows: [], next: null } as const satisfies PageBatch<never>;
const updating = { status: "updating", rows: [], next: null } as const satisfies PageBatch<never>;
type DiscoveryChange = "scope" | "body-unavailable" | "downloads" | "references";
export const catalogDownloadRefreshMs = 180;
type CatalogRead = { status: "ready"; pages: DiscoveryPage[] } | { status: "updating" | "unavailable"; pages: [] };

// The existing search backfill also projects references from bodies downloaded before migration 800.
export class DiscoveryReplica {
  private revision = 0;
  private bodyRevision = 0;
  private readonly listeners = new Set<(change: DiscoveryChange) => void>();
  private detach?: () => void;

  constructor(
    private readonly replica: Replica,
    private readonly canRead: () => boolean,
    private readonly subscribeStatus: (listener: () => void) => () => void,
  ) {}

  subscribe = (listener: (invalidate: boolean) => void) => this.observe((change) => listener(change === "scope" || change === "body-unavailable"));

  subscribeCatalog = (listener: (invalidate: boolean) => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = this.observe((change) => {
      if (change === "scope") {
        clearTimeout(timer);
        timer = undefined;
        listener(true);
      } else if (change !== "references" && timer === undefined) {
        // Use a single refresh window so continuous downloads also make progress.
        timer = setTimeout(() => {
          timer = undefined;
          listener(false);
        }, catalogDownloadRefreshMs);
      }
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  };

  private observe(listener: (change: DiscoveryChange) => void) {
    this.listeners.add(listener);
    if (!this.detach) {
      let readable = this.canRead() && !this.replica.restoredFromBackup;
      const stopStatus = this.subscribeStatus(() => {
        const current = this.canRead() && !this.replica.restoredFromBackup;
        if (readable === current) return;
        readable = current;
        this.changed("scope");
      });
      const stopReplica = this.replica.subscribe(({ changes }) => {
        if (
          changes.some(
            ({ table, key }) =>
              table === "sync_recovery" ||
              table === "sync_catalog" ||
              (table === "sync_frames" && (!key || key === "sidebar" || key.startsWith("page:") || key.startsWith("space:"))),
          )
        )
          this.changed("scope");
        else if (changes.some(({ table, key }) => table === "download_pages" && key?.startsWith("unavailable"))) this.changed("body-unavailable");
        else if (changes.some(({ table }) => table === "download_pages" || table === "download_assets")) this.changed("downloads");
        else if (changes.some(({ table }) => table === "discovery_links")) this.changed("references");
      });
      this.detach = () => {
        stopReplica();
        stopStatus();
      };
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.detach?.();
        this.detach = undefined;
      }
    };
  }

  private changed(change: DiscoveryChange) {
    if (change === "scope") this.revision++;
    if (change === "body-unavailable") this.bodyRevision++;
    for (const listener of this.listeners) listener(change);
  }

  private async read<T>(read: (tx: ReadTransaction) => Task<T>, signal?: AbortSignal, usesBodies = true): Promise<T | undefined> {
    if (signal?.aborted || !this.canRead() || this.replica.restoredFromBackup) return;
    const stop = this.observe(() => undefined);
    const revision = this.revision;
    const bodyRevision = this.bodyRevision;
    try {
      const result = await this.replica.readSnapshot(read, { signal });
      if (
        !signal?.aborted &&
        revision === this.revision &&
        (!usesBodies || bodyRevision === this.bodyRevision) &&
        this.canRead() &&
        !this.replica.restoredFromBackup
      )
        return result;
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      stop();
    }
  }

  catalog = async (signal?: AbortSignal): Promise<CatalogRead> => {
    const stop = this.observe(() => undefined);
    const revision = this.revision;
    const unreadable: CatalogRead = { status: "unavailable", pages: [] };
    try {
      const pages: DiscoveryPage[] = [];
      let after = "page:";
      while (!signal?.aborted && revision === this.revision) {
        const batch = await this.read(
          function* (tx): Task<CatalogRead> {
            const [state] = yield* tx.all<{ reset: string | null }>(scope);
            if (!state) return { status: "unavailable", pages: [] };
            if (state.reset !== null) return { status: "updating", pages: [] };
            const rows = yield* tx.all<DiscoveryPage>(
              `SELECT ${projection} FROM sync_frames f ${pageJoins}
             WHERE ${libraryPage} AND f.key > ? ORDER BY f.key LIMIT ${catalogBatchSize}`,
              [after],
            );
            return { status: "ready", pages: rows };
          },
          signal,
          false,
        );
        if (!batch || revision !== this.revision) return unreadable;
        if (batch.status !== "ready") return batch;
        pages.push(...batch.pages);
        if (batch.pages.length < catalogBatchSize) return { status: "ready", pages };
        after = "page:" + batch.pages.at(-1)!.id;
        // Let React Native process input between batches and release the SQLite reader.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return unreadable;
    } finally {
      stop();
    }
  };

  graphLinks = async (node: string, offset: number, children: boolean, signal?: AbortSignal): Promise<PageBatch<GraphLink>> =>
    (await this.read(function* (tx): Task<PageBatch<GraphLink>> {
      const [state] = yield* tx.all<{ reset: string | null }>(scope);
      if (!state) return unavailable;
      if (state.reset !== null) return updating;
      const [focus] = yield* tx.all(`SELECT 1 FROM sync_frames f WHERE f.key = ? AND ${libraryPage}`, ["page:" + node]);
      if (!focus) return unavailable;
      const rows = yield* tx.all<LinkRow>(
        `WITH candidates(source, target, hierarchy) AS (
           SELECT ?, f.frame ->> 'id', 1 FROM sync_frames f WHERE ${libraryPage} AND f.frame ->> 'parentId' = ?
           UNION ALL
           SELECT f.frame ->> 'parentId', ?, 1 FROM sync_frames f WHERE f.key = ? AND f.frame ->> 'parentId' IS NOT NULL
           UNION ALL
           SELECT page_id, target_id, 0 FROM discovery_links WHERE page_id = ?
           UNION ALL
           SELECT page_id, target_id, 0 FROM discovery_links WHERE target_id = ?
         )
         SELECT source, target, CASE max(hierarchy) WHEN 1 THEN 'child' ELSE 'link' END AS kind
         FROM candidates
         JOIN sync_frames f ON f.key = 'page:' || CASE WHEN source = ? THEN target ELSE source END
         WHERE source <> target AND ${libraryPage} AND (hierarchy = 1 OR EXISTS (
           SELECT 1 FROM download_pages d JOIN sync_catalog c ON c.singleton = 1 AND d.generation = ${generation}
           JOIN sync_frames src ON src.key = 'page:' || source
           WHERE d.page_id = source AND d.kind = 'document' AND ${availableBody}
             AND coalesce(src.frame ->> 'pageType', 'document') = 'document' AND src.frame ->> 'kind' <> 'database'
         ))
         GROUP BY source, target HAVING ? OR max(hierarchy) = 0
         ORDER BY source, target LIMIT ? OFFSET ?`,
        [node, node, node, "page:" + node, node, node, node, children ? 1 : 0, graphPageSize + 1, offset],
      );
      return { status: "ready", rows: rows.slice(0, graphPageSize), next: rows.length > graphPageSize ? offset + graphPageSize : null };
    }, signal)) ?? unavailable;

  backlinks = async (target: string, offset: number, signal?: AbortSignal): Promise<PageBatch<BacklinkRow>> =>
    (await this.read(function* (tx): Task<PageBatch<BacklinkRow>> {
      const [state] = yield* tx.all<{ reset: string | null }>(scope);
      if (!state) return unavailable;
      if (state.reset !== null) return updating;
      const [allowed] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + target]);
      if (!allowed) return unavailable;
      const pages = yield* tx.all<DiscoveryPage>(
        `SELECT ${projection} FROM discovery_links l
         JOIN sync_frames f ON f.key = 'page:' || l.page_id ${pageJoins}
         JOIN download_pages d ON d.page_id = l.page_id AND d.generation = ${generation}
         WHERE l.target_id = ? AND l.page_id <> ? AND ${availableBody}
           AND coalesce(f.frame ->> 'pageType', 'document') = 'document' AND f.frame ->> 'kind' <> 'database'
         ORDER BY l.page_id LIMIT ? OFFSET ?`,
        [target, target, linkPageSize + 1, offset],
      );
      const rows: BacklinkRow[] = [];
      for (const page of pages.slice(0, linkPageSize)) {
        if (signal?.aborted) break;
        const [download] = yield* tx.all<{ body: Uint8Array }>("SELECT body FROM download_pages WHERE page_id = ?", [page.id]);
        const document = download && readReferenceDocument(download.body);
        if (!document || !documentLinksTo(document, target)) continue;
        const ids = [...documentLinkedIds(document)];
        const readable = new Set(
          (yield* tx.all<{ id: string }>("SELECT j.value AS id FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value", [
            JSON.stringify(ids),
          ])).map(({ id }) => id),
        );
        rows.push({ page, excerpt: backlinkExcerpt(document, target, (id) => readable.has(id)) ?? "" });
      }
      return { status: "ready", rows, next: pages.length > linkPageSize ? offset + linkPageSize : null };
    }, signal)) ?? unavailable;
}
