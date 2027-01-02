import {
  confirmsPersonalDocument, documentDeadlineGuard, documentEditHolds, documentEditsHeld, draftedDocumentScope, forgetSettledOrigin, holdOvertakenDocument, personalWorkspaceCheck,
  recordPersonalDocumentOrigin, supportsDocumentHolds, type DraftedDocument,
} from "../policy/document-access";
import { ConnectionError } from "../connection/errors";
import {
  applyUpdate, ContentString, decodeUpdate, Doc, encodeStateAsUpdate, encodeStateVector, getState, Item, mergeDeleteSets, Skip, type XmlElement,
} from "yjs";
import { purgePageDownloads } from "../downloads/purge";
import { documentBodySelection, readableDocument, readableRows } from "../downloads/store";
import { rowWritable, type NewRow } from "../policy/copies";
import { canCreatePage } from "../sidebar/creationAccess";
import {
  appendDocumentUpdate, oweLogScrub, replaceLocalDocumentUpdates, type ReadTransaction, type Replica, type Task, type WriteTransaction,
} from "../storage";
import { retireDocumentSearch } from "../storage/base/search";
import { guardCommit, storageTransaction } from "../storage/transaction";
import { readCatalogState } from "../sync/catalog";
import { recoveryLocked } from "../sync/outbox";
import type { CatalogState, CommandContext } from "../sync/types";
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
  storeDetachedText,
  unsentEditorRows,
} from "./edit/access";
import { accessUnknown, draftOutOfView, hiddenTyping, outOfView, relistTyping, trashRequested } from "./edit/rows";
import { addedText, deletesItemsOf, insertsOnlyTyped, readable } from "./edit/typed";
import { AccountSender } from "./edit/largePages";
import { watchUnsent, type UnsentClock, type UnsentRows, type UnsentStatus } from "./unsent";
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
  /** Its recovery text was typed before access ended (migration 604; absent before it). */
  access_ended?: number;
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
  /** The page has a body by now that `text` leaves out (`typedAlone`). */
  alone?: true;
};
const authority = new Set([documentEditHolds, "document_drafts", "sync_catalog", "sync_outbox", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
const watched = new Set([...authority, "document_updates", "sync_detached_updates", "download_pages"]);
/** Tables whose commits can end an editing session's access to its page. */
const access = new Set([documentEditHolds, "sync_catalog", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
/** Tables whose commits can confirm a page created on this iPad. */
const confirming = new Set(["sync_outbox", "sync_frames", "database_frames", "database_selections"]);
/** A read whose text the reader lets the person edit. */
const editable = ({ base, issue }: DraftRead) => !!base && (!issue || issue === "upgrade" || issue === "clock");
const shown = (refusal: Refusal | Block): Refusal => (refusal === "too-large" ? "rejected" : refusal);

type Changed = { table: string; key?: string };
/** A commit that locks or releases the page's edits. */
const holdsChanged = (id: string) => ({ table, key }: Changed) => table === documentEditHolds && (key === undefined || key === id);
/** A commit after which the catalog awaits a grant check, so that access to a shared page is not known (`accessUnknown`). */
const checksAccess = ({ table, key }: Changed) => table === "sync_catalog" && key === "reset";

function* context(tx: ReadTransaction, id: string) {
  return (yield* accessUnknown(tx, id)) ? undefined : yield* keptDraft(tx, id);
}

// A draft of an earlier catalog session that the trash holds is offered too: its rows are reconciled before anything is
// sent, once the page is restored, and become recovery text if it is deleted for good.
function* keptDraft(tx: ReadTransaction, id: string) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id))) return;
  const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
  if (!draft) return;
  if (draft.session !== catalog.session && !(yield* readTrashHolds(tx)).some(({ page_id }) => page_id === id)) return;
  return { draft, catalog };
}

/**
 * The draft that takes a save which a grant check overtook (`accessUnknown`): what was typed before the check began is
 * stored as any save is, as locked as the rest of the draft, so that it does not go with the open page or the app.
 */
function* overtakenDraft(tx: ReadTransaction, id: string) {
  const kept = (yield* accessUnknown(tx, id)) ? yield* keptDraft(tx, id) : undefined;
  if (kept && !kept.draft.retired && kept.draft.generation === kept.catalog.watermark.incarnation) return kept;
}

/**
 * What `typing` gives for a change as it is typed: that the page could be edited then, in this draft, catalog session,
 * restore generation and space, and whether the live policy confirmed that space as the account's own (`personal`).
 * `keepOvertaken` takes it from the store that gave it only, by identity.
 */
export type Typing = Readonly<DraftedDocument & { createId: string; session: string; generation: string; personal: boolean }>;

/** What a change typed into the draft now would have to show later. `confirmed` reads the live policy each time. */
function* typingIn(tx: ReadTransaction, replica: Replica, id: string): Task<{ typing: Typing; confirmed: () => boolean } | undefined> {
  const kept = yield* keptDraft(tx, id);
  const scope = yield* draftedDocumentScope(tx, id);
  if (!kept || !scope) return;
  const { create_id: createId, session, generation } = kept.draft;
  const confirmed = yield* personalWorkspaceCheck(tx, replica, session, generation, scope.workspaceId);
  const personal = confirmed();
  // A page of the account's own is locked by a policy deadline alone: without a live policy there is none.
  return scope.own && !personal ? undefined : { typing: { ...scope, createId, session, generation, personal }, confirmed };
}
const sameTyping = (a: Typing | undefined, b: Typing) =>
  !!a && a.createId === b.createId && a.session === b.session && a.generation === b.generation &&
  a.workspaceId === b.workspaceId && a.databaseId === b.databaseId && a.own === b.own && a.personal === b.personal;

/**
 * A page that panes hold (`retain`). `open`: the last read gave its text to edit, and no commit since could have ended
 * access. `commits` counts those that could, so that a read one of them overtook opens nothing. `confirmed`: the live
 * policy confirms the page's space as the account's own.
 */
type Pane = {
  count: number; stop: () => void; commits: number; open: boolean; typing?: Typing; deadline: () => boolean; confirmed: () => boolean;
  /** What the panes that can go over to the editor say of their field (`retain`). */
  idle: Set<() => boolean>;
  /** The field was last given text while the page had no downloaded body (`alone`). */
  alone?: boolean;
  /** The draft retired while these panes held it. */
  handedOver?: boolean;
};

/** Keeps the whole text of a save as the draft's plain-text buffer. `seen`: the editor's text, for the first such save. */
function* keepBuffer(tx: WriteTransaction, id: string, draft: Draft, value: string, seen: string | undefined, personal: boolean): Task<void> {
  const recovery = new Doc();
  let bytes: Uint8Array;
  try {
    editDraft(recovery, [], value);
    bytes = encodeStateAsUpdate(recovery);
  } finally {
    recovery.destroy();
  }
  yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = ?", [value, id]);
  // Keep the text in the existing account export and recovery journal.
  yield* storeDetachedText(tx, id, draft.create_id, bytes, personal);
  // The buffer holds the whole text as the person saw it. What each save typed into it, from the text the
  // previous save left (or the editor's base, for the first), is what they keep if access to the page ends.
  // Without either, nothing tells what they typed: the text is the page's, other people's included.
  const previous = draft.recovery_text;
  const before = previous ?? seen;
  const typed = before === undefined ? "" : addedText(before, value);
  if (previous === null) yield* recordDraftText(tx, id, draft.create_id, typed);
  else yield* appendDraftText(tx, id, draft.create_id, typed);
}

/**
 * A draft's last row, while no request was made with it: the next change typed in the same place goes into it, so that a
 * minute of typing is a few rows to send and not hundreds. `client`: the Yjs client whose items the row holds, all of
 * them, and no other row has any. `typed`: what its changes typed (`recordDraftText`).
 */
type OpenRow = { operationId: string; client: number; typed: string };
/** A row that would grow over this is left as it is. Sixteen such rows fit into one request. */
const OPEN_ROW_LIMIT = 8 * 1024;

/**
 * The row the change typed on `editor` goes into: still the page's last one, and all of it is in the text the change was
 * typed on. In a second pane, whose text can lack the last change of the first, it is not.
 */
function* rowTyped(tx: ReadTransaction, id: string, open: OpenRow | undefined, editor: Doc, doc: Doc): Task<OpenRow | undefined> {
  if (!open || getState(editor.store, open.client) !== getState(doc.store, open.client)) return;
  const [last] = yield* tx.all<{ operation_id: string; pending: number }>(
    "SELECT operation_id, origin = 'local' AND acknowledged = 0 AS pending FROM document_updates WHERE page_id = ? ORDER BY sequence DESC LIMIT 1", [id]);
  return last?.pending && last.operation_id === open.operationId ? open : undefined;
}

/**
 * Changes `editor`, which holds `base`, to `value`, and gives the row for it: the change alone, or with what `into` holds
 * when it goes into that row. Nothing when it can't: the row would be too large, or the change did more than its record
 * tells (it deleted text that is not the row's own, or inserted text that is not in what it typed), which has to stay
 * visible in a row of its own (`deletesOthersText`, `endedTyping`). `editor` is changed then, and of no use.
 * `open`: whether the next change may go into this row, by the same rule.
 */
function changeRow(editor: Doc, base: Uint8Array | undefined, paragraphs: XmlElement[], value: string, into?: OpenRow) {
  const before = draftText(paragraphs);
  const vector = encodeStateVector(editor);
  const clocks = new Map([...editor.store.clients.keys()].map((client) => [client, getState(editor.store, client)]));
  if (into) editor.clientID = into.client;
  const client = editor.clientID;
  editDraft(editor, paragraphs, value);
  const bytes = encodeStateAsUpdate(editor, vector);
  const typed = addedText(before, value);
  const open = !!base && insertsOnlyTyped(bytes, typed) && deletesItemsOf(base, bytes).every((own) => own === client);
  if (!into) return { bytes, typed, client, open };
  clocks.delete(client);
  const whole = encodeStateAsUpdate(editor, encodeStateVector(clocks));
  return open && whole.byteLength <= OPEN_ROW_LIMIT ? { bytes: whole, typed: into.typed + typed, client, open } : undefined;
}

function* confirmed(tx: ReadTransaction, id: string, database: string | null): Task<boolean | undefined> {
  const [page] = yield* tx.all<{ writable: number }>(
    `SELECT frame->>'role' IN ('full','editor') AND coalesce(frame->>'locked',0) = 0 AS writable
     FROM sync_frames WHERE key = 'page:' || ?`, [id],
  );
  if (page) return !!page.writable;
  if (!database) return;
  const [row] = yield* tx.all<{ writable: number }>(
    `SELECT ${rowWritable} AND coalesce(r.body->>'$.row.locked',0) = 0 AS writable
     ${readableRows} AND r.subject = ? AND s.database_id = ? LIMIT 1`, [id, database],
  );
  return row && !!row.writable;
}

function* draftAccess(tx: ReadTransaction, id: string): Task<{ draft: Draft; confirmed: boolean } | undefined> {
  const current = yield* context(tx, id);
  if (!current) return;
  const { catalog, draft } = current;
  if (draft.retired || catalog.reset || draft.generation !== catalog.watermark.incarnation) return;
  const [create] = yield* tx.all<{ state: string; workspaceId: string; parentId: string | null; row: string }>(
    `SELECT state, command->>'$.payload.workspaceId' AS workspaceId, command->>'$.payload.parentId' AS parentId,
       command->'$.payload' AS row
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
    if (!parent || !(yield* canCreatePage(tx, { workspaceId: parent.workspaceId, parentId: draft.database_id }, JSON.parse(create.row) as NewRow))) return;
  } else if (!(yield* canCreatePage(tx, create))) return;
  return { draft, confirmed: false };
}

function* localDocument(tx: ReadTransaction, id: string) {
  const selection = (yield* supportsDocumentHolds(tx)) ? readableDocument : documentBodySelection;
  const [snapshot] = yield* tx.all<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${selection}`, [id]);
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
  // The unsent rows' own bytes, which can carry copies of other people's text: only for a page the account can edit now,
  // whose formatted body the draft cannot show, and never for a refused draft (`inspect`). Rows an earlier build set
  // aside when access ended give only their typed text (`draftTexts`), never their bytes. The plain-text buffer is the
  // draft's `recovery_text`.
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
  if (!catalog || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id)) || (yield* accessUnknown(tx, id))) return;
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
 * typed nothing and give back text the server lost are only named, with Discard: that text is not the person's. Nothing
 * while the page's edits are locked.
 */
function* hiddenEdits(tx: ReadTransaction, id: string): Task<DraftRead | undefined> {
  if (!(yield* readCatalogState(tx)) || (yield* recoveryLocked(tx))) return;
  const typing = yield* hiddenTyping(tx, id);
  if (!typing) return;
  if (typing.text === undefined) return { text: "", issue: "gone", edits: true, server: true };
  return { text: typing.text, issue: "forbidden", edits: true, ...((yield* discardsStoredPage(tx, id)) && { server: true as const }) };
}

/** Whether the draft has unsent rows or text set aside, besides its plain-text buffer. */
function* hasUnsentText(tx: ReadTransaction, id: string, createId: string): Task<boolean> {
  return (yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0)
       OR EXISTS (SELECT 1 FROM sync_detached_updates WHERE page_id = ? AND operation_id <> ?)`, [id, id, createId],
  )).length > 0;
}

/**
 * Whether a grant check is all that keeps the account from editing a page of its own: the catalog awaits one, which
 * cannot end access to the account's own workspace (`accessUnknown`), and still lists the page there as one to edit.
 */
function* recheckingOwnPage(tx: ReadTransaction, id: string, draft: Draft, catalog: CatalogState): Task<boolean> {
  return !!catalog.reset && draft.generation === catalog.watermark.incarnation &&
    (yield* confirmed(tx, id, draft.database_id)) === true && (yield* confirmsPersonalDocument(tx, id));
}

/** Undoes a draft's retirement that followed its last acknowledgement: an end of access or a Discard leaves its reason. */
function* takeBack(tx: WriteTransaction, id: string): Task<void> {
  const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
  if (!draft?.retired || draft.access_ended || draft.refusal !== null || draft.recovery_text !== null) return;
  yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET retired = 0 WHERE page_id = ?", [id]);
}

function* unretiredDraft(tx: ReadTransaction, id: string): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0", [id])).length > 0;
}

/**
 * The text typed on a new page, without the page's body, which came after it. That can hold more: the server makes a new row
 * from its database's template, and other people write. Arriving while the person types, it would move the line under the
 * caret, end the plain field if it is formatted, or be deleted by a key that was typed before the field showed it. Both stand
 * in the page, and the native editor shows them once the draft retires. Only while the field never showed the body
 * (`Pane.alone`), so that it never shows less than it did. `inField`: somebody is in it, or what they typed is being saved.
 */
function* typedAlone(tx: ReadTransaction, id: string, draft: Draft, page: Doc, inField: boolean) {
  if (draft.body_removed || draft.recovery_text !== null) return;
  const updates = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local' ORDER BY sequence", [id]);
  // Somebody is in the empty field: the first key can be on its way, and its place is beside the body, not instead of it.
  if (!updates.length && !inField) return;
  const doc = new Doc();
  try {
    for (const { bytes } of updates) applyUpdate(doc, bytes);
    const paragraphs = incomplete(doc) ? undefined : draftParagraphs(doc);
    // Somebody else took one of these lines out of the page: what is typed in it would be nowhere.
    return paragraphs && linesStand(paragraphs, page) ? { text: draftText(paragraphs), base: encodeStateAsUpdate(doc) } : undefined;
  } finally {
    doc.destroy();
  }
}

/** Whether the lines of a field's text are all in the page still, so that a change typed in them or beside them has its place. */
function linesStand(paragraphs: XmlElement[], doc: Doc) {
  const key = ({ _item: item }: XmlElement) => item && `${item.id.client}:${item.id.clock}`;
  const there = new Set(doc.getXmlFragment("default").toArray().map((block) => key(block as XmlElement)));
  return paragraphs.every((paragraph) => there.has(key(paragraph)));
}

function* inspect(tx: ReadTransaction, id: string, supported: boolean, mayRetire: boolean, alone = false) {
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
    if (draft.recovery_text === null && !(yield* hasUnsentText(tx, id, draft.create_id))) return;
    // The rows can carry copies of other people's text, and the buffer holds the whole page. A page in view that cannot
    // be edited now (locked, or of another restore generation) is offered as one out of view: as the person left it only
    // when nobody else's text can be in it, otherwise what the saves recorded. The buffer still shows whole on a page of
    // the account's own while access is checked again.
    const whole = !hidden && !edits && buffer !== null && (yield* recheckingOwnPage(tx, id, draft, catalog));
    const own = whole ? undefined : yield* hiddenDraftText(tx, id, !hidden);
    return {
      text: own?.text ?? buffer ?? "",
      issue: draft.generation !== catalog.watermark.incarnation ? "generation" : refusal ?? "forbidden",
      ...lacking(own?.missing ?? buffer !== draft.recovery_text),
      ...goes,
    } satisfies DraftRead;
  }
  const local = yield* localDocument(tx, id);
  const { doc, pending, covered, version } = local;
  try {
    if (mayRetire && access.confirmed && !pending && covered && version !== undefined && draft.recovery_text === null && !refusal) return { retire: true } as const;
    const typed = alone && !refusal && version !== undefined ? yield* typedAlone(tx, id, draft, doc, !mayRetire) : undefined;
    if (typed) {
      const issue = !supported ? "upgrade" : clock && pending ? "clock" : undefined;
      return { ...typed, issue, alone: true, ...goes } satisfies DraftRead;
    }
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
    // The same for a refused draft whose page has formatted text: its rows alone would show, and the refusal (a lock, say)
    // can come before the catalog that explains it.
    const isolated = hidden || (!!refusal && !paragraphs && buffer === null);
    const own = issue && issue !== "upgrade" && issue !== "clock" && isolated ? yield* hiddenDraftText(tx, id, !hidden) : undefined;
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
  private mounted = new Map<string, Pane>();
  /** The one loop that sends every page's local rows: drafts and editor rows. */
  readonly sender: AccountSender;
  /** Where the editing session queues its local updates. */
  readonly journal: DocumentJournal;
  /** The account's requests to the Document routes, which the sender, downloads and the editing session share. */
  readonly requests: DocumentRequestBudget;
  /** Per page, the draft row the next change may go into. A row of an earlier launch is never one: it may have been sent. */
  private readonly openRows = new Map<string, OpenRow>();
  /** Pages the sender passed over because the server had not confirmed them yet: their rows wait for that alone. */
  private readonly unconfirmed = new Set<string>();
  private offline = false;
  private readonly offlineListeners = new Set<() => void>();
  constructor(
    private replica: Replica, private available: () => boolean, private newId: () => string,
    private supported = () => true, now?: () => number, monotonic?: () => number,
  ) {
    this.requests = new DocumentRequestBudget(monotonic);
    const { unconfirmed } = this;
    const policy: DraftPolicy = {
      ...draftPolicy,
      *read(tx, id) {
        const draft = yield* draftPolicy.read(tx, id);
        if (draft && !draft.writable) unconfirmed.add(id);
        else unconfirmed.delete(id);
        return draft;
      },
      leaving: (id, operationIds) => {
        const open = this.openRows.get(id);
        if (open && operationIds.includes(open.operationId)) this.openRows.delete(id);
      },
    };
    this.sender = new AccountSender(replica, { available, supported, newId, now, monotonic, policy, requests: this.requests });
    this.journal = new DocumentJournal(replica, { newId, available, written: (pages) => this.sender.edited(pages) });
    replica.subscribe(({ changes }) => {
      if (unconfirmed.size && changes.some(({ table }) => confirming.has(table))) void this.sendConfirmed().catch(() => undefined);
    });
  }

  /**
   * Sends what was typed on a page before the server confirmed its creation, as soon as it does. The sender passed the
   * page over until then and has no schedule for it: only the account's next sync would have it look again.
   */
  private async sendConfirmed() {
    const { unconfirmed } = this;
    const confirmed = await this.replica.readSnapshot(function* (tx) {
      const pages: string[] = [];
      for (const id of unconfirmed) if ((yield* draftAccess(tx, id))?.confirmed) pages.push(id);
      return pages;
    });
    if (!confirmed.length || !this.available()) return;
    for (const id of confirmed) unconfirmed.delete(id);
    await this.sender.flush();
  }

  async authored(id: string) {
    if (!this.available()) return false;
    const current = await this.replica.readSnapshot(function* (tx) {
      return (yield* context(tx, id)) ?? (yield* recovered(tx, id)) ?? (yield* hiddenEdits(tx, id));
    });
    return !!current && this.available();
  }

  /**
   * Whether `authored` and `read` say nothing of this page because access to it is not known: its edits are locked, or
   * the catalog awaits a grant check. A page open then looks again as that changes (`subscribe`).
   */
  async locked(id: string) {
    if (!this.available()) return false;
    return this.replica.readSnapshot(function* (tx) {
      return (yield* documentEditsHeld(tx, id)) || (yield* accessUnknown(tx, id));
    });
  }

  /**
   * Calls `ended` once, when the page stops being a Document this account may read in `edited`'s catalog session and
   * restore generation: removed or moved to the trash, no longer a Document, a new generation or session, or the
   * account's recovery. An editing session closes and destroys its in-memory document then. Journaled rows under
   * an access hold stay in the replica until an online check reestablishes their authorization.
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
            if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id))) return false;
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

  subscribe = (id: string, read: (accessChanged?: boolean) => void) => this.replica.subscribe(({ changes }) => {
    if (changes.some(holdsChanged(id)) || changes.some(checksAccess)) {
      read(true);
      return;
    }
    if (changes.some(({ table, key }) => watched.has(table) &&
      (key === undefined || !["document_drafts", "document_updates", "sync_detached_updates", "download_pages"].includes(table) || key === id))) read();
  });

  /**
   * Independent panes share the lease. A remaining pane keeps its editor even if another pane closes after an
   * acknowledgement. `idle`: from a pane that can show the native editor in the draft's place, whether nobody is in its
   * field and everything typed in it is saved. While every pane that holds the page says so, a draft that the server has
   * whole retires as it does once closed, and the panes go over to the editor (`handedOver`).
   */
  retain(id: string, idle?: () => boolean) {
    const pane = this.mounted.get(id) ?? this.mount(id);
    pane.count++;
    if (idle) pane.idle.add(idle);
    return async () => {
      if (idle) pane.idle.delete(idle);
      if (--pane.count) return;
      pane.stop();
      this.mounted.delete(id);
      await this.read(id);
    };
  }

  private mount(id: string): Pane {
    const stop = this.replica.subscribe(({ changes }) => {
      if (!changes.some(({ table }) => access.has(table))) return;
      pane.commits++;
      pane.open = false;
    });
    const pane: Pane = { count: 0, stop, commits: 0, open: false, deadline: () => false, confirmed: () => false, idle: new Set() };
    this.mounted.set(id, pane);
    return pane;
  }

  private mayRetire(id: string) {
    const pane = this.mounted.get(id);
    return !pane || (pane.idle.size === pane.count && [...pane.idle].every((idle) => idle()));
  }

  /** Whether the draft retired under the panes that hold it, for the editor to take their place. */
  handedOver(id: string) {
    return !!this.mounted.get(id)?.handedOver;
  }

  /**
   * Called as a change is typed into an open page: proof that the page could be edited then, for `keepOvertaken` should a
   * lock come before the change is saved. Nothing once the app has been told of a commit that can have ended access (until
   * a read gives the text to edit again), nor past the policy deadline: an event that arrives late proves nothing. Nor
   * while the live policy does not confirm a space as the account's own that the last read found to be.
   */
  typing(id: string): Typing | undefined {
    const pane = this.mounted.get(id);
    if (!pane?.open || !this.available() || !pane.deadline() || (pane.typing?.personal && !pane.confirmed())) return;
    return pane.typing;
  }

  /** Nothing when a lock arrives while the read runs; a grant check that begins then has it read again, as it may be the account's own page. */
  async read(id: string): Promise<DraftRead | undefined> {
    const { available, supported, mounted } = this;
    if (!available()) return;
    const mayRetire = () => this.mayRetire(id);
    const pane = this.mounted.get(id);
    // Where no editor can take over from the field, the page below it shows the body.
    const alone = () => !!pane?.alone && pane.idle.size === pane.count;
    const commits = pane?.commits;
    let accessChanged = false;
    let checked = false;
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(holdsChanged(id))) accessChanged = true;
      if (changes.some(checksAccess)) checked = true;
    });
    try {
      const replica = this.replica;
      const result = await replica.readSnapshot(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog) return;
        const deadline = yield* documentDeadlineGuard(tx, replica, id, catalog.session, false);
        if (!deadline()) return;
        const value = yield* inspect(tx, id, supported(), mayRetire(), alone());
        const stored = !!pane && !!(yield* tx.all("SELECT 1 FROM download_pages WHERE page_id = ? AND body IS NOT NULL", [id])).length;
        return { value, deadline, stored, ...(pane && value && !("retire" in value) && editable(value) && (yield* typingIn(tx, replica, id))) };
      });
      if (pane && pane.commits === commits) {
        pane.open = !!result?.typing;
        if (result?.typing && result.confirmed) {
          pane.deadline = result.deadline;
          pane.confirmed = result.confirmed;
          if (!sameTyping(pane.typing, result.typing)) pane.typing = result.typing;
        }
      }
      if (checked && !accessChanged) return this.read(id);
      if (accessChanged || !available() || !result?.deadline() || !result.value) return;
      const { value, deadline } = result;
      if (pane && !("retire" in value)) pane.alone = editable(value) && (!result.stored || "alone" in value);
      if (!("retire" in value)) return value;
      const settled = await this.replica.write(function* (tx) {
        if (accessChanged || !available() || !deadline()) return;
        const current = yield* inspect(tx, id, supported(), mayRetire(), alone());
        if (!current || !("retire" in current)) return current;
        guardCommit(tx, () => {
          if (accessChanged || !available() || !deadline() || !mayRetire()) throw new ConnectionError("cancelled");
          // Told as it commits, so that a change typed before the panes hear of it is saved to the draft (`save`).
          const holding = mounted.get(id);
          if (holding) holding.handedOver = true;
        });
        yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET retired = 1 WHERE page_id = ?", [id]);
        return undefined;
      });
      if (checked && !accessChanged) return this.read(id);
      return !accessChanged && available() && deadline() ? settled : undefined;
    } finally {
      stop();
    }
  }

  async save(id: string, value: string, base?: Uint8Array): Promise<Uint8Array | undefined> {
    const { available, newId, openRows } = this;
    const replica = this.replica;
    const pane = this.mounted.get(id);
    let sent = false;
    /** Formatted text can be there by now, from a template or somebody else: a change of the person's own lines goes in beside it. */
    const besideBody = !!base && !!pane && pane.idle.size === pane.count;
    const saved = await replica.write(function* (tx) {
      const allowed = (): undefined => {
        if (!available()) throw new ConnectionError("cancelled");
      };
      allowed();
      // The change was typed as the draft went over to the editor: it takes the draft back, with everything else a save
      // asks for still to be shown.
      if (base && pane?.handedOver) yield* takeBack(tx, id);
      const known = yield* draftAccess(tx, id);
      const access = known ?? (base && (yield* overtakenDraft(tx, id)));
      if (!access) throw new ConnectionError("forbidden");
      const deadline = yield* documentDeadlineGuard(tx, replica, id, access.draft.session, false);
      if (!deadline()) throw new ConnectionError("forbidden");
      const saveAllowed = (): undefined => {
        allowed();
        if (!deadline()) throw new ConnectionError("forbidden");
      };
      const local = yield* localDocument(tx, id);
      const { doc } = local;
      let editor = base ? new Doc() : doc;
      try {
        if (base) applyUpdate(editor, base);
        // A save is diffed from its base, or from the replica without one: never from part of the draft (`partial`). A
        // base read while the body was there stays whole, so typing in flight when the body goes is still saved.
        if (base ? incomplete(editor) : partial(doc, access.draft, local)) throw new ConnectionError("cancelled");
        const paragraphs = draftParagraphs(editor);
        if (!paragraphs || (!draftParagraphs(doc) && !(besideBody && linesStand(paragraphs, doc)))) {
          // A rich snapshot arrived during this edit. Preserve the typed buffer
          // for Copy without targeting any rich server blocks.
          guardCommit(tx, saveAllowed);
          const personal = yield* recordPersonalDocumentOrigin(tx, replica, id, access.draft.session, access.draft.generation);
          yield* keepBuffer(tx, id, access.draft, value, paragraphs && draftText(paragraphs), personal);
          return base;
        }
        if (draftText(paragraphs) === value) return base ?? encodeStateAsUpdate(editor);
        // While a grant check is under way (`overtakenDraft`), the rows stay as they are, and each change gets its own.
        let into = known && base && (yield* rowTyped(tx, id, openRows.get(id), editor, doc));
        let row = changeRow(editor, base, paragraphs, value, into);
        if (!row) {
          into = undefined;
          editor.destroy();
          editor = new Doc();
          applyUpdate(editor, base!);
          row = changeRow(editor, base, draftParagraphs(editor)!, value)!;
        }
        const { bytes, typed, client, open } = row;
        const operationId = newId();
        guardCommit(tx, () => {
          saveAllowed();
          // A request was made with the row while this ran: it stays as it left, and the change is saved after it.
          sent = !!into && openRows.get(id) !== into;
          if (sent) throw new ConnectionError("cancelled");
          if (open && known) openRows.set(id, { operationId, client, typed });
          else openRows.delete(id);
        });
        yield* recordPersonalDocumentOrigin(tx, replica, id, access.draft.session, access.draft.generation);
        if (into) {
          yield* replaceLocalDocumentUpdates(tx, id, [into.operationId], { operationId, bytes, written: null });
          yield* deleteDraftText(tx, id, [into.operationId]);
        } else yield* appendDocumentUpdate(tx, { pageId: id, operationId, bytes, origin: "local" });
        // What this save typed, which the person keeps instead of the row if access to the page ends: the row can carry
        // copies of other people's text (Enter in the middle of their line moves its end to a new paragraph).
        yield* recordDraftText(tx, id, operationId, typed);
        // Keep the basis of the actual input, including this change. A second
        // queued keystroke must not delete other panes' concurrently merged text.
        return encodeStateAsUpdate(editor);
      } finally {
        if (editor !== doc) editor.destroy();
        doc.destroy();
      }
    }).catch((error: unknown) => {
      if (!sent) throw error;
      return undefined;
    });
    if (sent) return this.save(id, value, base);
    if (pane) pane.handedOver = false;
    // Drafts are scheduled like editor rows: 2 seconds after the last save.
    this.sender.edited([id]);
    return saved;
  }

  /**
   * Stores a change that was typed while its page could be edited (`typing`) and that `save` refused, because access to
   * the page ended before the save's turn came. It is stored as the save would have stored it just before, and always
   * under the page's lock (`holdOvertakenDocument`): with the draft's other unsent work, or, when there was none and the
   * draft retired with the access, as the draft's only unsent work. It is not shown, copied, sent or discarded until the
   * lock is released. `save` itself stays refused under a lock. Returns the base for the next change, or nothing when the
   * change was not stored; what it was typed under then counts no more, so that a later end of access cannot bring back
   * what a Discard, or this iPad deleting the space, has settled.
   */
  async keepOvertaken(id: string, value: string, base: Uint8Array | undefined, typing: Typing): Promise<Uint8Array | undefined> {
    const { available, newId } = this;
    const pane = this.mounted.get(id);
    const proven = () => available() && !!pane && this.mounted.get(id) === pane && pane.typing === typing;
    if (!pane || !base || !proven()) return;
    const kept = await this.replica.write(function* (tx) {
      if (!proven()) return;
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.session !== typing.session || catalog.watermark.incarnation !== typing.generation || (yield* recoveryLocked(tx))) return;
      const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
      if (!draft || draft.create_id !== typing.createId || draft.session !== typing.session || draft.generation !== typing.generation) return;
      // An end of access that found nothing unsent retires the draft and leaves nothing. Any other end left its reason or text.
      if (draft.retired && (draft.access_ended || draft.refusal !== null || draft.recovery_text !== null)) return;
      const editor = new Doc();
      try {
        applyUpdate(editor, base);
        const paragraphs = incomplete(editor) ? undefined : draftParagraphs(editor);
        if (!paragraphs) return;
        const before = draftText(paragraphs);
        if (before === value) return base;
        const state = { ended: !!draft.retired, expired: !pane.deadline(), checking: !!catalog.reset };
        const held = yield* holdOvertakenDocument(tx, { ...typing, pageId: id }, state);
        if (!held) return;
        guardCommit(tx, () => { if (!proven()) throw new ConnectionError("cancelled"); });
        if (draft.recovery_text !== null) {
          yield* keepBuffer(tx, id, draft, value, before, held.personal);
          return base;
        }
        // The page's body and acknowledged rows went with the access: the draft waits for the body, as one that had
        // unsent work does (`body_removed`), and never shows this row alone as the page.
        if (draft.retired) {
          yield* tx.run({ table: "document_drafts", key: id }, "UPDATE document_drafts SET retired = 0, body_removed = 1 WHERE page_id = ?", [id]);
        }
        const vector = encodeStateVector(editor);
        editDraft(editor, paragraphs, value);
        const operationId = newId();
        yield* appendDocumentUpdate(tx, { pageId: id, operationId, bytes: encodeStateAsUpdate(editor, vector), origin: "local" });
        yield* recordDraftText(tx, id, operationId, addedText(before, value));
        return encodeStateAsUpdate(editor);
      } finally {
        editor.destroy();
      }
    });
    if (!kept && pane.typing === typing) pane.typing = undefined;
    return kept;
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
    const replica = this.replica;
    await replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id)) || (yield* accessUnknown(tx, id))) {
        throw new ConnectionError("forbidden");
      }
      const deadline = yield* documentDeadlineGuard(tx, replica, id, catalog.session, false);
      if (!deadline()) throw new ConnectionError("forbidden");
      guardCommit(tx, () => { if (!available() || !deadline()) throw new ConnectionError("cancelled"); });
      // Unsent rows can carry copies of other people's text, of a page out of view too: no file keeps the rows deleted here.
      yield* oweLogScrub(tx);
      const lost = yield* discardsStoredPage(tx, id);
      const current = yield* context(tx, id);
      if (!current || current.draft.retired) {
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
        yield* forgetSettledOrigin(tx, id);
        return;
      }
      yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id },
        "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0", [id]);
      yield* tx.run({ table: "document_edits", key: id }, "DELETE FROM document_edits WHERE page_id = ?", [id]);
      yield* setHeadBlock(tx, id, "", null, null);
      yield* deleteDraftText(tx, id);
      yield* retireDocumentSearch(tx, id);
      yield* tx.run({ table: "sync_detached_updates", key: id }, "DELETE FROM sync_detached_updates WHERE page_id = ?", [id]);
      yield* tx.run({ table: "document_drafts", key: id },
        "UPDATE document_drafts SET retired = 1, blocked = 0, refusal = NULL, refused_catalog = NULL, recovery_text = NULL WHERE page_id = ?", [id]);
      if (lost) yield* dropStoredPage(tx, id);
      yield* forgetAccessEnded(tx, id);
      yield* forgetSettledOrigin(tx, id);
    });
    // What was typed before a confirmed Discard is not to come back with a lock, nor is a read it overtook to say otherwise.
    const pane = this.mounted.get(id);
    if (pane) {
      pane.commits++;
      pane.open = false;
      pane.typing = undefined;
      pane.handedOver = false;
    }
    this.openRows.delete(id);
    this.sender.reset(id);
  }

  /**
   * A read for the editor screen, under the checks `read` makes: nothing while the page's edits are locked or access to
   * it is not known, the account is in recovery or its policy deadline has passed, nor when a lock came while it ran.
   */
  private async readEditor<T>(id: string, work: (tx: ReadTransaction) => Task<T>): Promise<T | undefined> {
    if (!this.available()) return;
    let accessChanged = false;
    let checked = false;
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(holdsChanged(id))) accessChanged = true;
      if (changes.some(checksAccess)) checked = true;
    });
    try {
      const replica = this.replica;
      const result = await replica.readSnapshot(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id)) || (yield* accessUnknown(tx, id))) return;
        const deadline = yield* documentDeadlineGuard(tx, replica, id, catalog.session, false);
        if (!deadline()) return;
        return { value: yield* work(tx), deadline };
      });
      if (checked && !accessChanged) return this.readEditor(id, work);
      return !accessChanged && this.available() && result?.deadline() ? result.value : undefined;
    } finally {
      stop();
    }
  }

  /**
   * For the editor screen: the block on an editor page's head and the catalog it was stored in (`null` for a second
   * `404` of the same row, which only Retry ends). A clock wait shows here only: the session stays editable.
   * `unsentTooLarge`: the page holds unsent edits of the person's that wait until the server can answer it whole.
   * Undefined while the page's edits are locked (`readEditor`).
   */
  async editorBlock(id: string): Promise<{ blocked: Block | null; blockedCatalog: string | null; draft: boolean; unsentTooLarge?: true } | undefined> {
    const waits = this.sender.waitsForSmallerPage(id);
    const value = await this.readEditor(id, function* (tx) {
      const head = yield* readHeadBlock(tx, id);
      return { head: { ...head, draft: yield* unretiredDraft(tx, id) }, rows: waits ? yield* readPendingRows(tx, id) : [] };
    });
    // Locked edits still wait for a smaller page: only a read that may see the rows says there are none.
    if (!value) return;
    if (waits && !value.rows.length) this.sender.forget(id);
    return { ...value.head, ...(value.rows.some(({ server }) => !server) && { unsentTooLarge: true as const }) };
  }

  /**
   * The characters typed into an editor page's unsent rows, one line per row in order, which Copy offers under a sender
   * block. Rows that give back text the server lost are not the person's typing and are left out. Undefined while the
   * page's edits are locked: Copy reads again as it is pressed.
   */
  async editorTyped(id: string): Promise<string | undefined> {
    const rows = await this.readEditor(id, (tx) => readPendingRows(tx, id));
    const typing = rows?.flatMap(({ edit, server, typed }) => (edit && !server ? [readable(typed)] : []));
    return typing?.filter((text) => text !== "").join("\n");
  }

  /** Whether Discard removes what the iPad stored of an editor page too (`discardsStoredPage`), which its question then says. */
  async editorServerRows(id: string): Promise<boolean> {
    return (await this.readEditor(id, (tx) => discardsStoredPage(tx, id))) ?? false;
  }

  /** The app's connection to the account's server was lost or came back (`sync/native.ts`). */
  setOffline(offline: boolean) {
    if (this.offline === offline) return;
    this.offline = offline;
    for (const listener of [...this.offlineListeners]) listener();
  }

  /**
   * The page's rows that the server has not acknowledged, a draft's and the editor's alike, without those that give back
   * text the server lost: `null` for none, undefined while the page's edits are locked (`readEditor`).
   */
  private unsentRows(id: string): Promise<UnsentRows | null | undefined> {
    return this.readEditor(id, function* (tx) {
      const own = (yield* serverColumn(tx))
        ? "AND NOT EXISTS (SELECT 1 FROM document_edits e WHERE e.page_id = u.page_id AND e.operation_id = u.operation_id AND e.server = 1)"
        : "";
      const rows = (order: string) =>
        tx.all<{ sequence: number; operation_id: string }>(
          `SELECT sequence, operation_id FROM document_updates u WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ${own}
           ORDER BY sequence ${order} LIMIT 1`, [id]);
      const [first] = yield* rows("ASC");
      const [last] = yield* rows("DESC");
      return first && last ? { first: first.sequence, last: last.sequence, lastId: last.operation_id } : null;
    });
  }

  /** What the page says of its unsent edits, as it changes (`watchUnsent`). Returns an unsubscribe function. */
  watchUnsent(id: string, show: (status: UnsentStatus | undefined, sent: boolean) => void, ...clock: UnsentClock): () => void {
    return watchUnsent(
      {
        read: () => this.unsentRows(id),
        subscribe: (changed) =>
          this.replica.subscribe(({ changes }) => {
            if (changes.some(holdsChanged(id)) || changes.some(checksAccess)) changed(true);
            else if (changes.some(({ table, key }) =>
              table === "sync_catalog" || table === "sync_recovery" || (table === "document_updates" && (key === undefined || key === id)))) changed();
          }),
        offline: () => this.offline,
        subscribeOffline: (changed) => {
          this.offlineListeners.add(changed);
          return () => void this.offlineListeners.delete(changed);
        },
      },
      show,
      ...clock,
    );
  }

  /**
   * Calls `read` when an editor page's head changes (its block, or the head itself), its draft does, or its edits are
   * locked or unlocked, by the catalog too, and when its edits begin or stop waiting for a smaller page.
   */
  subscribeEditor = (id: string, read: () => void) => {
    const stops = [
      this.replica.subscribe(({ changes }) => {
        const waits = this.sender.waitsForSmallerPage(id);
        const shown = (table: string) =>
          table === "document_heads" || table === "document_drafts" || table === documentEditHolds || (waits && table === "document_edits");
        if (changes.some(({ table, key }) => table === "sync_catalog" || (shown(table) && (key === undefined || key === id)))) read();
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
   * and this throws rather than report a discard it did not make. Refused as `discard` is, with every row and the block
   * left as they are, while the page's edits are locked, the account is in recovery or its policy deadline has passed.
   */
  async discardEdits(id: string) {
    const { available } = this;
    if (!available()) throw new ConnectionError("cancelled");
    const replica = this.replica;
    await replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id))) throw new ConnectionError("forbidden");
      const deadline = yield* documentDeadlineGuard(tx, replica, id, catalog.session, false);
      if (!deadline()) throw new ConnectionError("forbidden");
      if (yield* unretiredDraft(tx, id)) throw new Error("A page created on this iPad is discarded through its draft.");
      guardCommit(tx, () => { if (!available() || !deadline()) throw new ConnectionError("cancelled"); });
      // The rows can carry copies of other people's text, as in `discard`: no file keeps them.
      yield* oweLogScrub(tx);
      const lost = yield* discardsStoredPage(tx, id);
      yield* discardDocumentEdits(tx, id);
      yield* setHeadBlock(tx, id, "", null, null);
      if (lost) yield* dropStoredPage(tx, id);
      yield* forgetSettledOrigin(tx, id);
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
