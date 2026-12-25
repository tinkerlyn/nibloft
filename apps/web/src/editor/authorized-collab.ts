import { HocuspocusProvider } from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { mayUseDraft, verifyDraftAccess } from "../lib/draft-access";
import { apiWithSource } from "../lib/api";
import { atLeast, type SyncedBlockInfo } from "@nibloft/shared";
import { hasAuthorizationSession, resourceGeneration, subscribeAuthorizationFence } from "../lib/offline-authorization";
import { canUseOfflineOwner, offlinePageDatabase } from "../lib/offline";

export function openDocumentJournal(accountId: string, pageId: string, doc: Y.Doc, editable: boolean) {
  if (!editable || !hasAuthorizationSession() || !canUseOfflineOwner(accountId) || !mayUseDraft(pageId)) return null;
  return new IndexeddbPersistence(offlinePageDatabase(accountId, pageId), doc);
}

export function authorizedCollab(url: string, pageId: string, doc: Y.Doc, accountId: string, editable: boolean, block = false) {
  let approved = false;
  let closed = false;
  let connection = 0;
  const allowed = () => !closed && canUseOfflineOwner(accountId) && mayUseDraft(pageId, editable);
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
        if (info.fromOffline || (editable && (!atLeast(info.data.block.role, "editor") || info.data.block.locked))) throw new Error("Access unavailable");
        await verifyDraftAccess(accountId, pageId, editable);
      } else {
        await verifyDraftAccess(accountId, pageId, editable);
      }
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
  const stop = subscribeAuthorizationFence(() => {
    approved = false;
    closed = true;
    socket.disconnect();
  }, pageId);
  return {
    provider,
    destroy: () => {
      stop();
      closed = true;
      provider.destroy();
    },
  };
}
