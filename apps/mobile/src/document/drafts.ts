import { ConnectionError } from "../connection/errors";
import type { RequestOptions } from "../connection/client";
import { applyUpdate, ContentString, decodeUpdate, Doc, encodeStateAsUpdate, encodeStateVector, Item } from "yjs";
import { readableDocument, readableRows } from "../downloads/store";
import { canCreatePage } from "../sidebar/creationAccess";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import { guardCommit, storageTransaction } from "../storage/transaction";
import { base64url, readCatalogState } from "../sync/catalog";
import { recoveryLocked } from "../sync/outbox";
import type { CommandContext } from "../sync/types";
import { draftParagraphs, draftText, editDraft } from "./draftText";

export function* seedDocument(tx: WriteTransaction, pageId: string, command: string, databaseId?: string): Task<void> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset) throw new Error("Refresh the account before creating a document.");
  yield* tx.run({ table: "document_drafts", key: pageId }, "INSERT OR IGNORE INTO document_drafts(page_id, create_id, session, generation, database_id, blocked) VALUES (?, ?, ?, ?, ?, 0)",
    [pageId, command, catalog.session, catalog.watermark.incarnation, databaseId ?? null]);
}

type Refusal = "locked" | "forbidden" | "gone" | "generation" | "dependencies" | "rejected";
type Draft = CommandContext & {
  create_id: string; database_id: string | null; blocked: number; retired: number;
  refusal: Refusal | null; refused_catalog: string | null; recovery_text: string | null;
};
type DraftRead = {
  text: string; base?: Uint8Array;
  issue?: Refusal | "rich" | "upgrade";
};
const authority = new Set(["document_drafts", "sync_catalog", "sync_outbox", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
const watched = new Set([...authority, "document_updates", "sync_detached_updates", "download_pages"]);

function* context(tx: ReadTransaction, id: string) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || (yield* recoveryLocked(tx))) return;
  const [draft] = yield* tx.all<Draft>("SELECT * FROM document_drafts WHERE page_id = ?", [id]);
  if (!draft || draft.session !== catalog.session) return;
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
  return { doc, pending, covered, version: snapshot?.version };
}

function* recoverText(tx: ReadTransaction, id: string) {
  // Use locally written bytes only when the catalog no longer grants access.
  const updates = yield* tx.all<{ bytes: Uint8Array }>(
    `SELECT bytes FROM (
       SELECT sequence, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0
       UNION ALL SELECT sequence, bytes FROM sync_detached_updates WHERE page_id = ?
     ) ORDER BY sequence`, [id, id],
  );
  if (!updates.length) return;
  const doc = new Doc();
  try {
    for (const { bytes } of updates) applyUpdate(doc, bytes);
    const paragraphs = draftParagraphs(doc);
    if (paragraphs?.length && !doc.store.pendingStructs && !doc.store.pendingDs) return draftText(paragraphs);
    // Some journal entries depend on server blocks that have been purged. Recover
    // their inserted characters without reconstructing the inaccessible server copy.
    return updates.flatMap(({ bytes }) => decodeUpdate(bytes).structs.flatMap((item) =>
      item instanceof Item && item.content instanceof ContentString ? [item.content.str] : [])).join("\n");
  } finally {
    doc.destroy();
  }
}

function* inspect(tx: ReadTransaction, id: string, supported: boolean, mayRetire: boolean) {
  const current = yield* context(tx, id);
  if (!current || current.draft.retired) return;
  const { draft, catalog } = current;
  const access = yield* draftAccess(tx, id);
  const refusal = draft.blocked ? draft.refusal ?? "forbidden" : undefined;
  if (!access) {
    const text = yield* recoverText(tx, id);
    if (text === undefined && draft.recovery_text === null) return;
    return { text: draft.recovery_text ?? text ?? "", issue: draft.generation !== catalog.watermark.incarnation
      ? "generation" : refusal ?? "forbidden" } satisfies DraftRead;
  }
  const { doc, pending, covered, version } = yield* localDocument(tx, id);
  try {
    if (mayRetire && access.confirmed && !pending && covered && version !== undefined && draft.recovery_text === null && !refusal) return { retire: true } as const;
    const paragraphs = draftParagraphs(doc);
    return {
      text: draft.recovery_text ?? (paragraphs ? draftText(paragraphs) : (yield* recoverText(tx, id)) ?? ""),
      base: paragraphs && encodeStateAsUpdate(doc),
      issue: refusal ?? (draft.recovery_text !== null || !paragraphs ? "rich" : !supported ? "upgrade" : undefined),
    } satisfies DraftRead;
  } finally {
    doc.destroy();
  }
}

function* setRefusal(tx: WriteTransaction, id: string, draft: Draft, refusal: Refusal | null, stamp: string | null) {
  yield* tx.run({ table: "document_drafts", key: id },
    "UPDATE document_drafts SET blocked = ?, refusal = ?, refused_catalog = ? WHERE page_id = ? AND session = ? AND generation = ? AND retired = 0",
    [refusal ? 1 : 0, refusal, stamp, id, draft.session, draft.generation]);
}

const errorRefusal = (error: ConnectionError): Refusal | undefined => {
  const { status, serverCode } = error.details;
  if (status === 404 || error.code === "gone") return "gone";
  if (error.code === "forbidden" || error.code === "locked") return error.code;
  if (status === 400 || status === 409 || status === 413) {
    if (serverCode === "mobile_generation_changed" || serverCode === "document_dependencies_missing") return;
    return "rejected";
  }
};

export type DocumentSend = (
  id: string, generation: string, updates: readonly { id: string; update: string }[], beforeSend: NonNullable<RequestOptions["beforeSend"]>,
) => Promise<void>;

export class DocumentDrafts {
  private sending?: Promise<void>;
  private sendAgain = false;
  private mounted = new Map<string, number>();
  private retries = new Map<string, { at: number; attempts: number }>();
  constructor(
    private replica: Replica, private available: () => boolean, private newId: () => string,
    private supported = () => true,
  ) {}

  async authored(id: string) {
    if (!this.available()) return false;
    const current = await this.replica.readSnapshot((tx) => context(tx, id));
    return !!current && this.available();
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
    return this.replica.write(function* (tx) {
      const allowed = (): undefined => {
        if (!available()) throw new ConnectionError("cancelled");
      };
      allowed();
      const access = yield* draftAccess(tx, id);
      if (!access) throw new ConnectionError("forbidden");
      const { doc } = yield* localDocument(tx, id);
      const editor = base ? new Doc() : doc;
      try {
        if (base) applyUpdate(editor, base);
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
          return base;
        }
        if (draftText(paragraphs) === value) return base ?? encodeStateAsUpdate(editor);
        const vector = encodeStateVector(editor);
        editDraft(editor, paragraphs, value);
        const bytes = encodeStateAsUpdate(editor, vector);
        guardCommit(tx, allowed);
        yield* appendDocumentUpdate(tx, { pageId: id, operationId: newId(), bytes, origin: "local" });
        // Keep the basis of the actual input, including this change. A second
        // queued keystroke must not delete other panes' concurrently merged text.
        return encodeStateAsUpdate(editor);
      } finally {
        if (editor !== doc) editor.destroy();
        doc.destroy();
      }
    });
  }

  async retry(id: string) {
    const { available } = this;
    if (!available()) return;
    await this.replica.write(function* (tx) {
      const current = yield* context(tx, id);
      if (!current || current.draft.retired) return;
      guardCommit(tx, () => { if (!available()) throw new ConnectionError("cancelled"); });
      yield* setRefusal(tx, id, current.draft, null, null);
    });
    this.retries.delete(id);
  }

  async discard(id: string) {
    const { available } = this;
    if (!available()) return;
    await this.replica.write(function* (tx) {
      const current = yield* context(tx, id);
      if (!current || current.draft.retired) return;
      guardCommit(tx, () => { if (!available()) throw new ConnectionError("cancelled"); });
      yield* storageTransaction(tx).runInternal({ table: "document_updates", key: id },
        "DELETE FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0", [id]);
      yield* tx.run({ table: "sync_detached_updates", key: id }, "DELETE FROM sync_detached_updates WHERE page_id = ?", [id]);
      yield* tx.run({ table: "document_drafts", key: id },
        "UPDATE document_drafts SET retired = 1, blocked = 0, refusal = NULL, refused_catalog = NULL, recovery_text = NULL WHERE page_id = ?", [id]);
    });
    this.retries.delete(id);
  }

  flush(send: DocumentSend, online: () => boolean, refresh: () => Promise<unknown> = async () => undefined) {
    this.sendAgain = true;
    this.sending ??= (async () => {
      while (this.sendAgain) {
        this.sendAgain = false;
        await this.send(send, online, refresh);
      }
    })().finally(() => { this.sending = undefined; });
    return this.sending;
  }

  private async send(send: DocumentSend, online: () => boolean, refresh: () => Promise<unknown>) {
    if (!this.supported() || !online() || !this.available()) return;
    const { replica, available } = this;
    const allowed = (): undefined => {
      if (!online() || !available()) throw new Error("Document sync was interrupted.");
    };
    const pending = await replica.read<{ page_id: string; operation_id: string; bytes: Uint8Array }>(
      `SELECT u.page_id, u.operation_id, u.bytes FROM document_updates u JOIN document_drafts d USING (page_id)
       WHERE u.origin = 'local' AND u.acknowledged = 0 AND d.retired = 0 ORDER BY u.sequence`,
    );
    const byPage = new Map<string, typeof pending>();
    for (const row of pending) {
      const group = byPage.get(row.page_id) ?? [];
      group.push(row);
      byPage.set(row.page_id, group);
    }
    for (const [id, rows] of byPage) {
      if (!online() || !available()) return;
      if ((this.retries.get(id)?.at ?? 0) > Date.now()) continue;
      const access = await replica.readSnapshot((tx) => draftAccess(tx, id));
      if (!access?.confirmed) continue;
      const { generation, session, blocked } = access.draft;
      if (blocked) {
        const ready = await replica.write(function* (tx) {
          const current = yield* context(tx, id);
          const fresh = yield* draftAccess(tx, id);
          if (!current || !fresh?.confirmed || fresh.draft.session !== session || fresh.draft.generation !== generation) return false;
          const { draft, catalog } = current;
          if (!draft.blocked) return true;
          if (draft.refusal && draft.refusal !== "locked" && draft.refusal !== "forbidden") return false;
          if (JSON.stringify(catalog.watermark) === draft.refused_catalog) return false;
          guardCommit(tx, allowed);
          yield* setRefusal(tx, id, draft, null, null);
          return true;
        });
        if (!ready) continue;
      }
      const check = function* (tx: ReadTransaction): Task<() => undefined> {
        allowed();
        const current = yield* draftAccess(tx, id);
        if (!current?.confirmed || current.draft.blocked || current.draft.generation !== generation || current.draft.session !== session) {
          throw new Error("The document sync context changed.");
        }
        return allowed;
      };
      for (let cursor = 0; cursor < rows.length;) {
        const updates: { id: string; update: string }[] = [];
        let size = 0;
        while (cursor < rows.length && updates.length < 16) {
          const { operation_id, bytes } = rows[cursor]!;
          if (updates.length && size + bytes.length > 256 * 1024) break;
          updates.push({ id: operation_id, update: base64url(bytes) });
          size += bytes.length;
          cursor++;
        }
        try {
          await send(id, generation, updates, () => replica.prepareDispatch(check, authority));
          await replica.write(function* (tx) {
            guardCommit(tx, yield* check(tx));
            for (const { id: operation } of updates) yield* acknowledgeDocumentUpdate(tx, id, operation);
          });
          this.retries.delete(id);
        } catch (error) {
          if (error instanceof ConnectionError) {
            const refusal = errorRefusal(error);
            const { serverCode } = error.details;
            if (refusal) {
              await replica.write(function* (tx) {
                if (!online() || !available()) return;
                const current = yield* context(tx, id);
                if (current?.draft.session !== session || current.draft.generation !== generation || current.draft.retired) return;
                guardCommit(tx, allowed);
                yield* setRefusal(tx, id, current.draft, refusal, JSON.stringify(current.catalog.watermark));
              });
            } else if (serverCode === "mobile_generation_changed" || serverCode === "document_dependencies_missing") {
              const attempts = (this.retries.get(id)?.attempts ?? 0) + 1;
              if (attempts >= 3 && serverCode === "document_dependencies_missing") {
                await replica.write(function* (tx) {
                  guardCommit(tx, allowed);
                  yield* setRefusal(tx, id, access.draft, "dependencies", null);
                });
              } else {
                this.retries.set(id, { attempts, at: Date.now() + Math.min(60_000, 5_000 * 2 ** (attempts - 1)) });
                await refresh().catch(() => undefined);
              }
            }
          }
          // The operation ID and bytes stay unchanged until a confirmed receipt.
          break;
        }
      }
    }
  }
}
