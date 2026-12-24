import { ConnectionError } from "../connection/errors";
import { applyUpdate, ContentString, decodeUpdate, Doc, encodeStateAsUpdate, encodeStateVector, Item, mergeDeleteSets, Skip } from "yjs";
import { purgePageDownloads } from "../downloads/purge";
import { readableDocument, readableRows } from "../downloads/store";
import { canCreatePage } from "../sidebar/creationAccess";
import { appendDocumentUpdate, oweLogScrub, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import { guardCommit, storageTransaction } from "../storage/transaction";
import { readCatalogState } from "../sync/catalog";
import { recoveryLocked } from "../sync/outbox";
import type { CommandContext } from "../sync/types";
import { draftParagraphs, draftText, editDraft } from "./draftText";
import { discardDocumentEdits, DocumentJournal, readHeadBlock, readPendingRows, setHeadBlock, type Block } from "./edit/journal";
import {
  accessEndedEarlier,
  appendDraftText,
  deleteDraftText,
  draftTexts,
  draftTyping,
  endedDraftText,
  forgetAccessEnded,
  hiddenDraftText,
  RECOVERED_TEXT,
  readRecoveredText,
  readTrashHolds,
  recordDraftText,
  serverColumn,
  serverStateRows,
  shownBuffer,
  unsentEditorRows,
} from "./edit/access";
import { draftOutOfView, hiddenTyping, outOfView, relistTyping, trashRequested } from "./edit/rows";
import { addedText } from "./edit/typed";
import { AccountSender } from "./edit/largePages";
import { DocumentRequestBudget, type DocumentUpdateWire, type DraftPolicy, type SendContext, type SendUpdates } from "./edit/send";

export function* seedDocument(tx: WriteTransaction, pageId: string, command: string, databaseId?: string): Task<void> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset) throw new Error("Refresh the account before creating a document.");
  yield* tx.run({ table: "document_drafts", key: pageId }, "INSERT OR IGNORE INTO document_drafts(page_id, create_id, session, generation, database_id, blocked) VALUES (?, ?, ?, ?, ?, 0)",
    [pageId, command, catalog.session, catalog.watermark.incarnation, databaseId ?? null]);
}

type Refusal = "locked" | "forbidden" | "gone" | "generation" | "dependencies" | "rejected" | "clock";
type Draft = CommandContext & {
  create_id: string; database_id: string | null; blocked: number; retired: number;
  // The shared sender also stores "too-large", which the draft reader shows as "rejected". "clock" is a wait, stored
  // with `blocked = 0`: the sender keeps sending, the sidebar does not list it as unsaved work, and the reader shows
  // it only while the rows can still be sent.
  refusal: Refusal | Block | null; refused_catalog: string | null; recovery_text: string | null;
  /** The page's downloaded body was removed while the draft lasted (migration 607; absent before it). */
  body_removed?: number;
};
type DraftRead = {
  text: string; base?: Uint8Array;
  issue?: Refusal | "rich" | "upgrade" | "ended";
  /** Text recovered from editor rows, offered with Copy and Discard only: nothing is left to retry. */
  recovered?: true;
  /**
   * Something the person typed and that was not sent may not be in `text` (`draftTyping`): the reader says so, and that
   * Discard deletes it too.
   */
  missing?: true;
  /**
   * The Document editor's rows are among what Discard deletes. They can hold more than typing (an image, formatting, a
   * deletion), which `text` does not show and Discard's confirmation then covers.
   */
  edits?: true;
  /**
   * With `text`: Discard also takes what this iPad stored of the page (`discardsStoredPage`), which its confirmation then
   * says. Without, unsent rows that give back text the server lost are all there is to tell of: the reader says that
   * instead, and never shows that text.
   */
  server?: true;
  /**
   * The page's body is to be downloaded again (`partial`): the reader shows the page loading, offers no text and takes
   * no typing until it is back.
   */
  awaitingBody?: true;
};
const authority = new Set(["document_drafts", "sync_catalog", "sync_outbox", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
const watched = new Set([...authority, "document_updates", "sync_detached_updates", "download_pages"]);
/** Tables whose commits can end an editing session's access to its page. */
const access = new Set(["sync_catalog", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
const shown = (refusal: Refusal | Block): Refusal => (refusal === "too-large" ? "rejected" : refusal);

// A draft of an earlier catalog session that the trash holds is offered too: its rows are reconciled before anything is
// sent, once the page is restored, and become recovery text if it is deleted for good.
function* context(tx: ReadTransaction, id: string) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || (yield* recoveryLocked(tx))) return;
  const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
  if (!draft) return;
  if (draft.session !== catalog.session && !(yield* readTrashHolds(tx)).some(({ page_id }) => page_id === id)) return;
  return { draft, catalog };
}

function* confirmed(tx: ReadTransaction, id: string, database: string | null): Task<boolean | undefined> {
  const [page] = yield* tx.all<{ writable: number }>(
    `SELECT frame->>'role' IN ('full','editor') AND coalesce(frame->>'locked',0) = 0 AS writable
     FROM sync_frames WHERE key = 'page:' || ?`, [id],
  );
  if (page) return !!page.writable;
  if (!database) return;
  const [row] = yield* tx.all<{ writable: number }>(
    `SELECT db.frame->>'role' IN ('full','editor') AND coalesce(r.body->>'$.row.locked',0) = 0 AS writable
     ${readableRows} AND r.subject = ? AND s.database_id = ? LIMIT 1`, [id, database],
  );
  return row && !!row.writable;
}

function* draftAccess(tx: ReadTransaction, id: string): Task<{ draft: Draft; confirmed: boolean } | undefined> {
  const current = yield* context(tx, id);
  if (!current) return;
  const { catalog, draft } = current;
  if (draft.retired || catalog.reset || draft.generation !== catalog.watermark.incarnation) return;
  const [create] = yield* tx.all<{ state: string; workspaceId: string; parentId: string | null }>(
    `SELECT state, command->>'$.payload.workspaceId' AS workspaceId, command->>'$.payload.parentId' AS parentId
     FROM sync_outbox WHERE id = ? AND session = ? AND generation = ?`, [draft.create_id, draft.session, draft.generation],
  );
  if (create?.state === "not_sent") return;
  const writable = yield* confirmed(tx, id, draft.database_id);
  if (writable) return { draft, confirmed: !create || create.state === "applied" };
  if (!create || writable === false) return;
  if (draft.database_id) {
    const [parent] = yield* tx.all<{ workspaceId: string }>(
      "SELECT frame->>'workspaceId' AS workspaceId FROM sync_frames WHERE key = 'page:' || ?", [draft.database_id],
    );
    if (!parent || !(yield* canCreatePage(tx, { workspaceId: parent.workspaceId, parentId: draft.database_id }, true))) return;
  } else if (!(yield* canCreatePage(tx, create))) return;
  return { draft, confirmed: false };
}

function* localDocument(tx: ReadTransaction, id: string) {
  const [snapshot] = yield* tx.all<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${readableDocument}`, [id]);
  const updates = yield* tx.all<{ bytes: Uint8Array; acknowledged: number }>(
    "SELECT bytes, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [id],
  );
  const doc = new Doc();
  if (snapshot) applyUpdate(doc, snapshot.body);
  const pending = updates.some(({ acknowledged }) => !acknowledged);
  const checkpoint = snapshot && !pending ? encodeStateAsUpdate(doc) : undefined;
  for (const { bytes } of updates) applyUpdate(doc, bytes);
  const merged = checkpoint && encodeStateAsUpdate(doc);
  // Compare the complete update, including deletions, before relinquishing the journal.
  const covered = !updates.length || (!!merged && checkpoint!.length === merged.length && merged.every((byte, i) => byte === checkpoint![i]));
  // A body the replica holds whether or not the read may use it (`partial`).
  const stored = !!(yield* tx.all("SELECT 1 FROM download_pages WHERE page_id = ? AND body IS NOT NULL", [id])).length;
  return { doc, pending, covered, version: snapshot?.version, stored };
}

/** Rows that build on text the document lacks: Yjs holds back each of them from its first change to that text on. */
const incomplete = (doc: Doc) => !!(doc.store.pendingStructs || doc.store.pendingDs);

/**
 * Whether what the replica holds of the draft is less than the iPad knew of the page, so that a save diffed from it
 * could delete what it does not show: never show an older state than was shown. Two ways:
 *
 * - No body the read may use (`readableDocument`), though the iPad held one: one is stored and the read may not use it
 *   (whatever says no: `body_unavailable` written in place by the queue, another generation or kind, the page listed
 *   as another type, or any reason added later), or one was deleted while the draft lasted (`body_removed`, set by
 *   migration 607's trigger: the catalog's purge of a page in the trash or of a held row body, Remove downloads,
 *   eviction once no reader holds it). The rows alone then show lines the server may have changed or deleted since
 *   (the iPad had downloaded that), and none of other people's: typing into a line someone deleted was lost, deleting
 *   a line took words someone typed into it, unseen.
 * - The rows leave structs or deletions pending (`incomplete`): they build on text neither the body nor the rows hold.
 *   A save diffed from what integrates deletes whole paragraphs whose held-back text it never saw: the person's words,
 *   or another person's line a save moved (seeds 7101 and 7117 of send.random).
 *
 * A draft that never had a body (a page made offline, or not downloaded yet) is not partial: everything it shows is
 * the person's own, and other people's edits since merge as two clients' concurrent edits do. It stays editable.
 */
const partial = (doc: Doc, draft: Draft, { version, stored }: { version?: string; stored: boolean }) =>
  incomplete(doc) || (version === undefined && (stored || !!draft.body_removed));

function* recoverText(tx: ReadTransaction, id: string, createId: string) {
  // Use locally written bytes only when the catalog no longer grants access. Rows an earlier build set aside when access
  // ended give only their typed text (`draftTexts`), never their bytes: they can carry other people's text. The
  // plain-text buffer is the draft's `recovery_text`.
  const updates = yield* tx.all<{ bytes: Uint8Array }>(
    `SELECT bytes FROM (
       SELECT sequence, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0
       UNION ALL SELECT sequence, bytes FROM sync_detached_updates WHERE page_id = ? AND operation_id = ?
     ) ORDER BY sequence`, [id, id, RECOVERED_TEXT],
  );
  const setAside = yield* tx.all<{ operation_id: string }>(
    "SELECT operation_id FROM sync_detached_updates WHERE page_id = ? AND operation_id NOT IN (?, ?) ORDER BY sequence", [id, RECOVERED_TEXT, createId],
  );
  const earlier = setAside.length ? yield* draftTexts(tx, id) : undefined;
  const typed = setAside.map(({ operation_id }) => earlier?.get(operation_id) ?? "").join("").replace(/^\n+/, "");
  if (!updates.length) return setAside.length ? typed : undefined;
  const doc = new Doc();
  try {
    for (const { bytes } of updates) applyUpdate(doc, bytes);
    const paragraphs = draftParagraphs(doc);
    const text = paragraphs?.length && !doc.store.pendingStructs && !doc.store.pendingDs
      ? draftText(paragraphs)
      // Some journal entries depend on server blocks that have been purged. Recover
      // their inserted characters without reconstructing the inaccessible server copy.
      : updates.flatMap(({ bytes }) => decodeUpdate(bytes).structs.flatMap((item) =>
        item instanceof Item && item.content instanceof ContentString ? [item.content.str] : [])).join("\n");
    return typed.trim() ? `${typed}\n${text}` : text;
  } finally {
    doc.destroy();
  }
}

/**
 * Text recovered from a page's editor rows or draft rows, for a page with no draft of this session. When the reader
 * cannot show the page (`outOfView`), it is gone. When it can, either text was typed into its draft before access ended (here
 * or on an earlier build) and access was granted again, which the draft notes (`access_ended`, set by
 * `endDraftAccess` and when rows an earlier build set aside become text), or a restore or a new session could not
 * place the rows and the page lacks what they depend on: editor rows, and drafts whose rows could not be placed.
 */
function* recovered(tx: ReadTransaction, id: string): Task<DraftRead | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || (yield* recoveryLocked(tx))) return;
  const text = yield* readRecoveredText(tx, id);
  if (text === undefined) return;
  if (yield* outOfView(tx, id)) return { text, issue: "gone", recovered: true };
  // Every column: replicas older than migration 604 have no access_ended.
  const [draft] = yield* tx.all<{ access_ended?: number }>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
  return { text, issue: draft?.access_ended ? "ended" : "dependencies", recovered: true };
}

/**
 * The typing in the unsent editor rows of a page the reader cannot show (`hiddenTyping`): in the trash, or a database
 * row that is held or cannot be read for now. The reader offers it as it offers a held draft's, with Retry, Copy and
 * Discard, until the page can be read again and its rows are sent, or access ends and it becomes recovery text. Rows that
 * typed nothing and give back text the server lost are only named, with Discard: that text is not the person's.
 */
function* hiddenEdits(tx: ReadTransaction, id: string): Task<DraftRead | undefined> {
  if (!(yield* readCatalogState(tx)) || (yield* recoveryLocked(tx))) return;
  const typing = yield* hiddenTyping(tx, id);
  if (!typing) return;
  if (typing.text === undefined) return { text: "", issue: "gone", edits: true, server: true };
  return { text: typing.text, issue: "forbidden", edits: true, ...((yield* discardsStoredPage(tx, id)) && { server: true as const }) };
}

function* unretiredDraft(tx: ReadTransaction, id: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [id])).length > 0;
}

function* inspect(tx: ReadTransaction, id: string, supported: boolean, mayRetire: boolean) {
  const current = yield* context(tx, id);
  if (!current || current.draft.retired) return (yield* hiddenEdits(tx, id)) ?? (yield* recovered(tx, id));
  const { draft, catalog } = current;
  const hidden = (yield* draftOutOfView(tx, id)) || (yield* trashRequested(tx)).has(draft.database_id ?? id);
  // Out of view with editor rows as well as its draft, the page shows the typing of both, and no editable text.
  const edits = yield* hiddenEdits(tx, id);
  // In view too, Discard deletes a draft's editor rows with the rest, and its question says so.
  const editor = (yield* serverColumn(tx)) && (yield* unsentEditorRows(tx, id));
  const goes = editor ? { edits: true as const, ...((yield* discardsStoredPage(tx, id)) && { server: true as const }) } : {};
  const access = edits ? undefined : yield* draftAccess(tx, id);
  // A buffer holds other people's text: out of reach or out of view, it shows only the typing.
  const buffer = yield* shownBuffer(tx, id, draft.recovery_text, hidden);
  const lacking = (missing: boolean) => (missing ? { missing: true as const } : {});
  const clock = draft.refusal === "clock";
  const refusal = draft.blocked && !clock ? shown(draft.refusal ?? "forbidden") : undefined;
  // Without access the rows cannot be sent, so a clock wait reads as the access state, with Copy and Discard.
  if (!access) {
    // Access ended on an earlier build, which kept the draft's rows and buffer: until the next catalog write ends it,
    // the reader offers what that write will keep. Not while its space has just been left and the next catalog has
    // still to confirm a remaining grant: the draft reads as without access, with Retry, as on build 11.
    if ((yield* accessEndedEarlier(tx, id)) && !(yield* tx.all("SELECT 1 FROM space_departed_pages WHERE key = 'page:' || ?", [id])).length) {
      const kept = yield* endedDraftText(tx, id);
      return kept?.trim() ? ({ text: kept, issue: "gone", recovered: true } satisfies DraftRead) : undefined;
    }
    const text = yield* recoverText(tx, id, draft.create_id);
    if (text === undefined && draft.recovery_text === null) return;
    const own = hidden || edits ? yield* hiddenDraftText(tx, id) : undefined;
    return {
      text: own?.text ?? buffer ?? text ?? "",
      issue: draft.generation !== catalog.watermark.incarnation ? "generation" : refusal ?? "forbidden",
      ...lacking(own?.missing ?? buffer !== draft.recovery_text),
      ...goes,
    } satisfies DraftRead;
  }
  const local = yield* localDocument(tx, id);
  const { doc, pending, covered, version } = local;
  try {
    if (mayRetire && access.confirmed && !pending && covered && version !== undefined && draft.recovery_text === null && !refusal) return { retire: true } as const;
    if (partial(doc, draft, local)) {
      // Never the rows' text as the page's: it is only part of it. A refusal or a buffer shows as before, with what
      // the person typed to copy; otherwise the body is either still to come (the reader shows the page loading), or
      // there and the rows still cannot apply on it: what they build on is no longer on the server, and the sender
      // refuses them as `dependencies`.
      if (!refusal && buffer === null && version === undefined) return { text: "", awaitingBody: true } satisfies DraftRead;
      const typed = buffer === null ? yield* draftTyping(tx, id) : { text: buffer, missing: buffer !== draft.recovery_text };
      return { text: typed.text, issue: refusal ?? (buffer === null ? "dependencies" : "rich"), ...lacking(typed.missing), ...goes } satisfies DraftRead;
    }
    const paragraphs = draftParagraphs(doc);
    const issue = refusal ?? (draft.recovery_text !== null || !paragraphs ? "rich" : !supported ? "upgrade" : clock && pending ? "clock" : undefined);
    // Never in a field that can be edited: a save would take the text left out for deleted. The app has none open for
    // such a page, whose draft the recovery list has only for a reason that ends editing.
    const own = issue && issue !== "upgrade" && issue !== "clock" && hidden ? yield* hiddenDraftText(tx, id) : undefined;
    return {
      text: own?.text ?? buffer ?? (paragraphs ? draftText(paragraphs) : (yield* recoverText(tx, id, draft.create_id)) ?? ""),
      base: paragraphs && encodeStateAsUpdate(doc),
      issue,
      ...lacking(own?.missing ?? buffer !== draft.recovery_text),
      ...goes,
    } satisfies DraftRead;
  } finally {
    doc.destroy();
  }
}

function* setRefusal(tx: WriteTransaction, id: string, draft: Pick<Draft, "session" | "generation">, refusal: Refusal | Block | null, stamp: string | null) {
  yield* tx.run({ table: "document_drafts", key: id },
    "UPDATE document_drafts SET blocked = ?, refusal = ?, refused_catalog = ? WHERE page_id = ? AND session = ? AND generation = ? AND retired = 0",
    [refusal && refusal !== "clock" ? 1 : 0, refusal, stamp, id, draft.session, draft.generation]);
}

type Ranges = Map<number, { from: number; to: number }[]>;

/** The items the updates insert and the ranges they delete, by client. */
function contents(updates: readonly Uint8Array[]): [items: Ranges, deletions: Ranges] {
  const decoded = updates.map((update) => decodeUpdate(update));
  const items: Ranges = new Map();
  for (const { structs } of decoded)
    for (const struct of structs) {
      if (struct instanceof Skip) continue;
      const { client, clock } = struct.id;
      const ranges = items.get(client) ?? [];
      ranges.push({ from: clock, to: clock + struct.length });
      items.set(client, ranges);
    }
  const deletions: Ranges = new Map();
  for (const [client, ranges] of mergeDeleteSets(decoded.map(({ ds }) => ds)).clients)
    deletions.set(client, ranges.map(({ clock, len }) => ({ from: clock, to: clock + len })));
  return [items, deletions];
}

/**
 * Whether Discard has to take what this iPad stored of the page too (`dropStoredPage`), before it deletes the page's
 * rows. It does when one of them gives back what the server lost. It also does when the stored copy holds any of what
 * the person's own rows do: typing the server took, though its answer never came, or a deletion someone else made as
 * well. The server can have lost it since, and no row says so, as the person's own carries it already (`held` in
 * session.ts): the next editing session would find it in the stored copy, not on the server, and send it.
 */
function* discardsStoredPage(tx: ReadTransaction, id: string): Task<boolean> {
  if (!(yield* serverColumn(tx))) return false;
  if ((yield* serverStateRows(tx, id)).size) return true;
  const rows = yield* tx.all<{ bytes: Uint8Array }>(
    `SELECT u.bytes FROM document_edits e JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id
     WHERE e.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0`, [id]);
  if (!rows.length) return false;
  const stored = yield* tx.all<{ bytes: Uint8Array }>(
    `SELECT body AS bytes FROM download_pages WHERE page_id = ? AND kind = 'document' AND body IS NOT NULL
     UNION ALL SELECT snapshot FROM document_snapshots WHERE page_id = ?
     UNION ALL SELECT bytes FROM document_updates WHERE page_id = ? AND acknowledged = 1`, [id, id, id]);
  try {
    const held = contents(stored.map(({ bytes }) => bytes));
    return contents(rows.map(({ bytes }) => bytes)).some((own, kind) =>
      [...own].some(([client, ranges]) => ranges.some((a) => held[kind]!.get(client)?.some((b) => a.from < b.to && b.from < a.to))));
  } catch {
    // Not decodable: no editing session can read it to send it either.
    return false;
  }
}

/**
 * In Discard's write, after it deleted the page's unsent rows, when `discardsStoredPage` said so before: what this iPad
 * stored of the page goes too, the downloaded body and the rows the server took. What was discarded can be in there a
 * second time, and the next editing session would find it missing on the server and send it (`restoreLost`). The page's
 * head goes with them, so that an open session builds itself again (`headHeld`). The page is downloaded again, as the
 * server has it.
 */
function* dropStoredPage(tx: WriteTransaction, id: string): Task<void> {
  const writer = storageTransaction(tx);
  yield* writer.runInternal({ table: "document_snapshots", key: id }, "DELETE FROM document_snapshots WHERE page_id = ?", [id]);
  yield* writer.runInternal({ table: "document_updates", key: id }, "DELETE FROM document_updates WHERE page_id = ? AND acknowledged = 1", [id]);
  yield* tx.run({ table: "document_heads", key: id }, "DELETE FROM document_heads WHERE page_id = ?", [id]);
  // The queue refuses what it asked for before this: the server can have answered while it still had the text.
  yield* tx.run({ table: "download_settings", key: "grant:" + id }, "UPDATE download_settings SET grant_epoch = grant_epoch + 1");
  yield* purgePageDownloads(tx, id, true, Date.now());
}

// The shared sender keeps a draft page's refusal here, where the reader, Retry and the sidebar's recovery list find it.
const draftPolicy: DraftPolicy = {
  *read(tx, id) {
    const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ? AND retired = 0", [id]);
    if (!draft) return;
    const access = yield* draftAccess(tx, id);
    return {
      session: draft.session, generation: draft.generation, writable: !!access?.confirmed,
      blocked: draft.refusal === "clock" ? "clock" : draft.blocked ? (draft.refusal ?? "forbidden") as Block : null,
      blockedCatalog: draft.refused_catalog,
    };
  },
  *block(tx, id, draft, block, stamp) {
    yield* setRefusal(tx, id, draft, block, stamp);
  },
};

export type DocumentSend = SendUpdates;

export class DocumentDrafts {
  private mounted = new Map<string, number>();
  /** The one loop that sends every page's local rows: drafts and editor rows. */
  readonly sender: AccountSender;
  /** Where the editing session queues its local updates. */
  readonly journal: DocumentJournal;
  /** The account's requests to the Document routes, which the sender, downloads and the editing session share. */
  readonly requests: DocumentRequestBudget;
  constructor(
    private replica: Replica, private available: () => boolean, private newId: () => string,
    private supported = () => true, now?: () => number, monotonic?: () => number,
  ) {
    this.requests = new DocumentRequestBudget(monotonic);
    this.sender = new AccountSender(replica, { available, supported, newId, now, monotonic, policy: draftPolicy, requests: this.requests });
    this.journal = new DocumentJournal(replica, { newId, available, written: (pages) => this.sender.edited(pages) });
  }

  async authored(id: string) {
    if (!this.available()) return false;
    const current = await this.replica.readSnapshot(function* (tx) {
      return (yield* context(tx, id)) ?? (yield* recovered(tx, id)) ?? (yield* hiddenEdits(tx, id));
    });
    return !!current && this.available();
  }

  /**
   * Calls `ended` once, when the page stops being a Document this account may read in `edited`'s catalog session and
   * restore generation: removed or moved to the trash, no longer a Document, a new generation or session, or the
   * account's recovery. An editing session closes and destroys its document then; the purge has already turned its
   * unsent rows into recovery text, or the sender reconciles them.
   */
  watchAccess(id: string, edited: { session: string; generation: string }, ended: () => void): () => void {
    let done = false;
    let checking = false;
    let again = false;
    const check = async () => {
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      try {
        do {
          again = false;
          const open = await this.replica.readSnapshot(function* (tx) {
            const catalog = yield* readCatalogState(tx);
            if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return false;
            if (catalog.session !== edited.session || catalog.watermark.incarnation !== edited.generation) return false;
            const [page] = yield* tx.all<{ document: number }>(
              `SELECT frame->>'kind' <> 'database' AND coalesce(frame->>'pageType','document') = 'document' AS document
               FROM sync_frames WHERE key = 'page:' || ?`, [id],
            );
            if (page) return !!page.document;
            return (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? AND coalesce(r.body->>'$.row.pageType','document') = 'document' LIMIT 1`,
              [id])).length > 0;
          }).catch(() => true);
          if (!open && !done) {
            done = true;
            stop();
            ended();
          }
        } while (again && !done);
      } finally {
        checking = false;
      }
    };
    const stop = this.replica.subscribe(({ changes }) => {
      if (!done && changes.some(({ table }) => access.has(table))) void check();
    });
    void check();
    return () => {
      done = true;
      stop();
    };
  }

  subscribe = (id: string, read: () => void) => this.replica.subscribe(({ changes }) => {
    if (changes.some(({ table, key }) => watched.has(table) &&
      (key === undefined || !["document_drafts", "document_updates", "sync_detached_updates", "download_pages"].includes(table) || key === id))) read();
  });

  // Independent panes share the lease. A remaining pane keeps its editor even
  // if another pane closes after an acknowledgement.
  retain(id: string) {
    this.mounted.set(id, (this.mounted.get(id) ?? 0) + 1);
    return async () => {
      const remaining = this.mounted.get(id)! - 1;
      if (remaining) this.mounted.set(id, remaining);
      else {
        this.mounted.delete(id);
        await this.read(id);
      }
    };
  }

  async read(id: string): Promise<DraftRead | undefined> {
    const { available, supported } = this;
    if (!available()) return;
    const mayRetire = () => !this.mounted.has(id);
    const value = await this.replica.readSnapshot((tx) => inspect(tx, id, supported(), mayRetire()));
    if (!available() || !value) return;
    if (!("retire" in value)) return value;
    return this.replica.write(function* (tx) {
      if (!available()) return;
      const current = yield* inspect(tx, id, supported(), mayRetire());
      if (!current || !("retire" in current)) return current;
      guardCommit(tx, () => {
        if (!available() || !mayRetire()) throw new ConnectionError("cancelled");
      });
      yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET retired = 1 WHERE page_id = ?", [id]);
      return undefined;
    });
  }

  async save(id: string, value: string, base?: Uint8Array) {
    const { available, newId } = this;
    const saved = await this.replica.write(function* (tx) {
      const allowed = (): undefined => {
        if (!available()) throw new ConnectionError("cancelled");
      };
      allowed();
      const access = yield* draftAccess(tx, id);
      if (!access) throw new ConnectionError("forbidden");
      const local = yield* localDocument(tx, id);
      const { doc } = local;
      const editor = base ? new Doc() : doc;
      try {
        if (base) applyUpdate(editor, base);
        // A save is diffed from its base, or from the replica without one: never from part of the draft (`partial`). A
        // base read while the body was there stays whole, so typing in flight when the body goes is still saved.
        if (base ? incomplete(editor) : partial(doc, access.draft, local)) throw new ConnectionError("cancelled");
        const paragraphs = draftParagraphs(editor);
        if (!paragraphs || !draftParagraphs(doc)) {
          // A rich snapshot arrived during this edit. Preserve the typed buffer
          // for Copy without targeting any rich server blocks.
          const recovery = new Doc();
          let bytes: Uint8Array;
          try {
            editDraft(recovery, [], value);
            bytes = encodeStateAsUpdate(recovery);
          } finally {
            recovery.destroy();
          }
          guardCommit(tx, allowed);
          yield* tx.run({ table: "document_drafts", key: id },
            "UPDATE document_drafts SET recovery_text = ? WHERE page_id = ?", [value, id]);
          // Keep the text in the existing account export and recovery journal.
          yield* tx.run({ table: "sync_detached_updates", key: id },
            `INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)
             ON CONFLICT(page_id, operation_id) DO UPDATE SET bytes = excluded.bytes`, [id, access.draft.create_id, bytes]);
          // The buffer holds the whole text as the person saw it. What each save typed into it, from the text the
          // previous save left (or the editor's base, for the first), is what they keep if access to the page ends.
          // Without either, nothing tells what they typed: the text is the page's, other people's included.
          const previous = access.draft.recovery_text;
          const seen = previous ?? (paragraphs ? draftText(paragraphs) : undefined);
          const typed = seen === undefined ? "" : addedText(seen, value);
          if (previous === null) yield* recordDraftText(tx, id, access.draft.create_id, typed);
          else yield* appendDraftText(tx, id, access.draft.create_id, typed);
          return base;
        }
        const before = draftText(paragraphs);
        if (before === value) return base ?? encodeStateAsUpdate(editor);
        const vector = encodeStateVector(editor);
        editDraft(editor, paragraphs, value);
        const bytes = encodeStateAsUpdate(editor, vector);
        guardCommit(tx, allowed);
        const operationId = newId();
        yield* appendDocumentUpdate(tx, { pageId: id, operationId, bytes, origin: "local" });
        // What this save typed, which the person keeps instead of the row if access to the page ends: the row can carry
        // copies of other people's text (Enter in the middle of their line moves its end to a new paragraph).
        yield* recordDraftText(tx, id, operationId, addedText(before, value));
        // Keep the basis of the actual input, including this change. A second
        // queued keystroke must not delete other panes' concurrently merged text.
        return encodeStateAsUpdate(editor);
      } finally {
        if (editor !== doc) editor.destroy();
        doc.destroy();
      }
    });
    // Drafts are scheduled like editor rows: 2 seconds after the last save.
    this.sender.edited([id]);
    return saved;
  }

  async retry(id: string) {
    if (!this.available()) return;
    const unsent = await this.replica.readSnapshot(function* (tx) {
      return (yield* unretiredDraft(tx, id)) ? yield* context(tx, id) : yield* hiddenEdits(tx, id);
    });
    if (unsent) await this.sender.retry(id);
  }

  async discard(id: string) {
    const { available } = this;
    if (!available()) return;
    await this.replica.write(function* (tx) {
      // Unsent rows can carry copies of other people's text, of a page out of view too: no file keeps the rows deleted here.
      yield* oweLogScrub(tx);
      const lost = yield* discardsStoredPage(tx, id);
      const current = yield* context(tx, id);
      if (!current || current.draft.retired) {
        guardCommit(tx, () => { if (!available()) throw new ConnectionError("cancelled"); });
        // Typing out of view goes with its editor rows: nothing is left to send or to offer again. A row's hold goes
        // with its last unsent row (migration 606's triggers); a page of the catalog's own in the trash keeps its hold,
        // as a discarded draft's does, until the catalog's purge of the page. Otherwise recovery text is all there is to
        // discard: the unsent rows of a page that can be shown are the editor's.
        if (yield* hiddenEdits(tx, id)) {
          yield* discardDocumentEdits(tx, id);
          yield* setHeadBlock(tx, id, "", null, null);
          if (lost) yield* dropStoredPage(tx, id);
          relistTyping(tx, id);
        }
        yield* tx.run({ table: "sync_detached_updates", key: id }, "DELETE FROM sync_detached_updates WHERE page_id = ? AND operation_id = ?",
          [id, RECOVERED_TEXT]);
        yield* forgetAccessEnded(tx, id);
        return;
      }
      guardCommit(tx, () => { if (!available()) throw new ConnectionError("cancelled"); });
      yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id },
        "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0", [id]);
      yield* tx.run({ table: "document_edits", key: id }, "DELETE FROM document_edits WHERE page_id = ?", [id]);
      yield* setHeadBlock(tx, id, "", null, null);
      yield* deleteDraftText(tx, id);
      yield* tx.run({ table: "sync_detached_updates", key: id }, "DELETE FROM sync_detached_updates WHERE page_id = ?", [id]);
      yield* tx.run({ table: "document_drafts", key: id },
        "UPDATE document_drafts SET retired = 1, blocked = 0, refusal = NULL, refused_catalog = NULL, recovery_text = NULL WHERE page_id = ?", [id]);
      if (lost) yield* dropStoredPage(tx, id);
      yield* forgetAccessEnded(tx, id);
    });
    this.sender.reset(id);
  }

  /**
   * For the editor screen: the block on an editor page's head and the catalog it was stored in (`null` for a second
   * `404` of the same row, which only Retry ends). A clock wait shows here only: the session stays editable.
   * `unsentTooLarge`: the page holds unsent edits of the person's that wait until the server can answer it whole.
   */
  async editorBlock(id: string): Promise<{ blocked: Block | null; blockedCatalog: string | null; draft: boolean; unsentTooLarge?: true } | undefined> {
    if (!this.available()) return;
    const waits = this.sender.waitsForSmallerPage(id);
    const value = await this.replica.readSnapshot(function* (tx) {
      const head = yield* readHeadBlock(tx, id);
      return { head: { ...head, draft: yield* unretiredDraft(tx, id) }, rows: waits ? yield* readPendingRows(tx, id) : [] };
    });
    if (!this.available()) return;
    if (waits && !value.rows.length) this.sender.forget(id);
    return { ...value.head, ...(value.rows.some(({ server }) => !server) && { unsentTooLarge: true as const }) };
  }

  /**
   * The characters typed into an editor page's unsent rows, one line per row in order, which Copy offers under a sender
   * block. Rows that give back text the server lost are not the person's typing and are left out.
   */
  async editorTyped(id: string): Promise<string | undefined> {
    if (!this.available()) return;
    const rows = await this.replica.readSnapshot((tx) => readPendingRows(tx, id));
    if (!this.available()) return;
    return rows.filter(({ edit, server, typed }) => edit && !server && typed !== "").map(({ typed }) => typed).join("\n");
  }

  /** Whether Discard removes what the iPad stored of an editor page too (`discardsStoredPage`), which its question then says. */
  async editorServerRows(id: string): Promise<boolean> {
    if (!this.available()) return false;
    return this.replica.readSnapshot((tx) => discardsStoredPage(tx, id));
  }

  /**
   * Calls `read` when an editor page's head changes (its block, or the head itself) or its draft does, and when its
   * edits begin or stop waiting for a smaller page.
   */
  subscribeEditor = (id: string, read: () => void) => {
    const stops = [
      this.replica.subscribe(({ changes }) => {
        const waits = this.sender.waitsForSmallerPage(id);
        const shown = (table: string) => table === "document_heads" || table === "document_drafts" || (waits && table === "document_edits");
        if (changes.some(({ table, key }) => shown(table) && (key === undefined || key === id))) read();
      }),
      this.sender.subscribeWaiting((pageId) => {
        if (pageId === id) read();
      }),
    ];
    return () => stops.forEach((stop) => stop());
  };

  /**
   * Discard for an editor page under a sender block: deletes its unsent rows, server-state rows among them, and clears
   * the block; the head stays, unless what the iPad stored of the page goes too (`dropStoredPage`). The screen then
   * reopens the session, which rebuilds the editing document without them.
   * A page created on this iPad whose draft has not retired keeps the drafts' Discard: the screen offers none for it,
   * and this throws rather than report a discard it did not make.
   */
  async discardEdits(id: string) {
    const { available } = this;
    if (!available()) throw new ConnectionError("cancelled");
    await this.replica.write(function* (tx) {
      if (yield* unretiredDraft(tx, id)) throw new Error("A page created on this iPad is discarded through its draft.");
      // As the drafts' Discard: no file keeps the rows deleted here, which can carry copies of other people's text.
      yield* oweLogScrub(tx);
      guardCommit(tx, () => { if (!available()) throw new ConnectionError("cancelled"); });
      // The rows can carry copies of other people's text, as in `discard`: no file keeps them.
      yield* oweLogScrub(tx);
      const lost = yield* discardsStoredPage(tx, id);
      yield* discardDocumentEdits(tx, id);
      yield* setHeadBlock(tx, id, "", null, null);
      if (lost) yield* dropStoredPage(tx, id);
    });
    this.sender.reset(id);
  }

  /** Waits for queued editor updates, then sends at once, as the app moves to the background. */
  async background() {
    await this.journal.settled();
    await this.sender.background();
  }

  flush(send: SendUpdates | DocumentUpdateWire, online: () => boolean, refresh: () => Promise<unknown> = async () => undefined) {
    const context: SendContext = { wire: typeof send === "function" ? { send } : send, online, refresh };
    return this.sender.flush(context);
  }
}
