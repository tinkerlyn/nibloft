import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EditorContent, useEditorState, type Editor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import type { AnyExtension } from "@tiptap/core";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import type * as Y from "yjs";
import type { IndexeddbPersistence } from "y-indexeddb";
import { useDocumentEditing } from "./authorized-collab";
import { acquire, release, type PooledDocument } from "./document-pool";
import { api, useOnline } from "../lib/api";
import { NodeSelection } from "@tiptap/pm/state";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { Bold, Code, Italic, Link as LinkIcon, List, ListOrdered, MessageSquarePlus, SquarePlus, Strikethrough, Underline } from "lucide-react";
import { atLeast, type GroupSummary, type KeyedItem, type PageDetail, type PageSummary, type UserDirectoryEntry } from "@nibloft/shared";
import { useSession } from "../lib/session";
import { cachedPageTitle, knowLinkedItems, keys, useGroups, useRefreshPages, useUserDirectory } from "../lib/queries";
import { baseExtensions } from "./extensions";
import { KeyLinks } from "./keyLinks";
import { ItemFromSelection, itemFromSelection } from "./itemFromSelection";
import { newItemShortcutLabel } from "../lib/newItem";
import { useSharedEditor } from "./pluginSchema";
import type { UnknownBlock } from "./unknownBlocks";
import { createSuggestionExtension } from "./suggestion";
import { mentionItems, mentionRowItems, slashItems, type CommandContext } from "./commands";
import { toast } from "../components/Toasts";
import { insertFiles } from "./upload";
import { UploadRecoveryActions, useEditorUploads } from "./UploadRecovery";
import { subscribeToAppPlugins, usePlugins } from "../plugins/registry";
import type { ClientPluginInfo } from "@nibloft/shared";
import { t } from "@nibloft/shared";
import { MobileToolbar } from "./MobileToolbar";
import { LinkEditorHost, openLinkEditor } from "./LinkEditor";
import { SelectionPanels } from "./selectionPanel";
import { PluginSelectionButtons } from "../plugins/SelectionMenus";
import { PagePanels } from "../plugins/PagePanels";
import { TextColorButton } from "./TextColorMenu";
import { AlignButton, TextKindButton } from "./FormatControls";
import { BlockHandle } from "./BlockHandle";
import { TableMenu } from "./TableMenu";
import { BlockShortcuts } from "./blockActions";
import { BlockSelection, BlockSelectionKeys, blockRange } from "./blockSelection";
import { RemoteCursor } from "./remoteCursor";
import { SelectionSync } from "./selectionSync";
import { BlockFlash, EditTracking, findBlockById, findTaskByRank, findText, flashBlock } from "./blockAttrs";
import { revealPosition } from "./tabsBlock";
import { useIsTouch } from "../lib/mobile";
import type { CommentThread } from "@nibloft/shared";
import { CommentHighlights, selectionAnchor, setCommentHighlights, threadPosition } from "../comments/highlights";
import type { DraftAnchor } from "../comments/CommentsPanel";
import { WaitingLines } from "../components/WaitingLines";
import { blankDocument } from "../lib/gallery";
import { registerEditor } from "../lib/editors";
import { usePane } from "../lib/panes";
import { editorShows, keepUnsent, watchCollab, watchSaves, type CollabWatch } from "./collabStatus";

/** What the editor needs to show comments: the threads, the open one, and what to do on a click or a new comment. */
export interface EditorComments {
  threads: CommentThread[];
  active: string | null;
  /** Goes up each time the open thread is picked again: its passage is shown again. */
  again?: number;
  canComment: boolean;
  onOpen: (threadId: string) => void;
  onComment: (draft: DraftAnchor) => void;
}

const COLORS = ["#e11d48", "#ea580c", "#ca8a04", "#16a34a", "#0891b2", "#2563eb", "#7c3aed", "#c026d3"];
export function colorFor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

/** A part of the address, decoded (as it is when it can't be). */
function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

interface Peer {
  clientId: number;
  name: string;
  color: string;
}

/**
 * Collaborative editor of a page body, with one Yjs document and connection per page, which outlive it for a moment.
 * The document is also kept in the browser (IndexedDB): the page opens and can be edited offline,
 * and the changes merge with everyone else's when the connection comes back.
 */
/** Legacy chips follow Tiptap’s isEmpty. Gallery fills require exactly the server’s blank document shape. */
export function PageEditor({
  page,
  opened,
  canEdit,
  onEmpty,
  comments,
  settled = true,
  onShown,
}: {
  page: PageDetail;
  /** When the page was asked for (`performance.now()`): the lines that stood for it until now go on as they were. */
  opened: number;
  canEdit: boolean;
  onEmpty?: (empty: boolean, blank: boolean) => void;
  comments?: EditorComments;
  /** Whether what stands above the text is there: a place that the address asks for is scrolled to once it is, or it would be pushed away. */
  settled?: boolean;
  /** Whether the text is on the page, or that it can't be. Until then lines stand for it, which take less room. */
  onShown?: (shown: boolean) => void;
}) {
  const [collab, setCollab] = useState<(PooledDocument & { connection: CollabWatch; since: number }) | null>(null);
  const plugins = usePlugins();
  const qc = useQueryClient();
  const accountId = useSession().user?.id;
  const { editing, local } = useDocumentEditing(page.id, canEdit, accountId, collab);
  // A role given or taken opens the page anew. A lock doesn't: `useDocumentEditing` follows it.
  const canWrite = atLeast(page.role, "editor");
  const waited = useRef<number | null>(opened);
  // Before the page is drawn: a document that is already there shows without the lines that stand for one to come.
  useLayoutEffect(() => {
    if (!accountId) return;
    const since = waited.current ?? performance.now();
    waited.current = null;
    const document = acquire(page.id, accountId, canWrite);
    // Followed from the start, before the editor shows (it waits for the plugins): nothing it goes through is missed.
    const connection = watchCollab(document.provider, () => {
      // Refused by the server: the page frame finds out why (in the trash, or no longer shared) and shows it.
      void qc.invalidateQueries({ queryKey: keys.page(page.id) });
    });
    setCollab({ ...document, connection, since });
    return () => {
      connection.stop();
      release(document);
    };
  }, [page.id, qc, accountId, canWrite]);
  const failed = plugins.isError && !plugins.data;
  useEffect(() => {
    if (failed) onShown?.(true);
  }, [failed, onShown]);
  // The editor's schema needs the plugins' blocks: without them, it would only show placeholders for them.
  if (failed) return <p className="text-sm text-red-600">{t("editor.pluginsFailed")}</p>;
  // The text to come, under the line of people and of the connection's state.
  if (!collab || !plugins.data) return <WaitingLines since={opened} className="pt-9" />;
  return (
    <CollabEditor
      key={page.id}
      page={page}
      since={collab.since}
      canEdit={editing}
      onEmpty={onEmpty}
      comments={comments}
      settled={settled}
      onShown={onShown}
      doc={collab.doc}
      provider={collab.provider}
      local={local}
      connection={collab.connection}
      plugins={plugins.data}
    />
  );
}

function CollabEditor({
  page,
  since,
  canEdit,
  onEmpty,
  comments,
  settled,
  onShown,
  doc,
  provider,
  local,
  connection,
  plugins,
}: {
  page: PageDetail;
  since: number;
  canEdit: boolean;
  onEmpty?: (empty: boolean, blank: boolean) => void;
  comments?: EditorComments;
  settled: boolean;
  onShown?: (shown: boolean) => void;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  local: IndexeddbPersistence | null;
  connection: CollabWatch;
  plugins: ClientPluginInfo[];
}) {
  const { user } = useSession();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // Loaded ahead, for "@" mentions of people.
  useUserDirectory();
  useGroups(!!user && user.role !== "guest");
  const refreshPages = useRefreshPages();
  // The connection as it is now (collabStatus.ts); `synced`: the server's copy came in once (the page is loaded).
  const state = useSyncExternalStore(connection.subscribe, connection.get);
  const { connected, loaded: synced, live, denied } = state;
  const pluginCanWrite = useCallback(() => {
    const status = connection.get();
    return status.connected && status.live && status.loaded && !status.denied;
  }, [connection]);
  // "Saving…" only when it takes a while (a slow connection): a save is usually too quick to read. Each key typed is a
  // save, so only a slow one is a state: the menus around the text aren't drawn again as someone types.
  const [slowSave, setSlowSave] = useState(false);
  useEffect(() => watchSaves(page.id, user?.id, provider, doc, setSlowSave), [doc, provider, page.id, user?.id]);
  useEffect(() => (local ? keepUnsent(page.id, user?.id, provider, doc, local) : undefined), [doc, provider, page.id, user?.id, local]);
  // Whether this device already had the page: only then can it be edited before the server answers.
  const [hasLocal, setHasLocal] = useState<boolean | null>(null);
  useEffect(() => {
    void local?.whenSynced.then(() => setHasLocal(doc.getXmlFragment("default").length > 0));
  }, [local, doc]);
  const [peers, setPeers] = useState<Peer[]>([]);
  const touch = useIsTouch();
  const commentsRef = useRef(comments);
  commentsRef.current = comments;

  useEffect(() => {
    let shown = "";
    const onAwareness = ({ states }: { states: { clientId: number; user?: { name: string; color: string } }[] }) => {
      const others = states
        .filter((s) => s.clientId !== doc.clientID && s.user)
        .map((s) => ({ clientId: s.clientId, name: s.user!.name, color: s.user!.color }));
      // Each move of a cursor comes here, one's own too: only who is there shows.
      if (shown === (shown = JSON.stringify(others))) return;
      setPeers(others);
    };
    provider.on("awarenessChange", onAwareness);
    // Who came while this page was kept open (document-pool.ts).
    onAwareness({ states: Array.from(provider.awareness!.getStates(), ([clientId, state]) => ({ clientId, ...state })) });
    return () => {
      provider.off("awarenessChange", onAwareness);
    };
  }, [provider, doc]);

  const ctx: CommandContext = useMemo(
    () => ({
      pageId: page.id,
      workspaceId: page.workspaceId,
      plugins,
      pluginCanWrite,
      userId: user?.id ?? null,
      people: () => qc.getQueryData<UserDirectoryEntry[]>(keys.users) ?? [],
      groups: () => qc.getQueryData<GroupSummary[]>(keys.groups) ?? [],
      onPageCreated: () => void refreshPages(),
      linkablePages: () => {
        const seen = new Map<string, PageSummary>();
        for (const [, data] of qc.getQueriesData<PageSummary[]>({ queryKey: ["pages"] })) data?.forEach((p) => seen.set(p.id, p));
        qc.getQueryData<PageSummary[]>(["shared"])?.forEach((p) => seen.set(p.id, p));
        return [...seen.values()];
      },
    }),
    [page.id, page.workspaceId, qc, refreshPages, plugins, pluginCanWrite, user?.id],
  );

  const editorRef = useMemo(() => ({ current: null as Editor | null }), []);
  /** "Create item from this" on the selection; false where there is none to make it from. */
  const createItemRef = useRef<() => boolean>(() => false);
  const userId = user?.id;
  const userName = user?.name;
  // A new list of plugins alone doesn't make a new editor: useSharedEditor decides.
  const make = useCallback(
    (unknown: readonly UnknownBlock[], shared: AnyExtension[]) => [
      ...baseExtensions({
        collaborative: true,
        plugins,
        pageLink: { source: page.id, titleFor: (id) => cachedPageTitle(qc, id) },
        pageId: page.id,
        workspaceId: page.workspaceId,
        pluginCanWrite,
        unknown,
        navigate: (path) => navigateRef.current(path),
      }),
      ...shared,
      RemoteCursor,
      CollaborationCaret.configure({ provider, user: { name: userName ?? "?", color: colorFor(userId ?? "") } }),
      createSuggestionExtension("slashCommands", "/", slashItems(ctx), t("editor.noCommand"), undefined, subscribeToAppPlugins),
      createSuggestionExtension("pageMentions", "@", mentionItems(ctx), t("editor.noPage"), mentionRowItems(ctx)),
      KeyLinks.configure({
        pageId: page.id,
        awareness: provider.awareness,
        find: async (keys) => (await api<{ items: KeyedItem[] }>(`/items/by-keys?keys=${encodeURIComponent(keys.join())}`)).items,
        onFound: (items) => knowLinkedItems(qc, page.id, items),
      }),
      CommentHighlights.configure({ onOpen: (id) => commentsRef.current?.onOpen(id) }),
      SelectionPanels,
      ItemFromSelection.configure({ create: () => createItemRef.current() }),
      BlockShortcuts,
      BlockSelection,
      BlockSelectionKeys,
      SelectionSync,
      BlockFlash,
      EditTracking.configure({ user: userId ? { id: userId, name: userName! } : null }),
    ],
    [ctx, plugins, qc, page.id, page.workspaceId, pluginCanWrite, provider, userId, userName],
  );
  const lockedRef = useRef(false);
  lockedRef.current = page.locked && atLeast(page.role, "editor");
  const refuseLocked = (event: Event, data: DataTransfer | null) => {
    if (!lockedRef.current || !data?.files.length) return false;
    event.preventDefault();
    toast({ text: t("error.pageLocked"), tone: "error" });
    return true;
  };
  const { editor, stuck } = useSharedEditor({
    page: page.id,
    doc,
    plugins,
    make,
    current: editorRef,
    deps: [provider, page.workspaceId],
    options: {
      editable: canEdit,
      editorProps: {
        attributes: { class: "nibloft-content", "aria-label": t("editor.content") },
        // On a locked page, where nothing is handled: the browser would do nothing, or open the file in place of the app.
        handleDOMEvents: {
          dragover: (_view, event) => lockedRef.current && !!event.dataTransfer?.types.includes("Files") && (event.preventDefault(), true),
          drop: (_view, event) => refuseLocked(event, event.dataTransfer),
          paste: (_view, event) => refuseLocked(event, event.clipboardData),
        },
        handlePaste: (view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (!files.length || !view.editable) return false;
          void insertFiles(editorRef.current!, page.id, files);
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
          if (moved || !files.length || !view.editable) return false;
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void insertFiles(editorRef.current!, page.id, files, pos);
          return true;
        },
      },
    },
  });
  // Image blocks offer "Comment" and open their threads from their badge.
  if (editor?.storage.image) {
    editor.storage.image.onComment = comments?.canComment ? (pos) => commentsRef.current && commentBlock(editor, pos, commentsRef.current) : null;
    editor.storage.image.openThread = comments ? (id) => commentsRef.current?.onOpen(id) : null;
  }

  const online = useOnline();
  const { waiting, notice, writable } = editorShows(state, { online, reading: !!local && hasLocal === null, hasLocal: !!hasLocal, slow: slowSave });
  useEffect(() => onShown?.(!waiting && (!!editor || stuck)), [onShown, waiting, editor, stuck]);
  // Refused by the server, nothing typed would be saved; nor is a page to be typed in before its text is known.
  const editable = canEdit && writable;
  const uploads = useEditorUploads(editor, page.id, editable);
  const wasTyping = useRef(false);
  useEffect(() => {
    if (!editor) return;
    if (!editable) wasTyping.current ||= editor.isFocused;
    editor.setEditable(editable);
    if (!editable) return;
    // Back to where they were typing, unless they went somewhere else meanwhile.
    if (wasTyping.current && document.activeElement === document.body) editor.commands.focus(null, { scrollIntoView: false });
    wasTyping.current = false;
  }, [editor, editable]);
  // Known to the reader: a quote of a file goes where the cursor was in this page, when it is open beside the file.
  const pane = usePane();
  useEffect(() => (editor ? registerEditor(editor, page.id, pane, provider) : undefined), [editor, page.id, pane, provider]);
  const createItem = () =>
    !!editor && editable && itemFromSelection(editor, { pageId: page.id, workspaceId: page.workspaceId, pane, qc, awareness: provider.awareness });
  createItemRef.current = createItem;

  // Highlights follow the threads, and wait for the server's copy, where their passages are.
  const threads = comments?.threads;
  const active = comments?.active ?? null;
  useEffect(() => {
    if (editor && synced) setCommentHighlights(editor, { threads: threads ?? [], active });
  }, [editor, synced, threads, active]);
  // The open thread's passage is scrolled to (once the server's copy and the threads are in, for a link to a comment),
  // after opening the tab or the toggle it is in; again when the thread is picked again.
  const threadsLoaded = !!threads;
  const again = comments?.again ?? 0;
  useEffect(() => {
    if (!active || !editor || !synced || !settled) return;
    // In this editor: the same page may be open in both panes of the split view.
    const el = editor.view.dom.querySelector<HTMLElement>(`[data-comment-thread="${active}"]`);
    const thread = commentsRef.current?.threads.find((th) => th.id === active);
    let pos = thread ? threadPosition(editor, thread) : null;
    if (pos === null && el && editor.view.dom.contains(el)) pos = editor.view.posAtDOM(el, 0);
    if (pos !== null) revealPosition(editor.view, pos);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active, again, editor, synced, settled, threadsLoaded]);

  // A link to a block ("#block-…", or "#task-3" for the fourth to-do, from "Tasks"), or to words of the page ("#find=…",
  // from a search): the page scrolls to it once the server's copy is in, and shows it for a moment.
  const { hash } = useLocation();
  useEffect(() => {
    const id = /^#block-([\w-]+)$/.exec(hash)?.[1];
    const task = /^#task-(\d+)$/.exec(hash)?.[1];
    const words = /^#find=(.+)$/.exec(hash)?.[1];
    if (!editor || !synced || !settled || (!id && task === undefined && !words)) return;
    const pos = id
      ? findBlockById(editor.state.doc, id)
      : words
        ? findText(editor.state.doc, safeDecode(words))
        : findTaskByRank(editor.state.doc, Number(task));
    if (pos !== null) return flashBlock(editor, pos);
  }, [editor, synced, settled, hash]);

  useEffect(() => {
    if (!editor || !onEmpty) return;
    // Only once the server's copy is in: a page still loading looks empty.
    const report = () => onEmpty(synced && editor.isEmpty, synced && connected && !provider.hasUnsyncedChanges && blankDocument(editor.state.doc));
    report();
    editor.on("update", report);
    provider.on("unsyncedChanges", report);
    return () => {
      editor.off("update", report);
      provider.off("unsyncedChanges", report);
    };
  }, [editor, onEmpty, synced, connected, provider]);

  return (
    <div>
      <UploadRecoveryActions recovery={uploads} progress />
      <div data-print-hide className="mb-2 flex h-6 items-center justify-end gap-2 text-xs text-neutral-400">
        {peers.map((p) => (
          <span
            key={p.clientId}
            className="flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold text-white"
            style={{ background: p.color }}
            title={t("editor.presence", { name: p.name })}
          >
            {p.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
        {stuck ? (
          <span className="text-amber-600" role="status" data-editor-state="unknown">
            {t("editor.unknownContent")}
          </span>
        ) : notice === "denied" ? (
          <span className="text-red-600" role="status" data-editor-state="denied">
            {t("editor.notSaved")}
          </span>
        ) : notice === "offline" ? (
          <span className="text-amber-600" title={hasLocal || synced ? t("editor.offlineHelp") : undefined} data-editor-state="offline">
            {hasLocal || synced ? t("editor.offline") : t("editor.offlineNotSaved")}
          </span>
        ) : notice === "reconnecting" ? (
          <span className="text-amber-600" title={t("editor.offlineHelp")} data-editor-state="reconnecting">
            {t("editor.reconnecting")}
          </span>
        ) : notice === "saving" ? (
          // Typed just before the lock came: the server didn't have it yet.
          page.locked ? (
            <span className="text-amber-600">{t("surfaceSync.lockedPending")}</span>
          ) : (
            <span>{t("editor.saving")}</span>
          )
        ) : null}
      </div>
      {/* On touch screens, formatting is in the bar above the keyboard, away from the system's selection menu. */}
      {editor && canEdit && !touch && (
        <FormatMenu
          editor={editor}
          pageId={page.id}
          workspaceId={page.workspaceId}
          onComment={comments?.canComment ? () => startComment(editor, comments) : undefined}
          onItem={editable ? createItem : undefined}
        />
      )}
      {/* People who may only comment, and phones, get a menu with just "Comment"; who can write on a phone, "Create item" too. */}
      {editor && comments?.canComment && (touch || !canEdit) && (
        <CommentMenu editor={editor} onComment={() => startComment(editor, comments)} onItem={touch && editable ? createItem : undefined} />
      )}
      {editor && canEdit && touch && <MobileToolbar editor={editor} pageId={page.id} workspaceId={page.workspaceId} />}
      {/* Round buttons of plugins at the bottom right (the AI assistant's chat…). */}
      {editor && <PagePanels editor={editor} pageId={page.id} workspaceId={page.workspaceId} title={page.title} canEdit={canEdit} touch={touch} />}
      {editor && canEdit && <TableMenu editor={editor} />}
      {/* Links: their toolbar, the menu after pasting one, their dialog. */}
      {editor && editable && <LinkEditorHost editor={editor} pageId={page.id} />}
      {editor && editable && !touch && (
        <BlockHandle
          editor={editor}
          pageId={page.id}
          onComment={comments?.canComment ? () => startComment(editor, comments) : undefined}
          personName={(id) => qc.getQueryData<UserDirectoryEntry[]>(keys.users)?.find((u) => u.id === id)?.name}
        />
      )}
      {/* The lines, then the text in their place, once: it doesn't fade in. */}
      {waiting && <WaitingLines since={since} quiet={!!notice} className="pt-1" />}
      <EditorContent
        editor={editor}
        className={waiting ? "hidden" : undefined}
        data-inference-selection={online && connected && live && synced && !denied && !waiting && !page.locked ? "" : undefined}
      />
    </div>
  );
}

function startComment(editor: Editor, comments: EditorComments) {
  const draft = selectionAnchor(editor);
  if (draft) comments.onComment(draft);
}

/** A comment on a whole block without text (an image): the block is picked, and named in the comment. */
function commentBlock(editor: Editor, pos: number, comments: EditorComments) {
  editor.chain().setNodeSelection(pos).run();
  const draft = selectionAnchor(editor);
  if (!draft) return;
  const caption = String(editor.state.doc.nodeAt(pos)?.attrs.caption ?? "").trim();
  comments.onComment({ ...draft, quote: caption ? `${t("image.quote")} · ${caption}` : t("image.quote") });
}

const bubbleShown = ({ editor: e, from, to }: { editor: Editor; from: number; to: number }) =>
  from !== to &&
  !(e.state.selection instanceof NodeSelection) &&
  !blockRange(e.state.selection) &&
  !e.isActive("image") &&
  !e.isActive("fileAttachment") &&
  !e.isActive("fileQuote") &&
  !e.isActive("pageLink");

/** The button of the selection's menus that makes an item of the selected text. */
function ItemButton({ onClick, children, className }: { onClick: () => void; children?: React.ReactNode; className: string }) {
  const label = t("newItem.fromThis");
  return (
    <button
      type="button"
      className={`flex items-center gap-1.5 rounded text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 ${className}`}
      onClick={onClick}
      title={`${label} (${newItemShortcutLabel()})`}
      aria-label={label}
      data-item-from-selection
    >
      <SquarePlus size={15} /> {children}
    </button>
  );
}

function CommentMenu({ editor, onComment, onItem }: { editor: Editor; onComment: () => void; onItem?: () => void }) {
  return (
    <BubbleMenu
      editor={editor}
      shouldShow={bubbleShown}
      className="nt-pop-up flex items-center rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <button
        className="flex items-center gap-1.5 rounded px-2 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
        onClick={onComment}
        data-comment-button
      >
        <MessageSquarePlus size={15} /> {t("comments.comment")}
      </button>
      {onItem && (
        <ItemButton className="px-2 py-1" onClick={onItem}>
          {t("newItem.fromThis")}
        </ItemButton>
      )}
    </BubbleMenu>
  );
}

function FormatMenu({
  editor,
  pageId,
  workspaceId,
  onComment,
  onItem,
}: {
  editor: Editor;
  pageId: string;
  workspaceId: string;
  onComment?: () => void;
  onItem?: () => void;
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      link: e.isActive("link"),
      bulletList: e.isActive("bulletList"),
      orderedList: e.isActive("orderedList"),
      canBulletList: e.can().toggleBulletList(),
      canOrderedList: e.can().toggleOrderedList(),
      canAlign: e.can().setTextAlign("left"),
    }),
  });
  const btn = (active: boolean) => `rounded p-1.5 ${active ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`;
  return (
    <BubbleMenu
      editor={editor}
      shouldShow={bubbleShown}
      // Wraps where the window is narrower than the row of buttons, so that none of them is out of reach.
      className="nt-pop-up flex w-max max-w-[calc(100vw-1rem)] flex-wrap items-center gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <TextKindButton editor={editor} />
      <button className={btn(state.bold)} onClick={() => editor.chain().focus().toggleBold().run()} title={t("editor.bold")}>
        <Bold size={15} />
      </button>
      <button className={btn(state.italic)} onClick={() => editor.chain().focus().toggleItalic().run()} title={t("editor.italic")}>
        <Italic size={15} />
      </button>
      <button className={btn(state.underline)} onClick={() => editor.chain().focus().toggleUnderline().run()} title={t("editor.underline")}>
        <Underline size={15} />
      </button>
      <button className={btn(state.strike)} onClick={() => editor.chain().focus().toggleStrike().run()} title={t("editor.strike")}>
        <Strikethrough size={15} />
      </button>
      <button className={btn(state.code)} onClick={() => editor.chain().focus().toggleCode().run()} title={t("editor.code")}>
        <Code size={15} />
      </button>
      <TextColorButton editor={editor} />
      <button className={btn(state.link)} title={t("editor.link")} onClick={() => openLinkEditor(editor)}>
        <LinkIcon size={15} />
      </button>
      {(state.canBulletList || state.canOrderedList || state.canAlign) && <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />}
      {state.canBulletList && (
        <button
          className={btn(state.bulletList)}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
          title={t("format.bulletList")}
          data-testid="bullet-list-button"
        >
          <List size={15} />
        </button>
      )}
      {state.canOrderedList && (
        <button
          className={btn(state.orderedList)}
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
          title={t("format.orderedList")}
          data-testid="ordered-list-button"
        >
          <ListOrdered size={15} />
        </button>
      )}
      <AlignButton editor={editor} />
      {onComment && (
        <>
          <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />
          <button
            className="flex items-center gap-1 rounded px-1.5 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
            onClick={onComment}
            title={t("comments.comment")}
            data-comment-button
          >
            <MessageSquarePlus size={15} />
          </button>
        </>
      )}
      {onItem && <ItemButton className="px-1.5 py-1.5" onClick={onItem} />}
      {/* Entries that plugins add (the AI assistant…). */}
      <PluginSelectionButtons editor={editor} pageId={pageId} workspaceId={workspaceId} />
    </BubbleMenu>
  );
}
