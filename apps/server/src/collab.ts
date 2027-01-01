import { AsyncLocalStorage } from "node:async_hooks";
import { assertDocumentBody, isTypedPage } from "./page-types.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Hocuspocus, type WebSocketLike } from "@hocuspocus/server";
import type {} from "@fastify/websocket";
import { eq, sql } from "drizzle-orm";
import * as Y from "yjs";
import type { WebSocket } from "ws";
import { atLeast, pageReferenceId, prosemirrorToText, withPageTitles, type ProseMirrorNode } from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { pages, pageSnapshots } from "./db/schema.js";
import { findSessionUser, SESSION_COOKIE } from "./auth/sessions.js";
import { guestsAllowed, isGuest } from "./guests.js";
import { getPageChains, getPageRole, getWorkspaceRole, pageRolesForReaders, pageRolesFromChains } from "./permissions.js";
import { workspaceScope, type PolicyScope } from "./policy.js";
import { guestBarrier } from "./sharing-policy.js";
import { recordSnapshot } from "./history.js";
import { syncReminders } from "./reminders.js";
import { preserveMentionExcerpts } from "./mentions.js";
import { cleanPageLinks } from "./page-links.js";
import { isLocked } from "./locks.js";
import { listDescendants } from "./pages.js";
import { writeWithButtonVersions } from "./mobile/parity/actions/block-versions.js";
import { closeDeviceTransport, createMobileCollabAccess, isDeviceCollabRequest, isDeviceCollabToken, limitPendingDevicePayload, type DeviceCollabSocket } from "./mobile/collab-access.js";

/** Name of the Y.XmlFragment holding the page body (TipTap's default). */
export const CONTENT_FIELD = "default";

export { prosemirrorToText, type ProseMirrorNode };

/**
 * `aside`: nobody looks at the page there. A browser loads a page ahead, and keeps one that was just left for a moment
 * (apps/web/src/editor/document-pool.ts). It says so with its token, and with a stateless message when that changes.
 */
type CollabContext = { userId: string; device?: undefined; aside?: boolean } | { userId?: undefined; device: DeviceCollabSocket; aside?: undefined };

/** Converts the Yjs representation written by y-prosemirror back to ProseMirror JSON, without needing the editor schema. */
function yToJson(item: Y.XmlElement | Y.XmlText | Y.XmlFragment): ProseMirrorNode[] {
  if (item instanceof Y.XmlText) {
    return (item.toDelta() as { insert: unknown; attributes?: Record<string, Record<string, unknown> | null> }[])
      .filter((d) => typeof d.insert === "string" && d.insert.length > 0)
      .map((d) => {
        const node: ProseMirrorNode = { type: "text", text: d.insert as string };
        const marks = Object.entries(d.attributes ?? {}).map(([name, attrs]) => {
          const type = name.split("--")[0];
          return attrs && Object.keys(attrs).length ? { type, attrs } : { type };
        });
        if (marks.length) node.marks = marks;
        return node;
      });
  }
  const children = item.toArray().flatMap((c) => yToJson(c as Y.XmlElement | Y.XmlText));
  if (item instanceof Y.XmlElement) {
    const node: ProseMirrorNode = { type: item.nodeName };
    const attrs = item.getAttributes();
    if (Object.keys(attrs).length) node.attrs = attrs;
    if (children.length) node.content = children;
    // A link is its page's id. An older editor may have written the title along: it is never read.
    return [withPageTitles(node)];
  }
  return children;
}

export function yDocToProsemirrorJSON(doc: Y.Doc, field = CONTENT_FIELD): ProseMirrorNode {
  return { type: "doc", content: yToJson(doc.getXmlFragment(field)) };
}

/**
 * What the editor writes with a link besides its address. A link stored with less reads the same, but the editor writes the
 * whole link again when its line is edited, which brings the link back when someone else takes it off at that moment.
 */
export const LINK_DEFAULTS = { target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null };

/** What was given stays, in its order: a stored version and the page it is restored to are compared as text (history.ts). */
const linkAttrs = (given: ProseMirrorNode["attrs"]) => ({ ...given, ...LINK_DEFAULTS, ...given });

/** Whether Yjs takes two values of a style for the same. */
function sameStyle(a: unknown, b: unknown) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const values = Object.entries(a);
  return values.length === Object.keys(b).length && values.every(([key, value]) => Object.hasOwn(b, key) && (b as Record<string, unknown>)[key] === value);
}

/**
 * Writes the text of an empty line, to the byte what `line.insert(line.length, text, styles)` writes for each piece. That
 * looks for the end of the line from its start every time, which took minutes for a long line with many styles: here the
 * place is kept from one piece to the next. (`applyDelta` keeps it too, but writes more: it ends every style after each piece.)
 *
 * It follows `insertText` in Yjs' YText.js, with its `minimizeAttributeChanges` (`pass`, before the text),
 * `insertAttributes` and `insertNegatedAttributes` (`restored`). test/storing-text.test.ts compares it with `insert`:
 * after a new version of Yjs, a failure there means that this has to follow.
 */
function fillText(line: Y.XmlText, run: ProseMirrorNode[]) {
  line.doc!.transact((transaction) => {
    const { store, clientID } = transaction.doc;
    let left: Y.Item | null = null;
    let right: Y.Item | null = null;
    // The styles in effect at that place.
    const current = new Map<string, unknown>();
    const add = (content: Y.ContentString | Y.ContentFormat) => {
      const id = Y.createID(clientID, Y.getState(store, clientID));
      const item: Y.Item = new Y.Item(id, left, left && left.lastId, right, right && right.id, line, null, content);
      item.integrate(transaction, 0);
      return (left = item);
    };
    const format = (key: string, value: unknown) => add(new Y.ContentFormat(key, value as object));
    const style = (key: string, value: unknown) => (value === null ? current.delete(key) : current.set(key, value));
    /** Goes past the markers that already say what is wanted. */
    const pass = (wanted: (key: string) => unknown, passed: (key: string, value: unknown) => void) => {
      while (right?.content instanceof Y.ContentFormat && sameStyle(wanted(right.content.key), right.content.value)) {
        passed(right.content.key, right.content.value);
        left = right;
        right = right.right;
      }
    };
    const pieces = run.map((n) => ({
      text: n.text!,
      // An object, as in Yjs: it decides the order of the styles.
      styles: Object.fromEntries<unknown>((n.marks ?? []).map((m) => [m.type, m.type === "link" ? linkAttrs(m.attrs) : (m.attrs ?? {})])),
    }));
    for (let i = 0; i < pieces.length; i++) {
      let { text } = pieces[i]!;
      const wanted = { ...pieces[i]!.styles };
      for (const key of current.keys()) if (wanted[key] === undefined) wanted[key] = null;
      pass((key) => wanted[key] ?? null, style);
      // What goes back to how it was after the text.
      const restored = new Map<string, unknown>();
      for (const [key, value] of Object.entries(wanted)) {
        const before = current.get(key) ?? null;
        if (sameStyle(before, value)) continue;
        restored.set(key, before);
        format(key, value);
        style(key, value);
      }
      // Yjs joins the pieces that follow each other like this, but takes long over many: they are joined beforehand.
      const goesOn = ({ styles }: (typeof pieces)[number]) =>
        Object.keys(styles).length === current.size && Object.entries(styles).every(([key, value]) => sameStyle(current.get(key), value));
      while (!restored.size && i + 1 < pieces.length && goesOn(pieces[i + 1]!)) text += pieces[++i]!.text;
      const written = add(new Y.ContentString(text));
      pass(
        (key) => restored.get(key),
        (key) => restored.delete(key),
      );
      for (const [key, value] of restored) format(key, value);
      left = written;
      right = written.right;
    }
  });
}

/** Writes ProseMirror JSON into a Yjs element the way y-prosemirror does (the editor reads it back as is). */
function fillY(parent: Y.XmlFragment | Y.XmlElement, nodes: ProseMirrorNode[], at = parent.length) {
  let run: ProseMirrorNode[] = [];
  const items: (Y.XmlElement | Y.XmlText)[] = [];
  const pending: { el: Y.XmlElement; node: ProseMirrorNode }[] = [];
  const texts: { el: Y.XmlText; run: ProseMirrorNode[] }[] = [];
  const flush = () => {
    if (!run.length) return;
    const el = new Y.XmlText();
    items.push(el);
    texts.push({ el, run });
    run = [];
  };
  for (const node of nodes) {
    if (node.type === "text") {
      if (node.text) run.push(node);
      continue;
    }
    flush();
    const el = new Y.XmlElement(node.type);
    items.push(el);
    pending.push({ el, node });
  }
  flush();
  parent.insert(at, items);
  for (const { el, run } of texts) fillText(el, run);
  for (const { el, node } of pending) {
    const { attrs } = withPageTitles({ type: node.type, attrs: node.attrs });
    for (const [key, value] of Object.entries(attrs ?? {})) if (value !== null && value !== undefined) el.setAttribute(key, value as string);
    if (node.content?.length) fillY(el, node.content);
  }
}

/** Replaces the body of a Yjs document with ProseMirror JSON. */
export function setProsemirrorJSON(doc: Y.Doc, json: ProseMirrorNode, field = CONTENT_FIELD) {
  const fragment = doc.getXmlFragment(field);
  doc.transact(() => {
    fragment.delete(0, fragment.length);
    fillY(fragment, json.content ?? []);
  });
}

/** The origin of a change the server makes to an open document along with storing it: it reaches everyone, and isn't stored again. */
export const STORED_ORIGIN = { source: "local", skipStoreHooks: true } as const;

/**
 * Takes the titles out of the links of a document, where an older editor left them: whoever may read the text would
 * otherwise read the titles of pages they may not see. Yjs forgets the text of what is deleted, so nothing of them is
 * in the bytes of the document either. Returns whether there were any.
 */
export function dropLinkTitles(doc: Y.Doc): boolean {
  const titled: Y.XmlElement[] = [];
  const walk = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName !== "pageLink" && child.nodeName !== "pageMention") walk(child);
      else if (child.getAttribute("title") !== undefined && pageReferenceId({ type: child.nodeName, attrs: child.getAttributes() }) !== undefined) titled.push(child);
    }
  };
  walk(doc.getXmlFragment(CONTENT_FIELD));
  if (titled.length) doc.transact(() => titled.forEach((link) => link.removeAttribute("title")), STORED_ORIGIN);
  return titled.length > 0;
}

/** A document as it is stored. */
export function encodeContent(doc: Y.Doc) {
  dropLinkTitles(doc);
  return { state: Buffer.from(Y.encodeStateAsUpdate(doc)), json: yDocToProsemirrorJSON(doc) };
}

/** The titles of pages, whoever may read them: only for what checks the rights of its reader itself. */
export function pageTitlesOf(db: DbLike, ids: Iterable<string>): Map<string, string> {
  const wanted = JSON.stringify([...ids]);
  if (wanted === "[]") return new Map();
  return new Map(
    db.select({ id: pages.id, title: pages.title }).from(pages)
      .where(sql`${pages.id} IN (SELECT value FROM json_each(${wanted}))`)
      .all().map(({ id, title }) => [id, title]),
  );
}

/**
 * The text of a page for the search index, without the titles of the pages it links to: not everybody who reads the text may
 * read those. A search finds the page by them all the same, from the titles its reader may see (`linkedMatches`).
 */
export function contentSearchText(json: ProseMirrorNode): string {
  return prosemirrorToText(json).trim();
}

/** The shared write path for an existing document, including direct edits made while no editor is connected. */
export function saveDocumentContent(
  db: DbLike,
  pageId: string,
  { state, json }: ReturnType<typeof encodeContent>,
  stamp: Pick<Partial<typeof pages.$inferInsert>, "updatedAt" | "updatedBy"> = {},
) {
  cleanPageLinks(db, pageId);
  writeWithButtonVersions(db, pageId, json, (tx) => {
    preserveMentionExcerpts(tx, pageId);
    tx.update(pages).set({ contentState: state, contentJson: json, contentText: contentSearchText(json), ...stamp }).where(eq(pages.id, pageId)).run();
  });
}

function saveProjectedBody(db: DbLike, pageId: string, encoded: ReturnType<typeof encodeContent>, stamp?: Parameters<typeof saveDocumentContent>[3]) {
  saveDocumentContent(db, pageId, encoded, stamp);
  syncReminders(db, pageId, encoded.json);
}

/**
 * Real-time editing server. Each page is one Yjs document named after the page id.
 * Access is checked against the same permission rules as the REST API, per document.
 */
export function createCollab(db: Db) {
  const mobileAccess = createMobileCollabAccess(db);
  // Browser sockets, with the person and the session cookie they were opened with.
  const sockets = new Map<WebSocketLike, { userId: string; session: string }>();
  // Who edited each page since its last version.
  const editors = new Map<string, Set<string>>();
  // Who changed each document last since it was stored, for "Last edited by".
  const lastEditors = new Map<string, string>();
  // Set by the app: what else to do once a page's content is saved.
  const storeHooks: { onStored?: (pageId: string, json: ProseMirrorNode) => void } = {};
  const committedRooms = new WeakSet<Y.Doc>();
  const discardedRooms = new WeakSet<Y.Doc>();
  const roomSizes = new WeakMap<Y.Doc, number>();
  const dirtyRooms = new WeakSet<Y.Doc>();
  const passiveRooms = new WeakSet<Y.Doc>();

  function noteEditor(pageId: string, userId: string) {
    let set = editors.get(pageId);
    if (!set) editors.set(pageId, (set = new Set()));
    set.add(userId);
  }

  function recordStoredVersion(tx: DbLike, pageId: string, json: unknown, options?: { now?: Date; authors?: Iterable<string> }) {
    return !!json && recordSnapshot(tx, pageId, { content: json as ProseMirrorNode, ...options });
  }

  function recordRoomBaseline(documentName: string, json: unknown) {
    if (recordStoredVersion(db, documentName, json, { authors: editors.get(documentName) })) editors.delete(documentName);
  }

  function startEditingRoom(document: Y.Doc, documentName: string) {
    if (!passiveRooms.delete(document)) return;
    const row = db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, documentName)).get();
    recordRoomBaseline(documentName, row?.json);
  }

  /** Pages are connected to this room, and nobody looks at any of them. */
  function isAside(documentName: string) {
    const connections = hocuspocus.documents.get(documentName)?.getConnections() ?? [];
    return connections.length > 0 && connections.every(({ context }) => (context as CollabContext).aside);
  }

  /**
   * Once nobody looks at the page any more: what was typed is stored now, and kept as a version, as when the last
   * connection closes. What stays connected is passive from then on, and leaves no trace of its own.
   */
  async function leaveEditingRoom(document: Y.Doc, documentName: string) {
    const left = () => hocuspocus.documents.get(documentName) === document && !passiveRooms.has(document) && isAside(documentName);
    if (!left()) return;
    await hocuspocus.debouncer.executeNow(`onStoreDocument-${documentName}`);
    if (!left() || dirtyRooms.has(document)) return;
    try {
      keepLastVersion(document, documentName);
    } catch (error) {
      // Nothing waits for this, so it must not reject. The room stays as it is, and tries again when it is unloaded.
      return console.error(`[collab] No version kept of ${documentName}`, error);
    }
    passiveRooms.add(document);
  }

  function keepLastVersion(document: Y.Doc, documentName: string) {
    recordSnapshot(db, documentName, { content: encodeContent(document).json, authors: editors.get(documentName), force: true });
    editors.delete(documentName);
  }

  function storeDocument(
    tx: DbLike,
    documentName: string,
    encoded: ReturnType<typeof encodeContent>,
    now: Date,
    author?: string,
    { forceVersion = false } = {},
  ) {
    const authors = new Set(editors.get(documentName));
    if (author) authors.add(author);
    const room = hocuspocus.documents.get(documentName);
    if (
      author &&
      (!room || passiveRooms.has(room)) &&
      !tx.select({ id: pageSnapshots.id }).from(pageSnapshots).where(eq(pageSnapshots.pageId, documentName)).limit(1).get()
    ) {
      // A device can be the first editor to open a stored body. Keep the same baseline as a room load.
      const previous = tx.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, documentName)).get();
      recordStoredVersion(tx, documentName, previous?.json, { now: new Date(now.getTime() - 1) });
    }
    saveProjectedBody(tx, documentName, encoded, { updatedAt: now, updatedBy: author ?? lastEditors.get(documentName) });
    return recordSnapshot(tx, documentName, { content: encoded.json, authors, now, force: forceVersion });
  }

  function didStore(documentName: string, version: boolean) {
    lastEditors.delete(documentName);
    if (version) editors.delete(documentName);
  }

  /**
   * Closes the browser sockets carrying these rooms with 4000 ("revalidate"). Their providers reconnect, are
   * authorized again, and sync what they kept meanwhile, for every page and synced block on the socket. A per-page
   * CLOSE would leave the provider detached on an open socket, unsynced, with nothing to tell it to come back.
   */
  function resetBrowserSockets(rooms: Iterable<EditingRoom>, mayWrite: (socket: WebSocketLike, pageId: string) => boolean = editorsOf(rooms)) {
    const carrying = new Set<WebSocketLike>();
    for (const room of rooms)
      for (const connection of room.getConnections()) {
        if (!sockets.has(connection.webSocket)) continue;
        // Until the other side has closed too, what it had sent still comes in. That of somebody who keeps the right to write
        // is stored: they may be closing the page, and then nothing sends it again.
        if (!mayWrite(connection.webSocket, room.name)) connection.readOnly = true;
        carrying.add(connection.webSocket);
      }
    for (const socket of carrying) socket.close(4000, "revalidate");
  }
  type EditingRoom = { name: string; getConnections(): { webSocket: WebSocketLike; readOnly: boolean }[] };

  /** Whose session goes on, with the right to write on these pages. Nobody, if that can't be looked up. */
  function editorsOf(rooms: Iterable<EditingRoom>): (socket: WebSocketLike, pageId: string) => boolean {
    if (!sockets.size) return () => false;
    try {
      return outside(() => {
        const signedIn = new Map([...sockets].filter(([, { userId, session }]) => findSessionUser(db, session)?.id === userId).map(([socket, { userId }]) => [socket, userId]));
        const role = pageRolesForReaders(
          db,
          new Set(signedIn.values()),
          [...rooms].map(({ name }) => name),
        );
        return (socket, pageId) => signedIn.has(socket) && atLeast(role(signedIn.get(socket)!, pageId), "editor");
      });
    } catch (error) {
      console.error("[collab] Rights on open pages not checked", error);
      return () => false;
    }
  }

  /**
   * After the access column of a database, or what it points to, changed: whoever has another right on an open page than when
   * they connected has their socket closed, as above. The others stay connected, also in the same room. `rows`: only on these
   * and the pages below them; null: on any page.
   */
  function recheckRooms(rows: ReadonlySet<string> | null) {
    mobileAccess.revalidate();
    if (!sockets.size) return;
    const chains = getPageChains(db, hocuspocus.documents.keys());
    // Without a chain that goes to the top: the page, or one above it, was deleted.
    const affected = [...hocuspocus.documents.keys()].filter((id) => {
      const chain = chains.get(id);
      return !rows || !chain || chain.at(-1)!.parentId !== null || chain.some((page) => rows.has(page.id));
    });
    const roleOf = pageRolesFromChains(db, new Set([...sockets.values()].map(({ userId }) => userId)), chains);
    const carrying = new Set<WebSocketLike>();
    for (const pageId of affected)
      for (const connection of hocuspocus.documents.get(pageId)!.getConnections()) {
        const userId = sockets.get(connection.webSocket)?.userId;
        if (!userId) continue;
        const role = roleOf(userId, pageId);
        // Who may write now, and couldn't, has to connect again too: until then nothing they type is taken.
        const stays = connection.readOnly ? atLeast(role, "viewer") && (!atLeast(role, "editor") || isLocked(db, pageId)) : atLeast(role, "editor");
        if (stays) continue;
        connection.readOnly = true;
        carrying.add(connection.webSocket);
      }
    for (const socket of carrying) socket.close(4000, "revalidate");
  }

  // Caught by triggers, so that it makes no difference who moves an item: the interface, an iPad, an assistant, an import, an
  // automation or a deletion. They fire inside the transaction, and the rooms are looked at after it. While no database has an
  // access column, they cost a look into an empty table when a page is moved or put in the trash, and nothing otherwise.
  let changedRooms: Set<string> | null | undefined;
  // The rights are those of the people connected, not of the token or plugin whose request made the change.
  const outside = AsyncLocalStorage.snapshot();
  db.$client.function("nibloft_rooms_changed", (rowId: string | null) => {
    if (changedRooms === undefined)
      queueMicrotask(() => {
        const rows = changedRooms!;
        changedRooms = undefined;
        try {
          outside(recheckRooms, rows);
        } catch (error) {
          // Nobody waits for this. Without an answer, everybody has to ask again.
          console.error("[collab] Rights on open pages not checked", error);
          resetBrowserSockets([...hocuspocus.documents.values()], () => false);
        }
      });
    if (rowId === null) changedRooms = null;
    else if (changedRooms !== null) (changedRooms ??= new Set()).add(rowId);
    return null;
  });
  db.$client.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS rooms_scope_insert AFTER INSERT ON main.row_scopes BEGIN SELECT nibloft_rooms_changed(NEW.row_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS rooms_scope_delete AFTER DELETE ON main.row_scopes BEGIN SELECT nibloft_rooms_changed(OLD.row_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS rooms_page_update AFTER UPDATE OF deleted_at, parent_id, workspace_id, template ON main.pages
      WHEN (OLD.deleted_at IS NOT NEW.deleted_at OR OLD.parent_id IS NOT NEW.parent_id OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.template IS NOT NEW.template)
        AND EXISTS (SELECT 1 FROM main.access_columns)
      BEGIN SELECT nibloft_rooms_changed(NULL); END;
    -- A project deleted while it was there: its items still point to it, and nobody has a share of it any more.
    CREATE TEMP TRIGGER IF NOT EXISTS rooms_project_delete AFTER DELETE ON main.pages
      WHEN OLD.kind = 'row' AND OLD.deleted_at IS NULL AND EXISTS (SELECT 1 FROM main.access_columns WHERE scope_database_id = OLD.parent_id)
      BEGIN SELECT nibloft_rooms_changed(NULL); END;
  `);

  function requireDocumentRoom(id: string) {
    const page = db.select({ id: pages.id, kind: pages.kind, pageType: pages.pageType }).from(pages).where(eq(pages.id, id)).get();
    if (page) assertDocumentBody(page);
  }
  const hocuspocus = new Hocuspocus<CollabContext>({
    debounce: 1500,
    maxDebounce: 10000,
    quiet: true,

    async onAuthenticate({ context, documentName, connectionConfig, token }) {
      if (context.device) {
        connectionConfig.readOnly = true;
        return;
      }
      if (isDeviceCollabToken(token)) throw { reason: "mixed_credentials" };
      const role = getPageRole(db, context.userId, documentName);
      if (!atLeast(role, "viewer")) throw new Error("forbidden");
      requireDocumentRoom(documentName);
      // Viewers and commenters receive updates but cannot send any; nor can anyone while the page is locked.
      connectionConfig.readOnly = !atLeast(role, "editor") || isLocked(db, documentName);
      if (token === "aside") return { aside: true };
    },

    async onLoadDocument({ document, documentName, context }) {
      requireDocumentRoom(documentName);
      cleanPageLinks(db, documentName);
      const row = db.select({ state: pages.contentState, json: pages.contentJson }).from(pages).where(eq(pages.id, documentName)).get();
      if (row?.state) Y.applyUpdate(document, new Uint8Array(row.state));
      roomSizes.set(document, row?.state?.byteLength ?? 2);
      document.on("update", (update: Uint8Array) => {
        dirtyRooms.add(document);
        roomSizes.set(document, roomSizes.get(document)! + update.byteLength);
      });
      // The content as it was before anyone edits it, if the history doesn't have it yet.
      if (context.device || context.aside) passiveRooms.add(document);
      else recordRoomBaseline(documentName, row?.json);
      return document;
    },

    async connected({ context, documentName, connection }) {
      if (!context.device) {
        const role = getPageRole(db, context.userId, documentName);
        if (!atLeast(role, "viewer") || (!connection.readOnly && (!atLeast(role, "editor") || isLocked(db, documentName)))) {
          connection.readOnly = true;
          connection.webSocket.close(4000, "revalidate");
          return;
        }
        if (!context.aside) startEditingRoom(connection.document, documentName);
        return;
      }
      const sync = context.device.connected();
      if (sync) connection.handleMessage(sync);
    },

    async onStateless({ payload, connection, document, documentName }) {
      const context = connection.context as CollabContext;
      if (context.device || (payload !== "open" && payload !== "aside")) return;
      context.aside = payload === "aside";
      if (context.aside) return leaveEditingRoom(document, documentName);
      try {
        startEditingRoom(document, documentName);
      } catch (error) {
        // Hocuspocus does not wait for this hook, so it must not reject. Opening the page again tries again.
        console.error(`[collab] No version kept of ${documentName}`, error);
        passiveRooms.add(document);
        connection.webSocket.close(4000, "revalidate");
      }
    },

    async onDisconnect({ context, document, documentName }) {
      context.device?.end("revalidate");
      await leaveEditingRoom(document, documentName);
    },

    async onChange({ document, documentName, context }) {
      const userId = (context as CollabContext | undefined)?.userId;
      if (!userId || discardedRooms.has(document)) return;
      noteEditor(documentName, userId);
      lastEditors.set(documentName, userId);
    },

    async onStoreDocument({ document, documentName }) {
      if (discardedRooms.has(document)) return;
      if (committedRooms.has(document) && !dirtyRooms.has(document)) return;
      const row = db.select({ kind: pages.kind, pageType: pages.pageType }).from(pages).where(eq(pages.id, documentName)).get();
      if (!row || isTypedPage(row)) {
        editors.delete(documentName);
        lastEditors.delete(documentName);
        return;
      }
      startEditingRoom(document, documentName);
      const encoded = encodeContent(document);
      committedRooms.delete(document);
      // A version every few minutes while people edit.
      const version = storeDocument(db, documentName, encoded, new Date());
      roomSizes.set(document, encoded.state.byteLength);
      dirtyRooms.delete(document);
      didStore(documentName, version);
      storeHooks.onStored?.(documentName, encoded.json);
    },

    // And one when the last of them leaves.
    async beforeUnloadDocument({ document, documentName }) {
      if (discardedRooms.has(document) || passiveRooms.has(document)) return;
      keepLastVersion(document, documentName);
    },
  });
  const scheduleStore = hocuspocus.storeDocumentHooks.bind(hocuspocus);
  hocuspocus.storeDocumentHooks = (document, payload, immediately) => {
    // The debounce key is shared by rooms with the same page ID.
    if (discardedRooms.has(document)) return Promise.resolve();
    return scheduleStore(document, payload, immediately);
  };
  return Object.assign(hocuspocus, {
    sockets,
    mobileAccess,
    storeHooks,
    storeDocument,
    documentRoomState(pageId: string) {
      const room = hocuspocus.documents.get(pageId);
      if (!room) return;
      return { room, size: roomSizes.get(room) ?? 0 };
    },
    /** Publish only after SQLite commits. Hocuspocus broadcasts this update without scheduling another save. */
    publishStoredDocument(pageId: string, update: Uint8Array | undefined, size: number, version: boolean, author: string) {
      didStore(pageId, version);
      if (!version) noteEditor(pageId, author);
      const room = hocuspocus.documents.get(pageId);
      if (!room) return;
      if (update) Y.applyUpdate(room, update, STORED_ORIGIN);
      if (update && !isAside(pageId)) passiveRooms.delete(room);
      committedRooms.add(room);
      dirtyRooms.delete(room);
      roomSizes.set(room, size);
      room.flush();
    },
    discardDocumentRoom(pageId: string) {
      const room = hocuspocus.documents.get(pageId);
      if (!room) return;
      hocuspocus.documents.delete(pageId);
      discardedRooms.add(room);
      mobileAccess.closePages(new Set([pageId]));
      lastEditors.delete(pageId);
      try {
        // Old sockets and queued saves can still finish without storing this room again.
        void hocuspocus.debouncer.executeNow(`onStoreDocument-${pageId}`);
      } finally {
        try {
          resetBrowserSockets([room]);
        } finally {
          room.destroy();
        }
      }
    },
    /** Rechecks device readers and resets browser sockets so they reconnect with their current rights. */
    revalidateAll() {
      mobileAccess.revalidate();
      resetBrowserSockets([...hocuspocus.documents.values()]);
      // Those that carry no page yet.
      for (const socket of sockets.keys()) socket.close(4000, "revalidate");
    },
    /** Recheck this user's rooms after team removal commits, leaving other editors connected. */
    revalidateUser(userId: string) {
      mobileAccess.revalidateUser(userId);
      const carrying = new Set<WebSocketLike>();
      for (const [pageId, room] of hocuspocus.documents) {
        const connections = room.getConnections().filter(({ webSocket }) => sockets.get(webSocket)?.userId === userId);
        if (!connections.length) continue;
        const role = getPageRole(db, userId, pageId);
        if (atLeast(role, "editor")) continue;
        for (const connection of connections) {
          if (connection.readOnly && atLeast(role, "viewer")) continue;
          connection.readOnly = true;
          carrying.add(connection.webSocket);
        }
      }
      for (const socket of carrying) socket.close(4000, "revalidate");
    },
    /** Revoke browser guests in the changed scope. Device readers follow the committed policy journal. */
    revalidateGuestPolicy(scope: PolicyScope) {
      if (!sockets.size) return;
      const users = new Set([...sockets.values()].map(({ userId }) => userId));
      const barrier = guestBarrier(db, users);
      if (![...users].some(barrier.isGuest)) return;

      const affected = new Set<WebSocketLike>();
      const workspaces = new Map<string, boolean>();
      for (const [pageId, room] of hocuspocus.documents) {
        const guests = room.getConnections().filter(({ webSocket }) => {
          const user = sockets.get(webSocket);
          return user && barrier.isGuest(user.userId);
        });
        if (!guests.length) continue;
        const page = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
        if (!page) continue;
        const { workspaceId } = page;
        let inScope = workspaces.get(workspaceId);
        if (inScope === undefined) {
          const owner = scope.kind === "instance" ? scope : workspaceScope(db, workspaceId);
          inScope = scope.kind === "instance" || (owner.kind !== "instance" && owner.kind === scope.kind && owner.id === scope.id);
          workspaces.set(workspaceId, inScope);
        }
        if (!inScope) continue;
        for (const connection of guests) {
          const { userId } = sockets.get(connection.webSocket)!;
          if (!barrier.refused(userId, workspaceId) || getWorkspaceRole(db, userId, workspaceId)) continue;
          connection.readOnly = true;
          affected.add(connection.webSocket);
        }
      }
      for (const socket of affected) socket.close(4000, "revalidate");
    },
    /**
     * Ends the live editing sessions of these pages and of all their subpages (moved, put in the trash, deleted):
     * the sockets carrying them reconnect at once. Those who can still reach a page are synced again with what they
     * typed meanwhile, those who can't are refused, and sockets carrying none of these pages stay open.
     */
    closePages(pageIds: Iterable<string>) {
      const affected = new Set<string>();
      for (const id of pageIds) {
        affected.add(id);
        for (const page of listDescendants(db, id, { includeTrashed: true })) affected.add(page.id);
      }
      mobileAccess.closePages(affected);
      resetBrowserSockets([...affected].flatMap((pageId) => hocuspocus.documents.get(pageId) ?? []));
    },
    /**
   * Closes browser sockets whose session ended. Device session writes notify their readers directly.
     */
    closeEndedSessions(userId?: string) {
      for (const [socket, s] of sockets) {
        if (userId && s.userId !== userId) continue;
        if (findSessionUser(db, s.session)?.id !== s.userId) socket.close(4000, "revalidate");
      }
    },
  });
}

export type Collab = ReturnType<typeof createCollab>;

/** Mounts the shared browser and device WebSocket endpoint. */
export async function registerCollabRoute(app: FastifyInstance, collab: Collab) {
  const stopMonitoringDevices = collab.mobileAccess.monitor();
  app.addHook("onClose", async () => stopMonitoringDevices());
  app.get("/collab", { websocket: true }, (socket, req) => {
    // Browsers send cookies on cross-site WebSocket handshakes: only accept our own origin.
    const origin = req.headers.origin;
    const allowed = [app.config.appUrl, `${req.protocol}://${req.host}`];
    const token = req.cookies[SESSION_COOKIE];
    if (isDeviceCollabRequest(req.url)) {
      if (token !== undefined || req.headers.authorization !== undefined) {
        closeDeviceTransport(socket, 4401, "mixed_credentials");
        return;
      }
      if (origin && !allowed.includes(origin)) {
        closeDeviceTransport(socket, 4401, "unauthorized");
        return;
      }
      const { authenticationTimeout, timeout } = collab.configuration;
      const device = collab.mobileAccess.open(socket, req.ip, limitPendingDevicePayload(socket), authenticationTimeout ?? timeout);
      if (device) {
        socket.on("error", () => device.end("revalidate"));
        attachCollabSocket(socket, device.transport, req, collab, { device });
      }
      return;
    }
    let user = token ? findSessionUser(app.db, token) : null;
    if (isGuest(user) && !guestsAllowed(app.db)) user = null;
    if ((origin && !allowed.includes(origin)) || !user) {
      socket.close(4401, "unauthorized");
      return;
    }
    collab.sockets.set(socket, { userId: user.id, session: token! });
    attachCollabSocket(socket, socket, req, collab, { userId: user.id });
  });
}

function attachCollabSocket(socket: WebSocket, transport: WebSocketLike, req: FastifyRequest, collab: Collab, context: CollabContext) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const request = new Request(`http://localhost${req.url}`, { headers });
  const connection = collab.handleConnection(transport, request, context);
  socket.on("message", (data: Buffer) => {
    if (!context.device) connection.handleMessage(new Uint8Array(data));
    else if (context.device.receives(data)) connection.handleMessage(data);
  });
  socket.on("pong", () => connection.touch());
  socket.on("close", (code: number, reason: Buffer) => {
    context.device?.release();
    collab.sockets.delete(socket);
    connection.handleClose({ code, reason: reason.toString() });
  });
}

/**
 * Changes a page's content, through the live editing server when someone has it open, else on its stored state
 * (devices that edited offline still merge their changes with it).
 */
export async function editContent(collab: Collab, db: Db, pageId: string, change: (doc: Y.Doc) => void) {
  const row = db.select({ id: pages.id, kind: pages.kind, pageType: pages.pageType, state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get();
  if (row) assertDocumentBody(row);
  if (collab.documents.has(pageId)) {
    const connection = await collab.openDirectConnection(pageId);
    try {
      await connection.transact(change);
    } finally {
      await connection.disconnect();
    }
    return;
  }
  const json = editStoredContent(db, pageId, row?.state ?? null, change);
  collab.storeHooks.onStored?.(pageId, json);
}

function editStoredContent(db: DbLike, pageId: string, previous: Buffer | null, change: (doc: Y.Doc) => void) {
  const y = new Y.Doc();
  try {
    if (previous) Y.applyUpdate(y, new Uint8Array(previous));
    change(y);
    const encoded = encodeContent(y);
    saveProjectedBody(db, pageId, encoded);
    return encoded.json;
  } finally {
    y.destroy();
  }
}

/** Initial content for a new page or template copy, before it is visible to an editor. */
export function writeInitialContent(tx: DbLike, pageId: string, content: ProseMirrorNode) {
  const page = tx.select().from(pages).where(eq(pages.id, pageId)).get()!;
  assertDocumentBody(page);
  return editStoredContent(tx, pageId, page.contentState, (y) => setProsemirrorJSON(y, content));
}

/** As `writeInitialContent`, before what a new page or template copy has already. */
export function prependInitialContent(tx: DbLike, pageId: string, content: ProseMirrorNode) {
  const page = tx.select().from(pages).where(eq(pages.id, pageId)).get()!;
  assertDocumentBody(page);
  return editStoredContent(tx, pageId, page.contentState, (y) => y.transact(() => fillY(y.getXmlFragment(CONTENT_FIELD), content.content ?? [], 0)));
}

/** Replaces a page's content. */
export async function writeContent(collab: Collab, db: Db, pageId: string, doc: ProseMirrorNode, authorize?: () => void) {
  await editContent(collab, db, pageId, (d) => {
    authorize?.();
    setProsemirrorJSON(d, doc);
  });
}

/** Adds blocks at the end of a page. */
export async function appendContent(collab: Collab, db: Db, pageId: string, nodes: ProseMirrorNode[], authorize?: () => void) {
  await editContent(collab, db, pageId, (d) => {
    authorize?.();
    d.transact(() => fillY(d.getXmlFragment(CONTENT_FIELD), nodes));
  });
}

/**
 * Adds a link to a new subpage at the end of its parent, as if someone had written it there (it can be removed
 * like any link). It goes before a trailing empty paragraph, so the line people type on stays last.
 */
export async function linkChildPage(collab: Collab, db: Db, parentId: string, childId: string) {
  // A locked page's content stays as it is: the subpage is still in the sidebar.
  if (isLocked(db, parentId)) return;
  const block = { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: childId } }] };
  await editContent(collab, db, parentId, (d) =>
    d.transact(() => {
      const fragment = d.getXmlFragment(CONTENT_FIELD);
      if (fragment.toArray().some((node) => isLinkLine(node, childId))) return;
      const last = fragment.length ? fragment.get(fragment.length - 1) : null;
      const blankLast = last instanceof Y.XmlElement && last.nodeName === "paragraph" && last.length === 0 && fragment.length > 1;
      fillY(fragment, [block], blankLast ? fragment.length - 1 : fragment.length);
    }),
  );
}

/** Whether a top-level block is a line holding only a link to the page. */
function isLinkLine(node: unknown, pageId: string): boolean {
  if (!(node instanceof Y.XmlElement) || node.nodeName !== "paragraph" || node.length !== 1) return false;
  const link = node.get(0);
  return link instanceof Y.XmlElement && link.nodeName === "pageLink" && link.getAttribute("pageId") === pageId;
}

/** Whether a page's content has a line with only a link to `pageId`. */
export function hasLinkLine(collab: Collab, db: Db, parentId: string, pageId: string): boolean {
  const content = readContent(collab, db, parentId).content ?? [];
  return content.some(
    (n) => n.type === "paragraph" && n.content?.length === 1 && n.content[0]!.type === "pageLink" && n.content[0]!.attrs?.pageId === pageId,
  );
}

/** Removes the lines holding only a link to a page that moved out of this one (links within text stay). */
export async function unlinkChildPage(collab: Collab, db: Db, parentId: string, pageId: string) {
  if (isLocked(db, parentId)) return;
  if (!hasLinkLine(collab, db, parentId, pageId)) return;
  await editContent(collab, db, parentId, (d) =>
    d.transact(() => {
      const fragment = d.getXmlFragment(CONTENT_FIELD);
      for (let i = fragment.length - 1; i >= 0; i--) if (isLinkLine(fragment.get(i), pageId)) fragment.delete(i, 1);
    }),
  );
}

/** A page's content as it is now, with what people are typing included. */
export function readContent(collab: Pick<Collab, "documents"> | null, db: DbLike, pageId: string): ProseMirrorNode {
  const live = collab?.documents.get(pageId);
  if (live) return yDocToProsemirrorJSON(live);
  const row = db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
  return (row?.json as ProseMirrorNode | null) ?? { type: "doc", content: [] };
}

/** Stored bodies for a projection of several pages. */
export function readStoredContents(db: DbLike, ids: Iterable<string>): Map<string, ProseMirrorNode | null> {
  const keys = [...new Set(ids)];
  if (!keys.length) return new Map();
  return new Map(db.select({ id: pages.id, json: pages.contentJson }).from(pages)
    .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(keys)}))`)
    .all().map(({ id, json }) => [id, json as ProseMirrorNode | null]));
}
