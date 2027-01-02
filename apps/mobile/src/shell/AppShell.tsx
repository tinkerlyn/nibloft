import { useFilePages } from "../file/useFilePages";
import { inferenceScope, inferenceTestEnabled } from "../ai/entry";
import { PageInferenceSheet } from "../ai/PageInferenceSheet";
import { FileCellRefusals } from "../database/files/FileCellRefusals";
import { withoutHeldFileEdits, writesFileCell } from "../database/files/refusals";
import { useFileCellRuntime, useFileCellsSupported, useHeldFileEdits, useRefusedFileChanges, useRefusedFiles } from "../database/files/useFileCells";
import { MarkRefusals, useRefusedMarks } from "../ink/marks/MarkRefusals";
import { InkRefusals, useRefusedInk } from "../ink/InkNotSent";
import { LocalDocument } from "../document/LocalDocument";
import { writableParent } from "../file/create";
import { connectionKeychain } from "../../modules/connection-keychain";
import { ConnectionError } from "../connection/errors";
import { CoverPreview } from "../page-actions/CoverPreview";
import { CoverSheet } from "../page-actions/CoverSheet";
import { coverGallery } from "../page-actions/covers";
import { savedTimerEntry } from "../plugins/timer/tracking/journal";
import { isSavedSearchCommand, savedSearchRefusalMessage } from "../library/savedSearchCommands";
import { OPTIONAL_PAGE_TYPES, type Locale, type PaletteAction } from "../reuse/palette";
import { BacklinksButton, BacklinksPanel } from "../library/BacklinksPanel";
import { LibraryScreen } from "../library/LibraryScreen";
import { GraphScreen } from "../graph/GraphScreen";
import { isPresentationCommand } from "../database/presentation/command";
import { isPropertyCommand, PropertyChangedAgain, severalEntries } from "../database/schema/definition";
import { failureKey } from "../database/refusals";
import { isViewCommand } from "../database/view-config/command";
import { PageActions, type LifecycleResult } from "../page-actions/edits";
import { headerMenu, lifecycleMessages, offersPageAction, trashUnavailableMessage } from "../page-actions/model";
import { TrashView } from "../page-actions/TrashView";
import type { MobileCatalogTrashedPage } from "../reuse/contracts";
import { CaptureSheet } from "../capture/CaptureSheet";
import type { Capture } from "../capture/queue";
import { useCaptures } from "../capture/useCaptures";
import { availableCommands, nativeCommands, paletteSupport, visiblePageAction } from "../commands/actions";
import { useCommandRunner } from "../commands/useCommandRunner";
import { canRestoreScene } from "../scenes/policy";
import { catalogNavigation, prepareSceneRestore, sceneActivity } from "../scenes/state";
import { runTabAction, TabBar, tabActions } from "../tabs/TabBar";
import { paneContentStyle, PaneScroll } from "../tabs/PaneScroll";
import {
  canFollow,
  closeBeside,
  closeTabs,
  displayedPanes,
  follow,
  makeWindow,
  maxTabs,
  navigationPaneOf,
  openBeside as openInSide,
  openTab,
  pinnedPane,
  saveOffset,
  shownEntry,
  shownTab,
  stepHistory,
  swapPanes,
  togglePanePinned,
  updatePane,
  type Pane,
  type PaneId,
} from "../tabs/model";
import { Toast } from "../design/feedback";
import { UnavailableInspector } from "../design/InspectorSection";
import { InspectorPane } from "./InspectorPane";
import { builtins } from "../gallery/builtins.generated";
import { GutterBleed, GutterFrame, GutterInset } from "./GutterFrame";
import { TemplateGallery } from "../gallery/TemplateGallery";
import { supportsGallery } from "../gallery/creation";
import { useTemplateGallery } from "../gallery/useTemplateGallery";
import { SearchSheet } from "../search/SearchSheet";
import { useItemLinks } from "../search/useItemLinks";
import { confirmDismissTimerNotice, SidebarTimer, TimerFeedback, TimerSheet } from "../plugins/timer/core/TimerPanel";
import { canToggleTimer, trackedTimer } from "../plugins/timer/core/controller";
import { hasTimerTracking } from "../plugins/timer/tracking/remote";
import { useTimer } from "../plugins/timer/core/TimerProvider";
import { sharingClient } from "../sharing/client";
import { canReadShares, pageShareDestination, supportsSharing } from "../sharing/model";
import { SharingSheet } from "../sharing/SharingSheet";
import { SpaceSettingsSheet } from "../spaces/SpaceSettingsSheet";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ContextType, type ReactNode } from "react";
import { AccessibilityInfo, ActionSheetIOS, Alert, FlatList, Modal, Share, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { useIsFocused } from "@react-navigation/native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  NativeShell,
  NativeTabControl,
  collapsedSpaces,
  setSpaceCollapsed,
  copyShellLink,
  copyShellText,
  openShellWindow,
  smokeShellWidth,
  type NativeShellHandle,
  type ShellEvent,
} from "../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { notifications } from "../../modules/notifications";
import { presentationTarget } from "../notifications/delivery";
import { openNotificationTarget, useNotificationTarget } from "../notifications/navigation";
import { formatMentionDate } from "../reuse/tasks";
import { isTaskCommand } from "../tasks/model";
import { TasksView } from "../tasks/TasksView";
import { HomeView } from "../home/HomeView";
import { FeaturesContext, useFeatures, type Features } from "../features/context";
import { FeaturePlacePage } from "../features/FeaturePlacePage";
import { placeAt } from "../features/places";
import { reminderAccountAvailable } from "../notifications/reminder-source";
import { useReminderCount } from "../sidebar/useReminderCount";
import { askForThread } from "../discussion/asked";
import { Inbox } from "../notices/Inbox";
import type { NoticeTarget } from "../notices/model";
import { WatchBell } from "../notices/watching/WatchBell";
import { ViewWatchBell } from "../notices/watching/views/ViewWatchBell";
import { connection, partitionId } from "../connection/runtime";
import { accountKey, type AccountConnection, type ServerProfile } from "../connection/types";
import {
  breakpoints,
  colors,
  motion,
  hitTarget,
  layout,
  layoutClass as measureClass,
  pageTypeGlyph,
  paneArrangement,
  radius,
  syncStatus,
  space,
  typography,
  windowMinimum,
} from "../design/tokens";
import { useDiscussionInspector } from "../discussion/DiscussionInspector";
import { downloadTarget } from "./pageDownload";
import { usePageDownload, usePaneStatus } from "./usePageDownload";
import { ImportSheet, type ImportEntry } from "../import/ImportSheet";
import { countUnfinishedImports } from "../import/native";
import { importActions } from "../import/entries";
import { useImports } from "../import/useImports";
import { canDuplicateTypes, canEditPageTitle, canMovePage, hasDocumentBody, iconSchema, PAGE_TYPES } from "../reuse/sidebar";
import { IconPickerAnchor } from "../icons/IconPicker";
import { CustomIconImagesProvider } from "../icons/images";
import { useCustomIconLibrary } from "../icons/useCustomIcons";
import type { PageFrame } from "../sync/types";
import { nativePageId, openAccountDatabaseModel } from "../sync/native";
import { RetryParentFirst } from "../sync/engine";
import { storageRetryFailure } from "../policy/member-storage";
import { createSidebarRow } from "../database/writes";
import { usePluginCatalog } from "../plugins/usePluginCatalog";
import type { DatabaseRow } from "../reuse/database";
import { DatabasePage } from "../database/DatabasePage";
import { FileInkPage, SurfaceInkPage } from "../ink/pages";
import { drainInk } from "../ink/sync/runtime";
import { useSavedViews } from "../database/savedViews";
import { useWeekStart } from "../database/useWeekStart";
import { DatabaseRowPage } from "../database/DatabaseRowPage";
import { collectDatabaseFailures, describeDatabaseFailure, isRowFailure, relatedRowDiscardMessage, reviewCellReplacement, type DatabaseFailure } from "../database/notSent";
import { canEditCatalogRow } from "../database/writes";
import { PageLinksSection } from "../database/links/LinksSection";
import { LinkHostContext } from "../pageLinks/host";
import { linksOnServer } from "../pageLinks/wire";
import type { ShownPage } from "../pageLinks/replica";
import { atLeast } from "../reuse/sharing";
import { CatalogPagesContext } from "../document/linkedPages";
import { placeOf } from "../document/places";
import { DocumentReader } from "../document/read/DocumentReader";
import { PluginPage } from "../plugins/fallback/PluginPage";
import { fallbackPageType } from "../plugins/fallback/page";
import {
  buildSidebar,
  breadcrumb,
  canOrganize,
  currentCreatePlacement,
  dropPlacement,
  indexCatalog,
  insertAtEnd,
  moveDestinations,
  pageTitle,
  siblingKey,
  type Placement,
  type SidebarModel,
  type SidebarRow,
  type Target,
} from "../sidebar/model";
import { shortcutGrants } from "../sidebar/readAccess";
import { sidebarUpdate } from "../sidebar/updates";
import { openAdministration } from "../sidebar/administration";
import { useSidebarDownloads } from "../sidebar/downloads";
import { describeNotSent } from "../sidebar/notSent";
import type { NotSent } from "../sync/types";
import { useSendRefused } from "../sync/useSendRefused";
import { isCommentWrite } from "../sync/personal/commands";
import { useShortcutLayout } from "../account/preferences/sidebarShortcutLayout";
import { DEFAULT_APP_NAME } from "../reuse/i18n";
import { useSidebarBranding } from "../account/preferences/sidebarBranding";
import { bundledSidebarLogo, useSidebarLogo } from "../sidebar/useSidebarLogo";
import { useSidebarIcons } from "../sidebar/useSidebarIcons";
import { useReplicaSidebar } from "../sidebar/useReplicaSidebar";
import { ShellContext, type InspectorTab, type Shell, type ShellToolbarGroup } from "./context";
import { backDestination, canOpenTarget, columnModes, databaseRowParent, escapeShell, home, sameTarget, sidebarToggle } from "./state";
import { historyEntries, useRowTitles } from "./useRowTitles";

const PageAddLinkSheet = lazy(async () => ({ default: (await import("../pageLinks/AddLinks")).PageAddLinkSheet }));
const HeldArrangement = lazy(async () => ({ default: (await import("../database/presentation/HeldArrangement")).HeldArrangement }));

export { useShell } from "./context";

const smokeWidth = smokeShellWidth();
const testInference = inferenceTestEnabled(typeof __DEV__ !== "undefined" && __DEV__ === true, process.env.EXPO_PUBLIC_NIBLOFT_TEST_TEXT_INFERENCE);

type Props = {
  account: AccountConnection;
  /** Its data is locked until somebody decides what happens to its unsent work. */
  undecided?: boolean;
  server?: ServerProfile;
  hidden?: readonly string[];
  openAccount: () => void;
  openOffline: () => void;
};

function SavedSearchRefusalAnnouncement({ message }: { message: string }) {
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return null;
}

/** What the shell gives the views inside it: navigation, the catalog for links in comments, the account's custom icon images, and the features of its spaces. */
function ShellProviders({
  shell,
  pages,
  iconImages,
  wantIcons,
  links,
  features,
  children,
}: {
  shell: Shell;
  links: ContextType<typeof LinkHostContext>;
  pages: ContextType<typeof CatalogPagesContext>;
  iconImages: ReadonlyMap<string, string>;
  wantIcons: (values: Iterable<string | null | undefined>) => void;
  features: Features;
  children: ReactNode;
}) {
  const icons = useMemo(() => ({ images: iconImages, want: wantIcons }), [iconImages, wantIcons]);
  return (
    <ShellContext.Provider value={shell}>
      <CatalogPagesContext.Provider value={pages}>
        <CustomIconImagesProvider value={icons}>
          <LinkHostContext.Provider value={links}>
            <FeaturesContext.Provider value={features}>{children}</FeaturesContext.Provider>
          </LinkHostContext.Provider>
        </CustomIconImagesProvider>
      </CatalogPagesContext.Provider>
    </ShellContext.Provider>
  );
}

/** The title's icon: an emoji, or the image of a custom icon once it is cached or fetched; never a file a page names. */
function titleIcon(icon: string | null | undefined, images: ReadonlyMap<string, string | null>) {
  if (!icon) return icon;
  return images.get(icon) ?? (/^file:/i.test(icon) ? undefined : icon);
}

export function AppShell({ account, undecided, server, hidden, openAccount, openOffline }: Props) {
  const presentation = useAccountPresentation();
  const { scheme, t, locale } = presentation;
  const preferences = useAccountPreferences();
  const sceneKey = accountKey(account.identity);
  const windowSize = useWindowDimensions();
  const replica = useReplicaSidebar(account);
  const templates = useTemplateGallery(account, replica, server);
  const [showBrand] = useSidebarBranding(sceneKey);
  const [fullWidthShortcuts] = useShortcutLayout(sceneKey);
  const brandIcon = useSidebarLogo(account.identity.issuer, showBrand ? server?.descriptor.branding.logoUrl : null, replica.canPrefetch);
  const sidebarIcons = useSidebarIcons(sceneKey, account.identity.issuer, replica.canPrefetch);
  const { captures, supported: captureSupported } = useCaptures(replica.engine, server?.descriptor.operations, replica.offline);
  // Ink journalled for pages that are not open (after a relaunch or reconnecting) is sent once the account is online.
  useEffect(() => {
    if (replica.engine && !replica.offline) void drainInk(account.identity).catch(() => undefined);
  }, [replica.engine, replica.offline, replica.pending, account.identity]);
  const [search, setSearch] = useState(false);
  const [capture, setCapture] = useState<true | Capture>();
  const [heldArrangement, setHeldArrangement] = useState<{ id: string; databaseId: string }>();
  const closeHeldArrangement = useCallback(() => setHeldArrangement(undefined), []);
  const imports = useImports(account, server, replica);
  const [importEntry, setImportEntry] = useState<ImportEntry>();
  const importMenus = useMemo(() => importActions(imports.files, imports.csv, !imports.online, t), [imports.files, imports.csv, imports.online, t]);
  const { snapshot: timer, controller: timerController, selectReview: selectTimerReview, tracking: timerTracking } = useTimer();
  const [timerOpen, setTimerOpen] = useState(false);
  const [size, setSize] = useState({
    width: 0,
    pageWidth: 0,
    pageHeight: 0,
    inspectorWidth: 0,
    inspectorHeight: 0,
    compact: undefined as boolean | undefined,
  });
  const inferred = measureClass(size.width || windowSize.width);
  const layoutClass = size.compact === true ? "compact" : size.compact === false && inferred === "compact" ? "medium" : inferred;
  const [docked, setDocked] = useState(true);
  const [overlay, setOverlay] = useState(false);
  const [inspector, setInspector] = useState(false);
  const [coverPageId, setCoverPageId] = useState<string>();
  const [iconPageId, setIconPageId] = useState<string>();
  const [rowInspector, setRowInspector] = useState<{ databaseId: string; rowId: string; /** The page that shows it in a section. */ on?: string }>();
  const [databaseViews, setDatabaseViews] = useSavedViews(account.identity);
  const [databaseFailures, setDatabaseFailures] = useState<ReadonlyMap<string, DatabaseFailure>>(() => new Map());
  const [inspectorTabs, setInspectorTabs] = useState<Record<string, string>>({});
  const [registeredInspectors, setRegisteredInspectors] = useState<ReadonlyMap<string, readonly InspectorTab[]>>(() => new Map());
  const [toolbarGroups, setToolbarGroups] = useState<ReadonlyMap<string, ShellToolbarGroup>>(() => new Map());
  const nativeShell = useRef<NativeShellHandle>(null);
  const sentModel = useRef<SidebarModel | undefined>(undefined);
  const updates = useRef(Promise.resolve());
  const [focus, setFocus] = useState(false);
  const [windowTabs, setWindowTabs] = useState(makeWindow);
  const [compact, setCompact] = useState({ page: false, version: 0 });
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [restored, setRestored] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<{ snapshot?: string }>();
  const [notice, setNotice] = useState(0);
  const [pendingPage, setPendingPage] = useState<{ id: string; pane: PaneId }>();
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set(collapsedSpaces(sceneKey)));
  const [sharingTarget, setSharingTarget] = useState<{ id: string; /** Opened with the inspector's own button. */ inspector?: boolean }>();
  const spaceTransition = preferences.beforeAccountChange;
  const [spaceSettings, setSpaceSettings] = useState<{ id?: string }>();
  const [move, setMove] = useState<PageFrame>();
  const [query, setQuery] = useState("");
  const [scrollVersion, setScrollVersion] = useState<Record<PaneId, number>>({ main: 0, side: 0 });
  const [renameId, setRenameId] = useState<string>();
  const catalogReady = replica.catalogReady && canRestoreScene(account);
  const catalog = useMemo(() => indexCatalog(replica.tree), [replica.tree]);
  const features = useFeatures(replica.engine, replica.tree);
  const documentRecovery = useMemo(() => new Set(replica.tree.documentRecovery), [replica.tree.documentRecovery]);
  const navigation = useMemo(() => catalogNavigation(windowTabs, catalogReady, (id) => catalog.pages.has(id), documentRecovery),
    [catalog, catalogReady, windowTabs, documentRecovery]);
  const { focused: focusedPane } = navigation;
  const main = shownEntry(navigation.main).target;
  const side = navigation.side && shownEntry(navigation.side).target;
  const currentPane = navigation[focusedPane] ?? navigation.main;
  const history = shownTab(currentPane);
  const selected = history.entries[history.current]!.target;
  const rowTitle = useRowTitles(account.identity, navigation, catalog.pages, t);
  const weekStartsOn = useWeekStart(account.identity, replica.canPrefetch);
  useEffect(() => {
    let current = true;
    if (replica.held.some(isRowFailure)) {
      void openAccountDatabaseModel(account.identity)
        .then((model) => collectDatabaseFailures(model, replica.held))
        .then(
          (details) => {
            if (current) setDatabaseFailures(details);
          },
          () => {
            if (current) setDatabaseFailures(new Map());
          },
        );
    } else setDatabaseFailures(new Map());
    return () => {
      current = false;
    };
  }, [account.identity, replica.held]);
  const page = selected.type === "page" ? catalog.pages.get(selected.id) : undefined;
  const selectedWorkspace = page?.workspaceId;
  useEffect(() => {
    if (selectedWorkspace) replica.engine?.selectWorkspace?.(selectedWorkspace);
  }, [replica.engine, selectedWorkspace]);
  const paneLayout = side && paneArrangement(size.pageWidth, size.pageHeight);
  const visiblePanes = displayedPanes(navigation, !!paneLayout && layoutClass !== "compact");
  const showingBoth = visiblePanes.length === 2;
  const pinned = pinnedPane(navigation, showingBoth);
  const savedActivity = useMemo(
    () =>
      sceneActivity(
        sceneKey,
        {
          navigation,
          docked,
          inspector,
          inspectorTabs,
          expanded: [...opened],
          collapsed: [...closed].filter((id) => !id.startsWith("space:")),
          compactPage: compact.page,
          focus,
        },
        { catalogReady, restored, pendingRestore: !!pendingRestore },
      ),
    [sceneKey, navigation, docked, inspector, inspectorTabs, opened, closed, compact.page, focus, catalogReady, restored, pendingRestore],
  );
  useLayoutEffect(() => {
    const restoredScene = prepareSceneRestore(pendingRestore, sceneKey, catalogReady, (id) => catalog.pages.has(id), documentRecovery);
    if (!restoredScene) return;
    const { saved } = restoredScene;
    if (saved) {
      const state = saved.state;
      setWindowTabs(state.navigation);
      setDocked(state.docked);
      setInspector(state.inspector);
      setInspectorTabs(state.inspectorTabs);
      setOpened(new Set(state.expanded));
      // An older window snapshot must not override a more recent account preference.
      setClosed((current) => new Set([...current, ...state.collapsed.filter((id) => !id.startsWith("space:"))]));
      setFocus(state.focus);
      setCompact(({ version }) => ({ page: state.compactPage, version: version + 1 }));
      if (saved.removed) setNotice((count) => count + 1);
    }
    setPendingRestore(undefined);
    setRestored(true);
  }, [pendingRestore, catalogReady, sceneKey, catalog, documentRecovery]);
  useLayoutEffect(() => {
    if (navigation === windowTabs) return;
    setWindowTabs(navigation);
    setNotice((count) => count + 1);
  }, [navigation, windowTabs]);
  useEffect(() => {
    if (!notice) return;
    AccessibilityInfo.announceForAccessibility(t("mobileCommands.pageRemoved"));
    const timer = setTimeout(() => setNotice(0), motion.toast);
    return () => clearTimeout(timer);
  }, [notice, t]);
  const { guest, sidebarGuest, signedGuest } = replica;
  const readable = useMemo(() => {
    const { home } = shortcutGrants(replica.tree.sidebar, catalog.pages, signedGuest || replica.tree.grantsPending);
    return { home: !!home };
  }, [replica.tree, catalog.pages, signedGuest]);
  const sharedHome = guest && !readable.home;
  const allowDiscovery = !sidebarGuest;
  const canShowBacklinks = (frame: PageFrame) => frame.id !== replica.tree.sidebar?.homePageId;
  /** As in the browser: of Home and of a database there is no section "Links", and an item has its own. */
  const takesLinks = (frame: PageFrame) => frame.kind === "page" && frame.id !== replica.tree.sidebar?.homePageId;
  const canLink = (frame: PageFrame) => atLeast(frame.role, "editor") && !frame.locked;
  const [addingLink, setAddingLink] = useState<{ pageId: string; first: "page" | "web" }>();
  // An item that the catalog doesn't list, but its database: it has comments and backlinks as any page.
  const item = selected.type === "page" && !page ? databaseRowParent(selected, undefined) && selected.id : undefined;
  const inspectedPage = page ? (canShowBacklinks(page) ? page.id : undefined) : item;
  // A page or an item, as on the web: no database, nor the home page, nor what the server hasn't got yet.
  const watchable = inspectedPage && page?.kind !== "database" &&
    !replica.pending.some(({ target, type }) => target === inspectedPage && (type === "page.create" || type === "row.create")) ? inspectedPage : undefined;
  const inspectorType = page ? (page.kind === "database" ? "database" : (page.pageType ?? "document")) : item ? "document" : "destination";
  const registeredTabs = registeredInspectors.get(inspectorType);
  const discussionTab = useDiscussionInspector(
    account.identity,
    (!!page || !!item) && server?.descriptor.operations.personal?.commentPages === true,
    page?.kind === "database",
  );
  const tabs = useMemo(() => {
    if (!discussionTab) return registeredTabs;
    const expanded = new Map(registeredTabs?.map((tab) => [tab.id, tab]));
    if (!expanded.has("comments")) expanded.set("comments", discussionTab);
    return [...expanded.values()];
  }, [registeredTabs, discussionTab]);
  const inspectorTabItems = inspectedPage ? [...(tabs ?? []), { id: "backlinks", title: t("mobileDiscovery.backlinks") }] : tabs;
  const activeTab = inspectorTabItems?.find(({ id }) => id === inspectorTabs[inspectorType]) ?? inspectorTabItems?.[0];
  const tab = activeTab?.id ?? inspectorTabs[inspectorType];
  const InspectorContent = tabs?.find(({ id }) => id === tab)?.Content;
  const inspectedRow = selected.type === "page" && (rowInspector?.on ?? rowInspector?.databaseId) === selected.id ? rowInspector : undefined;
  const commands = server?.descriptor.operations.commands?.pages === true;
  const sidebarCommands = server?.descriptor.operations.commands?.sidebar === true;
  const trashSupported = server?.descriptor.operations.catalog?.trash === true && server?.descriptor.operations.catalog?.sidebarExtras === true;
  const tasksSupported = server?.descriptor.operations.personal?.tasks === true;
  const pageEdits = replica.engine && PageActions.for(replica.engine);
  const operations = server?.descriptor.operations;
  const iconLibrary = useCustomIconLibrary({
    identity: account.identity,
    account: sceneKey,
    enabled: operations?.assets?.customIcons === true,
    online: replica.canPrefetch,
  });
  // Cached custom icons first. A row on screen asks for its icon: the library fetches and keeps the ones it lists, the
  // sidebar fetches any other while online.
  const rowIcons = useMemo(
    () => (iconLibrary.images.size ? new Map([...sidebarIcons.icons, ...iconLibrary.images]) : sidebarIcons.icons),
    [sidebarIcons.icons, iconLibrary.images],
  );
  // The open page's icon is drawn in the navigation bar title.
  const wantIcons = iconLibrary.want;
  const titleIconValue = page?.icon;
  useEffect(() => {
    wantIcons([titleIconValue]);
  }, [titleIconValue, wantIcons]);
  const gallery = useMemo(
    () => operations?.assets?.coverGallery && coverGallery(connection.forAccount(account.identity)) || undefined,
    [account.identity, operations?.assets?.coverGallery],
  );
  const coverPage = coverPageId && catalog.pages.get(coverPageId);
  const iconPage = iconPageId ? catalog.pages.get(iconPageId) : undefined;
  const isFocused = useIsFocused();
  const [openInference, setOpenInference] = useState<string>();
  const aiScope = inferenceScope(
    sceneKey,
    replica.authorization,
    page,
    page && catalog.spaces.get(page.workspaceId)?.role,
    testInference &&
      isFocused &&
      catalogReady &&
      !replica.sidebarGuest &&
      !replica.tree.grantsPending &&
      !replica.error &&
      !account.recoveryPending &&
      !account.deletionIntent &&
      (account.state === "online" || account.state === "offline" || account.state === "connecting") &&
      !!page &&
      !documentRecovery.has(page.id),
  );
  const inferenceAction = aiScope && replica.canPrefetch ? "inference:" + aiScope : undefined;
  useLayoutEffect(() => {
    if (openInference && openInference !== aiScope) setOpenInference(undefined);
  }, [openInference, aiScope]);
  const loadTrash = useCallback(
    async (cursor: Parameters<NonNullable<typeof replica.engine>["loadTrash"]>[0]) => replica.engine?.loadTrash(cursor),
    [replica.engine],
  );
  const titleMenu = page
    ? headerMenu(
        {
          page,
          t,
          editable: canOrganize(catalog.spaces.get(page.workspaceId)),
          pageCommands: commands,
          sidebarCommands: !!pageEdits && sidebarCommands,
          starred: replica.tree.favorites.some(({ id }) => id === page.id),
          home: page.id === replica.tree.sidebar?.homePageId,
          creatable: server?.descriptor.pageTypes.creatable ?? [],
          imports: importMenus.pages.get(page.id),
        },
        page.parentId ? catalog.pages.get(page.parentId) : undefined,
        pageEdits ? operations : undefined,
      ).filter(({ id }) => visiblePageAction(id, replica.offline))
    : [];
  // Web links and pages are first added from the page's menu: the section shows once there is one.
  if (page && takesLinks(page) && canLink(page) && replica.engine?.supportsPageLinks())
    titleMenu.push({ id: "link.page", title: t("links.pageAdd"), group: 1 }, { id: "link.web", title: t("links.webAdd"), group: 1 });
  if (inferenceAction) titleMenu.push({ id: inferenceAction, title: t("inference.title"), group: 1 });
  const sharing = supportsSharing(server?.descriptor.operations);
  const sharingPage = sharing && sharingTarget ? catalog.pages.get(sharingTarget.id) : undefined;
  const shareClient = useMemo(() => sharingClient(connection.forAccount(account.identity).request), [account.identity]);
  const syncSharing = useCallback(async () => {
    await replica.engine?.sync();
  }, [replica.engine]);
  const sharingSheet = sharingPage && canReadShares(sharingPage.role) && replica.engine && (
    <SharingSheet
      // The page's bell beside it has the page's ID as its key.
      key={"sharing:" + sharingPage.id}
      pageId={sharingPage.id}
      accountId={account.identity.userId}
      title={pageTitle(sharingPage, t)}
      permission={{ role: sharingPage.role, guest, online: replica.canPrefetch }}
      client={shareClient}
      cache={replica.engine.sharing}
      sync={syncSharing}
      close={() => setSharingTarget(undefined)}
    />
  );
  const types = useMemo(() => PAGE_TYPES.filter((type) => server?.descriptor.pageTypes.creatable.includes(type)), [server]);
  const rowTypes = useMemo(() => types.filter((type) => type === "file" || operations?.commands?.rows), [types, operations]);
  const plugins = usePluginCatalog();
  const filePages = useFilePages(replica.engine, replica.tree.fileCreates, replica.offline, t, focusedPane, ensureExpanded, setPendingPage, operations?.commands?.offlineFile === true);
  function openSharing(frame: PageFrame, inspector = false) {
    const destination = pageShareDestination(frame.role, guest, sharing);
    if (destination === "private") setSharingTarget({ id: frame.id, inspector });
    if (destination === "link") void Share.share({ url: account.identity.issuer + "/page/" + encodeURIComponent(frame.id) }).catch(() => undefined);
  }

  const count = replica.pending.length;
  const sendRefused = useSendRefused(replica.engine);
  // Opening the runtime also resumes attachments kept on this iPad after a relaunch.
  const fileCells = useFileCellRuntime(account.identity, useFileCellsSupported(account.identity));
  const refusedFiles = useRefusedFiles(fileCells);
  const refusedFileChanges = useRefusedFileChanges(fileCells);
  // Refused cell edits that add a kept file are listed with the file, offering Add again instead of Replace.
  const heldFiles = useHeldFileEdits(account.identity, fileCells);
  const refusedMarks = useRefusedMarks(account.identity);
  const refusedInk = useRefusedInk(account.identity);
  const failed = replica.held.length + documentRecovery.size + refusedFiles.length + refusedFileChanges.length + refusedMarks.marks.length + refusedInk.entries.length;
  const statusStyle = failed ? syncStatus.failed : replica.offline ? syncStatus.offline : syncStatus.syncing;
  const status = failed
    ? t("offline.failed", { count: failed })
    : replica.offline
      ? count
        ? t("offline.pending", { count })
        : t("offline.label")
      : count
        ? sendRefused
          ? t("sync.refused")
          : t("sync.pending", { count })
        : captures.length || replica.locked
          ? t("mobileSidebar.changesNotSent")
          : undefined;
  const badges = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { target } of replica.pending) counts.set(target, (counts.get(target) ?? 0) + 1);
    return JSON.stringify(Object.fromEntries(Array.from(counts, ([id, count]) => [id, t("sync.pending", { count })])));
  }, [replica.pending, t]);
  const model = useMemo(
    () =>
      buildSidebar({
        tree: replica.tree,
        importActions: importMenus,
        t,
        open: opened,
        closed,
        guest: sidebarGuest,
        readable,
        account: replica.profile?.name ?? account.displayName ?? t("account.title"),
        avatar: replica.avatar,
        icons: rowIcons,
        version: server?.descriptor.version,
        status,
        timer: timer.enabled,
        shortcutOrder: preferences.view.preferences.shortcutOrder,
        commands,
        sidebarCommands,
        trash: trashSupported,
        creatable: types,
        rowTypes,
        hidden,
        features,
      }),
    [
      features,
      replica.tree,
      t,
      opened,
      closed,
      replica.profile,
      account.displayName,
      replica.avatar,
      rowIcons,
      server,
      status,
      timer.enabled,
      preferences.view.preferences.shortcutOrder,
      commands,
      sidebarCommands,
      trashSupported,
      types,
      rowTypes,
      hidden,
      sidebarGuest,
      readable,
      importMenus,
    ],
  );
  const rows = useMemo(() => new Map(model.rows.map((row) => [row.id, row])), [model]);
  const downloads = useSidebarDownloads(t);
  const reminderCount = useReminderCount(rows.has("reminders") && reminderAccountAvailable(account.identity) ? replica.engine : undefined);
  useEffect(() => {
    const view = nativeShell.current;
    if (!view) return;
    updates.current = updates.current.then(async () => {
      if (view !== nativeShell.current) return;
      const update = sidebarUpdate(sentModel.current, model);
      if (!update) return;
      try {
        await view.applySidebar(JSON.stringify(update));
        sentModel.current = model;
      } catch {
        sentModel.current = undefined;
      }
    });
  }, [model]);
  // Measure the split without either column so closing one can reveal both panes.
  const split = !!side && layoutClass !== "compact" && !!paneArrangement(size.width || windowSize.width, size.pageHeight);
  const immersive = focus || (split && !inspector);
  const modes = columnModes(layoutClass, docked, overlay, inspector, immersive);
  useEffect(() => {
    replica.edits?.forgetMissing(catalog.pages);
  }, [replica.edits, catalog]);

  function prime(target: Target) {
    const frame = target.type === "page" ? catalog.pages.get(target.id) : undefined;
    if (frame?.role === "full" && frame.id !== replica.tree.sidebar?.homePageId && replica.canPrefetch && sidebarCommands) {
      replica.engine?.prioritizePageAction(frame.id);
    }
    if (frame && frame.role !== "viewer" && replica.canPrefetch && commands) {
      void replica.edits?.prime(frame).catch(() => undefined);
    }
  }

  function compactPage(value: boolean) {
    setCompact(({ version }) => ({ page: value, version: version + 1 }));
  }

  function go(target: Target, keepFocus = false, wanted = focusedPane) {
    if (!canOpenTarget(target, allowDiscovery)) return;
    if (target.type === "destination") {
      if (target.id === "search") return setSearch(true);
      if (target.id === "capture") {
        if (!guest) setCapture(true);
        return;
      }
      if (target.id === "account") return openAccount();
      if (target.id === "newSpace") {
        if (!sidebarGuest) setSpaceSettings({});
        return;
      }
      if (target.id === "offline") return openOffline();
      if (target.id === "administration") return openAdministration(account.identity.issuer, t);
      if (target.id === "logout") {
        void countUnfinishedImports(account.identity)
          .then((count) =>
            Alert.alert(
              t("auth.logout"),
              [t("offline.confirmSignOut"), count ? t("mobileImport.discardOnAccountEnd", { count }) : undefined].filter(Boolean).join("\n\n"),
              [
                { text: t("common.cancel"), style: "cancel" },
                {
                  text: t("auth.logout"),
                  style: "destructive",
                  onPress: () => {
                    void connection.signOut(account.identity).catch(editError);
                  },
                },
              ],
            ),
          )
          .catch(editError);
        return;
      }
    }
    // A pinned pane is not the one that changes: the other one is, and it becomes the pane in use.
    const pane = navigationPaneOf(navigation, showingBoth, wanted, target);
    if (!canFollow(navigation[pane] ?? navigation.main, target)) return announceTabLimit();
    if (sameTarget(target, shownEntry(navigation[pane] ?? navigation.main).target)) {
      setScrollVersion((previous) => ({ ...previous, [pane]: previous[pane] + 1 }));
    }
    prime(target);
    setWindowTabs((state) => ({ ...updatePane(state, pane, (current) => follow(current, target)), ...(pane !== wanted && { focused: pane }) }));
    if (!keepFocus) {
      setOverlay(false);
      compactPage(true);
    }
  }

  function back(offset: number, collapse = false) {
    // The history of a pinned pane does not move.
    if (pinned === focusedPane) return;
    if (collapse && offset < 0 && backDestination(history.current, layoutClass, compact.page) === "sidebar") {
      compactPage(false);
      return;
    }
    setWindowTabs((state) => updatePane(state, state.focused, (pane) => stepHistory(pane, offset)));
    compactPage(true);
  }

  function changePane(pane: PaneId, change: (pane: Pane) => Pane) {
    setWindowTabs((state) => ({ ...updatePane(state, pane, change), focused: pane }));
    compactPage(true);
  }

  function announceTabLimit() {
    // UIKit announces the alert even when the sidebar is covering the pane.
    Alert.alert(t("mobileCommands.tabLimit", { count: maxTabs }));
  }

  function newTab(pane = focusedPane, target = home, after?: string) {
    if ((navigation[pane] ?? navigation.main).tabs.length >= maxTabs) return announceTabLimit();
    prime(target);
    setOverlay(false);
    changePane(pane, (current) => openTab(current, target, after));
    setWindowTabs((state) => ({ ...state, visible: true }));
  }

  function closeTab() {
    changePane(focusedPane, (pane) => closeTabs(pane, [pane.active]));
  }

  function setSidebar(visible: boolean) {
    const change = sidebarToggle(layoutClass, visible, { focus, split, inspector });
    if (change.page !== undefined) compactPage(change.page);
    if (change.overlay !== undefined) setOverlay(change.overlay);
    if (change.docked !== undefined) setDocked(change.docked);
    if (change.inspector !== undefined) setInspector(change.inspector);
  }

  function openBeside(target: Target, pane: PaneId = "side") {
    if (!canOpenTarget(target, allowDiscovery)) return;
    if (navigation.side && !canFollow(navigation[pane]!, target)) return announceTabLimit();
    prime(target);
    setWindowTabs((state) => openInSide(state, target, pane));
    setOverlay(false);
    setInspector(false);
    compactPage(true);
  }

  function showInspector(name?: string) {
    if (name) {
      setRowInspector(undefined);
      setInspectorTabs((previous) => ({ ...previous, [inspectorType]: name }));
    }
    setInspector(true);
    setOverlay(false);
  }

  // A notice about a comment opens the comments beside its page, once the page is the one in use.
  const [noticeThread, setNoticeThread] = useState<string>();
  function openNotice({ pageId, databaseId, threadId }: NoticeTarget, wanted = focusedPane) {
    if (threadId) askForThread(pageId, threadId);
    go({ type: "page", id: pageId, databaseId }, false, wanted);
    setNoticeThread(threadId && pageId);
  }
  useEffect(() => {
    if (!noticeThread) return;
    setNoticeThread(undefined);
    if (selected.type === "page" && selected.id === noticeThread && discussionTab) handlers.current.showInspector("comments");
  }, [noticeThread, selected, discussionTab]);

  const { openItem, sheet: itemChoice } = useItemLinks({
    identity: account.identity,
    engine: replica.engine,
    offline: replica.offline,
    supported: server?.descriptor.operations.database?.itemKeys === true,
    spaces: useMemo(() => new Map(catalog.spaces.size > 1 ? [...catalog.spaces.values()].map(({ id, name }) => [id, name]) : []), [catalog.spaces]),
    // Another page, tab or pane, the page list of a narrow window, or a screen over the shell.
    place: JSON.stringify([isFocused, compact.page, focusedPane, history.id, selected.type, selected.id]),
    open: ({ id, databaseId }) => go({ type: "page", id, databaseId }),
  });
  const handlers = useRef({ go, openNotice, openBeside, back, setSidebar, showInspector, swap, focusOther, pin, openLinked, send: replica.send });
  const notificationTarget = useNotificationTarget();
  // What the sections with a page's links take from the shell.
  const linkHost = useMemo(
    () =>
      replica.engine && {
        engine: replica.engine,
        ask: (pageId: string) => linksOnServer(connection, account.identity, pageId),
        home: replica.tree.sidebar?.homePageId ?? undefined,
        online: replica.canPrefetch,
        send: () => handlers.current.send(),
        open: (entry: ShownPage) => handlers.current.openLinked(entry),
      },
    [replica.engine, account.identity, replica.tree.sidebar?.homePageId, replica.canPrefetch],
  );
  const mainStatus = usePaneStatus(visiblePanes.includes("main") ? main : undefined);
  const sideStatus = usePaneStatus(visiblePanes.includes("side") ? side : undefined);
  const offlinePage = usePageDownload({
    account,
    visible: isFocused && restored && !pendingRestore && catalogReady && !replica.tree.grantsPending && !replica.error,
    target: downloadTarget(selected, catalog.pages, replica.tree.sidebar, signedGuest === true),
    tree: replica.tree,
    signedGuest,
    signed: replica.signed,
    grantsCurrent: replica.grantsCurrent,
    pane: focusedPane,
    tab: history.id,
    entry: selected,
    title: targetTitle(selected),
    locale,
    t,
    openOffline,
  });
  useEffect(() => {
    openNotificationTarget(
      notificationTarget,
      account,
      isFocused && restored && catalogReady,
      () => setSpaceSettings(undefined),
      (id) => handlers.current.go({ type: "page", id }),
      spaceTransition.current ?? undefined,
      openItem,
      (target) => handlers.current.openNotice(target),
    );
  }, [account, catalogReady, isFocused, notificationTarget, openItem, restored, spaceTransition]);
  useEffect(() => {
    if (!notifications || !isFocused) return;
    let active = true;
    void partitionId(account.identity)
      .then((partition) => {
        if (!active) return;
        const targets = [main, side].flatMap((target) => (target?.type === "page" ? [presentationTarget(partition, target.id)] : []));
        return notifications?.setSuppressed(targets);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      void notifications?.setSuppressed([]).catch(() => undefined);
    };
  }, [account.identity, isFocused, main, side]);

  function swap() {
    setWindowTabs(swapPanes);
  }
  function pin(pane = focusedPane) {
    const next = pinned === pane ? undefined : pane;
    setWindowTabs((state) => togglePanePinned(state, pane));
    AccessibilityInfo.announceForAccessibility(t(next ? "split.unpinHint" : "split.pinHint"));
  }
  function focusOther() {
    setWindowTabs((state) => (state.side ? { ...state, focused: state.focused === "main" ? "side" : "main" } : state));
  }
  useEffect(() => {
    if (!pendingPage || !catalog.pages.has(pendingPage.id)) return;
    handlers.current.go({ type: "page", id: pendingPage.id }, false, pendingPage.pane);
    setPendingPage(undefined);
  }, [catalog, pendingPage]);
  useLayoutEffect(() => {
    handlers.current = { go, openNotice, openBeside, back, setSidebar, showInspector, swap, focusOther, pin, openLinked, send: replica.send };
  });
  const registerInspector = useCallback((type: string, tabs: readonly InspectorTab[]) => {
    setRegisteredInspectors((previous) => new Map(previous).set(type, tabs));
    return () =>
      setRegisteredInspectors((previous) => {
        if (previous.get(type) !== tabs) return previous;
        const next = new Map(previous);
        next.delete(type);
        return next;
      });
  }, []);
  const registerToolbar = useCallback((group: ShellToolbarGroup) => {
    setToolbarGroups((previous) => new Map(previous).set(group.id, group));
    return () =>
      setToolbarGroups((previous) => {
        if (previous.get(group.id) !== group) return previous;
        const next = new Map(previous);
        next.delete(group.id);
        return next;
      });
  }, []);
  const sidebarVisible = modes.sidebar === "docked" || modes.sidebar === "overlay" || (modes.sidebar === "stack" && !compact.page);
  const inspectorVisible = modes.inspector !== "closed";
  const canBack = pinned !== focusedPane && backDestination(history.current, layoutClass, compact.page) !== undefined;
  const canForward = pinned !== focusedPane && history.current < history.entries.length - 1;
  const shell: Shell = useMemo(
    () => ({
      layoutClass,
      target: selected,
      open: (target, options) => (options?.beside ? handlers.current.openBeside(target) : handlers.current.go(target)),
      openItem,
      canBack,
      canForward,
      back: () => handlers.current.back(-1),
      forward: () => handlers.current.back(1),
      sidebar: { visible: sidebarVisible, show: () => handlers.current.setSidebar(true), hide: () => handlers.current.setSidebar(false) },
      inspector: {
        visible: inspectorVisible,
        show: (name) => handlers.current.showInspector(name),
        hide: () => setInspector(false),
        tab,
        register: registerInspector,
      },
      registerToolbar,
      focus: { active: focus, enter: () => setFocus(true), exit: () => setFocus(false) },
      panes: {
        openBeside: (target) => handlers.current.openBeside(target),
        close: () => {
          setWindowTabs(closeBeside);
        },
        swap: () => handlers.current.swap(),
        focusOther: () => handlers.current.focusOther(),
        pin: () => handlers.current.pin(),
      },
      focusedPane,
      pinnedPane: pinned,
    }),
    [layoutClass, selected, openItem, canBack, canForward, sidebarVisible, inspectorVisible, tab, registerInspector, registerToolbar, focus, focusedPane, pinned],
  );

  function toggle(row: SidebarRow) {
    if (row.kind === "section" && row.workspaceId) return changeSpace(row.id, row.expanded);
    const update = (current: ReadonlySet<string>) => {
      const next = new Set(current);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    };
    (row.kind === "section" ? setClosed : setOpened)(update);
  }

  function changeSpace(id: string, collapsed: boolean) {
    if (!collapsed && id.startsWith("space:")) replica.engine?.selectWorkspace?.(id.slice("space:".length));
    setSpaceCollapsed(sceneKey, id, collapsed);
    setClosed((previous) => {
      if (previous.has(id) === collapsed) return previous;
      const next = new Set(previous);
      if (collapsed) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function ensureExpanded(id: string) {
    if (id.startsWith("space:")) return changeSpace(id, false);
    setOpened((previous) => new Set(previous).add(id));
  }

  function editError(error?: unknown) {
    Alert.alert(t(error instanceof RetryParentFirst ? error.key : failureKey(error)));
  }

  /** A Retry of work a storage limit refused sends nothing when the server can't be asked first. */
  function retryError(error: unknown) {
    if (!(error instanceof ConnectionError)) return editError(error);
    // A sync locks the work if the person can no longer edit there.
    if (error.code === "forbidden") replica.send();
    Alert.alert(t(storageRetryFailure(error)));
  }

  function rename(source: PageFrame, title: string) {
    if (!commands || source.locked || (source.role !== "full" && source.role !== "editor")) return;
    void replica.edits
      ?.rename(source, title, !replica.offline)
      .then((result) => (result === "needsRevision" ? Alert.alert(t("mobileSidebar.needsRevision")) : replica.send()))
      .catch(editError);
  }

  function runPageAction(action: string, source: PageFrame) {
    switch (action) {
      case "favorite.add":
      case "favorite.remove":
        void pageEdits
          ?.favorite(source.id, action === "favorite.add")
          .then(replica.send)
          .catch(editError);
        return;
      case "favoriteEarlier":
      case "favoriteLater":
        void pageEdits
          ?.reorder(source.id, action === "favoriteEarlier" ? -1 : 1)
          .then(replica.send)
          .catch(editError);
        return;
      case "page.setIcon":
        setIconPageId(source.id);
        return;
      case "page.setCover":
        setCoverPageId(source.id);
        return;
      case "row.duplicate":
        if (source.parentId) duplicateRow(source.id, source.parentId, source.title);
        return;
      case "page.duplicate":
        void pageEdits?.duplicate(source.id, nativePageId()).then(replica.send).catch(editError);
        return;
      case "page.trash":
        Alert.alert(t("page.trash"), t("mobilePageActions.confirmTrash", { title: pageTitle(source, t) }), [
          { text: t("common.cancel"), style: "cancel" },
          {
            text: t("page.trash"),
            style: "destructive",
            onPress: () => {
              void pageEdits
                ?.trash(source.id, !replica.offline)
                .then((result) => {
                  if (result === "queued" && selected.type === "page" && selected.id === source.id) go({ type: "destination", id: "home" });
                  finishLifecycle(result);
                })
                .catch(editError);
            },
          },
        ]);
        return;
    }
  }

  function changeIcon(source: PageFrame, icon: string | null) {
    if (!iconSchema.safeParse(icon).success) return editError();
    void pageEdits?.setIcon(source, icon, !replica.offline).then(finishLifecycle).catch(editError);
  }

  function duplicateRow(id: string, databaseId: string, title: string) {
    void pageEdits?.duplicateRow(id, databaseId, nativePageId(), title).then(async () => {
      if (replica.offline || !replica.engine) return;
      if ((await replica.engine.sync()).phase === "idle") {
        const model = await openAccountDatabaseModel(account.identity);
        await model.refreshForViewing({ databaseId });
      }
    }).catch(editError);
  }

  function finishLifecycle(result: LifecycleResult) {
    if (result === "queued" || result === "refreshTrash") replica.send();
    if (result !== "queued" && result !== "unchanged") Alert.alert(t(lifecycleMessages[result]));
  }

  function sendCover(result: LifecycleResult) {
    if (result === "queued") replica.send();
    return result;
  }

  function restorePage(entry: MobileCatalogTrashedPage) {
    void pageEdits?.restore(entry, !replica.offline).then(finishLifecycle).catch(editError);
  }

  function moved(source: PageFrame, placement: Placement) {
    if (!commands || !canMovePage(source.kind, source.role) || !canOrganize(catalog.spaces.get(source.workspaceId)) || source.id === replica.tree.sidebar?.homePageId) return;
    const destination = insertAtEnd(catalog, source, placement);
    const queue = () => {
      void replica.edits
        ?.move(source, destination, !replica.offline)
        .then((result) => {
          if (result === "needsRevision") Alert.alert(t("mobileSidebar.needsRevision"));
          if (result !== "queued") return;
          ensureExpanded("space:" + placement.workspaceId);
          if (placement.parentId) ensureExpanded("page:" + placement.parentId);
          setMove(undefined);
          replica.send();
        })
        .catch(() => Alert.alert(t("mobileSidebar.moveFailed")));
    };
    if (source.workspaceId === placement.workspaceId) return queue();
    const space = catalog.spaces.get(placement.workspaceId);
    if (!space) return;
    Alert.alert(
      t("page.moveSpaceTitle", { space: space.name }),
      t("page.moveSpaceJoins", { space: space.name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        { text: t("page.moveSpaceButton"), onPress: queue },
      ],
    );
  }

  function reorder(source: PageFrame, offset: number) {
    const parentId = source.parentId;
    const peers = catalog.siblings.get(siblingKey(source.workspaceId, source.tree?.parentId ?? null))?.filter((item) => item.parentId === parentId) ?? [];
    const current = peers.findIndex(({ id }) => id === source.id);
    const index = current + offset;
    if (current >= 0 && index >= 0 && index < peers.length) moved(source, { workspaceId: source.workspaceId, parentId, index });
  }

  function create(placement: Placement, type: "document" | "notebook" | "whiteboard" | "file") {
    const { workspaceId, parentId } = placement;
    const parent = parentId ? catalog.pages.get(parentId) : undefined;
    if (type === "file") {
      if (!types.includes("file") || guest) return;
      if (parentId ? !parent || !writableParent(parent) : !canOrganize(catalog.spaces.get(workspaceId))) return;
      return void filePages.pick(parent?.kind === "database" ? { workspaceId, databaseId: parent.id } : { workspaceId, parentId });
    }
    if (parent?.kind === "database") {
      if (guest || !writableParent(parent) || !rowTypes.includes(type)) return;
      void openAccountDatabaseModel(account.identity)
        .then((model) =>
          createSidebarRow(model, parent.id, type, account.identity.userId, weekStartsOn, nativePageId, {
            online: replica.canPrefetch,
            viewId: databaseViews[parent.id],
            plugins,
          }),
        )
        .then((id) => {
          if (!id) return Alert.alert(t("mobileSidebar.notDownloaded"));
          replica.send();
          openDatabaseRow(parent.id, id);
        })
        .catch(editError);
      return;
    }
    const id = nativePageId();
    void replica.edits
      ?.create({ id, workspaceId: placement.workspaceId, parentId: placement.parentId, title: "", pageType: type, linkInParent: true,
        ...(type === "notebook" && operations?.commands?.offlineNotebook && { initialSheetId: id }),
      })
      .then(() => {
        ensureExpanded("space:" + placement.workspaceId);
        if (placement.parentId) ensureExpanded("page:" + placement.parentId);
        setPendingPage({ id, pane: focusedPane });
        replica.send();
      })
      .catch(editError);
  }

  const galleryPlacement = supportsGallery(operations?.commands, true);
  const gallerySpaces = templates.creation?.enabled ? templates.creation.snapshot.spaces.map(({ id }) => id) : [];
  function canUseTemplate({ workspaceId, parentId }: Placement) {
    if (!gallerySpaces.includes(workspaceId)) return false;
    if (!parentId) return true;
    const parent = catalog.pages.get(parentId);
    return galleryPlacement && !!parent && parent.workspaceId === workspaceId && parent.kind !== "database" && writableParent(parent);
  }

  function beginCreate(placement: Placement, selection?: string, fromSidebar = false) {
    const parent = placement.parentId ? catalog.pages.get(placement.parentId) : undefined;
    if (placement.parentId && (!parent || !writableParent(parent))) return;
    const database = parent?.kind === "database";
    const createTypes = database ? rowTypes : types;
    if (!commands || guest || !createTypes.length) return;
    function pick(choice: string) {
      if (choice === "fromTemplate") {
        if (fromSidebar && canUseTemplate(placement)) {
          setOverlay(false);
          templates.openAt(placement);
        }
        return;
      }
      const type = createTypes.find((type) => type === (choice === "emptyPage" ? "document" : choice));
      if (type) create(placement, type);
    }
    if (selection !== undefined) return pick(selection);
    // Keyboard commands and accessibility actions have no button to anchor a menu to.
    const options = fromSidebar && !database
      ? [
          ...createTypes.filter((type) => type === "document").map(() => "emptyPage"),
          ...(canUseTemplate(placement) ? ["fromTemplate"] : []),
          ...createTypes.filter((type) => type !== "document"),
        ]
      : createTypes;
    if (options.length === 1 && (!fromSidebar || database)) return pick(options[0]!);
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t(database ? "table.newRow" : "page.new"),
        options: [...options.map((type) => config.labels[type as keyof typeof config.labels] ?? type), t("common.cancel")],
        cancelButtonIndex: options.length,
        userInterfaceStyle: scheme,
      },
      (index) => {
        const choice = options[index];
        if (choice) pick(choice);
      },
    );
  }

  function newCurrent() {
    const placement = currentCreatePlacement(page, catalog);
    if (placement) beginCreate(placement);
  }

  function openImport(action: string, workspaceId?: string, parentId?: string) {
    if (!imports.online) return;
    const available = parentId ? importMenus.pages.get(parentId) : workspaceId && importMenus.spaces.get(workspaceId);
    if (!available || !available.some(({ id }) => id === action)) return;
    setImportEntry({ mode: action === "importCsv" ? "csv" : "files", workspaceId, parentId });
  }

  function navigateEvent(event: ShellEvent) {
    const { action } = event;
    if (action === "pageDownload" || action === "manageDownload") return offlinePage.press(event.text, action === "manageDownload");
    if (action === "sidebarIcon" && event.text) return iconLibrary.lists(event.text) ? iconLibrary.want([event.text]) : sidebarIcons.load(event.text);
    if (action === "renameCancel") return setRenameId(undefined);
    if (action === "bounds") {
      setSize({
        width: event.width ?? windowSize.width,
        pageWidth: Number(event.text) || 0,
        pageHeight: event.height ?? 0,
        inspectorWidth: event.inspectorWidth ?? 0,
        inspectorHeight: event.inspectorHeight ?? 0,
        compact: event.compact,
      });
      return;
    }
    if (action === "inspectorHidden") return shell.inspector.hide();
    if (action === "restoreWorkspace") return setPendingRestore({ snapshot: event.text });
    if (action === "sidebarVisibility") {
      if (event.sidebar === sidebarVisible) return;
      if (layoutClass !== "compact" && (layoutClass === "medium" || immersive)) setOverlay(event.sidebar === true);
      else if (layoutClass === "compact") compactPage(event.sidebar !== true);
      else setDocked(event.sidebar === true);
      return;
    }
    if (action.startsWith("toolbar:")) {
      const [group, item] = JSON.parse(action.slice(8)) as [string, string];
      toolbarGroups
        .get(group)
        ?.items.find(({ id }) => id === item)
        ?.run();
      return;
    }
    if (action === "prepare") {
      const target = event.row && rows.get(event.row)?.target;
      if (target) prime(target);
      return;
    }
    if (action.startsWith("history:")) {
      back(Number(action.slice(8)) - history.current);
      return;
    }
    if (action.startsWith("breadcrumb:")) return go({ type: "page", id: action.slice(11) });
    if (action.startsWith("command:")) return runCommand(action.slice(8));
    if (action.startsWith("singleTab:")) {
      if (currentPane.tabs.length !== 1) return;
      return runTabAction(
        { pane: currentPane, change: (update) => changePane(focusedPane, update), create: (target, after) => newTab(focusedPane, target, after) },
        currentPane.active,
        action.slice("singleTab:".length),
      );
    }
    if (action.startsWith("title:")) {
      const id = action.slice(6);
      if (!page || !offersPageAction(titleMenu, id)) return;
      if (id === inferenceAction) {
        if (replica.grantsCurrent()) setOpenInference(aiScope);
        return;
      }
      if (id === "link.page" || id === "link.web") return setAddingLink({ pageId: page.id, first: id === "link.page" ? "page" : "web" });
      if (id === "importFiles" || id === "importCsv") return openImport(id, page.workspaceId, page.id);
      if (id === "rename")
        return Alert.prompt(
          t("common.rename"),
          undefined,
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("common.save"), onPress: (value) => rename(page, value ?? "") },
          ],
          "plain-text",
          page.title,
        );
      if (id === "copy") return void copyShellLink(account.identity.issuer + "/page/" + encodeURIComponent(page.id));
      if (id === "move") {
        setQuery("");
        return setMove(page);
      }
      return runPageAction(id, page);
    }
    if (action === "timerToggle" || action === "timerStop") {
      const current = timerController?.getSnapshot();
      if (!current?.enabled || (event.row === "timer" && current.state.status === "idle")) return;
      const tracking = hasTimerTracking(server);
      if (action === "timerToggle" ? !canToggleTimer(current, tracking) : trackedTimer(current) && !tracking) return;
      void timerController?.command(action === "timerStop" ? "stop" : "toggle").catch(() => undefined);
      return;
    }
    const row = event.row ? rows.get(event.row) : undefined;
    if (row?.id === "profile" && row.actions.some(({ id }) => id === action)) {
      setOverlay(false);
      return go({ type: "destination", id: action });
    }
    if (action === "open" && row?.kind === "plugin") return Alert.alert(row.title, row.note);
    if (action === "open" && row?.kind === "tool") setOverlay(false);
    if (action === "open" && row?.id === "timer") {
      setTimerOpen(true);
      return;
    }
    if (action === "drop" && !row) return Alert.alert(t("mobileSidebar.moveFailed"));
    // A row menu can outlive a permission change or a collapse. Never redirect a stale + to ⌘N.
    if (event.row && (action === "spaceNew" || action === "new") && !row?.actions.some((item) => item.id === action && !item.reason)) return;
    if (row) {
      if (action === "toggle") return toggle(row);
      if (action === "open" && row.id.startsWith("file:")) {
        const item = replica.tree.fileCreates?.find(({ id }) => row.id === "file:" + id);
        if (item) filePages.show(item);
        return;
      }
      if (action === "open" && row.target) return go(row.target, event.keepFocus);
      if (row.target && row.actions.some((item) => item.id === "side") && canOpenTarget(row.target, allowDiscovery)) {
        if (action === "newTab") return newTab(focusedPane, row.target);
        if (action === "side") return shell.panes.openBeside(row.target);
        if (action === "paneDrop") return openBeside(row.target, event.zone === "left" ? "main" : "side");
      }
      if (action === "importFiles" || action === "importCsv") {
        const parent = row.target?.type === "page" ? catalog.pages.get(row.target.id) : undefined;
        return openImport(action, parent?.workspaceId ?? row.workspaceId, parent?.id);
      }
      if (action === "spaceSettings" && row.workspaceId) return setSpaceSettings({ id: row.workspaceId });
      if (action === "spaceNew" && row.workspaceId) return beginCreate({ workspaceId: row.workspaceId, parentId: null }, event.text, true);
      const source = row.target?.type === "page" ? catalog.pages.get(row.target.id) : undefined;
      if (!source) {
        if (action === "drop") Alert.alert(t("mobileSidebar.moveFailed"));
        return;
      }
      if (
        row.actions.some(({ id, reason }) => id === action && !reason) &&
        (action.startsWith("favorite") || action === "page.trash" || action === "page.duplicate")
      ) {
        return runPageAction(action, source);
      }
      if (action === "rename" && row.actions.some(({ id, reason }) => id === action && !reason)) {
        setRenameId(source.id);
        prime(row.target!);
      } else if (action === "renameCommit") {
        setRenameId(undefined);
        rename(source, event.text ?? "");
      } else if (action === "share" && canReadShares(source.role)) {
        openSharing(source);
      } else if (action === "copy") {
        void copyShellLink(account.identity.issuer + "/page/" + encodeURIComponent(source.id));
      } else if (action === "new") {
        beginCreate({ workspaceId: source.workspaceId, parentId: source.id }, event.text, true);
      } else if (action === "move") {
        setQuery("");
        setMove(source);
      } else if (action === "moveEarlier" || action === "moveLater") {
        reorder(source, action === "moveEarlier" ? -1 : 1);
      } else if (action === "drop" && event.dropTarget) {
        const target = rows.get(event.dropTarget);
        const zone = event.zone;
        const placement = target && (zone === "before" || zone === "inside" || zone === "after") && dropPlacement(catalog, source.id, target, zone);
        if (placement) moved(source, placement);
        else Alert.alert(t("mobileSidebar.moveFailed"));
      }
      return;
    }
    switch (action) {
      case "sidebar":
        setSidebar(!sidebarVisible);
        break;
      case "inspector":
        if (inspectorVisible) shell.inspector.hide();
        else shell.inspector.show();
        break;
      case "back":
        back(-1, true);
        break;
      case "forward":
        back(1);
        break;
      case "focus":
        if (focus) shell.focus.exit();
        else shell.focus.enter();
        break;
      case "side":
        if (side) shell.panes.close();
        else shell.panes.openBeside(main);
        break;
      case "otherPane":
        shell.panes.focusOther();
        break;
      case "escape":
        switch (escapeShell({ rename: !!renameId, overlay: modes.sidebar === "overlay", inspector: inspectorVisible, focus })) {
          case "rename":
            setRenameId(undefined);
            break;
          case "overlay":
            setOverlay(false);
            break;
          case "inspector":
            shell.inspector.hide();
            break;
          case "focus":
            shell.focus.exit();
            break;
        }
        break;
      case "home":
      case "search":
      case "capture":
        go({ type: "destination", id: action });
        break;
      case "new":
        newCurrent();
        break;
    }
  }

  function targetTitle(target: Target) {
    if (target.type === "page") {
      const frame = catalog.pages.get(target.id);
      const localFile = replica.tree.fileCreates?.find(({ pageId, failure }) => pageId === target.id && !failure);
      if (frame && localFile) return pageTitle(frame, t);
      return rowTitle(target) ?? (frame ? pageTitle(frame, t) : t("common.untitled"));
    }
    const row = rows.get(target.id);
    if (row?.kind === "section") return row.title;
    const ofFeature = placeAt(target.id);
    if (ofFeature) return t(ofFeature.place.title);
    if (target.id === "status") return t("mobileSidebar.changesNotSent");
    const keys = {
      home: sharedHome ? "sidebar.shared" : "home.title",
      search: "search.button",
      capture: "capture.capture",
      trash: "trash.title",
      reminders: "reminders.title",
      tasks: "tasks.title",
      library: "library.title",
      graph: "graph.title",
    } as const;
    return row?.title ?? (Object.hasOwn(keys, target.id) ? t(keys[target.id as keyof typeof keys]) : t("home.title"));
  }

  const crumbs = page && breadcrumb(catalog, page, t);
  const pageRow = page && (rows.get("page:" + page.id) ?? rows.get("favorite:" + page.id));
  const subtitle = crumbs ? [crumbs.space, ...crumbs.ancestors.map(({ title }) => title)].join(" › ") : "";
  const editable = !!replica.engine && commands;
  const starred = !!page && replica.tree.favorites.some(({ id }) => id === page.id);
  const favoriteAction = starred ? "favorite.remove" : "favorite.add";
  const palette = availableCommands(
    t,
    {
      app: {
        workspaces: [...catalog.spaces.values()],
        here: page?.workspaceId,
        types: OPTIONAL_PAGE_TYPES.filter((type) => types.includes(type)),
        role: templates.role,
        gallery: templates.allowed,
        wide: () => true,
        tabs: () => navigation.visible,
        locale: () => locale,
      },
      page: page && { ...page, home: page.id === replica.tree.sidebar?.homePageId },
      document: { starred, types: OPTIONAL_PAGE_TYPES.filter((type) => types.includes(type)), documentBody: !!page && hasDocumentBody(page) },
      surface: { starred, focus, original: false },
      split: { shown: !!side, canOpen: main.type === "destination" || catalog.pages.has(main.databaseId ?? main.id) },
      canClose: focusedPane === "side" || currentPane.tabs.length > 1 || selected.id !== home.id || history.entries.length > 1,
      canBack,
      canForward,
      features,
    },
    paletteSupport({
      duplicate: offersPageAction(titleMenu, "page.duplicate"),
      trash: offersPageAction(titleMenu, "page.trash"),
      favorite: offersPageAction(titleMenu, favoriteAction),
      trashSupported,
      tasksSupported,
      allowDiscovery,
      sharing,
      comments: !!discussionTab,
      move: !!page && editable && page.role === "full" && canOrganize(catalog.spaces.get(page.workspaceId)),
      editable,
      creatable: types,
      theme: !!preferences.view.store,
      language: !!preferences.session && preferences.view.preferences.ready,
    }),
  );

  const runCommand = useCommandRunner(palette, page?.id, invokeCommand);

  function invokeCommand(id: string, action: PaletteAction) {
    if (id.startsWith("page.new") || id.startsWith("page:subpage")) {
      const subpage = id.startsWith("page:subpage");
      const workspaceId = subpage ? page?.workspaceId : action.workspace;
      if (workspaceId) create({ workspaceId, parentId: subpage ? (page?.id ?? null) : null }, action.type ?? "document");
      return;
    }
    if (id.startsWith("go:")) return go({ type: "destination", id: id.slice(3) });
    if (id.startsWith("theme:")) {
      const value = id.slice(6) as "light" | "dark" | "system";
      void preferences.view.store?.setTheme(value).catch(editError);
      return;
    }
    if (id.startsWith("language:")) {
      void preferences.session?.edit({ field: "locale", value: id.slice(9) as Locale }).catch(editError);
      return;
    }
    switch (id) {
      case "palette:open":
        setSearch(true);
        break;
      case "capture":
        setCapture(true);
        break;
      case "tab:new":
        newTab();
        break;
      case "tab:close":
        if (focusedPane === "side" && currentPane.tabs.length === 1) shell.panes.close();
        else closeTab();
        break;
      case "history:back":
        back(-1, true);
        break;
      case "history:forward":
        back(1);
        break;
      case "split:open":
        openBeside(main);
        break;
      case "split:close":
        shell.panes.close();
        break;
      case "split:focus":
        focusOther();
        break;
      case "split:pin":
        pin();
        break;
      case "tabs:toggle":
        setWindowTabs((state) => ({ ...state, visible: !state.visible }));
        break;
      case "newWindow":
        void openShellWindow(sceneKey).catch(editError);
        break;
      case "page:comments":
        showInspector("comments");
        break;
      case "page:share":
        if (page) openSharing(page);
        break;
      case "page:move":
        if (page) {
          setQuery("");
          setMove(page);
        }
        break;
      case "page:copy-link":
        if (page) void copyShellLink(account.identity.issuer + "/page/" + encodeURIComponent(page.id)).catch(editError);
        break;
      case "page:favorite":
        if (page) runPageAction(favoriteAction, page);
        break;
      case "page:duplicate":
        if (page) runPageAction("page.duplicate", page);
        break;
      case "page:trash":
        if (page) runPageAction("page.trash", page);
        break;
    }
  }

  const templateParent = templates.placement?.parentId ? catalog.pages.get(templates.placement.parentId) : undefined;
  const config = {
    ...modes,
    layoutClass,
    sceneKey,
    workspaceCommands: nativeCommands(palette),
    sidebarBrand: showBrand ? {
      name: server?.descriptor.branding.name ?? DEFAULT_APP_NAME,
      icon: brandIcon,
      fallbackIcon: bundledSidebarLogo(),
      credit: server?.descriptor.branding.logoUrl || (server && server.descriptor.branding.name !== DEFAULT_APP_NAME)
        ? t("branding.poweredBy")
        : undefined,
    } : undefined,
    fullWidthShortcuts,
    loadSidebarIcons: replica.canPrefetch,
    createTypes: types,
    rowTypes,
    gallerySpaces,
    galleryPlacement,
    title: targetTitle(selected),
    subtitle,
    symbol: pageRow?.pageType ? (pageTypeGlyph[pageRow.pageType as keyof typeof pageTypeGlyph]?.sfSymbol ?? pageTypeGlyph.unknown.sfSymbol) : "",
    icon: titleIcon(page?.icon, rowIcons),
    compactPage: compact.page,
    compactVersion: compact.version,
    renameId,
    smokeWidth,
    canBack,
    canForward,
    pageDownload: offlinePage.button,
    toolbarGroups: [...toolbarGroups.values()].map(({ id, placement, items }) => ({
      placement,
      items: items.map(({ id: item, title, symbol, disabled }) => ({ id: "toolbar:" + JSON.stringify([id, item]), title, symbol, disabled })),
    })),
    focus,
    scheme,
    titleActions: [
      ...(crumbs?.ancestors.map(({ id, title }) => ({ id: "breadcrumb:" + id, title })) ?? []),
      ...titleMenu.map((item) => ({ ...item, group: (item.group ?? 0) + 1, id: "title:" + item.id })),
      ...(navigation.visible && currentPane.tabs.length === 1
        ? tabActions(currentPane, 0, t).map(({ id, title }) => ({ id: "singleTab:" + id, title, group: 100 }))
        : []),
    ],
    backHistory: historyEntries(history, "back").map(({ id, target }) => ({ id, title: targetTitle(target) })),
    forwardHistory: historyEntries(history, "forward").map(({ id, target }) => ({ id, title: targetTitle(target) })),
    labels: {
      ...(timer.enabled && { timerToggle: t("mobileTimer.toggleTimer") }),
      sidebar: t(sidebarVisible ? "sidebar.collapse" : "sidebar.open"),
      inspector: t("mobileSidebar.inspector"),
      back: t("common.back"),
      forward: t("mobileSidebar.forward"),
      "menu:go": t("mobileCommands.goMenu"),
      "menu:page": t("mobileCommands.pageMenu"),
      capture: t("capture.capture"),
      new: t("page.new"),
      focus: t(focus ? "pageType.exitFocus" : "pageType.enterFocus"),
      side: t("mobileSidebar.side"),
      otherPane: t("split.focusOther"),
      options: t("page.options"),
      more: t("mobileSidebar.more"),
      newChild: t("tree.addSubpage"),
      moveEarlier: t("mobileSidebar.moveEarlier"),
      moveLater: t("mobileSidebar.moveLater"),
      rename: t("common.rename"),
      expand: t("tree.expand"),
      collapse: t("tree.collapse"),
      expanded: t("mobileSidebar.expanded"),
      collapsed: t("mobileSidebar.collapsed"),
      document: t("pageType.document"),
      emptyPage: t("typedCreate.emptyPage"),
      fromTemplate: t("typedCreate.fromTemplate"),
      "symbol:emptyPage": pageTypeGlyph.document.sfSymbol,
      "symbol:fromTemplate": "rectangle.grid.2x2",
      notebook: t("pageType.notebook"),
      whiteboard: t("pageType.whiteboard"),
      file: t("typedCreate.file"),
      database: t("common.database"),
      ...Object.fromEntries(Object.entries(pageTypeGlyph).map(([type, glyph]) => ["symbol:" + type, glyph.sfSymbol])),
    },
    colors: {
      chrome: side || (navigation.visible && currentPane.tabs.length > 1) ? colors.fillSecondary[scheme] : colors.background[scheme],
      background: colors.background[scheme],
      tint: colors.tint[scheme],
      label: colors.labelPrimary[scheme],
      secondary: colors.labelSecondary[scheme],
      tertiary: colors.labelTertiary[scheme],
      pressed: colors.fillPressed[scheme],
      selected: colors.fillSelected[scheme],
      hover: colors.fillHover[scheme],
      dropLine: colors.dropLine[scheme],
      dropInside: colors.dropInside[scheme],
      statusFill: statusStyle.background[scheme],
      statusText: statusStyle.label[scheme],
    },
    metrics: {
      sidebarWidth: layout.sidebar.width,
      sidebarMin: layout.sidebar.minWidth,
      sidebarMax: layout.sidebar.maxWidth,
      inspectorWidth: layout.inspector.width,
      inspectorMin: layout.inspector.minWidth,
      inspectorMax: layout.inspector.maxWidth,
      contentMin: layout.contentMin,
      mediumBreakpoint: breakpoints.medium,
      windowMinWidth: windowMinimum.width,
      windowMinHeight: windowMinimum.height,
      rowHeight: layout.sidebarRow.minHeight,
      indent: layout.sidebarRow.indent,
      sectionLeadingReduction: layout.sidebarRow.sectionLeadingReduction,
      minTitleWidth: layout.sidebarRow.minTitleWidth,
      inset: layout.sidebarRow.horizontalInset,
      gap: layout.sidebarRow.iconGap,
      padding: layout.sidebarRow.horizontalPadding,
      iconSize: layout.sidebarRow.iconSize,
      iconPadding: layout.sidebarRow.iconPadding,
      radius: radius.row,
      pillRadius: radius.capsule,
      focusLine: layout.panes.focusLineHeight,
      rowFont: typography.treeTitle.size,
      sectionFont: typography.treeHeader.size,
      sectionGap: layout.sidebarRow.sectionGap,
    },
  };

  const foreground = { color: colors.labelPrimary[scheme] };
  const button = (label: string, press: () => void, disabled = false) => (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={press} style={styles.button}>
      <Text style={{ color: disabled ? colors.labelTertiary[scheme] : colors.tint[scheme], fontSize: typography.button.size }}>{label}</Text>
    </Pressable>
  );

  const paneTitleOf = (id: "main" | "side") => t(id === "side" ? "split.sidePane" : "mobileCommands.mainPane");
  const paneButton = (label: string, symbol: string, press: () => void, state?: { selected: boolean; hint: string }) => (
    <NativeTabControl
      style={styles.paneButton}
      configuration={JSON.stringify({ title: "", symbol, label, ...(state && { selected: String(state.selected), hint: state.hint }) })}
      onTabAction={press}
    />
  );

  function body(target: Target, paneId: PaneId) {
    if (target.type === "destination" && target.id === "home") {
      const homeId = replica.tree.sidebar?.homePageId;
      return (
        <HomeView
          identity={account.identity}
          engine={replica.engine}
          tree={replica.tree}
          guest={sharedHome}
          name={replica.profile?.name ?? account.displayName ?? ""}
          offline={replica.offline}
          online={replica.canPrefetch}
          tasks={{
            supported: tasksSupported,
            available: ["online", "offline", "connecting"].includes(account.state) && !account.recoveryPending && !account.deletionIntent,
          }}
          loadFailed={replica.error}
          undecided={undecided}
          catalogReady={replica.catalogReady}
          cover={homeId && replica.engine && operations?.catalog?.coverRevisions && (
            <GutterBleed>
              <CoverPreview key={homeId} engine={replica.engine} pageId={homeId} online={!replica.offline} scheme={scheme} t={t} />
            </GutterBleed>
          )}
          send={replica.send}
        />
      );
    }
    const ofFeature = target.type === "destination" && placeAt(target.id);
    if (ofFeature)
      return (
        <FeaturePlacePage
          {...ofFeature}
          features={features}
          identity={account.identity}
          owner={catalog.spaces.get(ofFeature.spaceId)?.role === "owner"}
          pages={catalog.pages}
          open={(id) => go({ type: "page", id }, false, paneId)}
        />
      );
    if (target.type === "destination" && target.id === "status") {
      return (
        <>
          <Text style={[styles.pageTitle, foreground]}>{status ?? t("mobileSidebar.changesNotSent")}</Text>
          <SavedSearchRefusalAnnouncement
            message={[
              ...new Set(
                replica.held
                  .filter(({ command }) => isSavedSearchCommand(command))
                  .map(({ reason, outcome }) => t(savedSearchRefusalMessage(reason, outcome?.outcome === "refused" ? outcome.message : undefined))),
              ),
            ].join(" ")}
          />
          {replica.locked && (
            <View style={styles.held}>
              <Text style={foreground}>{t("mobileSidebar.changesLocked")}</Text>
            </View>
          )}
          {captures.map((note) => (
            <View key={note.id} style={styles.held}>
              {!!note.input.title && (
                <Text selectable style={[styles.title, foreground]}>
                  {note.input.title}
                </Text>
              )}
              {!!note.input.text && (
                <Text selectable style={foreground}>
                  {note.input.text}
                </Text>
              )}
              {!!note.input.url && (
                <Text selectable style={foreground}>
                  {note.input.url}
                </Text>
              )}
              <Text style={foreground}>
                {note.state === "refused" && note.reason ? note.reason : t(
                  note.state === "refused"
                    ? "mobileCapture.refused"
                    : note.state === "dispatching"
                      ? "mobileCapture.dispatching"
                      : captureSupported
                        ? "mobileCapture.saved"
                        : "mobileCapture.unsupported",
                )}
              </Text>
              {note.state !== "dispatching" && (
                <>
                  {button(t("mobileCapture.edit"), () => setCapture(note))}
                  {button(t("common.delete"), () =>
                    Alert.alert(t("common.delete"), undefined, [
                      { text: t("common.cancel"), style: "cancel" },
                      { text: t("common.delete"), style: "destructive", onPress: () => void replica.engine?.capture.delete(note.id).catch(editError) },
                    ]),
                  )}
                </>
              )}
            </View>
          ))}
          <FileCellRefusals
            files={refusedFiles}
            changes={refusedFileChanges}
            held={heldFiles}
            runtime={fileCells}
            t={t}
            button={button}
            style={styles.held}
            titleStyle={[styles.title, foreground]}
            textStyle={foreground}
            failed={retryError}
          />
          <MarkRefusals
            refused={refusedMarks}
            title={(id) => {
              const page = catalog.pages.get(id);
              return page && pageTitle(page, t);
            }}
            t={t}
            button={button}
            style={styles.held}
            titleStyle={[styles.title, foreground]}
            textStyle={foreground}
            failed={editError}
          />
          <InkRefusals
            entries={refusedInk.entries}
            pages={catalog.pages}
            t={t}
            button={button}
            style={styles.held}
            titleStyle={[styles.title, foreground]}
            textStyle={foreground}
            onDiscard={refusedInk.discard}
            onCopy={refusedInk.copy}
            failed={editError}
          />
          {[...documentRecovery].map((id) => (
            <View key={id} style={styles.held}>
              {catalog.pages.get(id)?.title && <Text style={[styles.title, foreground]}>{catalog.pages.get(id)?.title}</Text>}
              {button(t("documentReader.recoverDraft"), () => go({ type: "page", id }))}
            </View>
          ))}
          {withoutHeldFileEdits(replica.held, heldFiles).map((record) => {
            const { command } = record;
            if (command.type === "gallery.create") return (
              <View key={command.id} style={styles.held}>
                <Text style={[styles.title, foreground]}>{t("gallery.title")}</Text>
                <Text style={foreground}>{t(record.reason === "clock_skew" ? "mobileAccount.checkClock" : "mobileGallery.unconfirmed")}</Text>
                {templates.allowed && button(t("gallery.title"), templates.open)}
              </View>
            );
            const existingTimerEntry = savedTimerEntry(record);
            const write = isCommentWrite(command);
            const readableTask = isTaskCommand(command) && catalog.pages.has(command.payload.pageId);
            const taskChecked = readableTask ? record.values.checked?.current : undefined;
            const taskState = typeof taskChecked === "boolean" ? t(taskChecked ? "mobileTasks.currentChecked" : "mobileTasks.currentUnchecked") : undefined;
            const taskDates = readableTask && command.type === "task.check" ? record.taskDates : undefined;
            const dueLabel = (date: string | null) =>
              date ? formatMentionDate(date, new Date(), presentation.locale, presentation.dateOrder) : t("tasks.group.none");
            const intendedDue = taskDates && t("mobileTasks.intendedDue", { date: dueLabel(taskDates.intended) });
            const currentDue = taskDates && t("mobileTasks.currentDue", { date: dueLabel(taskDates.current) });
            const description = describeNotSent(
              databaseFailures.get(command.id) ?? record,
              catalog,
              t,
              presentation,
            );
            const { title, label, intent, current, message, canRetry, copyText } = description;
            const replaceCell = "canReplaceCell" in description && description.canReplaceCell;
            const copyLabel = "copyLabel" in description ? description.copyLabel : undefined;
            const keepsFirst = !!severalEntries(record);
            return (
              <View key={command.id} style={styles.held}>
                <Text style={[styles.title, foreground]}>{title}</Text>
                <Text style={foreground}>{label}</Text>
                <Text style={foreground}>{message}</Text>
                {intent && <Text style={foreground}>{intent}</Text>}
                {current && current !== intent && <Text style={foreground}>{current}</Text>}
                {taskState && <Text style={foreground}>{taskState}</Text>}
                {intendedDue && <Text style={foreground}>{intendedDue}</Text>}
                {currentDue && <Text style={foreground}>{currentDue}</Text>}
                {canRetry &&
                  !(heldFiles.failed && writesFileCell(command)) &&
                  (command.type !== "timer.log" || !!timerTracking) &&
                  (!write || replica.engine?.supportsCommentWrites()) &&
                  (!isViewCommand(command) || server?.descriptor.operations.commands?.views === true) &&
                  button(
                    t(
                      keepsFirst
                        ? "property.oneEntryKeepFirst"
                        : replaceCell || (isPropertyCommand(command) && record.reason !== "clock_skew")
                        ? "mobileDatabase.replaceValue"
                        : command.type === "timer.log"
                          ? "mobileTracker.reviewEntry"
                          : isViewCommand(command) && record.reason !== "clock_skew"
                            ? "mobileView.reapply"
                            : "surfaceSync.retry",
                    ),
                    () => {
                      if (record.reason === "clock_skew") {
                        replica.send();
                        return;
                      }
                      if (command.type === "timer.log") {
                        selectTimerReview?.(command.id);
                        return;
                      }
                      if (replaceCell && replica.engine) {
                        void reviewCellReplacement(replica.engine, record)
                          .then(({ values, replace }) => {
                            const live = describeDatabaseFailure({ ...(databaseFailures.get(command.id) ?? record), values }, title, t, presentation);
                            Alert.alert(t("mobileDatabase.replaceValue"), [live?.current, live?.intent].join("\n"), [
                              { text: t("common.cancel"), style: "cancel" },
                              { text: t("mobileDatabase.replaceValue"), onPress: () => void replace().then(replica.send).catch(editError) },
                            ]);
                          })
                          .catch(editError);
                        return;
                      }
                      if (isPropertyCommand(command)) {
                        // Changed elsewhere once more: the choice is offered again, with the column as it is now.
                        const choose = (held: NotSent, title: string, text?: string) =>
                          Alert.alert(title, text, [
                            { text: t("common.cancel"), style: "cancel" },
                            { text: t("mobileDiscussion.keepServer"), onPress: () => void replica.engine?.discardNotSent(command.id).catch(editError) },
                            {
                              text: t(keepsFirst ? "property.oneEntryKeepFirst" : "mobileDatabase.replaceValue"),
                              onPress: () => {
                                void openAccountDatabaseModel(account.identity)
                                  .then((model) => model.replacePropertyFailure(held))
                                  .then(replica.send)
                                  .catch((error: unknown) => {
                                    if (!(error instanceof PropertyChangedAgain)) return editError(error);
                                    choose(error.record, t(error.label), describeNotSent(error.record, catalog, t, presentation).current);
                                  });
                              },
                            },
                          ]);
                        choose(record, keepsFirst ? t("property.oneEntryKeepFirst") : message, keepsFirst ? intent : current);
                        return;
                      }
                      if (isViewCommand(command)) {
                        Alert.alert(t("mobileView.reapply"), t("mobileView.applyToCurrent"), [
                          { text: t("common.cancel"), style: "cancel" },
                          {
                            text: t("mobileView.reapply"),
                            onPress: () =>
                              void openAccountDatabaseModel(account.identity)
                                .then((model) => model.reapplyView(command.id))
                                .then(replica.send)
                                .catch(editError),
                          },
                        ]);
                        return;
                      }
                      if (readableTask && record.currentTaskText !== undefined) {
                        Alert.alert(
                          t("surfaceSync.retry"),
                          [record.currentTaskText || t("common.untitled"), taskState, currentDue].filter(Boolean).join("\n"),
                          [
                            { text: t("common.cancel"), style: "cancel" },
                            {
                              text: t("surfaceSync.retry"),
                              onPress: () =>
                                void replica.engine
                                  ?.resubmitNotSent(command.id, {
                                    expectedTaskText: record.currentTaskText,
                                    expectedTaskChecked: typeof taskChecked === "boolean" ? taskChecked : undefined,
                                    expectedTaskDate: record.taskDates?.current,
                                  })
                                  .then(replica.send)
                                  .catch(editError),
                            },
                          ],
                        );
                        return;
                      }
                      if (command.type === "comment.edit" && current !== undefined) {
                        Alert.alert(t("mobileDiscussion.sendMyEdit"), current, [
                          { text: t("common.cancel"), style: "cancel" },
                          {
                            text: t("mobileDiscussion.sendMyEdit"),
                            onPress: () =>
                              void replica.engine?.resubmitNotSent(command.id, { overwrite: true, expectedBody: current }).then(replica.send).catch(editError),
                          },
                        ]);
                        return;
                      }
                      const resolved = record.values.resolved?.current;
                      if (command.type === "comment.resolve" && record.reason === "conflicted" && typeof resolved === "boolean") {
                        Alert.alert(t("surfaceSync.retry"), t(resolved ? "mobileDiscussion.currentResolved" : "mobileDiscussion.currentOpen"), [
                          { text: t("common.cancel"), style: "cancel" },
                          {
                            text: t("surfaceSync.retry"),
                            onPress: () =>
                              void replica.engine
                                ?.resubmitNotSent(command.id, { overwrite: true, expectedResolved: resolved })
                                .then(replica.send)
                                .catch(editError),
                          },
                        ]);
                        return;
                      }
                      void replica.engine?.resubmitNotSent(command.id).then(replica.send).catch(retryError);
                    },
                    replica.offline && command.type !== "timer.log",
                  )}
                {isPresentationCommand(command) &&
                  record.reason !== "clock_skew" &&
                  button(t("mobileArrange.review"), () => setHeldArrangement({ id: command.id, databaseId: command.payload.databaseId }))}
                {copyText &&
                  button(
                    t(copyLabel ?? (command.type === "timer.log" ? "common.copy" : write ? "mobileDiscussion.copyCommentText" : "mobileDiscussion.copyText")),
                    () => void replica.engine?.canCopyNotSent?.(command.id).then((allowed) => {
                      if (allowed) return copyShellText(copyText);
                    }).catch(editError),
                  )}
                {existingTimerEntry && button(t("mobileTracker.reviewEntry"), () => selectTimerReview?.(command.id))}
                {existingTimerEntry && !existingTimerEntry.trashed && button(t("mobileTracker.openSavedEntry"), () =>
                  openDatabaseRow(existingTimerEntry.databaseId, existingTimerEntry.rowId))}
                {existingTimerEntry
                  ? button(t("mobileTracker.dismissSavedEntry"), () =>
                    confirmDismissTimerNotice(t, () => void replica.engine?.discardNotSent(command.id).catch(editError)))
                  : button(t("mobileSidebar.discard"), () =>
                    Alert.alert(t("mobileSidebar.discard"), relatedRowDiscardMessage(record, t), [
                      { text: t("common.cancel"), style: "cancel" },
                      {
                        text: t("mobileSidebar.discard"),
                        style: "destructive",
                        onPress: () => {
                          void replica.engine?.discardNotSent(command.id).catch(editError);
                        },
                      },
                    ]),
                  )}
              </View>
            );
          })}
        </>
      );
    }
    if (target.type === "destination" && target.id === "trash" && trashSupported && !guest) {
      const trash = replica.tree.sidebar?.trash;
      if (!trash) return <Text style={foreground}>{t(trashUnavailableMessage(!replica.offline))}</Text>;
      return (
        <TrashView
          key={replica.tree.trashScope}
          stamp={replica.tree.catalogStamp ?? ""}
          trash={trash}
          pending={replica.tree.pendingTrash ?? []}
          restoring={new Set(replica.pending.filter(({ type }) => type === "page.restore").map(({ target }) => target))}
          deleting={replica.tree.deletingTrash}
          deleted={replica.tree.deletedTrash}
          cancellable={replica.tree.cancellableTrash}
          cancelDelete={pageEdits ? (id) => pageEdits.cancelPermanentDelete(id).catch(editError) : undefined}
          deletePermanently={pageEdits && operations?.commands?.deletePermanently
            ? (entry) => void pageEdits.deletePermanently(entry, !replica.offline).then(finishLifecycle).catch(editError)
            : undefined}
          spaces={catalog.spaces}
          scheme={scheme}
          locale={locale}
          t={t}
          online={!replica.offline}
          load={loadTrash}
          restore={sidebarCommands && pageEdits ? restorePage : undefined}
        />
      );
    }
    if (target.type === "page") {
      const frame = catalog.pages.get(target.id);
      const readiness = paneId === "main" ? mainStatus : sideStatus;
      const needsDownload = replica.offline && readiness !== "ready" && readiness !== "stale";
      const pluginType = frame && fallbackPageType(frame);
      const gallery = replica.gallerySnapshot?.status;
      const starter = gallery?.pendingId === target.id && builtins[gallery.command.payload.locale].find(
        ({ id }) => id === gallery.command.payload.templateId,
      );
      const unavailable =
        frame && needsDownload ? (
          <Text style={[styles.message, foreground]}>{t("mobileDownloads.unavailableOffline")}</Text>
        ) : (
          <Text style={[styles.message, foreground]}>{t(frame ? "mobileSidebar.notAvailable" : "mobileSidebar.accessLost")}</Text>
        );
      return (
        <>
          {frame && replica.engine && operations?.catalog?.coverRevisions && (
            <GutterBleed>
              <CoverPreview key={frame.id} engine={replica.engine} pageId={frame.id} online={!replica.offline} scheme={scheme} t={t} />
            </GutterBleed>
          )}
          <Text accessibilityRole="header" dynamicTypeRamp={typography.pageTitle.textStyle} style={[styles.pageTitle, foreground]}>
            {targetTitle(target)}
          </Text>
          {frame && canShowBacklinks(frame) && layoutClass === "compact" && (
            <BacklinksButton
              key={frame.id}
              pageId={frame.id}
              source={replica.engine?.discovery}
              open={(id, databaseId) => go({ type: "page", id, databaseId })}
            />
          )}
          {frame && takesLinks(frame) && (
            <PageLinksSection key={`links:${frame.id}`} pageId={frame.id} edits={canLink(frame)} online={!replica.offline} inspector={false} send={replica.send} />
          )}
          {starter && (
            <View style={{ gap: space[2] }}>
              <Text style={[styles.message, foreground]}>{starter.description}</Text>
              {starter.contents.map(({ title, icon }) => <Text style={foreground} key={title}>{[icon, title].filter(Boolean).join(" ")}</Text>)}
              <Text style={[styles.message, foreground]}>{t("mobileGallery.offlineContents")}</Text>
            </View>
          )}
          {frame && pluginType ? (
            <PluginPage type={pluginType} pageId={frame.id} />
          ) : frame && hasDocumentBody(frame) ? (
            <DocumentReader
              key={`body:${frame.id}`}
              pageId={frame.id}
              pages={catalog.pages}
              otherwise={unavailable}
              place={placeOf(target.locator, scrollVersion[paneId])}
            />
          ) : !frame ? (
            // The recovery list can have a database row this iPad can still open: say nothing about access under its text.
            <LocalDocument key={target.id} pageId={target.id}>{documentRecovery.has(target.id) ? null : unavailable}</LocalDocument>
          ) : unavailable}
        </>
      );
    }
    return <Text style={[styles.message, foreground]}>{t("mobileSidebar.notAvailable")}</Text>;
  }

  /** A page that another one links to: what the copy knows opens here, an item that only the server knows is looked up by its key. */
  function openLinked(entry: ShownPage) {
    if (entry.kind !== "row" || entry.databaseId || catalog.pages.has(entry.id)) go({ type: "page", id: entry.id, databaseId: entry.databaseId });
    else if (entry.item?.key) openItem(`${account.identity.issuer}/item/${entry.item.key}`);
    else Alert.alert(t("mobileItem.notHere"));
  }

  function canEditRow(id: string) {
    return canEditCatalogRow(catalog.pages.get(id));
  }

  function openDatabaseRow(databaseId: string, id: string) {
    setRowInspector(undefined);
    setInspector(false);
    go({ type: "page", id, databaseId });
  }

  const duplicatesRows = !!pageEdits && !!operations?.commands?.duplicateRow;
  /** The database view says of which rows they may make a copy, this which types of pages can be copied. */
  function rowDuplicator(databaseId: string, row: DatabaseRow) {
    if (!catalog.pages.has(databaseId) || !canDuplicateTypes([row], server?.descriptor.pageTypes.creatable ?? [])) return;
    return () => duplicateRow(row.id, databaseId, row.title);
  }

  function databaseBody(target: Target, paneId: PaneId) {
    if (target.type !== "page") return;
    const pendingFile = replica.tree.fileCreates?.find((item) => item.pageId === target.id && !item.failure);
    const frame = catalog.pages.get(target.id);
    if (!frame && documentRecovery.has(target.id)) return;
    if (frame?.kind === "database") {
      // Of a database that they have some projects or items of, those are the places.
      if (frame.partial) return <Text style={[styles.message, foreground]}>{t("mobileSidebar.notAvailable")}</Text>;
      const id = frame.id;
      return (
        <View style={{ flex: 1 }}>
          {replica.engine && operations?.catalog?.coverRevisions && (
            <CoverPreview key={"cover:" + id} engine={replica.engine} pageId={id} online={!replica.offline} scheme={scheme} t={t} />
          )}
          <DatabasePage
            key={id}
            identity={account.identity}
            databaseId={id}
            title={targetTitle(target)}
            online={replica.canPrefetch}
            outdated={account.state === "upgrade_required" ? () => connection.checkServerProfile(account.identity) : undefined}
            send={replica.send}
            weekStartsOn={weekStartsOn}
            viewCommands={server?.descriptor.operations.commands?.views === true}
            creatable={server?.descriptor.pageTypes.creatable}
            rowTypes={rowTypes}
            createFile={!guest && types.includes("file") && replica.engine
              ? (props) => void filePages.pick({ workspaceId: frame.workspaceId, databaseId: id, props })
              : undefined}
            viewId={databaseViews[id]}
            selectView={(viewId) => setDatabaseViews((previous) => ({ ...previous, [id]: viewId }))}
            openRow={(rowId, databaseId = id) => openDatabaseRow(databaseId, rowId)}
            inspectRow={(rowId) => {
              setRowInspector({ databaseId: id, rowId });
              showInspector();
            }}
            canEditRow={canEditRow}
            pendingCopies={replica.tree.pendingRowCopies?.filter((copy) => copy.databaseId === id)}
            duplicateRow={duplicatesRows ? (row) => rowDuplicator(id, row) : undefined}
            bell={
              replica.engine && operations?.personal?.watchedViews === true
                ? (view, filtered) => (
                    <ViewWatchBell
                      key={view.id}
                      filtered={filtered}
                      identity={account.identity}
                      engine={replica.engine!}
                      viewId={view.id}
                      databaseId={id}
                      online={replica.canPrefetch}
                    />
                  )
                : undefined
            }
          />
        </View>
      );
    }
    const databaseId = databaseRowParent(target, frame);
    if (databaseId) {
      return (
        <DatabaseRowPage
          key={target.id}
          identity={account.identity}
          databaseId={databaseId}
          rowId={target.id}
          held={replica.held}
          online={replica.canPrefetch}
          outdated={account.state === "upgrade_required" ? () => connection.checkServerProfile(account.identity) : undefined}
          weekStartsOn={weekStartsOn}
          canEdit={canEditRow(target.id)}
          scoped={!catalog.pages.has(databaseId)}
          pendingFileTitle={pendingFile?.title}
          pages={catalog.pages}
          offline={replica.offline}
          place={placeOf(target.locator, scrollVersion[paneId])}
          openRow={(rowId) => openDatabaseRow(databaseId, rowId)}
          renderSurface={(pageId, type, visible) => renderSurface(pageId, type, paneId, visible)}
          comments={server?.descriptor.operations.personal?.commentPages === true}
          discovery={replica.engine?.discovery}
          openPage={(id, databaseId) => go({ type: "page", id, databaseId })}
          openComments={() => showInspector("comments")}
          shownRows={{
            rowTypes,
            open: (shown, rowId) => (rowId ? openDatabaseRow(shown, rowId) : go({ type: "page", id: shown })),
            inspect: (shown, rowId) => {
              setRowInspector({ databaseId: shown, rowId, on: target.id });
              showInspector();
            },
            canEdit: canEditRow,
            duplicate: duplicatesRows ? rowDuplicator : undefined,
          }}
          send={replica.send}
        />
      );
    }
  }

  function renderSurface(pageId: string, type: "file" | "notebook" | "whiteboard", paneId: PaneId, visible = true) {
    // Only the focused pane's ink view takes Apple's tool picker and the undo target, and not while another tab of its page is open.
    const props = { identity: account.identity, pageId, scheme, t, focused: visible && (!showingBoth || focusedPane === paneId) };
    if (type === "file") return <FileInkPage {...props} />;
    if (type === "notebook" && !operations?.commands?.offlineNotebook &&
      replica.pending.some(({ target, type }) => target === pageId && (type === "page.create" || type === "row.create"))) {
      return (
        <GutterInset>
          <Text style={[styles.message, foreground]}>{t(replica.offline ? "notebook.waitingForSync" : "notebook.loading")}</Text>
        </GutterInset>
      );
    }
    return <SurfaceInkPage board={type === "whiteboard"} {...props} />;
  }

  /** Notebook, Whiteboard and File pages: the native ink views, outside the pane's scroll view. */
  function surfaceBody(target: Target, paneId: PaneId) {
    if (target.type !== "page") return;
    const frame = catalog.pages.get(target.id);
    const type = frame && frame.kind !== "database" ? frame.pageType : undefined;
    if (!frame || (type !== "notebook" && type !== "whiteboard" && type !== "file")) return;
    return (
      <View key={`ink:${frame.id}`} style={{ flex: 1 }}>
        <GutterInset>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.pageTitle, styles.inkTitle, { color: colors.labelPrimary[scheme] }]}>
            {targetTitle(target)}
          </Text>
        </GutterInset>
        {takesLinks(frame) && (
          // The drawing keeps the room: a long list scrolls in its own.
          <ScrollView style={styles.surfaceLinks}>
            <GutterInset>
              <PageLinksSection pageId={frame.id} edits={canLink(frame)} online={!replica.offline} inspector={false} send={replica.send} />
            </GutterInset>
          </ScrollView>
        )}
        {renderSurface(frame.id, type, paneId)}
      </View>
    );
  }

  /** Every page sits in a frame that keeps a gutter between its content and the pane's edges. */
  function paneContent(paneId: PaneId, pane: Pane) {
    return <GutterFrame>{pageContent(paneId, pane)}</GutterFrame>;
  }

  function pageContent(paneId: PaneId, pane: Pane) {
    const tab = shownTab(pane);
    const { target, offset } = shownEntry(pane);
    const key = [tab.id, tab.current, target.type, target.id, scrollVersion[paneId]].join(":");
    const label = targetTitle(target);
    function saveScroll(y: number) {
      setWindowTabs((state) => updatePane(state, paneId, (current) => saveOffset(current, tab.id, tab.current, target, y)));
    }
    if (canOpenTarget(target, allowDiscovery) && target.type === "destination" && (target.id === "library" || target.id === "graph")) {
      const Screen = target.id === "library" ? LibraryScreen : GraphScreen;
      return <Screen key={key} source={replica.engine?.discovery} open={(id) => go({ type: "page", id }, false, paneId)} />;
    }
    if (target.type === "destination" && target.id === "reminders") {
      return (
        <Inbox
          key={key}
          account={account.identity}
          open={(target) => openNotice(target, paneId)}
          contentStyle={paneContentStyle}
          accessibilityLabel={label}
          initialOffset={offset}
          saveOffset={saveScroll}
        />
      );
    }
    if (target.type === "destination" && target.id === "tasks") {
      return (
        <TasksView
          key={key}
          engine={replica.engine}
          supported={tasksSupported}
          needsSignIn={account.state === "needs_sign_in"}
          available={["online", "offline", "connecting"].includes(account.state) && !account.recoveryPending && !account.deletionIntent}
          offline={replica.offline}
          spaces={replica.tree.spaces.map(({ space }) => space)}
          open={(id, locator) => go({ type: "page", id, locator }, false, paneId)}
          contentStyle={paneContentStyle}
          mondayFirst={weekStartsOn === 1}
        />
      );
    }
    return (
      databaseBody(target, paneId) ??
      surfaceBody(target, paneId) ?? (
        <PaneScroll key={key} label={label} initialOffset={offset} saveOffset={saveScroll}>
          {body(target, paneId)}
        </PaneScroll>
      )
    );
  }

  const destinations = move ? moveDestinations(catalog, move, query, t) : [];

  return (
    <ShellProviders
      shell={shell}
      pages={catalog.pages}
      iconImages={iconLibrary.images}
      wantIcons={iconLibrary.want}
      links={linkHost}
      features={features}
    >
      <NativeShell
        ref={nativeShell}
        style={styles.shell}
        configuration={JSON.stringify(config)}
        sceneState={savedActivity}
        selection={selected.type === "page" ? "page:" + selected.id : selected.id}
        badges={badges}
        downloads={downloads}
        reminderCount={reminderCount}
        onShellEvent={({ nativeEvent }) => navigateEvent(nativeEvent)}
      >
        <View
          collapsable={false}
          style={[styles.slot, { width: size.pageWidth, height: size.pageHeight, flexDirection: paneLayout === "sideBySide" ? "row" : "column" }]}
        >
          {/* The page icon is drawn in the navigation bar title; its picker points there. */}
          <IconPickerAnchor
            style={styles.iconAnchor}
            anchor="title"
            open={!!iconPage}
            account={sceneKey}
            icon={iconPage?.icon}
            custom={iconLibrary.icons}
            onOpen={iconLibrary.refresh}
            onNeed={iconLibrary.want}
            onPick={(icon) => {
              setIconPageId(undefined);
              if (iconPage && icon !== (iconPage.icon ?? null)) changeIcon(iconPage, icon);
            }}
            onClose={() => setIconPageId(undefined)}
          />
          {visiblePanes.map((id) => (
            <View
              key={id}
              style={[styles.shell, showingBoth && { borderColor: colors.separator[scheme], borderWidth: StyleSheet.hairlineWidth }]}
              onTouchStart={() => setWindowTabs((state) => (state.focused === id ? state : { ...state, focused: id }))}
            >
              {side && (
                <View
                  style={[
                    styles.paneHeader,
                    { backgroundColor: colors.fillSecondary[scheme] },
                    showingBoth && focusedPane === id && { borderTopWidth: layout.panes.focusLineHeight, borderTopColor: colors.tint[scheme] },
                  ]}
                >
                  <Text dynamicTypeRamp={typography.stateTitle.textStyle} style={[styles.title, styles.paneTitle, foreground]}>
                    {paneTitleOf(id)}
                  </Text>
                  {!showingBoth && paneButton(t("split.focusOther"), "rectangle.split.2x1", shell.panes.focusOther)}
                  {showingBoth && paneButton(`${t("split.pin")}, ${paneTitleOf(id)}`, pinned === id ? "pin.fill" : "pin", () => handlers.current.pin(id), {
                    selected: pinned === id,
                    hint: t(pinned === id ? "split.unpinHint" : "split.pinHint"),
                  })}
                  {showingBoth && id === "side" && paneButton(t("split.swap"), "arrow.left.arrow.right", shell.panes.swap)}
                  {(id === "side" || !showingBoth) && paneButton(t("split.close"), "xmark", shell.panes.close)}
                </View>
              )}
              {navigation.visible && (
                <TabBar
                  pane={navigation[id]!}
                  title={targetTitle}
                  change={(change) => changePane(id, change)}
                  create={(target, after) => newTab(id, target, after)}
                />
              )}
              {notice > 0 && focusedPane === id && (
                <Text accessibilityLiveRegion="polite" style={[styles.notice, foreground]}>
                  {t("mobileCommands.pageRemoved")}
                </Text>
              )}
              {paneContent(id, navigation[id]!)}
              {focusedPane === id && offlinePage.notice && <Toast key={offlinePage.notice.token} message={offlinePage.notice.message} scheme={scheme} />}
            </View>
          ))}
        </View>
        <InspectorPane
          width={size.inspectorWidth}
          height={size.inspectorHeight}
          tabs={inspectorTabItems}
          selected={inspectedRow ? undefined : tab}
          onSelect={showInspector}
          onShare={page && canReadShares(page.role) ? () => openSharing(page, true) : undefined}
        >
          {inspectorVisible && inspectedRow ? (
            <DatabaseRowPage
              key={inspectedRow.rowId}
              identity={account.identity}
              databaseId={inspectedRow.databaseId}
              rowId={inspectedRow.rowId}
              held={replica.held}
              online={replica.canPrefetch}
              outdated={account.state === "upgrade_required" ? () => connection.checkServerProfile(account.identity) : undefined}
              weekStartsOn={weekStartsOn}
              canEdit={canEditRow(inspectedRow.rowId)}
              send={replica.send}
              openRow={(rowId) => openDatabaseRow(inspectedRow.databaseId, rowId)}
              openFull={() => openDatabaseRow(inspectedRow.databaseId, inspectedRow.rowId)}
            />
          ) : inspectedPage && tab === "backlinks" ? (
            <BacklinksPanel
              key={inspectedPage}
              pageId={inspectedPage}
              source={replica.engine?.discovery}
              open={(id, databaseId) => go({ type: "page", id, databaseId })}
              inspector
            />
          ) : InspectorContent ? (
            <InspectorContent target={selected} />
          ) : (
            <UnavailableInspector title={activeTab?.title ?? t("mobileSidebar.inspector")} symbol="sidebar.right" />
          )}
          {/* In a narrow window the inspector is a sheet itself, and only from inside it can another one open on top. */}
          {sharingTarget?.inspector && sharingSheet}
        </InspectorPane>
      </NativeShell>
      <SidebarTimer shell={nativeShell} />
      {watchable && replica.engine && operations?.personal?.notices === true && (
        <WatchBell
          key={watchable}
          identity={account.identity}
          name={replica.profile?.name ?? account.displayName}
          engine={replica.engine}
          pageId={watchable}
          online={replica.canPrefetch}
          canAdd={operations.personal.watchedViews === true}
        />
      )}
      {spaceSettings && (
        <SpaceSettingsSheet
          account={account}
          server={server}
          transitionRef={spaceTransition}
          initialSpace={spaceSettings.id}
          engine={replica.engine}
          guest={guest}
          close={() => setSpaceSettings(undefined)}
        />
      )}
      {templates.visible && (
        <TemplateGallery key={sceneKey} close={templates.close} placement={templates.placement && {
          ...templates.placement,
          parentTitle: templateParent && pageTitle(templateParent, t),
        }} creation={templates.creation && {
          ...templates.creation,
          enabled: templates.creation.enabled && (!templates.placement || canUseTemplate(templates.placement)),
          newId: nativePageId,
          open: (id) => {
            const created = catalog.pages.get(id);
            const spaceRow = created && "space:" + created.workspaceId;
            if (spaceRow && closed.has(spaceRow)) ensureExpanded(spaceRow);
            if (created?.parentId) ensureExpanded("page:" + created.parentId);
            templates.close();
            if (catalog.pages.has(id)) go({ type: "page", id });
            else setPendingPage({ id, pane: focusedPane });
          },
        }} />
      )}
      {search && (
        <SearchSheet
          key={sceneKey}
          engine={replica.engine}
          offline={replica.offline}
          actions={palette.filter(({ id }) => id !== "palette:open")}
          // Dismissal must keep the original gallery access scope even if another member is now active.
          run={(id) => (id === "gallery" ? templates.open() : runCommand(id))}
          close={() => setSearch(false)}
          open={({ id, databaseId, locator }) => {
            setSearch(false);
            go({ type: "page", id, databaseId, locator });
          }}
        />
      )}
      {itemChoice}
      {addingLink && (
        <Suspense fallback={null}>
          <PageAddLinkSheet {...addingLink} close={() => setAddingLink(undefined)} />
        </Suspense>
      )}
      {heldArrangement && (
        <Suspense fallback={null}>
          <HeldArrangement
            identity={account.identity}
            databaseId={heldArrangement.databaseId}
            heldId={heldArrangement.id}
            online={!replica.offline}
            send={replica.send}
            close={closeHeldArrangement}
          />
        </Suspense>
      )}
      {capture && (
        <CaptureSheet
          queue={replica.engine?.capture}
          edit={capture === true ? undefined : capture}
          destination={{
            identity: account.identity, tree: replica.tree, online: !replica.offline,
            supported: server?.descriptor.operations.accountAdmin?.captureTarget === true, refresh: replica.send,
          }}
          supported={captureSupported}
          close={() => setCapture(undefined)}
        />
      )}
      {importEntry && imports.files.length > 0 && (
        <ImportSheet entry={importEntry} identity={account.identity} imports={imports} close={() => setImportEntry(undefined)} />
      )}
      <TimerSheet open={timerOpen} onClose={() => setTimerOpen(false)} openSavedEntry={openDatabaseRow} />
      {page && aiScope && openInference === aiScope && (
        <PageInferenceSheet
          key={aiScope}
          identity={account.identity}
          pageId={page.id}
          pageTitle={pageTitle(page, t)}
          online={replica.canPrefetch}
          grantsCurrent={replica.grantsCurrent}
          close={() => setOpenInference(undefined)}
        />
      )}
      {!timerOpen && <TimerFeedback />}
      {!sharingTarget?.inspector && sharingSheet}
      {coverPage && canEditPageTitle(coverPage) && pageEdits && operations?.commands?.setCover && (
        <CoverSheet
          key={coverPage.id}
          t={t}
          scheme={scheme}
          online={!replica.offline}
          canUpload={operations.assets?.coverUpload === true}
          gallery={gallery}
          setCover={(value) => pageEdits.setCover(coverPage, value, !replica.offline).then(sendCover)}
          choosePhoto={(source, id, thumb) => pageEdits.galleryCover(coverPage, source, id, !replica.offline, thumb).then(sendCover)}
          pickUpload={() => pageEdits.pickCover(coverPage, !replica.offline, async (path, limit) => {
            const file = await connectionKeychain.pickCoverImage(path, limit);
            if (file && "error" in file) throw new ConnectionError(file.error);
            return file;
          }, operations.assets?.coverUploadMaxBytes).then((result) => result && sendCover(result))}
          close={() => setCoverPageId(undefined)}
        />
      )}
      <Modal visible={!!move} onRequestClose={() => setMove(undefined)} presentationStyle="formSheet" animationType="none">
        <SafeAreaView style={[styles.dialog, { backgroundColor: colors.background[scheme] }]}>
          <Text accessibilityRole="header" style={[styles.title, foreground]}>
            {t("page.moveTo")}
          </Text>
          <TextInput
            value={query}
            onChangeText={setQuery}
            accessibilityLabel={t("page.moveSearch")}
            placeholder={t("page.moveSearch")}
            placeholderTextColor={colors.labelSecondary[scheme]}
            style={[styles.input, foreground, { borderColor: colors.separator[scheme] }]}
          />
          <FlatList
            data={destinations}
            keyExtractor={({ id }) => id}
            renderItem={({ item }) =>
              button(item.title, () => {
                if (move) moved(move, item.placement);
              })
            }
            ListEmptyComponent={<Text style={foreground}>{t("page.moveNone")}</Text>}
          />
          {button(t("common.cancel"), () => setMove(undefined))}
        </SafeAreaView>
      </Modal>
    </ShellProviders>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1 },
  paneButton: { width: hitTarget.min, height: hitTarget.min },
  paneTitle: { flex: 1 },
  notice: { padding: space[2], fontSize: typography.stateMessage.size },
  slot: { position: "absolute", top: 0, left: 0 },
  iconAnchor: { position: "absolute", top: 0, left: 0, width: 1, height: 1 },
  pageTitle: { fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight },
  inkTitle: { paddingTop: 12, paddingBottom: 8 },
  surfaceLinks: { flexGrow: 0, maxHeight: 200 },
  title: { fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight, flexShrink: 1 },
  message: { fontSize: typography.stateMessage.size },
  button: { minHeight: hitTarget.min, padding: space[2], justifyContent: "center" },
  dialog: { flex: 1, padding: space[4], gap: space[2] },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.control,
    minHeight: hitTarget.min,
    padding: space[2],
    fontSize: typography.sidebarRow.size,
  },
  held: { gap: space[1], paddingVertical: space[2] },
  paneHeader: { minHeight: layout.paneHeader.height, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], paddingHorizontal: space[2] },
});
