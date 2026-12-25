import type { AccountIdentity } from "../../connection/types";
import { readable } from "../../document/edit/typed";
import { scalarBoundary } from "../../document/input/protocol";
import { documentDeadlineGuard, documentEditHolds, documentEditsHeld } from "../../policy/document-access";
import type { Change, ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import type { CommandContext } from "../../sync/types";
import { recoveryUnavailable, type Decision, type DraftBinding, type RecoveryClient, type RecoveryScope } from "./client";
import { documentBatches, documentBindings } from "./migration";
import { confirmRecoveryLocation } from "./target";

/** A stretch of an edit's recorded typing (`document_edits.typed`), in UTF-16 units. */
export type EnteredSpan = Readonly<{ from: number; to: number }>;

/**
 * What proves which text the person entered: for each of a page's unsent edits, by operation ID, the stretches of its
 * recorded typing that came from their own input. Pasted, moved, restored or merged text of unknown origin is in none,
 * and an edit nothing is known of is left out. Every such text stays locked. It has to come from the edit itself, noted
 * as it was made, and never from comparing text.
 */
export type Authorship = (tx: ReadTransaction, pageId: string) => Task<ReadonlyMap<string, readonly EnteredSpan[]>>;

export type DocumentAdmission = Readonly<{ scope: RecoveryScope; session: string; pageId: string; current: () => boolean }>;

/** While the account can edit the page: the scope its next edits are bound to. */
export async function prepareDocumentRecovery(api: RecoveryClient, pageId: string, workspaceId: string, context: CommandContext): Promise<RecoveryScope> {
  if ((await api.session()) !== context.session) throw recoveryUnavailable();
  const scope = await api.scope(workspaceId);
  await confirmRecoveryLocation(api, pageId, workspaceId, context.generation, "page");
  return scope;
}

/**
 * Binds an edit to the scope it was typed under. Only for the write that stores the edit: a scope says nothing of text
 * that was there before it. Without a binding the edit is stored as ever, and stays locked if access ends.
 */
export function* bindDocumentEdit(tx: WriteTransaction, replica: Replica, admission: DocumentAdmission, operationId: string): Task<void> {
  const { scope, session, pageId } = admission;
  if (!admission.current() || replica.restoredFromBackup || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return;
  const permitted = yield* documentDeadlineGuard(tx, replica, pageId, session, false);
  const [edit] = yield* tx.all<{ generation: string; account: string; instance: string }>(
    `SELECT e.generation, r.account_id AS account, r.instance_id AS instance
     FROM document_edits e JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id
     JOIN sync_catalog c ON c.reset IS NULL AND c.session = e.session AND c.watermark->>'incarnation' = e.generation
     JOIN sync_frames p ON p.key = 'page:' || e.page_id JOIN sync_frames s ON s.key = 'space:' || (p.frame->>'workspaceId')
     JOIN replica_metadata r
     WHERE e.operation_id = ? AND e.page_id = ? AND e.session = ? AND e.server = 0 AND e.dispatched = 0 AND u.origin = 'local' AND u.acknowledged = 0
       AND p.frame->>'workspaceId' = ? AND p.frame->>'role' IN ('full', 'editor') AND coalesce(p.frame->>'locked', 0) = 0
       AND s.frame->>'role' IN ('owner', 'editor')`,
    [operationId, pageId, session, scope.workspaceId],
  );
  if (!edit || edit.instance !== scope.instanceId || !permitted() || !admission.current()) return;
  yield* tx.run(
    { table: documentBindings, key: pageId },
    `INSERT INTO ${documentBindings}(operation_id, page_id, account_id, instance_id, team_id, workspace_id, scope_id, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [operationId, pageId, edit.account, edit.instance, scope.teamId, scope.workspaceId, scope.scopeId, edit.generation],
  );
}

/**
 * Before edits become one row under a new ID (`mergeUndispatched`): it is bound as they were when all of them were
 * bound to one scope, and otherwise not at all. What was typed in it is for `Authorship` to tell.
 */
export function* mergeDocumentBindings(tx: WriteTransaction, pageId: string, from: readonly string[], to: string): Task<void> {
  const list = JSON.stringify(from);
  yield* tx.run(
    { table: documentBindings, key: pageId },
    `INSERT INTO ${documentBindings}(operation_id, page_id, account_id, instance_id, team_id, workspace_id, scope_id, generation)
     SELECT ?, page_id, account_id, instance_id, team_id, workspace_id, scope_id, generation FROM ${documentBindings}
     WHERE page_id = ? AND draft_ref IS NULL AND operation_id IN (SELECT value FROM json_each(?))
     GROUP BY page_id, account_id, instance_id, team_id, workspace_id, scope_id, generation HAVING count(*) = ?`,
    [to, pageId, list, new Set(from).size],
  );
}

/** `ref`: the batch a request froze, once there is one that has not been used. */
export type LockedDocument = Readonly<{ pageId: string; scopeId: string; ref?: string }>;
type Row = Record<"operation_id" | "typed", string> &
  Record<"team_id" | "workspace_id" | "scope_id" | "draft_ref", string | null> & { used: number | null; edits: number | null };
type Batch = {
  binding: Omit<DraftBinding, "draftRef">;
  ref?: string;
  members: Row[];
  rows: Row[];
  pieces: ReadonlyMap<string, string[]>;
  gaps: ReadonlySet<string>;
};

/** The entered parts of an edit's typing; undefined for spans that do not fit it, which prove nothing. */
function entered(typed: string, spans: readonly EnteredSpan[]): { pieces: string[]; whole: boolean } | undefined {
  const pieces: string[] = [];
  let [end, whole] = [0, true];
  for (const { from, to } of spans) {
    if (from < end || to <= from || !scalarBoundary(typed, from) || !scalarBoundary(typed, to)) return;
    if (from === end && pieces.length) pieces[pieces.length - 1] += typed.slice(from, to);
    else {
      whole &&= from === 0;
      pieces.push(typed.slice(from, to));
    }
    end = to;
  }
  return pieces.length ? { pieces: pieces.map(readable), whole: whole && end === typed.length } : undefined;
}

/** The account's locked batches in a page or in all: bound edits with text the person is proven to have entered. */
function* lockedBatches(tx: ReadTransaction, replica: Replica, identity: AccountIdentity, authorship: Authorship, page?: string): Task<Map<string, Batch[]>> {
  const found = new Map<string, Batch[]>();
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || replica.restoredFromBackup || (yield* recoveryLocked(tx))) return found;
  // The lock is of the space and restore generation the edits were typed in, and they are this account's.
  const bound = `b.account_id = ? AND b.instance_id = ? AND b.generation = ? AND e.generation = b.generation AND h.generation = b.generation AND h.workspace_id = b.workspace_id`;
  const identified = [identity.userId, identity.instanceId, catalog.watermark.incarnation];
  const pages = yield* tx.all<{ page_id: string }>(
    `SELECT DISTINCT b.page_id FROM ${documentBindings} b JOIN ${documentEditHolds} h USING (page_id) JOIN document_edits e USING (operation_id, page_id)
     WHERE ${bound} AND (? IS NULL OR b.page_id = ?) ORDER BY b.page_id`,
    [...identified, page ?? null, page ?? null],
  );
  for (const { page_id } of pages) {
    const rows = yield* tx.all<Row>(
      `SELECT e.operation_id, e.typed, b.team_id, b.workspace_id, b.scope_id, b.draft_ref, f.used, f.edits
       FROM document_edits e JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id AND u.origin = 'local' AND u.acknowledged = 0
       JOIN ${documentEditHolds} h ON h.page_id = e.page_id
       LEFT JOIN ${documentBindings} b ON b.operation_id = e.operation_id AND b.page_id = e.page_id AND ${bound}
       LEFT JOIN ${documentBatches} f ON f.draft_ref = b.draft_ref WHERE e.page_id = ? ORDER BY u.sequence`,
      [...identified, page_id],
    );
    const proof = yield* authorship(tx, page_id);
    const pieces = new Map<string, string[]>();
    const gaps = new Set<string>();
    for (const row of rows) {
      const own = row.scope_id === null ? undefined : entered(row.typed, proof.get(row.operation_id) ?? []);
      if (own) pieces.set(row.operation_id, own.pieces);
      if (!own?.whole) gaps.add(row.operation_id);
    }
    const batches: Batch[] = [];
    for (const scopeId of new Set(rows.flatMap(({ scope_id }) => scope_id ?? []))) {
      const members = rows.filter((row) => row.scope_id === scopeId && pieces.has(row.operation_id));
      if (!members.some(({ operation_id }) => pieces.get(operation_id)!.some((text) => text.trim()))) continue;
      const { team_id, workspace_id, draft_ref: ref, used, edits } = members[0]!;
      const frozen = rows.filter(({ draft_ref }) => ref !== null && draft_ref === ref).length;
      const binding = { instanceId: identity.instanceId, teamId: team_id!, workspaceId: workspace_id!, scopeId };
      const usable = ref !== null && used === 0 && edits === frozen && frozen === members.length && members.every(({ draft_ref }) => draft_ref === ref);
      batches.push({ binding, ...(usable && { ref }), members, rows, pieces, gaps });
    }
    if (batches.length) found.set(page_id, batches);
  }
  return found;
}

export function* listLockedDocuments(tx: ReadTransaction, replica: Replica, identity: AccountIdentity, authorship: Authorship): Task<LockedDocument[]> {
  return [...(yield* lockedBatches(tx, replica, identity, authorship))].flatMap(([pageId, batches]) =>
    batches.map(({ binding, ref }) => ({ pageId, scopeId: binding.scopeId, ...(ref !== undefined && { ref }) })),
  );
}

function* currentBatch(tx: ReadTransaction, replica: Replica, identity: AccountIdentity, authorship: Authorship, draft: LockedDocument, session: string) {
  const catalog = yield* readCatalogState(tx);
  const batches = (yield* lockedBatches(tx, replica, identity, authorship, draft.pageId)).get(draft.pageId);
  const batch = batches?.find(({ binding }) => binding.scopeId === draft.scopeId);
  if (!batch || catalog?.session !== session) throw recoveryUnavailable();
  return batch;
}

/** The edits a request is about, from now on: nothing joins them, and a change to one of them ends the batch. */
function* freeze(tx: WriteTransaction, pageId: string, { binding, ref, members }: Batch, newRef: () => string): Task<string> {
  if (ref !== undefined) return ref;
  const draftRef = newRef();
  const { scopeId } = binding;
  yield* tx.run({ table: documentBatches, key: pageId }, `DELETE FROM ${documentBatches} WHERE page_id = ? AND scope_id = ?`, [pageId, scopeId]);
  yield* tx.run({ table: documentBatches, key: pageId }, `INSERT INTO ${documentBatches}(draft_ref, page_id, scope_id, edits) VALUES (?, ?, ?, ?)`, [
    draftRef,
    pageId,
    scopeId,
    members.length,
  ]);
  yield* tx.run(
    { table: documentBindings, key: pageId },
    `UPDATE ${documentBindings} SET draft_ref = CASE WHEN operation_id IN (SELECT value FROM json_each(?)) THEN ? END WHERE page_id = ? AND scope_id = ?`,
    [JSON.stringify(members.map(({ operation_id }) => operation_id)), draftRef, pageId, scopeId],
  );
  return draftRef;
}

/** `partial`: more of the page's unsent work stays locked. */
export type RecoveredDocument = Readonly<{ text: string; partial: boolean }>;

/** The text of a batch in the order it was typed. Text on both sides of something left out is on lines of its own. */
function textOf({ members, rows, pieces, gaps }: Batch): RecoveredDocument {
  const own = new Set(members.map(({ operation_id }) => operation_id));
  let [text, apart, partial] = ["", false, false];
  for (const { operation_id, typed } of rows) {
    if (!own.has(operation_id)) {
      // An edit without typing (formatting, a deletion, an undo) says nothing here.
      if (typed) apart = partial = true;
      continue;
    }
    const parts = pieces.get(operation_id)!;
    const gap = gaps.has(operation_id);
    parts.forEach((part, index) => {
      const joined = !text || (!apart && !gap && index === 0) || text.endsWith("\n") || part.startsWith("\n");
      text += joined ? part : "\n" + part;
    });
    apart = gap;
    partial ||= gap;
  }
  return { text, partial };
}

/** A draft's unsent rows, its buffer and text set aside earlier have no record of who entered them. */
function* unproven(tx: ReadTransaction, pageId: string): Task<boolean> {
  return !!(yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM sync_detached_updates WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ?1 AND retired = 0 AND recovery_text <> '')
       OR EXISTS (SELECT 1 FROM document_updates u WHERE u.page_id = ?1 AND u.origin = 'local' AND u.acknowledged = 0
         AND NOT EXISTS (SELECT 1 FROM document_edits e WHERE e.page_id = u.page_id AND e.operation_id = u.operation_id))`,
    [pageId],
  )).length;
}

/** How long an approval the server just confirmed may take to reach the person. */
const APPROVAL_MS = 10_000;

/**
 * Asks for a decision on a locked batch, reads it, or hands an approved batch's text to `release`, once. The lock stays,
 * nothing is sent and no access comes back: the text is a copy. The use is stored before `release` runs, so a kill or a
 * failure there takes a new request. An approval is never kept: every action asks the server again.
 */
export async function actOnDocument(
  replica: Replica,
  api: RecoveryClient,
  identity: AccountIdentity,
  authorship: Authorship,
  draft: LockedDocument,
  action: "request" | "check" | "release",
  options: { assertOnline: () => void; newRef: () => string; release: (recovered: RecoveredDocument) => Promise<void>; now?: () => number },
): Promise<Decision | "requested" | "released"> {
  const { assertOnline, now = () => performance.now() } = options;
  const { pageId } = draft;
  const affected = ({ table, key }: Change) =>
    ["sync_catalog", "sync_recovery"].includes(table) ||
    (table === "sync_frames" && (!key || key === "page:" + pageId || key.startsWith("space:"))) ||
    ([documentEditHolds, "document_updates", "document_edits"].includes(table) && (!key || key === pageId));
  let changed = false;
  const stop = replica.subscribe(({ changes }) => {
    changed ||= changes.some(affected);
  });
  const current = () => {
    assertOnline();
    if (changed || replica.closeSignal.aborted || replica.restoredFromBackup || replica.isCommitting(affected)) throw recoveryUnavailable();
  };
  try {
    current();
    const session = await api.session();
    const read = (tx: ReadTransaction) => currentBatch(tx, replica, identity, authorship, draft, session);
    /** A write of this action's own tables: it stores nothing once anything the action stands on has changed. */
    const write = <T>(task: (tx: WriteTransaction, batch: Batch) => Task<T>, check: () => void) =>
      replica.write(function* (tx) {
        check();
        const result = yield* task(tx, yield* read(tx));
        guardCommit(tx, () => void check());
        return result;
      });
    if (action === "request") {
      const binding = await write(function* (tx, batch) {
        return { ...batch.binding, draftRef: yield* freeze(tx, pageId, batch, options.newRef) };
      }, current);
      current();
      await api.request(binding);
      current();
      return "requested";
    }
    const { binding, ref } = await replica.readSnapshot(read);
    if (ref === undefined || ref !== draft.ref) throw recoveryUnavailable();
    current();
    const checkedAt = now();
    const state = await api.check({ ...binding, draftRef: ref });
    current();
    if (action === "check" || state !== "approved") return state;
    const approved = () => {
      current();
      if (now() - checkedAt > APPROVAL_MS) throw recoveryUnavailable();
    };
    const recovered = await write(function* (tx, batch) {
      if (batch.ref !== ref) throw recoveryUnavailable();
      const { text, partial } = textOf(batch);
      yield* tx.run({ table: documentBatches, key: pageId }, `UPDATE ${documentBatches} SET used = 1 WHERE draft_ref = ? AND used = 0`, [ref]);
      return { text, partial: partial || (yield* unproven(tx, pageId)) };
    }, approved);
    approved();
    await options.release(recovered);
    return "released";
  } finally {
    stop();
  }
}
