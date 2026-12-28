import { useEffect, useState, useSyncExternalStore } from "react";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { storeState, type IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { mayUseDraft, verifyDraftAccess } from "../lib/draft-access";
import { apiWithSource } from "../lib/api";
import { atLeast, type SyncedBlockInfo } from "@nibloft/shared";
import {
  hasAuthorizationSession,
  hasPageEditLoss,
  resourceGeneration,
  subscribeAuthorization,
  subscribeAuthorizationFence,
} from "../lib/offline-authorization";
import { canUseOfflineOwner, offlinePageDatabase } from "../lib/offline";
import { DocumentJournal } from "./document-journal";

export function openDocumentJournal(accountId: string, pageId: string, doc: Y.Doc, editable: boolean) {
  if (!editable || !hasAuthorizationSession() || !canUseOfflineOwner(accountId) || !mayUseDraft(pageId)) return null;
  const ahead = doc.store.clients.size > 0;
  const journal = new DocumentJournal(offlinePageDatabase(accountId, pageId), doc);
  // Opened with text already in the document, it adds all of it to what this device has: kept once, not once a visit.
  if (ahead) void journal.whenSynced.then(() => storeState(journal)).catch(() => {});
  return journal;
}

/** `aside`: nobody looks at the page here (document-pool.ts), so a refusal has no consequence and nobody shows as there. */
export function authorizedCollab(url: string, pageId: string, doc: Y.Doc, accountId: string, editable: boolean, block = false, aside = false) {
  let approved = false;
  let closed = false;
  let connection = 0;
  let editing = editable;
  let journal: IndexeddbPersistence | null = null;
  /** What the server was last told of `aside`. */
  let told = aside;
  const allowed = () => !closed && canUseOfflineOwner(accountId) && mayUseDraft(pageId, editing);
  const provider = new HocuspocusProvider({
    url,
    name: pageId,
    document: doc,
    onClose: () => {
      connection++;
      approved = false;
    },
    token: async () => {
      const attempt = ++connection;
      const generation = resourceGeneration(pageId);
      approved = false;
      if (block) {
        const { data: session, fromOffline } = await apiWithSource<{ user: { id: string } }>("/auth/me");
        if (fromOffline || session.user.id !== accountId) throw new Error("Session unavailable");
        const info = await apiWithSource<{ block: SyncedBlockInfo }>(`/synced-blocks/${encodeURIComponent(pageId)}`);
        if (info.fromOffline || (editing && (!atLeast(info.data.block.role, "editor") || info.data.block.locked))) throw new Error("Access unavailable");
      }
      // Read access first: a lock found here turns this into a reader's connection (the fence below).
      const page = await verifyDraftAccess(accountId, pageId, false, undefined, "together", aside ? () => aside : undefined);
      if (editing && (page.locked !== false || !atLeast(page.role, "editor"))) throw new Error("Access unavailable");
      if (!allowed() || attempt !== connection || generation !== resourceGeneration(pageId)) throw new Error("Access changed");
      approved = true;
      told = aside;
      return aside ? "aside" : "session";
    },
  });
  const socket = provider.configuration.websocketProvider;
  const send = socket.send.bind(socket);
  // Hocuspocus can queue updates before the socket authenticates and flush them on any reconnect.
  socket.send = (message) => {
    if (approved && allowed()) send(message);
  };
  // The server decides who may write when a connection opens: one opened for reading is opened again to edit.
  const rejoinToEdit = () => {
    if (editing && provider.isAuthenticated && provider.authorizedScope === "readonly") socket.webSocket?.close();
  };
  provider.on("authenticated", rejoinToEdit);
  // The server keeps the history of a page from when someone opens it, and stores what was typed once they leave.
  const tell = () => {
    if (!provider.isAuthenticated || told === aside) return;
    told = aside;
    provider.sendStateless(aside ? "aside" : "open");
  };
  provider.on("authenticated", tell);
  /** As the provider does itself. After `close()` on a dead line, the browser waits long before it calls a socket closed. */
  const reconnect = () => socket["emit"]("close", { event: { code: 4408, reason: "forced" } });
  /** The check a new connection begins with, for one that is open already. Refused, it goes the way of a new one. */
  const recheck = () => {
    const checked = connection;
    verifyDraftAccess(accountId, pageId, false, undefined, "together").catch(() => {
      if (checked === connection) reconnect();
    });
  };
  if (aside) provider.awareness!.setLocalState(null);
  const stop = subscribeAuthorizationFence((lockedId) => {
    if (lockedId) {
      editing = false;
      return;
    }
    approved = false;
    closed = true;
    socket.disconnect();
  }, pageId);
  return {
    provider,
    /**
     * The server has the page open here, and it is the newest text. A connection the server closes, as it does when access
     * is lost, is "closing" for a while before anyone is told that it closed.
     */
    isLive: () => approved && provider.isSynced && socket.webSocket?.readyState === 1 && !doc.isDestroyed && allowed(),
    /** Locked or unlocked: the document and its connection stay. */
    setEditable: (next: boolean) => {
      if (aside) return;
      editing = next;
      rejoinToEdit();
    },
    /** This device's copy, which only a page that may be edited has. It goes on while the document is kept open. */
    copy: (editable: boolean) => {
      if (aside) return null;
      if (editable) journal ??= openDocumentJournal(accountId, pageId, doc, true);
      else {
        void journal?.destroy();
        journal = null;
      }
      return journal;
    },
    /** Left, or opened again. Others see who has the page open, and their cursor, from the awareness state. */
    setAside: (next: boolean) => {
      if (aside === next) return;
      aside = next;
      provider.awareness!.setLocalState(next ? null : {});
      tell();
      // Opening a page asks who is signed in, and what they may do with it. Its text is already there meanwhile.
      if (!next && provider.isSynced) recheck();
    },
    reconnect,
    destroy: () => {
      stop();
      closed = true;
      void journal?.destroy();
      provider.destroy();
    },
  };
}

/**
 * Whether the open document can be edited now, which a lock changes in place: the document and what is on screen stay,
 * only its connection and its journal follow. What the server hadn't received stays in both, and is sent on unlock.
 */
export function useDocumentEditing(
  pageId: string,
  canEdit: boolean,
  accountId: string | undefined,
  collab: (Pick<ReturnType<typeof authorizedCollab>, "setEditable" | "copy"> & { doc: Y.Doc }) | null,
) {
  const editing = useSyncExternalStore(subscribeAuthorization, () => canEdit && !hasPageEditLoss(pageId));
  const [local, setLocal] = useState<IndexeddbPersistence | null>(null);
  useEffect(() => {
    // Of another page, account or role until its successor is in: its journal is not this one's.
    if (!accountId || !collab || collab.doc.isDestroyed) return;
    collab.setEditable(editing);
    setLocal(collab.copy(editing));
  }, [collab, editing, accountId, pageId]);
  return { editing, local };
}
