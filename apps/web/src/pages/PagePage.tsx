import { documentPalette } from "@nibloft/shared";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { headerOf } from "@nibloft/shared/page-arrangement";
import {
  Columns2,
  Copy,
  CornerUpRight,
  Download,
  FilePlus,
  GitBranch,
  History,
  LayoutTemplate,
  Link2,
  Lock,
  LockOpen,
  MessageSquare,
  MoreHorizontal,
  MoveHorizontal,
  Printer,
  Repeat,
  Share2,
  Star,
  Trash2,
} from "lucide-react";
import {
  atLeast,
  canEditPageTitle,
  hasDocumentBody,
  PROPERTIES_VIEWS,
  t,
  type CoverCredit,
  type PageDetail,
  type PageSummary,
  type PropertiesView,
} from "@nibloft/shared";
import { api, ApiError, isOfflineError } from "../lib/api";
import { surfaceStreamConnected } from "../lib/live";
import { useVisit } from "../lib/visit";
import { subscribeAuthorizationFence } from "../lib/offline-authorization";
import { OpenPageContext, useOpenResource } from "../lib/open-resource";
import { offlineAccessMessage } from "../lib/offline-access-message";
import { blockContentAction, captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { useWorkspacePolicy } from "../lib/client-policy";
import { usePrintKey } from "../lib/print";
import { useOpensSharing } from "../lib/openSharing";
import { usePageGallery } from "../lib/gallery";
import { canUseOfflineOwner, keepPageEdit, parkPageEdit, sendOrQueue } from "../lib/offline";
import { sessionStamp } from "../lib/session-change";
import { backlinksQuery, keys, knownPage, PAGE_VIEW, showSavedPage, usePage, useRefreshPages, useWorkspacePages } from "../lib/queries";
import { useRegisterActions } from "../lib/actions";
import { usePageActions } from "../lib/pageActions";
import { MoveDialog, PageMenuItem } from "../components/PageMenu";
import { pageRoleLabel } from "../lib/labels";
import { pageTitle } from "../lib/tree";
import { FavoriteButton } from "../components/FavoriteButton";
import { WatchButton } from "../notices/WatchButton";
import { TypedPage } from "../page-types/TypedPage";
import { preloadSurface } from "../page-types/registry";
import { hasTypedBody } from "../page-types/type";
import { Button } from "../components/ui";
import { EditedAt } from "../components/EditedAt";
import { HistoryDialog, PrintDialog, ShareDialog, TemplateGallery } from "../components/LateDialogs";
import { Activity } from "../components/Activity";
import { Backlinks } from "../components/Backlinks";
import { Files, usePageUploads } from "../components/Files";
import { IconPicker } from "../components/IconPicker";
import { documentLayout, hasSideColumn, LayoutSlots, type LayoutPart } from "../components/LayoutSlots";
import { PageTabBar, usePageTabs, usePanelId } from "../components/PageTabs";
import { AddCoverButton, PageCover } from "../components/PageCover";
import { PageEditor } from "../editor/PageEditor";
import { closeSuggestions } from "../editor/suggestion";
import { DatabaseTable } from "../database/DatabaseTable";
import { PinnedProperties } from "../database/PinnedProperties";
import { useRowPage } from "../database/rowPage";
import { copyBranchName } from "../trackers/branchName";
import { SpaceParts } from "../components/FeatureParts";
import { featureWidgets } from "../lib/screens";
import { PluginSections } from "../components/PluginSections";
import { ViewSections } from "../database/ViewSlot";
import { RowPropertyList, useRowContents } from "../database/RowProperties";
import { dbKey } from "../database/hooks";
import { Popover } from "../database/Popover";
import { pageBarClass, pageColumnClass, pageTitleClass, PageTrail } from "../components/PageFrame";
import { isMac } from "../components/QuickCapture";
import { SyncStatus } from "../components/SyncStatus";
import { useSession } from "../lib/session";
import { CommentDraftsContext, CommentsPanel, type CommentDrafts, type DraftAnchor } from "../comments/CommentsPanel";
import { useComments } from "../comments/queries";
import { nextRunText, recurrenceText, RecurrenceDialog, useRecurrence } from "../components/RecurrenceDialog";
import { useTypedCreation } from "../components/TypedCreation";
import { PageTypeIcon } from "../page-types/PageTypeIcon";
import { pageIcon } from "../lib/icons";
import { DatabaseIntro } from "../components/DatabaseIntro";
import { PageSkeleton } from "../components/Skeleton";
import { PageNotFound, PageOffline } from "../components/PageNotFound";
import { waitOf } from "../components/WaitingLines";
import { hasSplitRoom, openInSidePane, usePane, usePaneNarrow } from "../lib/panes";
import { saveSoon, useEditedText } from "../lib/editedText";
import { readMark } from "../lib/reads";
import { usePageInference } from "../text-inference/usePageInference";
import { useAddLinks } from "../database/AddLinks";
import { PageSectionLinks } from "../database/PageSectionLinks";
import { useArrangePage } from "../database/ArrangeItem";

/** A page, by the id in the address (or the one given, for the home page). */
export function PagePage({ id: given }: { id?: string }) {
  const { id: param = "" } = useParams();
  const id = given ?? param;
  const qc = useQueryClient();
  const page = usePage(id, true, PAGE_VIEW);
  // The code of a drawing or a PDF comes along with the page, not after it.
  useEffect(() => void preloadSurface(knownPage(qc, id)?.pageType), [qc, id]);
  useOpenResource(
    id,
    page.data?.breadcrumb?.map((above) => above.id),
  );
  const unavailable = page.isError && page.error instanceof ApiError && [401, 403, 404].includes(page.error.status);
  useWorkspacePolicy(unavailable ? undefined : page.data?.workspaceId);
  useVisit(page.data && !unavailable && !page.data.home && page.data.kind !== "block" ? page.data.id : undefined);
  // When this page was asked for.
  const [last, setLast] = useState<ReturnType<typeof waitOf>>();
  const wait = waitOf(last, id, page.isLoading ? "loading" : page.data && !unavailable ? "shown" : "none");
  if (wait !== last) setLast(wait);
  if (page.isLoading) return <PageSkeleton page={knownPage(qc, id)} />;
  if (page.error instanceof ApiError && page.error.code === "offline_access_locked") {
    return (
      <p className="p-6 text-sm text-neutral-500" role="status">
        {offlineAccessMessage()}
      </p>
    );
  }
  // An open page put in the trash or no longer shared stops loading, and shows as one that can't be opened. One already
  // shown stays when only a refetch failed (the network).
  if (!page.data && isOfflineError(page.error)) return <PageOffline onRetry={() => void page.refetch()} />;
  if (!page.data || unavailable) return <PageNotFound />;
  // The content of a synced block (a link to it, a reminder in it): shown in the page where it lives.
  if (page.data.kind === "block" && page.data.parentId) return <Navigate to={`/page/${page.data.parentId}`} replace />;
  return (
    <OpenPageContext.Provider value={page.data.id}>
      {hasTypedBody(page.data) ? <TypedPage key={page.data.id} page={page.data} /> : <PageView key={page.data.id} page={page.data} opened={wait.at} />}
    </OpenPageContext.Provider>
  );
}

/** "Good morning" to "Good evening", by the time of day. */
function greeting(name: string) {
  const hour = new Date().getHours();
  return t(hour >= 5 && hour < 12 ? "home.morning" : hour >= 12 && hour < 18 ? "home.afternoon" : "home.evening", { name });
}

function PageView({ page, opened }: { page: PageDetail; opened: number }) {
  const { user } = useSession();
  const canReleaseContent = captureContentAccess(page.id, page.workspaceId);
  const guard = (event: React.SyntheticEvent) => blockContentAction(canReleaseContent, event);
  const openShare = () => {
    if (canReleaseContent()) setSharing(true);
  };
  const openPrint = () => {
    if (canReleaseContent()) setPrinting(true);
  };
  // Who can edit may lock the page; while it is locked, nobody changes its content, title, icon or cover.
  const canWrite = atLeast(page.role, "editor");
  const canEdit = canEditPageTitle(page);
  const canManage = page.role === "full";
  // Follows the stored title (changed by someone else, a template applied), except over what is being typed.
  const { value: title, edit: editTitle, settled: titleSettled } = useEditedText(page.title);
  const [sharing, setSharing] = useState(false);
  useOpensSharing(page.id, canManage, openShare);
  const [history, setHistory] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [moving, setMoving] = useState(false);
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  const navigate = useNavigate();
  const cancelTitleSave = useRef(() => {});
  const pendingTitle = useRef<string | undefined>(undefined);
  useEffect(
    () =>
      subscribeAuthorizationFence(() => {
        cancelTitleSave.current();
        const title = pendingTitle.current;
        pendingTitle.current = undefined;
        if (title === undefined) return;
        if (user) parkPageEdit(user.id, `/pages/${page.id}`, { title });
        // Kept for the unlock: the field, still open on a locked page, follows the stored title again.
        titleSettled(title, false);
      }, page.id),
    [page.id, titleSettled, user],
  );
  const titleRef = useRef<HTMLTextAreaElement>(null);
  /** The database of a row. */
  const databaseId = page.kind === "row" ? page.parentId : null;
  const root = useRef<HTMLDivElement>(null);
  const inference = usePageInference(page, menu, () => setMenu(null));
  const arrange = useArrangePage(page, () => setMenu(null));
  const addLinks = useAddLinks(page, menu, () => setMenu(null));
  const [empty, setEmpty] = useState(false);
  const [blank, setBlank] = useState(false);
  const reportEmpty = useCallback((empty: boolean, blank: boolean) => {
    setEmpty(empty);
    setBlank(blank);
  }, []);
  const [galleryAccount, setGalleryAccount] = useState<string>();
  // In a narrow pane of the split view, the margins of a phone; "Open to the side" from the main pane.
  const narrow = usePaneNarrow();
  const pane = usePane();
  // Comments: the panel, the open thread, and the passage picked for a new one. "?comment=<thread>" opens a thread.
  const documentBody = hasDocumentBody(page);
  /** The text is on the page, not the lines that stand for it. */
  const [textShown, setTextShown] = useState(false);
  const hasComments = page.kind !== "database";
  const canComment = atLeast(page.role, "commenter");
  const [search, setSearch] = useSearchParams();
  const [commentsOpen, setCommentsOpen] = useState(() => !!search.get("comment"));
  // The panel's own close, with its animation.
  const closeComments = useRef<(() => void) | null>(null);
  const [activeThread, setActiveThread] = useState<string | null>(() => search.get("comment"));
  // How many times the open thread was picked again in the panel: each time, the page shows its passage again.
  const [threadAgain, setThreadAgain] = useState(0);
  const pickThread = (id: string | null) => {
    if (id && id === activeThread) setThreadAgain((n) => n + 1);
    setActiveThread(id);
  };
  const [draft, setDraft] = useState<DraftAnchor | null>(null);
  const threads = useComments(page.id, hasComments);
  const openThreads = (threads.data ?? []).filter((th) => !th.resolvedAt).length;
  useEffect(() => {
    const wanted = search.get("comment");
    if (!wanted) return;
    setCommentsOpen(true);
    setActiveThread(wanted);
    search.delete("comment");
    // The page opened the tab with the text for it, which is no longer the one asked for here.
    search.delete("tab");
    setSearch(search, { replace: true });
  }, [search, setSearch]);
  // An empty page can start from a template.
  const offerTemplates = documentBody && canEdit && page.kind === "page" && !page.template && !page.home;

  useEffect(() => {
    if (canEdit && !page.title) titleRef.current?.focus();
  }, [canEdit, page.title]);

  // How wide the title is: a side column and an icon beside it change that, with the layout of the page.
  const [titleWidth, setTitleWidth] = useState(0);
  useEffect(() => {
    const el = titleRef.current;
    if (!el || !databaseId) return;
    const observer = new ResizeObserver(() => setTitleWidth(el.offsetWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [databaseId]);
  async function save(patch: {
    title?: string;
    icon?: string | null;
    description?: string;
    fullWidth?: boolean;
    propertiesView?: PropertiesView;
    cover?: string | null;
    coverPosition?: number;
    coverCredit?: CoverCredit | null;
    template?: boolean;
    locked?: boolean;
  }) {
    const since = readMark();
    // Kept for later when the server can't be reached.
    const saved = await sendOrQueue(`/pages/${page.id}`, patch);
    // On the page as it is now (it may have been refetched since this save started), and not undone by a stale reload.
    if (saved) await showSavedPage(qc, page.id, patch, since);
    // The lists already have the new title or icon, and the server's event reloads them. Without the event stream they
    // are asked for here.
    const inLists = patch.title !== undefined || patch.icon !== undefined;
    if (saved && inLists && !surfaceStreamConnected()) {
      await Promise.all([qc.invalidateQueries({ queryKey: keys.pages(page.workspaceId) }), qc.invalidateQueries({ queryKey: keys.shared })]);
    }
    if (page.kind === "database") await qc.invalidateQueries({ queryKey: dbKey(page.id) });
    if (page.kind === "row" && page.parentId) await qc.invalidateQueries({ queryKey: dbKey(page.parentId) });
  }

  function onTitleChange(value: string) {
    editTitle(value);
    if (!user) return;
    const owner = user.id;
    const stamp = sessionStamp();
    pendingTitle.current = value;
    cancelTitleSave.current();
    cancelTitleSave.current = saveSoon(400, (leaving) => {
      pendingTitle.current = undefined;
      if (stamp !== sessionStamp() || !canUseOfflineOwner(owner)) {
        parkPageEdit(owner, `/pages/${page.id}`, { title: value });
        return;
      }
      // A request would be dropped with the page.
      if (leaving) {
        keepPageEdit(owner, `/pages/${page.id}`, { title: value });
        titleSettled(value, true);
        return;
      }
      void save({ title: value }).then(
        () => titleSettled(value, true),
        (err: unknown) => {
          titleSettled(value, false);
          throw err;
        },
      );
    });
  }

  // Whoever may edit an item of theirs may also move it to the trash, from where only somebody with full access brings it back.
  const canTrash = page.mayTrash ?? canManage;
  async function trash() {
    if (!canManage && !confirm(t("table.confirmTrashForGood", { count: 1 }))) return;
    await api(`/pages/${page.id}`, { method: "DELETE" });
    await refresh();
    navigate("/");
  }

  const toggleLock = () => save({ locked: !page.locked });
  // How the database arranges the pages of its rows. For other pages, and where that can't be known, as the standard page.
  const row = useRowPage(databaseId, page.id, { locked: page.locked, view: page.propertiesView, template: page.template });
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
    // Again when its font size changes with the pane's width, and before the page is shown that waited for its layout.
  }, [title, narrow, titleWidth, row.waits]);
  const copyBranch = row.data && !page.template ? copyBranchName(page.workspaceId, row.data.properties, { ...row.data.row, title: page.title }, canReleaseContent) : null;
  const header = headerOf(row.layout);
  const layout = useMemo(() => documentLayout(row.layout, row.absent.split("\n")), [row.layout, row.absent]);
  const contents = useRowContents(row, layout, page.locked);
  const uploads = usePageUploads(page.id, canEdit);
  const tabs = usePageTabs({
    layout,
    shows: contents.shows,
    ready: !databaseId || (row.known && !row.waits),
    databaseId,
    page: root,
  });
  const panel = usePanelId();
  usePrintKey(canReleaseContent);
  // What the sheets have of the other tabs, before they are made.
  const allTabs = printing && !tabs.single;
  useEffect(() => {
    if (allTabs) void qc.prefetchQuery(backlinksQuery(page.id));
  }, [allTabs, qc, page.id]);
  const drafts = useRef<CommentDrafts>(null);
  drafts.current ??= new Map();
  // The comments stand in the page too: what is picked there shows in the text beside them.
  const inPage = [...tabs.tab.main, ...tabs.tab.side].some(({ kind }) => kind === "comments");
  const showsThreads = commentsOpen || inPage;
  const showPassage = (id: string) => {
    if (tabs.tab !== tabs.home) setCommentsOpen(true);
    tabs.openText();
    pickThread(id);
  };
  const creationDialog = usePalette(page, {
    lock: toggleLock,
    share: openShare,
    history: () => setHistory(true),
    comments: () => setCommentsOpen(true),
    fullWidth: (on) => save({ fullWidth: on }),
    move: () => setMoving(true),
    print: openPrint,
    tab: tabs.single ? undefined : tabs.tab.id,
  });

  const cover = header.cover && row.waits !== "page" ? page.cover : null;
  const iconBeside = header.icon === "beside" && !!page.icon;
  const properties: LayoutPart | undefined = databaseId
    ? (sections) => <RowPropertyList row={row} contents={contents} layout={layout} sections={sections} locked={page.locked} template={page.template} />
    : undefined;

  return (
    <div ref={root} onCopyCapture={guard} onCutCapture={guard} onDragStartCapture={guard} onContextMenuCapture={guard}>
      {creationDialog}
      <header className={pageBarClass}>
        <PageTrail page={page} title={title} />
        <div className="flex shrink-0 items-center gap-1">
          <SyncStatus />
          {!narrow && <EditedAt pageId={page.id} updatedAt={page.updatedAt} />}
          {hasComments && (
            <Button
              variant="ghost"
              onClick={() => (commentsOpen ? (closeComments.current ?? (() => setCommentsOpen(false)))() : setCommentsOpen(true))}
              title={t("comments.title")}
              aria-label={t("comments.title")}
              aria-pressed={commentsOpen}
              data-comments-toggle
            >
              <MessageSquare size={16} />
              {openThreads > 0 && <span className="text-xs tabular-nums text-neutral-500">{openThreads}</span>}
            </Button>
          )}
          {documentBody && (
            // On phones it is in the menu: the title needs the room.
            <Button
              variant="ghost"
              className={narrow ? "hidden" : "max-sm:hidden"}
              onClick={() => setHistory(true)}
              title={t("history.title")}
              aria-label={t("history.title")}
            >
              <History size={16} />
            </Button>
          )}
          <WatchButton page={page} />
          {!page.home && <FavoriteButton page={page} />}
          <Button
            variant="ghost"
            onPointerDown={() => inference.rememberSelection(root.current)}
            onClick={(e) => {
              if (e.detail === 0) inference.rememberSelection(root.current);
              setMenu(e.currentTarget);
            }}
            title={t("page.options")}
            aria-label={t("page.options")}
          >
            <MoreHorizontal size={16} />
          </Button>
          {page.locked && (
            <button
              type="button"
              disabled={!canWrite}
              onClick={toggleLock}
              title={canWrite ? t("lock.unlockHint") : t(page.kind === "database" ? "lock.databaseHint" : "lock.pageHint")}
              aria-label={canWrite ? t(page.kind === "database" ? "lock.unlockDatabase" : "lock.unlockPage") : t("lock.badge")}
              data-page-locked
              className="flex items-center gap-1 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800 enabled:hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-300 dark:enabled:hover:bg-amber-900/60"
            >
              <Lock size={12} /> <span className="hidden sm:inline">{t("lock.badge")}</span>
            </button>
          )}
          {!canManage && (
            <span
              title={pageRoleLabel(page.role)}
              className="flex items-center gap-1 rounded bg-neutral-100 px-2 py-1 text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
            >
              <Lock size={12} /> <span className="hidden sm:inline">{pageRoleLabel(page.role)}</span>
            </span>
          )}
          {canManage && !page.home && (
            <Button variant="ghost" onClick={openShare} aria-label={t("share.button")}>
              <Share2 size={16} /> <span className={narrow ? "hidden" : "hidden sm:inline"}>{t("share.button")}</span>
            </Button>
          )}
          {canTrash && !page.home && (
            <Button variant="ghost" onClick={trash} title={t("page.trash")}>
              <Trash2 size={16} />
            </Button>
          )}
        </div>
      </header>

      {cover && <PageCover pageId={page.id} cover={cover} position={page.coverPosition} credit={page.coverCredit} editable={canEdit} onChange={save} />}
      {/* As wide as it will be with a side column (index.css), which moves the title. */}
      <div className={`${pageColumnClass({ ...page, cover, side: hasSideColumn(layout) })}${row.waits === "page" ? " nt-waits" : ""}`}>
        <div className="flex flex-wrap items-end gap-1">
          {!page.home && header.icon !== "none" && !iconBeside && <IconPicker icon={page.icon} editable={canEdit} onChange={(icon) => save({ icon })} />}
          {canEdit && !page.cover && header.cover && <AddCoverButton pageId={page.id} onChange={save} />}
        </div>
        {page.home ? (
          <>
            <h1 className="text-3xl font-bold sm:text-4xl">{greeting(user?.name ?? "")}</h1>
            <p className="mt-2 text-sm text-neutral-500">{t("home.hint")}</p>
            <SpaceParts parts={featureWidgets} className="mt-4 print:hidden" />
          </>
        ) : (
          // The title is always the second here: an arrangement that comes while somebody types leaves it alone.
          <div className={iconBeside ? `flex items-start gap-3 ${pageTitleClass(narrow)}` : undefined}>
            {iconBeside && <IconPicker beside icon={page.icon} editable={canEdit} onChange={(icon) => save({ icon })} />}
            <textarea
              ref={titleRef}
              rows={1}
              value={title}
              readOnly={!canEdit}
              onChange={(e) => onTitleChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  // On this page's tab with the text. A database has none: Enter goes to its description.
                  flushSync(() => tabs.openText());
                  root.current?.querySelector<HTMLElement>(page.kind === "database" ? "[data-database-description]" : ".nibloft-content")?.focus();
                }
              }}
              placeholder={page.template ? t("template.untitled") : t("common.untitled")}
              aria-label={t("page.titleLabel")}
              className={`w-full resize-none overflow-hidden bg-transparent outline-none print:hidden ${pageTitleClass(narrow)} placeholder:text-neutral-300 dark:placeholder:text-neutral-600`}
            />
            {/* The field is as high as the title needs on the screen, where its lines are longer. */}
            <h1 className={`hidden min-w-0 whitespace-pre-wrap wrap-anywhere print:block ${pageTitleClass(narrow)}`}>{pageTitle(title)}</h1>
          </div>
        )}
        {page.kind === "database" && <DatabaseIntro page={page} canEdit={canEdit} onSave={(description) => save({ description })} />}
        {databaseId && <PinnedProperties row={row} />}
        {page.template && !row.waits && <TemplateBanner page={page} canEdit={canEdit} />}
        <PageTabBar tabs={tabs} panel={panel} className={`mt-4 ${row.waits ? "nt-waits" : ""}`} />
        <LayoutSlots
          layout={layout}
          tab={tabs.tab.id}
          tabs={tabs.tabs}
          panel={panel}
          keepSide={!tabs.single && (row.waits ? hasSideColumn(layout) : tabs.tabs.some(({ side }) => side.some(contents.shows)))}
          onLeaveText={closeSuggestions}
          prints={(section) => (section.kind === "comments" ? openThreads > 0 : contents.prints(section))}
          className={row.waits ? "nt-waits" : undefined}
          parts={{
            properties,
            // Of Home and of a database there is none.
            links: properties ?? (page.kind === "page" && !page.home ? () => <PageSectionLinks page={page} /> : undefined),
            backlinks: page.home
              ? undefined
              : (_, { column, text }) => {
                  const own = column === "side" || !text;
                  return <Backlinks pageId={page.id} compact={own} empty={own} />;
                },
            files: (_, { column, text }) => (
              <Files
                pageId={page.id}
                canEdit={canEdit}
                uploads={uploads}
                whole={column === "side" || !text}
                alone={!text}
                waits={text && documentBody && !textShown}
              />
            ),
            // Of a template there is none.
            activity:
              databaseId && !page.template
                ? (_, { column, text }) => (
                    <Activity pageId={page.id} databaseId={databaseId} whole={column === "side" || !text} waits={text && documentBody && !textShown} />
                  )
                : undefined,
            view: (sections) => <ViewSections sections={sections} row={row} />,
            // Of a template there is none: it isn't an item.
            plugin: page.template
              ? undefined
              : (sections) => <PluginSections sections={sections} row={row} workspaceId={page.workspaceId} canEdit={canEdit} />,
            comments: () => (
              <CommentDraftsContext.Provider value={drafts.current}>
                {/* The page isn't rearranged while somebody writes here. */}
                <div {...row.watch("comments", false)}>
                  <CommentsPanel
                    inline
                    pageId={page.id}
                    canComment={canComment}
                    canDeleteAll={page.role === "full"}
                    active={activeThread}
                    onActive={pickThread}
                    onPassage={showPassage}
                    draft={null}
                    onDraftDone={() => {}}
                  />
                </div>
              </CommentDraftsContext.Provider>
            ),
          }}
          text={
            <>
              {((offerTemplates && (empty || blank)) || galleryAccount) && (
                <TemplatePicker
                  page={page}
                  showChips={offerTemplates && empty}
                  blank={offerTemplates && blank}
                  galleryAccount={galleryAccount}
                  setGalleryAccount={setGalleryAccount}
                />
              )}
              <div className="mt-4">
                {page.kind === "database" ? (
                  <DatabaseTable id={page.id} />
                ) : documentBody ? (
                  <PageEditor
                    page={page}
                    opened={opened}
                    canEdit={canEdit}
                    settled={row.settled}
                    onShown={setTextShown}
                    onEmpty={offerTemplates || galleryAccount ? reportEmpty : undefined}
                    comments={{
                      // The passage of a comment being written shows as the open one.
                      threads:
                        draft && commentsOpen
                          ? [
                              ...(threads.data ?? []),
                              { id: "draft", pageId: page.id, anchor: draft.anchor, quote: draft.quote, resolvedAt: null, resolvedByName: null, comments: [] },
                            ]
                          : (threads.data ?? []),
                      active: draft && commentsOpen ? "draft" : showsThreads && threads.data ? activeThread : null,
                      again: threadAgain,
                      canComment,
                      onOpen: (id) => {
                        setCommentsOpen(true);
                        setActiveThread(id);
                      },
                      onComment: (d) => {
                        setDraft(d);
                        setActiveThread(null);
                        setCommentsOpen(true);
                      },
                    }}
                  />
                ) : (
                  <p className="text-sm text-neutral-500">{t("page.typeUnavailable")}</p>
                )}
              </div>
            </>
          }
        />
      </div>

      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={290}>
          {inference.item}
          {canWrite && !page.home && (
            <label
              className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              title={t(page.kind === "database" ? "lock.databaseHint" : "lock.pageHint")}
              data-lock-toggle
            >
              <span className="flex items-center gap-2">
                <Lock size={15} className="text-neutral-500" /> {t(page.kind === "database" ? "lock.lockDatabase" : "lock.lockPage")}
              </span>
              <input type="checkbox" role="switch" className="h-4 w-4 accent-blue-600" checked={page.locked} onChange={toggleLock} />
            </label>
          )}
          {canWrite && (
            <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              {t("page.fullWidth")}
              <input
                type="checkbox"
                role="switch"
                className="h-4 w-4 accent-blue-600"
                checked={page.fullWidth}
                onChange={(e) => save({ fullWidth: e.target.checked })}
              />
            </label>
          )}
          {canWrite && page.kind === "row" && (
            <div className="px-2 py-1.5" data-properties-view>
              <div className="mb-1 text-neutral-700 dark:text-neutral-300">{t("page.propertiesView")}</div>
              <div className="flex rounded-md border border-neutral-200 p-0.5 dark:border-neutral-700" role="radiogroup" aria-label={t("page.propertiesView")}>
                {PROPERTIES_VIEWS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={page.propertiesView === v}
                    onClick={() => save({ propertiesView: v })}
                    className={`flex-1 rounded px-2 py-1 text-xs ${
                      page.propertiesView === v
                        ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-700 dark:text-neutral-100"
                        : "text-neutral-500 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {t(v === "all" ? "page.propertiesAll" : v === "filled" ? "page.propertiesFilled" : "page.propertiesHidden")}
                  </button>
                ))}
              </div>
            </div>
          )}
          {copyBranch && (
            <PageMenuItem
              icon={<GitBranch size={15} />}
              onClick={() => {
                setMenu(null);
                void copyBranch();
              }}
            >
              {t("github.branch.copy")}
            </PageMenuItem>
          )}
          {addLinks.item}
          {arrange.item}
          {documentBody && canWrite && page.kind === "page" && !page.home && (
            <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              {t("template.pageToggle")}
              <input
                type="checkbox"
                role="switch"
                className="h-4 w-4 accent-blue-600"
                checked={page.template}
                onChange={async (e) => {
                  await save({ template: e.target.checked });
                  await qc.invalidateQueries({ queryKey: ["page-templates"] });
                }}
              />
            </label>
          )}
          {documentBody && (
            <button
              type="button"
              onClick={() => {
                setMenu(null);
                setHistory(true);
              }}
              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800 ${narrow ? "" : "sm:hidden"}`}
              data-history-item
            >
              <History size={15} className="text-neutral-500" /> {t("history.title")}
            </button>
          )}
          {pane === "main" && hasSplitRoom() && (
            <button
              type="button"
              onClick={() => {
                setMenu(null);
                openInSidePane(`/page/${page.id}`);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
              data-open-side
            >
              <Columns2 size={15} className="text-neutral-500" /> {t("split.openToSide")}
            </button>
          )}
          <a
            href={`/api/pages/${page.id}/export`}
            download
            {...contentLinkEvents(canReleaseContent, () => setMenu(null))}
            className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {t("page.exportMarkdown")}
          </a>
          <button
            type="button"
            onClick={() => {
              setMenu(null);
              openPrint();
            }}
            className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
            data-print-page
          >
            <span className="flex items-center gap-2">
              <Printer size={15} className="text-neutral-500" /> {t("page.print")}
            </span>
            <kbd className="text-xs text-neutral-400">{isMac() ? "⌘P" : "Ctrl+P"}</kbd>
          </button>
        </Popover>
      )}
      {hasComments && commentsOpen && (
        <CommentsPanel
          closeRef={closeComments}
          pageId={page.id}
          canComment={canComment}
          canDeleteAll={page.role === "full"}
          active={activeThread}
          onActive={(id) => {
            // A passage is in the text. A comment on the whole page has none.
            if (id && threads.data?.some((th) => th.id === id && th.anchor)) tabs.openText();
            pickThread(id);
          }}
          draft={draft}
          onDraftDone={() => setDraft(null)}
          onClose={() => {
            setCommentsOpen(false);
            setDraft(null);
          }}
        />
      )}
      {sharing && canManage && <ShareDialog page={page} onClose={() => setSharing(false)} />}
      {documentBody && history && <HistoryDialog page={page} onClose={() => setHistory(false)} />}
      {moving && <PageMove page={page} onClose={() => setMoving(false)} />}
      {printing && <PrintDialog allowed={canReleaseContent} onClose={() => setPrinting(false)} />}
      {inference.dialog}
      {arrange.dialog}
      {addLinks.dialog(contents.placesLinks)}
    </div>
  );
}

/** "Move to…" from the palette: chooses among the pages of the page's space, as from the sidebar. */
function PageMove({ page, onClose }: { page: PageDetail; onClose: () => void }) {
  const all = useWorkspacePages(page.workspaceId).data;
  return all ? <MoveDialog page={page} all={all} onClose={onClose} /> : null;
}

/** The open page's actions in the command palette (Ctrl+K). */
function usePalette(
  page: PageDetail,
  ui: {
    lock: () => Promise<unknown>;
    share: () => void;
    history: () => void;
    comments: () => void;
    fullWidth: (on: boolean) => Promise<unknown>;
    move: () => void;
    print: () => void;
    /** The open tab, on a page with several. */
    tab?: string;
  },
) {
  const actions = usePageActions(page);
  const refresh = useRefreshPages();
  const navigate = useNavigate();
  const typed = useTypedCreation();
  useRegisterActions(() => {
    const icons = {
      "page:subpage": FilePlus,
      "page:share": Share2,
      "page:favorite": Star,
      "page:comments": MessageSquare,
      "page:history": History,
      "page:lock": page.locked ? LockOpen : Lock,
      "page:full-width": MoveHorizontal,
      "page:duplicate": Copy,
      "page:move": CornerUpRight,
      "page:copy-link": Link2,
      "page:export": Download,
      "page:print": Printer,
    };
    const run = {
      "page:subpage": async () => {
        const res = await api<{ page: PageSummary }>("/pages", { method: "POST", body: { workspaceId: page.workspaceId, parentId: page.id, title: "" } });
        await refresh();
        navigate(`/page/${res.page.id}`);
      },
      "page:share": ui.share,
      "page:favorite": actions.toggleFavorite,
      "page:comments": ui.comments,
      "page:history": ui.history,
      "page:lock": ui.lock,
      "page:full-width": () => ui.fullWidth(!page.fullWidth),
      "page:duplicate": actions.duplicate,
      "page:move": ui.move,
      "page:copy-link": () => actions.copyLink(ui.tab),
      "page:export": actions.exportMarkdown,
      "page:print": ui.print,
    };
    return documentPalette(t, page, { starred: actions.starred, types: typed.types, documentBody: hasDocumentBody(page) }).map((action) => {
      const Icon = icons[action.id as keyof typeof icons];
      const { type } = action;
      return {
        ...action,
        icon: type ? <PageTypeIcon type={type} className="size-4" /> : <Icon size={16} />,
        run: type
          ? () => typed.choose(type, { workspaceId: page.workspaceId, parentId: page.id }, (id) => navigate(`/page/${id}`))
          : run[action.id as keyof typeof run],
      };
    });
  });
  return typed.dialog;
}

/** Says that the page is a template, what it is for, and when it repeats. */
function TemplateBanner({ page, canEdit }: { page: PageDetail; canEdit: boolean }) {
  const database = page.kind === "row" ? page.breadcrumb[page.breadcrumb.length - 1] : undefined;
  const recurrence = useRecurrence(page.id);
  const [editing, setEditing] = useState(false);
  const r = recurrence.data;
  return (
    <>
      <div
        className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
        data-template-banner
      >
        <LayoutTemplate size={16} className="mt-0.5 shrink-0" />
        <span className="min-w-0 flex-1">
          {database ? (
            <>
              {t("template.rowBanner", { database: pageTitle(database.title) })}{" "}
              <Link to={`/page/${database.id}`} className="underline">
                {t("template.backToDatabase")}
              </Link>
            </>
          ) : (
            t("template.pageBanner")
          )}
          {r && (
            <span className="mt-1 flex items-start gap-1.5 text-xs opacity-80" data-recurrence-summary>
              <Repeat size={12} className="mt-0.5 shrink-0" />
              <span>
                {recurrenceText(r)} · {nextRunText(r)}
                {r.lastError && <span className="text-red-600 dark:text-red-400"> · {t("recurrence.lastError", { error: r.lastError })}</span>}
              </span>
            </span>
          )}
        </span>
        {canEdit && (
          <button
            type="button"
            className="-my-1 flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40"
            onClick={() => setEditing(true)}
            data-recurrence-button
          >
            <Repeat size={13} /> {t("recurrence.button")}
          </button>
        )}
      </div>
      {/* Outside the banner, so it doesn't take its colors. */}
      {editing && <RecurrenceDialog page={page} recurrence={r ?? null} onClose={() => setEditing(false)} />}
    </>
  );
}

/** Page templates offered on an empty page. */
function TemplatePicker({
  page,
  showChips,
  blank,
  galleryAccount,
  setGalleryAccount,
}: {
  page: PageDetail;
  showChips: boolean;
  blank: boolean;
  galleryAccount?: string;
  setGalleryAccount: (id?: string) => void;
}) {
  const { account, eligible, checking, recheck } = usePageGallery(page, blank);
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  const templates = useQuery({
    enabled: showChips,
    queryKey: ["page-templates"],
    queryFn: async () => (await api<{ pages: PageSummary[] }>("/pages/templates")).pages,
  });
  const [applying, setApplying] = useState<string | null>(null);
  const list = showChips ? (templates.data ?? []).filter((tpl) => tpl.id !== page.id) : [];
  const open = account && galleryAccount === account;
  if (!list.length && !eligible && !open) return null;

  async function apply(templateId: string) {
    setApplying(templateId);
    try {
      await api(`/pages/${page.id}/apply-template`, { method: "POST", body: { templateId } });
      await Promise.all([qc.invalidateQueries({ queryKey: keys.page(page.id) }), refresh()]);
    } finally {
      setApplying(null);
    }
  }

  return (
    <>
      {open && <TemplateGallery account={account} destination={{ page, eligible, checking, blank }} onClose={() => setGalleryAccount()} />}
      {(list.length > 0 || eligible) && (
        <div className="mt-4 text-sm" data-template-picker>
          <div className="mb-2 flex items-center gap-1.5 text-neutral-500">
            <LayoutTemplate size={14} /> {t("template.startFrom")}
          </div>
          <div className="flex flex-wrap gap-2">
            {list.map((tpl) => (
              <button
                key={tpl.id}
                disabled={!!applying}
                onClick={() => apply(tpl.id)}
                className="flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
              >
                <span>{pageIcon(tpl.icon) ?? "📄"}</span>
                <span className="max-w-48 truncate">{applying === tpl.id ? t("template.applying") : pageTitle(tpl.title)}</span>
              </button>
            ))}
            {eligible && (
              <button
                type="button"
                disabled={!!applying}
                onClick={() => {
                  void recheck();
                  setGalleryAccount(account);
                }}
                className="flex items-center gap-2 rounded-lg border border-dashed border-neutral-300 px-3 py-2 text-neutral-600 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
                data-open-gallery
              >
                <LayoutTemplate size={15} /> {t("gallery.browse")}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
