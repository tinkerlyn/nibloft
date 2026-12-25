import * as Y from "yjs";
import { documentBodySelection } from "../../downloads/store";
import { documentEditsHeld } from "../../policy/document-access";
import type { ReadTransaction, Task } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { accessUnknown } from "./rows";

/**
 * A downloaded Document as a reader shows it. `version` is the body's own version, for everything that compares
 * versions (card previews, `canPreview`); `shown` names what is shown, for caches of parsed blocks, and equals
 * `version` unless editor rows are layered on the body. `withheld`: the page has such rows, left out while its access is
 * checked again (`accessUnknown`).
 */
export type ShownDocument = { body: Uint8Array; version: string; shown: string; withheld?: true };

/**
 * The last layered result of a few pages (`readShownDocument`), so that a read whose rows did not change costs one
 * query of their IDs. The download queue drops a page's entry when the page's rows, body or access change, and every
 * entry when it stops (sign-out), so that it holds no page text the replica no longer holds. A read stores what it
 * layered only if nothing was dropped since it began (`reader`).
 */
export class ShownCache {
  private readonly entries = new Map<string, { ids: string; shown: string; body: Uint8Array }>();
  private drops = 0;

  /** For one read: it stores nothing if an entry was dropped after this call. */
  reader(): ShownRead {
    const epoch = this.drops;
    return {
      get: (pageId, ids) => {
        const entry = this.entries.get(pageId);
        return entry?.ids === ids ? entry : undefined;
      },
      store: (pageId, entry) => {
        if (epoch !== this.drops) return;
        this.entries.delete(pageId);
        if (this.entries.size >= CACHED_PAGES) this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(pageId, entry);
      },
    };
  }

  /** Forgets the page's entry, or every entry. */
  drop(pageId?: string) {
    this.drops++;
    if (pageId === undefined) this.entries.clear();
    else this.entries.delete(pageId);
  }

  /** The pages with an entry, for tests. */
  pages() {
    return [...this.entries.keys()];
  }
}
export type ShownRead = {
  get(pageId: string, ids: string): { shown: string; body: Uint8Array } | undefined;
  store(pageId: string, entry: { ids: string; shown: string; body: Uint8Array }): void;
};
const CACHED_PAGES = 8;

/**
 * A 128-bit digest of the rows' IDs (cyrb128, four mixed 32-bit lanes), with their count: with the body's version it
 * names what a reader shows, for caches of parsed blocks. The IDs are random UUIDs this iPad made, so two different
 * lists never share a name in practice.
 */
function rowsDigest(ids: readonly string[]) {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  const mix = (code: number) => {
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  };
  for (const id of ids) {
    for (let index = 0; index < id.length; index++) mix(id.charCodeAt(index));
    mix(0x2c);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return `${ids.length}.${[h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, "0")).join("")}`;
}

const pending = (doc: Y.Doc) => !!doc.store.pendingStructs || !!doc.store.pendingDs;

/** The body with every row applied in order, leaving out each row that throws or leaves something pending. The caller destroys it. */
function layerDocument(body: Uint8Array, rows: readonly Uint8Array[]): Y.Doc {
  const build = (accepted: readonly Uint8Array[]) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, body);
    for (const bytes of accepted) Y.applyUpdate(doc, bytes);
    return doc;
  };
  const accepted: Uint8Array[] = [];
  let doc = build(accepted);
  try {
    for (const bytes of rows) {
      let fits = true;
      try {
        Y.applyUpdate(doc, bytes);
        fits = !pending(doc);
      } catch {
        fits = false;
      }
      if (fits) accepted.push(bytes);
      else {
        doc.destroy();
        doc = build(accepted);
      }
    }
    return doc;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

function layer(body: Uint8Array, rows: readonly Uint8Array[]): Uint8Array {
  const doc = layerDocument(body, rows);
  try {
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function* hasTable(tx: ReadTransaction, name: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", [name])).length > 0;
}

/**
 * Which of a page's rows a reader shows on its downloaded body (`readShownDocument`): none, when the page has no unsent
 * editor rows of the catalog's session and generation; "withheld", none while its access is checked again; "server",
 * the rows the server has, while its edits are locked; or "all".
 */
function* readerRows(tx: ReadTransaction, pageId: string): Task<"withheld" | "server" | "all" | undefined> {
  const unsent = yield* tx.all("SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 LIMIT 1", [pageId]);
  // A replica opened with an older migration list, as upgrade tests do, has no editor tables.
  if (!unsent.length || !(yield* hasTable(tx, "document_edits"))) return;
  const catalog = yield* readCatalogState(tx);
  if (!catalog) return;
  const target = [catalog.session, catalog.watermark.incarnation];
  const edits = yield* tx.all(
    `SELECT 1 FROM document_updates u JOIN document_edits e ON e.page_id = u.page_id AND e.operation_id = u.operation_id
     WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 AND e.session = ? AND e.generation = ? LIMIT 1`,
    [pageId, ...target],
  );
  if (!edits.length) return;
  const stale = yield* tx.all("SELECT 1 FROM document_edits WHERE page_id = ? AND (session <> ? OR generation <> ?) LIMIT 1", [pageId, ...target]);
  if (stale.length) return;
  if (yield* accessUnknown(tx, pageId)) return "withheld";
  return (yield* documentEditsHeld(tx, pageId)) ? "server" : "all";
}

const layeredRows = (rows: "server" | "all") =>
  `FROM document_updates WHERE page_id = ? ${rows === "server" ? "AND (origin <> 'local' OR acknowledged = 1)" : ""} ORDER BY sequence`;

/**
 * A downloaded Document for a reader. The body is shown as it is, with its own version, unless the page has editor
 * rows: unsent local rows with a `document_edits` row of the catalog's session and restore generation, which only the
 * editing session writes. Then the reader shows what the editing session builds from (`readSession`): the body with
 * every row of the page applied in sequence order (editor rows, draft rows of a page created on this iPad, acknowledged
 * and remote rows), so that the next reader view never shows older text than the editor just showed while the edits
 * are unsent (offline, or before the body catches up). A page with a `document_edits` row of another session or
 * generation is shown as its body: the session reconciles it first, and its rows wait for that. Rows that do not
 * integrate are left out, and so are all of a page whose access is being checked again (`accessUnknown`), where unsent
 * typing counts as locked. While the page's edits are locked (`document_edit_holds`), its unsent rows alone are left out:
 * the rest is the server's. A page without editor rows reads as its body alone, as before the editor; a database row's
 * body has none (the session refuses it). `condition` narrows the body's query; `cache` keeps the layered result of a few pages (`ShownCache.reader`).
 */
export function* readShownDocument(tx: ReadTransaction, pageId: string, condition = "", cache?: ShownRead): Task<ShownDocument | undefined> {
  const [stored] = yield* tx.all<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${documentBodySelection} ${condition}`, [pageId]);
  if (!stored) return;
  const plain = { body: stored.body, version: stored.version, shown: stored.version };
  const shows = yield* readerRows(tx, pageId);
  if (!shows) return plain;
  if (shows === "withheld") return { ...plain, withheld: true };
  const layered = layeredRows(shows);
  const ids = (yield* tx.all<{ operation_id: string }>(`SELECT operation_id ${layered}`, [pageId])).map(({ operation_id }) => operation_id);
  if (!ids.length) return plain;
  const key = `${stored.version}\n${ids.join(",")}`;
  const cached = cache?.get(pageId, key);
  if (cached) return { body: cached.body, version: stored.version, shown: cached.shown };
  const shown = `${stored.version}+${rowsDigest(ids)}`;
  const rows = yield* tx.all<{ bytes: Uint8Array }>(`SELECT bytes ${layered}`, [pageId]);
  let body: Uint8Array;
  try {
    body = layer(
      stored.body,
      rows.map(({ bytes }) => bytes),
    );
  } catch {
    return plain;
  }
  cache?.store(pageId, { ids: key, shown, body });
  return { body, version: stored.version, shown };
}

/**
 * The rows search lays on a page's downloaded body, named by `rows`, or nothing when it indexes the body alone. They are
 * what a reader shows (`readerRows`) and, once the last of them is acknowledged, all of them until the body that
 * carries them arrives: a reader goes back to the body then, but a word found a moment ago stays found. Locked rows are
 * never among them, nor are unsent ones while access is checked again. `layer` returns undefined for a body that cannot
 * be read; the caller destroys the document.
 */
export function* readSearchedRows(tx: ReadTransaction, pageId: string): Task<{ rows: string; layer: (body: Uint8Array) => Task<Y.Doc | undefined> } | undefined> {
  // Most pages have none. Rows the server sent, alone, are left out: the body follows them, and a reader shows it without them.
  if (!(yield* tx.all("SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' LIMIT 1", [pageId])).length) return;
  const layered = layeredRows((yield* readerRows(tx, pageId)) === "all" ? "all" : "server");
  const rows = yield* tx.all<{ operation_id: string; origin: string }>(`SELECT operation_id, origin ${layered}`, [pageId]);
  if (!rows.some(({ origin }) => origin === "local")) return;
  return {
    rows: rowsDigest(rows.map(({ operation_id }) => operation_id)),
    *layer(body) {
      const updates = yield* tx.all<{ bytes: Uint8Array }>(`SELECT bytes ${layered}`, [pageId]);
      try {
        return layerDocument(
          body,
          updates.map(({ bytes }) => bytes),
        );
      } catch {
        return;
      }
    },
  };
}
