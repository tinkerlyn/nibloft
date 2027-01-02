import { ConnectionError } from "../../connection/errors";
import type { DatabaseViewInfo } from "../../reuse/database";
import type { Replica } from "../../storage";
import type { ReadTransaction, Task } from "../../storage/transaction";
import { canProjectViewEdits, projectViews, storedViews, viewEntries } from "../view-config/projection";
import { sameCell } from "./overlay";
import { frameBodies, readableProjection } from "./replica";
import { forgetSectionViews, readSectionViews, sectionViewsTable, writeSectionView, type SectionPlace } from "./sectionViewsStore";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport } from "./types";

export type { SectionPlace } from "./sectionViewsStore";

/** What this iPad has for the section of a page that shows a view. */
export type SectionShown = {
  /** What the database is called. */
  title: string;
  /** Null: the view was deleted. Undefined: only the server knows it. */
  view?: DatabaseViewInfo | null;
  /** It was made for the section: the copy doesn't say when it changes. */
  made: boolean;
  /** The column in which the shown rows name the page isn't there, or is no relation any more. */
  columnGone: boolean;
  /** Changes with each answer that brought something to the copy. */
  watermark: string;
  /** The server doesn't have the page yet: it was made here. */
  unsent: boolean;
};

const watched = new Set([sectionViewsTable, "database_frames", "database_selections", "sync_outbox", "sync_catalog", "sync_recovery"]);

/** The views of sections: among those of the copy of their database, or else what the server said about them. */
export class SectionViews {
  constructor(
    private readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
  ) {}

  /** Now and after each commit that changes it. Undefined while no copy of the database may be read. */
  observe(databaseId: string, viewId: string, { page, within }: { page: string; within?: string }, receive: (shown: SectionShown | undefined) => void): () => void {
    const { replica, canRead } = this;
    const selection: DatabaseSelection = { databaseId };
    const key = selectionKey(selection);
    let active = true;
    let revision = 0;
    let last: { shown: SectionShown | undefined } | undefined;
    const load = () => {
      const reading = ++revision;
      const give = (shown: SectionShown | undefined) => {
        if (!active || reading !== revision) return;
        const next = canRead() ? shown : undefined;
        if (last && sameCell(last.shown, next)) return;
        last = { shown: next };
        receive(next);
      };
      if (!canRead() || replica.restoredFromBackup) return give(undefined);
      void replica
        .readSnapshot(function* (tx): Task<SectionShown | undefined> {
          const projection = yield* readableProjection(tx, key);
          const [schema] = projection ? yield* frameBodies(tx, key, ["schema"]) : [];
          if (!projection?.environment || schema?.type !== "schema") return;
          const saved = yield* storedViews(tx, key);
          const views = projectViews(saved, canProjectViewEdits(selection, schema) ? yield* viewEntries(tx, projection) : [], false);
          const own = views.find(({ id }) => id === viewId) ?? (saved.some(({ id }) => id === viewId) ? null : undefined);
          const [kept] = own === undefined ? yield* readSectionViews(tx, key, viewId) : [];
          return {
            title: schema.database?.title ?? "",
            view: own === undefined ? kept?.view : own,
            made: own === undefined,
            columnGone: within !== undefined && !schema.properties.some(({ id, type }) => id === within && type === "relation"),
            watermark: JSON.stringify(projection.environment.watermark),
            unsent: yield* isUnsent(tx, page),
          };
        })
        .then(give, () => give(undefined));
    };
    const stop = replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => watched.has(table))) load();
    });
    load();
    return () => {
      active = false;
      stop();
    };
  }

  /**
   * Asks the server for a view that the copy doesn't have, and keeps the answer. False when this account isn't shown the section
   * (any more), or the page has none of that kind.
   */
  async ask(databaseId: string, viewId: string, place: SectionPlace, signal: AbortSignal): Promise<boolean> {
    const { replica, transport, canRead } = this;
    if (!transport.section || !transport.supportsSections?.()) throw new ConnectionError("update_server");
    const key = selectionKey({ databaseId });
    const copy = (tx: ReadTransaction) => readableProjection(tx, key);
    const start = await replica.readSnapshot(copy);
    if (!start || !canRead()) throw new ConnectionError("cancelled");
    const session = transport.pinnedSession?.() ?? (await transport.session(signal));
    let view: DatabaseViewInfo | null;
    try {
      ({ view } = await transport.section({ databaseId, page: place.page, section: place.section }, session, signal));
    } catch (error) {
      const { status } = error instanceof ConnectionError ? error.details : {};
      if (status !== 403 && status !== 404) throw error;
      await replica.write((tx) => forgetSectionViews(tx, key, viewId));
      return false;
    }
    // The section shows another view by now: this page hears of that with its arrangement. A plain table without an id is for
    // somebody with some projects of the database, who isn't told of the view itself.
    if (view?.id && view.id !== viewId) return true;
    await replica.write(function* (tx) {
      // The copy may have been cleared or refused while the request ran: nothing is kept for it then.
      const current = yield* copy(tx);
      if (signal.aborted || !canRead() || current?.fence !== start.fence) return;
      const [kept] = yield* readSectionViews(tx, key, viewId);
      const next = { host: place.host, page: place.page, section: place.section, view };
      if (!sameCell(kept, next)) yield* writeSectionView(tx, key, viewId, next);
    });
    return true;
  }
}

function* isUnsent(tx: ReadTransaction, page: string): Task<boolean> {
  const rows = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent') AND json_extract(command, '$.type') = 'row.create'
       AND json_extract(command, '$.payload.id') = ? LIMIT 1`,
    [page],
  );
  return rows.length > 0;
}
