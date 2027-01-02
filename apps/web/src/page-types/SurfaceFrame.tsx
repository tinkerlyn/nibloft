import { usePageInference } from "../text-inference/usePageInference";
import { useAddLinks } from "../database/AddLinks";
import { PageSectionLinks } from "../database/PageSectionLinks";
import { useArrangePage } from "../database/ArrangeItem";
import { surfacePalette } from "@nibloft/shared";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  Columns2,
  Copy,
  CornerUpRight,
  Download,
  Link2,
  Lock,
  Maximize,
  MessageSquare,
  Minimize,
  MoreHorizontal,
  Pencil,
  Printer,
  Share2,
  Star,
  Trash2,
} from "lucide-react";
import { atLeast, canEditPageTitle, t, type PageDetail } from "@nibloft/shared";
import { CommentDraftsContext, CommentsPanel, type CommentDrafts } from "../comments/CommentsPanel";
import { useComments } from "../comments/queries";
import { Activity } from "../components/Activity";
import { Backlinks } from "../components/Backlinks";
import { Files, usePageUploads } from "../components/Files";
import { FavoriteButton } from "../components/FavoriteButton";
import { WatchButton } from "../notices/WatchButton";
import { IconPicker } from "../components/IconPicker";
import { LayoutSlots, surfaceLayout, type LayoutPart } from "../components/LayoutSlots";
import { PageTabBar, usePageTabs, usePanelId } from "../components/PageTabs";
import { MoveDialog, PageMenuItem } from "../components/PageMenu";
import { ShareDialog } from "../components/LateDialogs";
import { MenuButton } from "../components/SidebarLayout";
import { SyncStatus } from "../components/SyncStatus";
import { Button, ErrorText } from "../components/ui";
import { dbKey } from "../database/hooks";
import { Popover } from "../database/Popover";
import { PinnedProperties } from "../database/PinnedProperties";
import { usePresentation } from "../database/presentation";
import { useRowPage } from "../database/rowPage";
import { RowPropertyList, useRowContents } from "../database/RowProperties";
import { PluginSections } from "../components/PluginSections";
import { ViewSections } from "../database/ViewSlot";
import { api } from "../lib/api";
import { useRegisterActions } from "../lib/actions";
import { useCapabilities } from "../lib/capabilities";
import { PageGlyph } from "../lib/icons";
import { saveSoon, useEditedText } from "../lib/editedText";
import { readMark } from "../lib/reads";
import { useOpensSharing } from "../lib/openSharing";
import { pageRoleLabel } from "../lib/labels";
import { canUseOfflineOwner, keepPageEdit, parkPageEdit, sendOrQueue } from "../lib/offline";
import { subscribeAuthorizationFence } from "../lib/offline-authorization";
import { getSessionUser } from "../lib/session";
import { sessionStamp } from "../lib/session-change";
import { usePageActions } from "../lib/pageActions";
import { hasSplitRoom, openInSidePane, usePane } from "../lib/panes";
import { openOriginalForPrint } from "../lib/print";
import { showSavedPage, usePage, useRefreshPages, useWorkspacePages, useWorkspaces } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { leavesFocus, useSurfaceFocus } from "./focus";
import { PageTypeIcon, pageTypeLabel } from "./PageTypeIcon";

export interface SurfaceFrameProps {
  page: PageDetail;
  children: ReactNode;
  toolbar?: ReactNode;
  original?: { url: string; filename: string };
  defaultExpanded?: boolean;
}

/** The width of what is in the details. The comments take all of it. */
const detailsColumn = "mx-auto max-w-3xl px-3 sm:px-5";

const focusKey = (id: string) => `nibloft-surface-focus:${id}`;

function rememberFocus(id: string, value?: boolean) {
  try {
    if (value !== undefined) sessionStorage.setItem(focusKey(id), value ? "1" : "0");
    return sessionStorage.getItem(focusKey(id)) === "1";
  } catch {
    return value ?? false;
  }
}

/** The page around a reader or canvas. The body stays in one place as the frame changes. */
export function SurfaceFrame({ page, children, toolbar, original, defaultExpanded = false }: SurfaceFrameProps) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const refresh = useRefreshPages();
  const pane = usePane();
  const { setFocused } = useSurfaceFocus();
  const actions = usePageActions(page);
  const capabilities = useCapabilities();
  const canWrite = atLeast(page.role, "editor");
  const canEdit = canEditPageTitle(page);
  const canManage = page.role === "full";
  const canCopyType = canWrite && !!original && page.pageType === "file" && capabilities.creatable.includes("file");
  const space = useWorkspaces().data?.find((w) => w.id === page.workspaceId);
  const canOrganiseSpace = space?.role === "owner" || space?.role === "editor";
  // Follows the stored title (changed by someone else), except over what is being typed.
  const { value: title, edit: editTitle, settled: titleSettled } = useEditedText(page.title);
  const [sharing, setSharing] = useState(false);
  useOpensSharing(page.id, canManage, () => setSharing(true));
  const [moving, setMoving] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const inference = usePageInference(page, menu, () => setMenu(null), true);
  const arrange = useArrangePage(page, () => setMenu(null));
  const addLinks = useAddLinks(page, menu, () => setMenu(null));
  const parent = usePage(page.parentId ?? "", !!menu && canCopyType && !canOrganiseSpace).data;
  const canDuplicate = canCopyType && (canOrganiseSpace || (!!page.parentId && atLeast(parent?.role, "editor")));
  const [error, setError] = useState<unknown>(null);
  const [params, setParams] = useSearchParams();
  const commentTarget = params.get("comment");
  const [expanded, setExpanded] = useState(defaultExpanded || !!commentTarget);
  const [activeThread, setActiveThread] = useState(commentTarget);
  const detailsId = useId();
  const [wantsFocus, setFocus] = useState(() => pane === "main" && !commentTarget && rememberFocus(page.id));
  const titleInput = useRef<HTMLInputElement>(null);
  const focusButton = useRef<HTMLButtonElement>(null);
  const focusMoved = useRef(false);
  const cancelTitleSave = useRef(() => {});
  const pendingTitle = useRef<{ owner: string; stamp: string; value: string } | undefined>(undefined);
  useLayoutEffect(
    () =>
      subscribeAuthorizationFence(() => {
        cancelTitleSave.current();
        const pending = pendingTitle.current;
        pendingTitle.current = undefined;
        if (!pending) return;
        parkPageEdit(pending.owner, `/pages/${page.id}`, { title: pending.value });
        // Kept for the unlock: the field, still open on a locked page, follows the stored title again.
        titleSettled(pending.value, false);
      }, page.id),
    [page.id, titleSettled],
  );
  const threads = useComments(page.id);
  const openThreads = (threads.data ?? []).filter((th) => !th.resolvedAt).length;
  const typeLabel = pageTypeLabel(page.pageType);

  // The row is read for the details, and before they are opened only where the database gives its pages tabs, or for a new link.
  const databaseId = page.kind === "row" ? page.parentId : null;
  const arrangement = usePresentation(databaseId, page.id);
  const tabbed = !!arrangement?.layouts.some((layout) => layout.tabs.length > 1);
  const row = useRowPage(expanded || tabbed || addLinks.open ? databaseId : null, page.id, {
    locked: page.locked,
    view: page.propertiesView,
    template: page.template,
  });
  const layout = useMemo(() => surfaceLayout(row.layout, row.absent.split("\n")), [row.layout, row.absent]);
  const contents = useRowContents(row, layout, page.locked);
  const uploads = usePageUploads(page.id, canEdit);
  const commentsTab = layout.tabs.find(({ main, side }) => [...main, ...side].some(({ kind }) => kind === "comments"));
  const ready = !databaseId || (arrangement !== undefined && (!tabbed || (row.known && !row.waits)));
  const frame = useRef<HTMLDivElement>(null);
  const tabs = usePageTabs({ layout, shows: contents.shows, ready, databaseId, page: frame, commentsTab });
  const panel = usePanelId();
  const drafts = useRef<CommentDrafts>(null);
  drafts.current ??= new Map();
  /** Whether the body is on the open tab. The other tabs are pages to scroll, without its tools and its focus mode. */
  const bodyOpen = tabs.tab === tabs.home;
  const focus = wantsFocus && bodyOpen;
  const veiled = tabbed && row.waits ? "nt-waits" : "";
  const commentsOpen = tabs.tab === commentsTab && (expanded || !bodyOpen);
  const toggleComments = () => {
    if (commentsTab && tabs.tab !== commentsTab) {
      tabs.open(commentsTab);
      setExpanded(true);
    } else if (bodyOpen) setExpanded(!expanded);
  };

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);
  useEffect(() => {
    if (!commentTarget) return;
    setFocus(false);
    setExpanded(true);
    setActiveThread(commentTarget);
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.delete("comment");
        // The page opened the tab with the comments for it.
        next.delete("tab");
        return next;
      },
      { replace: true },
    );
  }, [commentTarget, setParams]);

  useLayoutEffect(() => {
    if (pane !== "main" || !focus) return;
    setFocused(true);
    return () => setFocused(false);
  }, [focus, pane, setFocused]);

  const changeFocus = useCallback(
    (on: boolean) => {
      focusMoved.current = true;
      setFocus(on);
      rememberFocus(page.id, on);
    },
    [page.id],
  );

  useLayoutEffect(() => {
    if (!focusMoved.current) return;
    focusMoved.current = false;
    focusButton.current?.focus({ preventScroll: true });
  }, [focus]);

  useEffect(() => {
    if (!focus) return;
    // After the body had its turn: Escape first closes the reader's popover, find bar or selection.
    const escape = (event: KeyboardEvent) => {
      if (!leavesFocus(event, !!document.querySelector('[role="dialog"], [role="menu"]'))) return;
      event.preventDefault();
      changeFocus(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [focus, changeFocus]);

  /** Whether the change was saved (or kept to be sent later, offline). */
  async function save(patch: { title?: string; icon?: string | null; locked?: boolean }): Promise<boolean> {
    try {
      setError(null);
      const since = readMark();
      await sendOrQueue(`/pages/${page.id}`, patch);
      await showSavedPage(qc, page.id, patch, since);
      await refresh();
      if (page.kind === "row" && page.parentId) {
        await Promise.all([qc.invalidateQueries({ queryKey: dbKey(page.parentId) }), qc.invalidateQueries({ queryKey: ["database-row", page.id] })]);
      }
      return true;
    } catch (e) {
      setError(e);
      return false;
    }
  }

  const saveTitle = (value: string) => void save({ title: value }).then((saved) => titleSettled(value, saved));

  function changeTitle(value: string) {
    editTitle(value);
    const owner = getSessionUser()?.id;
    if (!owner) return;
    pendingTitle.current = { owner, stamp: sessionStamp(), value };
    cancelTitleSave.current();
    cancelTitleSave.current = saveSoon(400, flushTitle);
  }

  /** Leaving the field saves at once what the pause after typing would have saved. */
  function flushTitle(leaving = false) {
    const pending = pendingTitle.current;
    if (!pending) return;
    cancelTitleSave.current();
    pendingTitle.current = undefined;
    if (pending.stamp !== sessionStamp() || !canUseOfflineOwner(pending.owner)) {
      parkPageEdit(pending.owner, `/pages/${page.id}`, { title: pending.value });
    } else if (leaving) {
      // A request would be dropped with the page.
      keepPageEdit(pending.owner, `/pages/${page.id}`, { title: pending.value });
      titleSettled(pending.value, true);
    } else saveTitle(pending.value);
  }

  function run(action: () => void | Promise<unknown>) {
    setMenu(null);
    void Promise.resolve().then(action).catch(setError);
  }

  const toggleLock = () => save({ locked: !page.locked });
  const copyLink = () => actions.copyLink(tabs.single ? undefined : tabs.tab.id);
  const print = () => original && openOriginalForPrint(original.url);

  async function duplicate() {
    if (page.kind === "row" && page.parentId) {
      const { row } = await api<{ row: { id: string } }>(`/databases/${page.parentId}/rows/${page.id}/duplicate`, { method: "POST" });
      await qc.invalidateQueries({ queryKey: dbKey(page.parentId) });
      await refresh();
      navigate(`/page/${row.id}`);
    } else await actions.duplicate();
  }

  const canTrash = page.mayTrash ?? canManage;
  async function trash() {
    if (!canManage && !confirm(t("table.confirmTrashForGood", { count: 1 }))) return;
    await api(`/pages/${page.id}`, { method: "DELETE" });
    if (page.kind === "row" && page.parentId) await qc.invalidateQueries({ queryKey: dbKey(page.parentId) });
    await refresh();
    navigate("/");
  }

  useRegisterActions(() => {
    const run = {
      "page:favorite": actions.toggleFavorite,
      "page:share": () => setSharing(true),
      "page:comments": () => {
        if (commentsTab) tabs.open(commentsTab);
        setExpanded(true);
      },
      "page:copy-link": copyLink,
      "page:print": print,
    };
    return surfacePalette(t, page, { starred: actions.starred, focus, original: !!original }).map((action) => ({
      ...action,
      run: run[action.id as keyof typeof run],
    }));
  });

  const properties: LayoutPart | undefined = databaseId
    ? (sections, { text }) => (
        <div className={detailsColumn}>
          {/* Those pinned under a title that this page doesn't have. */}
          {text && sections[0]!.id === firstOfRow && <PinnedProperties row={row} />}
          <RowPropertyList row={row} contents={contents} layout={layout} sections={sections} locked={page.locked} template={page.template} />
        </div>
      )
    : undefined;
  const firstOfRow = tabs.home.main.find(({ kind }) => kind === "properties" || kind === "links")?.id;

  const actionClass = "size-8 !p-0";
  const focusLabel = t(focus ? "pageType.exitFocus" : "pageType.enterFocus");
  const focusControl = pane === "main" && bodyOpen && (
    <Button
      ref={focusButton}
      type="button"
      variant="ghost"
      className={focus ? `${actionClass} border border-neutral-200 bg-white/95 shadow-sm dark:border-neutral-700 dark:bg-neutral-900/95` : actionClass}
      onClick={() => changeFocus(!focus)}
      title={focusLabel}
      aria-label={focusLabel}
    >
      {focus ? <Minimize size={16} /> : <Maximize size={16} />}
    </Button>
  );

  return (
    <div ref={frame} className="@container relative flex h-full min-h-0 flex-col overflow-hidden" data-surface-frame data-surface-focused={focus || undefined}>
      {focus ? (
        // Exactly where the button sits in the page's bar, so that leaving is found where entering was. The bars that
        // come first in focus mode (a Notebook's tools, a reader's) keep this corner free.
        <div className="absolute top-1.5 right-1.5 z-30 sm:right-2">{focusControl}</div>
      ) : (
        <header
          className="flex min-h-11 shrink-0 items-center gap-0.5 border-b border-neutral-200 bg-white px-(--nt-bar-gutter) text-sm sm:gap-1 dark:border-neutral-800 dark:bg-neutral-900"
          data-surface-bar
        >
          <MenuButton />
          <IconPicker
            icon={page.icon}
            compact={<PageTypeIcon type={page.pageType} className="size-4 text-neutral-500" />}
            editable={canEdit}
            onChange={(icon) => void save({ icon })}
          />
          <input
            ref={titleInput}
            aria-label={t("page.titleLabel")}
            value={canEdit ? title : pageTitle(title)}
            readOnly={!canEdit}
            tabIndex={canEdit ? 0 : -1}
            maxLength={500}
            placeholder={t("common.untitled")}
            title={pageTitle(title)}
            onChange={(e) => changeTitle(e.target.value)}
            onBlur={() => flushTitle()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className="min-w-0 flex-1 truncate rounded bg-transparent px-1 py-1 font-medium outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          />
          <span className="hidden shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-xs text-neutral-600 @min-[480px]:inline dark:bg-neutral-800 dark:text-neutral-300">
            {typeLabel}
          </span>
          {bodyOpen && (
            <Button
              type="button"
              variant="ghost"
              className={actionClass}
              onClick={() => setExpanded(!expanded)}
              aria-expanded={expanded}
              aria-controls={detailsId}
              title={t("pageType.details")}
              aria-label={t("pageType.details")}
            >
              <ChevronRight className={expanded ? "rotate-90" : ""} size={15} />
            </Button>
          )}
          <SyncStatus className="hidden @min-[620px]:flex" />
          {page.locked && (
            <Button
              type="button"
              variant="ghost"
              disabled={!canWrite}
              onClick={toggleLock}
              title={t(canWrite ? "lock.unlockHint" : "lock.pageHint")}
              aria-label={t(canWrite ? "lock.unlockPage" : "lock.badge")}
              data-page-locked
              className={`${actionClass} bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300`}
            >
              <Lock size={14} />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            className={actionClass}
            onClick={toggleComments}
            title={t("comments.title")}
            aria-label={t("comments.title")}
            aria-expanded={commentsOpen}
            aria-controls={tabs.tab === tabs.home ? detailsId : panel}
            data-comments-toggle
          >
            <MessageSquare size={16} />
            {openThreads > 0 && <span className="hidden text-xs text-neutral-500 @min-[520px]:inline">{openThreads}</span>}
          </Button>
          <WatchButton page={page} className={actionClass} />
          <div className="[&>button]:size-8 [&>button]:p-0">
            <FavoriteButton page={page} />
          </div>
          {canManage && (
            <Button
              type="button"
              variant="ghost"
              className={actionClass}
              onClick={() => setSharing(true)}
              title={t("share.button")}
              aria-label={t("share.button")}
            >
              <Share2 size={16} />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            className={actionClass}
            title={t("page.options")}
            aria-label={t("page.options")}
            aria-haspopup="menu"
            onClick={(e) => setMenu(e.currentTarget)}
          >
            <MoreHorizontal size={16} />
          </Button>
          {!canManage && (
            <span className="hidden shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-xs text-neutral-500 @min-[570px]:inline dark:bg-neutral-800">
              {pageRoleLabel(page.role)}
            </span>
          )}
          {focusControl}
        </header>
      )}
      {!focus && <PageTabBar tabs={tabs} panel={panel} className={`shrink-0 px-2 ${veiled}`} />}
      <LayoutSlots
        className="contents"
        layout={layout}
        tab={tabs.tab.id}
        tabs={tabs.tabs}
        panel={panel}
        parts={{
          properties,
          links:
            properties ??
            (page.kind === "page"
              ? () => (
                  <div className={detailsColumn}>
                    <PageSectionLinks page={page} />
                  </div>
                )
              : undefined),
          backlinks: (_, { text }) => (
            <div className={detailsColumn}>
              <Backlinks pageId={page.id} compact empty={!text} />
            </div>
          ),
          files: (_, { text }) => (
            <div className={text ? "" : detailsColumn}>
              <Files pageId={page.id} canEdit={canEdit} uploads={uploads} whole={!text} alone={!text} />
            </div>
          ),
          activity:
            databaseId && !page.template
              ? (_, { text }) => (
                  <div className={text ? "" : detailsColumn}>
                    <Activity pageId={page.id} databaseId={databaseId} whole={!text} />
                  </div>
                )
              : undefined,
          view: (sections) => (
            <div className={detailsColumn}>
              <ViewSections sections={sections} row={row} />
            </div>
          ),
          plugin: page.template
            ? undefined
            : (sections) => (
                <div className={detailsColumn}>
                  <PluginSections sections={sections} row={row} workspaceId={page.workspaceId} canEdit={canEdit} />
                </div>
              ),
          comments: (_, { text }) => (
            <CommentDraftsContext.Provider value={drafts.current}>
              <div className={text ? "pt-2" : detailsColumn} {...row.watch("comments", false)}>
                <CommentsPanel
                  inline
                  pageId={page.id}
                  canComment={atLeast(page.role, "commenter")}
                  canDeleteAll={page.role === "full"}
                  active={activeThread}
                  onActive={setActiveThread}
                  draft={null}
                  onDraftDone={() => {}}
                  onClose={() => setExpanded(false)}
                  onPassage={text ? undefined : (id) => (setActiveThread(id), tabs.openText())}
                />
              </div>
            </CommentDraftsContext.Provider>
          ),
        }}
        frame={(sections, isHome) => (
          <>
            {!isHome && (
              <div className={`min-h-0 flex-1 overflow-y-auto pb-24 ${veiled}`} tabIndex={-1} data-tab-scroller>
                {sections}
              </div>
            )}
            {isHome && !focus && expanded && (
              <section
                id={detailsId}
                aria-label={t("pageType.details")}
                className="max-h-[42%] shrink-0 overflow-y-auto border-b border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
                data-surface-details
              >
                <div className={`${detailsColumn} pt-2`}>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                    <span>{typeLabel}</span>
                    {!canManage && <span className="rounded bg-neutral-100 px-1.5 py-0.5 dark:bg-neutral-800">{pageRoleLabel(page.role)}</span>}
                    {page.breadcrumb.map((b) => (
                      <Link
                        key={b.id}
                        to={`/page/${b.id}`}
                        className="flex min-w-0 items-center gap-1 rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        <ChevronRight size={12} /> <PageGlyph icon={b.icon} kind={b.kind} generic={false} />{" "}
                        <span className="truncate">{pageTitle(b.title)}</span>
                      </Link>
                    ))}
                  </div>
                </div>
                {sections}
              </section>
            )}
            {/* It stays while another tab is open, as the body does. */}
            {toolbar && (
              <div className="contents" hidden={!isHome}>
                {toolbar}
              </div>
            )}
            {error != null && (
              <div role="alert" className="shrink-0 px-3 py-1">
                <ErrorText error={error} />
              </div>
            )}
          </>
        )}
        textClass={`min-h-0 min-w-0 flex-1 ${veiled}`}
        text={children}
      />

      {inference.dialog}
      {arrange.dialog}
      {addLinks.dialog(contents.placesLinks)}
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={278}>
          <div role="menu" aria-label={t("page.options")} data-page-menu>
            {inference.item}
            <PageMenuItem icon={<Link2 size={15} />} onClick={() => run(copyLink)}>
              {t("page.copyLink")}
            </PageMenuItem>
            <PageMenuItem icon={<Star size={15} />} onClick={() => run(actions.toggleFavorite)}>
              {t(actions.starred ? "favorites.remove" : "favorites.add")}
            </PageMenuItem>
            {canManage && (
              <PageMenuItem icon={<Share2 size={15} />} onClick={() => run(() => setSharing(true))}>
                {t("share.button")}
              </PageMenuItem>
            )}
            {canEdit && (
              <PageMenuItem
                icon={<Pencil size={15} />}
                onClick={() => {
                  setMenu(null);
                  titleInput.current?.select();
                  titleInput.current?.focus();
                }}
              >
                {t("common.rename")}
              </PageMenuItem>
            )}
            {addLinks.item}
            {arrange.item}
            {canManage && canOrganiseSpace && page.kind !== "row" && (
              <PageMenuItem icon={<CornerUpRight size={15} />} onClick={() => run(() => setMoving(true))}>
                {t("page.moveTo")}
              </PageMenuItem>
            )}
            {canDuplicate && (
              <PageMenuItem icon={<Copy size={15} />} onClick={() => run(duplicate)}>
                {t("page.duplicate")}
              </PageMenuItem>
            )}
            {canWrite && (
              <PageMenuItem icon={<Lock size={15} />} onClick={() => run(toggleLock)}>
                {t(page.locked ? "lock.unlockPage" : "lock.lockPage")}
              </PageMenuItem>
            )}
            {pane === "main" && hasSplitRoom() && (
              <PageMenuItem icon={<Columns2 size={15} />} onClick={() => run(() => openInSidePane(location.pathname + location.search + location.hash))}>
                {t("split.openToSide")}
              </PageMenuItem>
            )}
            {original && (
              <>
                <a
                  role="menuitem"
                  className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  href={`${original.url}?download`}
                  download={original.filename}
                  onClick={() => setMenu(null)}
                >
                  <Download size={15} className="text-neutral-500" /> {t("pageType.downloadOriginal")}
                </a>
                <PageMenuItem
                  icon={<Printer size={15} />}
                  onClick={() => {
                    print();
                    setMenu(null);
                  }}
                >
                  {t("pageType.printOriginal")}
                </PageMenuItem>
              </>
            )}
            {canTrash && (
              <PageMenuItem icon={<Trash2 size={15} />} onClick={() => run(trash)} danger>
                {t("page.trash")}
              </PageMenuItem>
            )}
          </div>
        </Popover>
      )}
      {moving && <SurfaceMove page={page} onClose={() => setMoving(false)} />}
      {sharing && canManage && <ShareDialog page={page} onClose={() => setSharing(false)} />}
    </div>
  );
}

function SurfaceMove({ page, onClose }: { page: PageDetail; onClose: () => void }) {
  const all = useWorkspacePages(page.workspaceId).data;
  return all ? <MoveDialog page={page} all={all} onClose={onClose} /> : null;
}
