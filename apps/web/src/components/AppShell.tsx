import { useCallback, useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, Settings, Share2, Users, Download, Search, SquarePlus, Star, X, FileUp } from "lucide-react";
import { createPortal } from "react-dom";
import { Toasts } from "./Toasts";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary";
import { useReminderNotifications } from "../lib/reminders";
import { useUnreadNotices } from "../notices/queries";
import { t, type PageSummary, type SidebarItem, type WorkspaceSummary } from "@nibloft/shared";
import { api } from "../lib/api";
import { captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { keys, useFavorites, useFavoriteViews, useRefreshPages, useSharedPages, useWorkspacePages, useWorkspaces } from "../lib/queries";
import { useSession } from "../lib/session";
import { pageTitle } from "../lib/tree";
import { FeatureLinks } from "./FeatureLinks";
import { DRAG_TYPE, FAVORITE_TYPE, PageTree } from "./PageTree";
import { FavoriteViews } from "./FavoriteViews";
import { TabBar, useTabsSync } from "./TabBar";
import { PendingSpaceMoveDialog, readDraggedSpace, type PendingSpaceMove } from "./SpaceMove";
import { SidebarBrand } from "./SidebarBrand";
import { useSidebarBranding } from "../lib/sidebarBranding";
import { DesktopUpdateNotice } from "./DesktopUpdateNotice";
import { SidebarFooter } from "./SidebarFooter";
import { Select } from "./ui";
import { CreateWorkspaceDialog, type UnconfirmedWorkspace } from "../team-workspaces/CreateWorkspaceDialog";
import { groupWorkspaces, teamLabel } from "../team-workspaces/client";
import { teamWorkspaceText } from "../team-workspaces/messages";
import { useTeamWorkspaces } from "../team-workspaces/queries";
import { usePlugins } from "../plugins/registry";
import { PluginAppWidgets } from "../plugins/AppContributions";
import { usePluginPageCache } from "../plugins/currentPage";
import { FileImportDialog, NewItemDialog, OnboardingTour, SearchDialog, TemplateGallery, preloadDialogs, useSearchShortcut, WhatsNew } from "./LateDialogs";
import { canBrowse, writableSpace } from "../lib/gallery";
import { useAppActions } from "./appActions";
import { SpaceHeading, TreeActions } from "./TreeRow";
import { ActionMenu, actionItem } from "./ActionMenu";
import { NewPageControl } from "./TypedCreation";
import { QuickCaptureDialog, useCaptureShortcut } from "./QuickCapture";
import { newItemShortcutLabel, useNewItemRequests, type NewItemRequest } from "../lib/newItem";
import { MobileBar, SidebarLayout } from "./SidebarLayout";
import { SplitView } from "./SplitView";
import { SidebarToolbar } from "./SidebarToolbar";
import { SyncStatus } from "./SyncStatus";
import { useLiveEvents } from "../lib/live";
import { usePrefetch } from "../lib/prefetch";
import { PageGlyph, pageIcon } from "../lib/icons";
import { IconPanel, remember } from "./IconPicker";
import { toastError } from "./Toasts";

export function AppShell() {
  const { user } = useSession();
  const location = useLocation();
  // A guest only has the pages shared with them: no spaces, tasks, library or graph.
  const guest = user?.role === "guest";
  // Items the person hid from their sidebar (My account › Appearance); their shortcuts and pages still work.
  const hidden = new Set(user?.sidebarHidden ?? []);
  const shown = (item: SidebarItem) => !hidden.has(item);
  // The logo and name above the shortcuts: a per-browser choice (My account › Appearance).
  const showBrand = useSidebarBranding(user?.id ?? "");
  const workspaces = useWorkspaces();
  const { discovery, scope } = useTeamWorkspaces();
  const teams = discovery.isSuccess ? (discovery.data ?? []) : [];
  const spaces = workspaces.data ?? [];
  const [selectedContext, setSelectedContext] = useState<{ scope: string; value: string }>();
  const context =
    selectedContext?.scope === scope && (selectedContext.value === "personal" || teams.some(({ id }) => selectedContext.value === `team:${id}`))
      ? selectedContext.value
      : "all";
  const setContext = (value: string) => setSelectedContext({ scope, value });
  const qc = useQueryClient();
  // Loaded ahead: page editors wait for the plugins' blocks before opening.
  usePlugins();
  usePluginPageCache();
  useLiveEvents(!!user, user?.id);
  useTabsSync(user?.id);
  usePrefetch();
  useEffect(preloadDialogs, []);
  const [creatingWorkspace, setCreatingWorkspace] = useState<string>();
  const [unconfirmedWorkspace, setUnconfirmedWorkspace] = useState<{ scope: string; outcome?: UnconfirmedWorkspace }>();
  const [searching, setSearching] = useState(false);
  const [capturing, setCapturing] = useState(false);
  // Counted: asked for again while open, the window starts anew with what it was asked with.
  const [newItem, setNewItem] = useState<{ request: NewItemRequest; count: number } | null>(null);
  const addItem = useCallback((request: NewItemRequest = {}) => setNewItem((open) => ({ request, count: (open?.count ?? 0) + 1 })), []);
  // Pages have their own header, with the menu button.
  // Pages (and the home page) have their own header with the menu button.
  const onPageRoute = useMatch("/page/:id");
  const onHome = useMatch({ path: "/", end: true });
  // The file reader has its own bar too.
  const onFile = useMatch("/file/:attachmentId");
  const onPage = onPageRoute || onHome || onFile;
  useSearchShortcut(useCallback(() => setSearching(true), []));
  useCaptureShortcut(useCallback(() => setCapturing(true), []));
  useNewItemRequests(addItem);
  // "Capture" from the installed app's icon menu opens "/?capture".
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (!params.has("capture")) return;
    setCapturing(true);
    setParams((p) => (p.delete("capture"), p), { replace: true });
  }, [params, setParams]);
  useReminderNotifications();
  const due = useUnreadNotices();

  const [gallery, setGallery] = useState<{ account: string; workspaceId?: string } | null>(null);
  function openGallery() {
    if (!user || !canBrowse(user.role)) return;
    const here = onPageRoute?.params.id;
    const workspaceId = here ? qc.getQueryData<PageSummary>(keys.page(here))?.workspaceId : undefined;
    const spaces = workspaces.data?.filter(writableSpace) ?? [];
    const preferred = here ? spaces.find((w) => w.id === workspaceId) : spaces.length === 1 ? spaces[0] : undefined;
    setGallery({ account: user.id, workspaceId: preferred?.id });
  }
  const creationDialog = useAppActions({
    gallery: openGallery,
    capture: () => setCapturing(true),
    newSpace: () => setCreatingWorkspace(scope),
  });

  const shortcuts = (
    <>
      <SyncStatus className="mx-3 mt-2 w-fit" />
      <SidebarToolbar userId={user?.id ?? ""} guest={guest} hidden={hidden} due={due} search={() => setSearching(true)} capture={() => setCapturing(true)} />
    </>
  );

  const sidebar = (
    <>
      <nav className="min-h-0 flex-1 space-y-6 overflow-y-auto px-2 py-3">
        <button
          type="button"
          onClick={() => addItem()}
          title={newItemShortcutLabel()}
          aria-keyshortcuts="Control+Shift+Enter Meta+Shift+Enter"
          className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-neutral-500 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
        >
          <SquarePlus size={16} /> {t("newItem.title")}
        </button>
        {shown("favorites") && <FavoritesSection />}
        {teams.length > 0 ? (
          <div className="space-y-4">
            <Select className="w-full" aria-label={teamWorkspaceText("context")} value={context} onChange={(e) => setContext(e.target.value)}>
              <option value="all">{teamWorkspaceText("all")}</option>
              <option value="personal">{teamWorkspaceText("personal")}</option>
              {teams.map((team) => (
                <option key={team.id} value={`team:${team.id}`}>
                  {teamWorkspaceText("team")} · {teamLabel(team, teams)}
                </option>
              ))}
            </Select>
            {groupWorkspaces(teams, spaces)
              .filter(({ team }) => context === "all" || context === (team ? `team:${team.id}` : "personal"))
              .map(({ team, spaces: group }) => (
                <div key={team ? `team:${team.id}` : "personal"}>
                  {context === "all" && (
                    <SectionHeader
                      icon={team ? <Users size={12} /> : null}
                      label={team ? `${teamWorkspaceText("team")} · ${teamLabel(team, teams)}` : teamWorkspaceText("personal")}
                    />
                  )}
                  {group.length || !team ? (
                    <SpaceList spaces={group} allSpaces={spaces} distinguishNames />
                  ) : (
                    <p className="px-2 text-sm text-neutral-500">{teamWorkspaceText("noSpaces")}</p>
                  )}
                </div>
              ))}
          </div>
        ) : (
          <SpaceList spaces={spaces} />
        )}
        {shown("shared") && <SharedSection />}
        {!guest && shown("newSpace") && (
          <button
            onClick={() => setCreatingWorkspace(scope)}
            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm text-neutral-500 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
          >
            <Plus size={16} /> {t("workspace.new")}
          </button>
        )}
      </nav>
      {user && (
        <>
          <DesktopUpdateNotice />
          <SidebarFooter user={user} showTrash={!guest && shown("trash")} />
        </>
      )}
    </>
  );

  return (
    <>
      <SidebarLayout brand={user && showBrand ? <SidebarBrand /> : null} shortcuts={shortcuts} sidebar={sidebar} top={<TabBar />}>
        <SplitView>
          {!onPage && (
            <MobileBar>
              <SyncStatus className="mr-1" />
              <button
                onClick={() => setSearching(true)}
                aria-label={t("search.button")}
                className="rounded-md p-2 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                <Search size={20} />
              </button>
            </MobileBar>
          )}
          <ChunkErrorBoundary resetOn={location.key}>
            <Outlet />
          </ChunkErrorBoundary>
        </SplitView>
        {creatingWorkspace === scope && user && !guest && (
          <CreateWorkspaceDialog
            key={scope}
            accountId={user.id}
            unconfirmed={unconfirmedWorkspace?.scope === scope ? unconfirmedWorkspace.outcome : undefined}
            setUnconfirmed={(outcome) => setUnconfirmedWorkspace({ scope, outcome })}
            onClose={() => setCreatingWorkspace(undefined)}
            onCreated={(destination) => {
              setContext(destination === "personal" ? "personal" : `team:${destination.id}`);
              setCreatingWorkspace(undefined);
            }}
          />
        )}
        {searching && <SearchDialog onClose={() => setSearching(false)} />}
        <WhatsNew />
        <Toasts />
        <OnboardingTour />
        {creationDialog}
        {gallery && gallery.account === user?.id && canBrowse(user.role) && (
          <TemplateGallery account={gallery.account} workspaceId={gallery.workspaceId} onClose={() => setGallery(null)} />
        )}
        {capturing && !guest && <QuickCaptureDialog onClose={() => setCapturing(false)} />}
        {newItem && <NewItemDialog key={newItem.count} request={newItem.request} onClose={() => setNewItem(null)} />}
      </SidebarLayout>
      {user && <PluginAppWidgets />}
    </>
  );
}

function SectionHeader({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="group flex items-center justify-between px-2 pb-1.5">
      <span className="flex min-w-0 items-center gap-2 text-xs font-medium uppercase tracking-wide text-neutral-500">
        {icon}
        <span className="truncate" title={label}>
          {label}
        </span>
      </span>
    </div>
  );
}

/** A space dragged by its name, to reorder the spaces. */
const SPACE_TYPE = "application/x-nibloft-space";

/** The user's spaces, in their own order: a space is dragged by its name to another place in the list. */
function SpaceList({
  spaces,
  allSpaces = spaces,
  distinguishNames = false,
}: {
  spaces: WorkspaceSummary[];
  allSpaces?: WorkspaceSummary[];
  distinguishNames?: boolean;
}) {
  const { user } = useSession();
  const qc = useQueryClient();
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);

  async function onDrop(e: React.DragEvent, target: string) {
    const moved = e.dataTransfer.getData(SPACE_TYPE);
    if (!moved) return;
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    setDrop(null);
    if (moved === target || !spaces.some(({ id }) => id === moved)) return;
    const ids = allSpaces.map((w) => w.id).filter((id) => id !== moved);
    ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, moved);
    const byId = new Map(allSpaces.map((w) => [w.id, w]));
    qc.setQueryData<WorkspaceSummary[]>(keys.workspaces, (old) => (old ? ids.flatMap((id) => byId.get(id) ?? []) : old));
    await api("/workspaces/order", { method: "POST", body: { workspaceIds: ids } }).catch(() => {
      // Offline: the server's order comes back below.
    });
    await qc.invalidateQueries({ queryKey: keys.workspaces });
  }

  return (
    <div key={user?.id} className="space-y-3">
      {spaces.map((ws) => (
        <div
          key={ws.id}
          className={`rounded-md ${drop?.id === ws.id ? (drop.after ? "shadow-[inset_0_-2px_0_0] shadow-blue-500" : "shadow-[inset_0_2px_0_0] shadow-blue-500") : ""}`}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(SPACE_TYPE)) return;
            e.preventDefault();
            const box = e.currentTarget.getBoundingClientRect();
            setDrop({ id: ws.id, after: e.clientY > box.top + box.height / 2 });
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
          }}
          onDrop={(e) => void onDrop(e, ws.id)}
          data-space-section={ws.id}
        >
          <WorkspaceSection
            workspace={ws}
            reorderable={spaces.length > 1}
            label={distinguishNames && spaces.some(({ id, name }) => id !== ws.id && name === ws.name) ? `${ws.name} (${ws.id})` : ws.name}
          />
        </div>
      ))}
    </div>
  );
}

/** The space's icon before its name; its owners click it to choose another. */
function SpaceIcon({ workspace }: { workspace: WorkspaceSummary }) {
  const qc = useQueryClient();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const own = pageIcon(workspace.icon);
  const glyph = own ? <span className="flex h-4 w-4 items-center justify-center text-[15px] leading-none normal-case">{own}</span> : <Users size={16} />;
  if (workspace.role !== "owner") return glyph;

  async function pick(icon: string | null) {
    setAnchor(null);
    if (icon) remember(icon);
    qc.setQueryData<WorkspaceSummary[]>(keys.workspaces, (old) => old?.map((w) => (w.id === workspace.id ? { ...w, icon } : w)));
    await api(`/workspaces/${workspace.id}`, { method: "PATCH", body: { icon } }).catch(toastError);
    await qc.invalidateQueries({ queryKey: keys.workspaces });
  }

  return (
    <>
      <button
        type="button"
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        title={workspace.icon ? t("icon.change") : t("icon.add")}
        aria-label={workspace.icon ? t("icon.change") : t("icon.add")}
        className="flex size-6 shrink-0 items-center justify-center rounded hover:bg-neutral-200 dark:hover:bg-neutral-800 touch:h-10 touch:w-8"
        data-space-icon
      >
        {glyph}
      </button>
      {anchor && <IconPanel anchor={anchor} hasIcon={!!workspace.icon} onClose={() => setAnchor(null)} onPick={(i) => void pick(i)} />}
    </>
  );
}

function WorkspaceSection({ workspace, reorderable, label }: { workspace: WorkspaceSummary; reorderable: boolean; label: string }) {
  const { user } = useSession();
  const canExport = captureContentAccess(undefined, workspace.id);
  const storageKey = `nibloft-space-collapsed:${user?.id}:${workspace.id}`;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  function collapse(value: boolean) {
    setCollapsed(value);
    try {
      if (value) localStorage.setItem(storageKey, "1");
      else localStorage.removeItem(storageKey);
    } catch {
      // Keep using the in-memory state when browser storage is unavailable.
    }
  }
  const pages = useWorkspacePages(workspace.id);
  const navigate = useNavigate();
  const refresh = useRefreshPages();
  const canEdit = workspace.role === "owner" || workspace.role === "editor";
  // A page dropped on the space's name goes to its top level, at the end; from another space, once confirmed.
  const [dropping, setDropping] = useState(false);
  const [pending, setPending] = useState<PendingSpaceMove | null>(null);
  const [importing, setImporting] = useState(false);

  async function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropping(false);
    const id = e.dataTransfer.getData(DRAG_TYPE);
    if (!id) return;
    const source = readDraggedSpace(e.dataTransfer);
    if (source && source.workspaceId !== workspace.id) {
      setPending({ page: { id, title: source.title, workspaceId: source.workspaceId }, to: workspace.id, parentId: null });
      return;
    }
    await api(`/pages/${id}/move`, { method: "POST", body: { parentId: null } }).catch(toastError);
    await refresh();
  }

  return (
    <div>
      <div
        className={`nt-tree-row min-h-9 ${dropping ? "bg-blue-100 dark:bg-blue-950" : ""} ${reorderable ? "cursor-grab active:cursor-grabbing" : ""}`}
        data-space-drop={workspace.id}
        draggable={reorderable}
        title={reorderable ? t("workspace.reorderHint") : undefined}
        onDragStart={(e) => {
          // Not a link of the header, or something in the icon picker, dragged.
          if (e.target !== e.currentTarget) return;
          e.dataTransfer.setData(SPACE_TYPE, workspace.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!canEdit || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={onDrop}
      >
        <SpaceHeading name={label} expanded={!collapsed} onToggle={() => collapse(!collapsed)}>
          <SpaceIcon workspace={workspace} />
        </SpaceHeading>
        <TreeActions>
          <ActionMenu className="nt-tree-action" label={t("workspace.options")} width={234} align="end">
            {(close) => (
              <>
                <Link role="menuitem" to={`/workspace/${workspace.id}`} onClick={close} className={actionItem}>
                  <Settings size={16} /> {t("workspace.settings")}
                </Link>
                {canEdit && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      close();
                      setImporting(true);
                    }}
                    className={actionItem}
                    data-space-import
                  >
                    <FileUp size={16} /> {t("fileImport.menu")}
                  </button>
                )}
                <a role="menuitem" href={`/api/workspaces/${workspace.id}/export`} download {...contentLinkEvents(canExport, close)} className={actionItem}>
                  <Download size={16} /> {t("workspace.export")}
                </a>
              </>
            )}
          </ActionMenu>
          {canEdit && (
            <NewPageControl
              workspaceId={workspace.id}
              onCreated={(id) => {
                collapse(false);
                navigate(`/page/${id}`);
              }}
            />
          )}
        </TreeActions>
      </div>
      {pending && <PendingSpaceMoveDialog move={pending} onClose={() => setPending(null)} />}
      {importing && createPortal(<FileImportDialog workspaceId={workspace.id} onClose={() => setImporting(false)} />, document.body)}
      <div hidden={collapsed} className="pl-3">
        <FeatureLinks workspace={workspace} />
        {pages.data && <PageTree pages={pages.data} workspaceId={workspace.id} editable={canEdit} />}
      </div>
    </div>
  );
}

/** Starred pages, in the user's order: rows are dragged to reorder, and a page dragged from a tree is starred where it lands.
 *  Below them the starred views, with an order of their own (FavoriteViews.tsx). */
function FavoritesSection() {
  const favorites = useFavorites();
  const qc = useQueryClient();
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const pages = favorites.data ?? [];
  const views = useFavoriteViews().data ?? [];
  if (!pages.length && !views.length) return null;

  async function unstar(id: string) {
    qc.setQueryData<PageSummary[]>(keys.favorites, (old) => old?.filter((p) => p.id !== id));
    await api(`/favorites/${id}`, { method: "DELETE" }).catch(() => {});
    await qc.invalidateQueries({ queryKey: keys.favorites });
  }

  async function onDrop(e: React.DragEvent, target: string) {
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    setDrop(null);
    const moved = e.dataTransfer.getData(FAVORITE_TYPE) || e.dataTransfer.getData(DRAG_TYPE);
    if (!moved || moved === target) return;
    try {
      if (!pages.some((p) => p.id === moved)) await api(`/favorites/${moved}`, { method: "PUT" });
      const ids = pages.map((p) => p.id).filter((id) => id !== moved);
      ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, moved);
      const byId = new Map(pages.map((p) => [p.id, p]));
      qc.setQueryData<PageSummary[]>(keys.favorites, (old) => (old ? ids.flatMap((id) => byId.get(id) ?? []) : old));
      await api("/favorites/order", { method: "POST", body: { pageIds: ids } });
    } catch {
      // Offline or no longer readable: the server's order comes back below.
    }
    await qc.invalidateQueries({ queryKey: keys.favorites });
  }

  return (
    <div>
      <SectionHeader icon={<Star size={12} />} label={t("favorites.title")} />
      {pages.map((page) => {
        const line = drop?.id === page.id ? (drop.after ? "shadow-[inset_0_-2px_0_0] shadow-blue-500" : "shadow-[inset_0_2px_0_0] shadow-blue-500") : "";
        return (
          <div
            key={page.id}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(FAVORITE_TYPE, page.id);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes(FAVORITE_TYPE) && !e.dataTransfer.types.includes(DRAG_TYPE)) return;
              e.preventDefault();
              const box = e.currentTarget.getBoundingClientRect();
              setDrop({
                id: page.id,
                after: e.clientY > box.top + box.height / 2,
              });
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(e) => onDrop(e, page.id)}
            className={`group mb-0.5 flex items-center rounded-md pr-1 ${line}`}
            data-favorite={page.id}
          >
            <NavLink
              to={`/page/${page.id}`}
              className={({ isActive }) =>
                `flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-1.5 pl-2.5 pr-1.5 text-sm touch:py-2 ${isActive ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`
              }
            >
              <span className="w-4 shrink-0 text-center">
                <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} />
              </span>
              <span className="truncate">{pageTitle(page.title)}</span>
            </NavLink>
            <button
              className="hidden shrink-0 rounded p-1 text-neutral-500 hover:bg-neutral-200 group-hover:block touch:block dark:hover:bg-neutral-800"
              onClick={() => unstar(page.id)}
              title={t("favorites.remove")}
              aria-label={t("favorites.remove")}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
      <FavoriteViews views={views} />
    </div>
  );
}

function SharedSection() {
  const shared = useSharedPages();
  if (!shared.data?.length) return null;
  return (
    <div>
      <SectionHeader icon={<Share2 size={12} />} label={t("sidebar.shared")} />
      <PageTree pages={shared.data} workspaceId="" editable={false} />
    </div>
  );
}
