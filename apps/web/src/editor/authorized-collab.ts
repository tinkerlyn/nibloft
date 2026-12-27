import { useEffect, useState, useSyncExternalStore } from "react";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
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

export function openDocumentJournal(accountId: string, pageId: string, doc: Y.Doc, editable: boolean) {
  if (!editable || !hasAuthorizationSession() || !canUseOfflineOwner(accountId) || !mayUseDraft(pageId)) return null;
  return new IndexeddbPersistence(offlinePageDatabase(accountId, pageId), doc);
}

export function authorizedCollab(url: string, pageId: string, doc: Y.Doc, accountId: string, editable: boolean, block = false) {
  let approved = false;
  let closed = false;
  let connection = 0;
  let editing = editable;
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
      const page = await verifyDraftAccess(accountId, pageId, false, undefined, "together");
      if (editing && (page.locked !== false || !atLeast(page.role, "editor"))) throw new Error("Access unavailable");
      if (!allowed() || attempt !== connection || generation !== resourceGeneration(pageId)) throw new Error("Access changed");
      approved = true;
      return "session";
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
    /** Locked or unlocked: the document and its connection stay. */
    setEditable: (next: boolean) => {
      editing = next;
      rejoinToEdit();
    },
    destroy: () => {
      stop();
      closed = true;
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
  collab: { doc: Y.Doc; setEditable: (editable: boolean) => void } | null,
) {
  const editing = useSyncExternalStore(subscribeAuthorization, () => canEdit && !hasPageEditLoss(pageId));
  const [local, setLocal] = useState<IndexeddbPersistence | null>(null);
  useEffect(() => {
    // Of another page, account or role until its successor is in: its journal is not this one's.
    if (!accountId || !collab || collab.doc.isDestroyed) return;
    collab.setEditable(editing);
    const journal = openDocumentJournal(accountId, pageId, collab.doc, editing);
    setLocal(journal);
    return () => void journal?.destroy();
  }, [collab, editing, accountId, pageId]);
  return { editing, local };
}
