import { createRequire } from "node:module";
import { act as reactAct, useId, useLayoutEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { ShellEvent } from "../../modules/shell";
import { observeProfile } from "../../src/account/profile/current";
import { accountKey, type ServerProfile } from "../../src/connection/types";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import { DocumentDrafts } from "../../src/document/drafts";
import { endDraftAccess, recordDraftText, recoveryUpdate } from "../../src/document/edit/access";
import { appendDocumentEdit } from "../../src/document/edit/journal";
import type { Place } from "../../src/document/places";
import type { DownloadQueue } from "../../src/downloads/queue";
import type { GalleryStatus } from "../../src/gallery/creation";
import { PRODUCT_MANAGEMENT, type MobileFeatureSpace } from "../../src/reuse/features";
import { tIn } from "../../src/reuse/i18n";
import type { SearchLocator } from "../../src/search/query";
import { PropertyChangedAgain, PropertyEditError } from "../../src/database/schema/definition";
import { AppShell } from "../../src/shell/AppShell";
import type { Translate } from "../../src/sidebar/model";
import { appendDocumentUpdate, type Replica } from "../../src/storage";
import type { PageFrame } from "../../src/sync/types";
import type { NotSent } from "../../src/sync";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import { readSidebarSnapshot } from "../../src/sync/view";
import { makeWindow, openBeside, openTab } from "../../src/tabs/model";
import { fakeProjection, selection } from "../database/fixture";
import { untold } from "../document/edit/record-fixture";
import { DB, rowFrames, schema } from "../document/edit/row-fixture";
import { catalog, fixture, identity, generation, now, page, space } from "./fixtures";
import { independentAsset, linkedAsset, linkedAttachment } from "./linked-attachment";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type ShellProps = { ref?: { current: unknown }; children?: ReactNode; configuration: string; downloads: string; onShellEvent(event: { nativeEvent: ShellEvent }): void };
const native = vi.hoisted(() => ({
  shell: vi.fn((props: ShellProps): ReactNode => {
    if (props.ref && native.sidebar) props.ref.current = { applySidebar: native.sidebar };
    return native.drawn ? props.children : null;
  }),
  /** Set by a test that looks at the rows of the sidebar, which the native view is sent by themselves. */
  sidebar: undefined as ((update: string) => Promise<void>) | undefined,
  button: vi.fn((_props: { label: string; onPress(): void }) => null),
  queue: undefined as DownloadQueue | undefined,
  engine: vi.fn(),
  open: vi.fn<() => Promise<Replica>>(),
  authorize: vi.fn(),
  alert: vi.fn<(...args: [string, string?, { onPress?: () => void }[]?]) => void>(),
  /** Set by a test that looks at a pane's content: its texts, fields and buttons, drawn or gone. */
  drawn: undefined as Map<string, { kind: "text" | "field" | "button"; text: string; press?: () => void }> | undefined,
  identity: undefined as object | undefined,
  drafts: undefined as DocumentDrafts | undefined,
  wake: vi.fn(),
  replaceColumn: vi.fn<(record: NotSent) => Promise<string | undefined>>(),
  /** What the shell last gave each of these screens; the reader and the row page while a pane's content is drawn. */
  screens: {} as { reader?: { pageId: string; place?: Place }; row?: { rowId: string; place?: Place }; search?: SearchProps; tasks?: TasksProps; place?: { spaceId: string; place: { path: string } } },
}));
const inferenceChecks = vi.hoisted(() => [] as { development: boolean; optIn: string | undefined; enabled: boolean }[]);
type SearchProps = { open(hit: { id: string; locator: SearchLocator }): void };
type TasksProps = { open(id: string, locator?: SearchLocator): void };
type Drawable = { children?: ReactNode; value?: string; onPress?: () => void };
/** The one text in a button. */
const labelOf = (node: ReactNode): string =>
  typeof node === "string" ? node : ((node as { props?: { children?: ReactNode } } | undefined)?.props ? labelOf((node as { props: { children?: ReactNode } }).props.children) : "");
function useDrawn(kind: "text" | "field" | "button", { children, value, onPress }: Drawable) {
  const id = useId();
  const text = kind === "field" ? (value ?? "") : labelOf(children);
  useLayoutEffect(() => {
    const drawn = native.drawn;
    drawn?.set(id, { kind, text, press: onPress });
    return () => void drawn?.delete(id);
  }, [id, kind, text, onPress]);
  return null;
}
const Box = ({ children }: Drawable) => (native.drawn ? (children ?? null) : null);
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Alert: { alert: native.alert },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: { announceForAccessibility() {} },
  StyleSheet: { create: (rules: unknown) => rules },
  useWindowDimensions: () => ({ width: 1200, height: 900 }),
  Modal: () => null,
  View: (props: Drawable) => Box(props),
  Text: (props: Drawable) => useDrawn("text", props),
  Pressable: (props: Drawable) => useDrawn("button", props),
  FlatList: () => null,
  TextInput: (props: Drawable) => useDrawn("field", props),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: () => null }));
vi.mock(import("../../src/ai/entry"), async (actual) => {
  vi.stubEnv("EXPO_PUBLIC_NIBLOFT_TEST_TEXT_INFERENCE", "1");
  const entry = await actual();
  return {
    ...entry,
    inferenceTestEnabled(development: boolean, optIn: string | undefined) {
      const enabled = entry.inferenceTestEnabled(development, optIn);
      inferenceChecks.push({ development, optIn, enabled });
      return enabled;
    },
  };
});
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../../modules/shell", () => ({ NativeShell: native.shell, NativeTabControl: () => null, smokeShellWidth: () => 0, collapsedSpaces: () => [] }));
vi.mock("../../modules/controls", () => ({ SearchField: () => null }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: ({ children }: { children?: ReactNode }) => children ?? null }));
function Container({ children }: { children: ReactNode }) {
  return children;
}
vi.mock("../../src/design/Sheet", () => ({ Sheet: Container }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsList: Container }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  SettingsButton: native.button,
  SettingsGroup: Container,
  SettingsText: () => null,
  Choices: () => null,
}));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: {} }));
vi.mock("../../modules/notifications", () => ({ notifications: undefined }));
vi.mock("../../src/downloads/context", async () => {
  const { useSyncExternalStore } = await import("react");
  const none = new Map();
  return {
    useDownloadQueue: () => native.queue,
    // The sidebar's marks read the same queue's per-page states.
    useDownloadStatuses: () =>
      useSyncExternalStore(
        (notify: () => void) => native.queue?.subscribeStatuses(notify) ?? (() => {}),
        () => native.queue?.getStatuses() ?? none,
      ),
  };
});
vi.mock("../../src/storage/expo", () => ({ replicaStorage: { open: native.open } }));
vi.mock("../../src/connection/runtime", () => ({
  connection: { forAccount: () => ({}), subscribeAuthorization: native.authorize },
  onConnectionPathChanged: () => ({ remove() {} }),
}));
vi.mock("../../src/sync/native", () => ({
  openAccountSync: native.engine,
  nativePageId: vi.fn(),
  openAccountDatabaseModel: async () => ({ observeRowTitle: () => () => {}, replacePropertyFailure: native.replaceColumn }),
  openDocumentDrafts: async () => native.drafts,
  flushDocumentDrafts: () => undefined,
  wakeAccountSync: native.wake,
  retainCoverPreparation: () => () => {},
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({
    beforeAccountChange: {},
    view: { preferences: {} },
    ...(native.identity && { account: { identity: native.identity } }),
  }),
  useAccountPresentation: () => ({ scheme: "light", locale: "en", t }),
}));
vi.mock("../../src/account/preferences/sidebarShortcutLayout", () => ({ useShortcutLayout: () => [false] }));
vi.mock("../../src/account/preferences/sidebarBranding", () => ({ useSidebarBranding: () => [false] }));
vi.mock("../../src/sidebar/useSidebarLogo", () => ({ useSidebarLogo: vi.fn() }));
vi.mock("../../src/sidebar/useReminderCount", () => ({ useReminderCount: vi.fn() }));
vi.mock("../../src/notifications/reminder-source", () => ({ reminderAccountAvailable: () => false }));
vi.mock("../../src/notifications/navigation", () => ({ useNotificationTarget: vi.fn(), openNotificationTarget: vi.fn() }));
vi.mock("../../src/capture/useCaptures", () => ({ useCaptures: () => ({ captures: [] }) }));
vi.mock("../../src/import/useImports", () => ({ useImports: () => ({ files: [], csv: [] }) }));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: () => 0 }));
vi.mock("../../src/database/savedViews", () => ({ useSavedViews: () => [{}] }));
vi.mock("../../src/database/useWeekStart", () => ({ useWeekStart: vi.fn() }));
vi.mock("../../src/discussion/DiscussionInspector", () => ({ useDiscussionInspector: vi.fn() }));
vi.mock("../../src/file/useFilePages", () => ({ useFilePages: vi.fn() }));
vi.mock("../../src/database/files/useFileCells", () => ({
  useFileCellsSupported: () => false,
  usePageFilesSupported: () => false,
  useRefusedFileChanges: () => [],
  useFileCellRuntime: () => undefined,
  useRefusedFiles: () => [],
  useHeldFileEdits: () => ({ files: [], loaded: true, addAgain: async () => undefined, discard: async () => undefined }),
  useKeptFiles: () => [],
}));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => [] }));
vi.mock("../../src/plugins/timer/core/TimerProvider", () => ({ useTimer: () => ({ snapshot: {} }) }));
vi.mock("../../src/plugins/timer/core/TimerPanel", () => ({ TimerSheet: () => null, SidebarTimer: () => null, TimerFeedback: () => null }));
vi.mock("../../src/ink/sync/runtime", () => ({}));
vi.mock("../../src/tabs/TabBar", () => ({ TabBar: () => null, tabActions: () => [] }));
vi.mock("../../src/tabs/PaneScroll", () => ({ PaneScroll: (props: Drawable) => Box(props), paneContentStyle: {} }));
vi.mock("../../src/design/feedback", () => ({ Toast: () => null }));
vi.mock("../../src/design/InspectorSection", () => ({ UnavailableInspector: () => null }));
vi.mock("../../src/shell/InspectorPane", () => ({ InspectorPane: () => null }));
vi.mock("../../src/home/HomeView", () => ({ HomeView: () => null }));
vi.mock("../../src/document/read/DocumentReader", () => ({
  DocumentReader: (props: { pageId: string; place?: Place }) => {
    native.screens.reader = props;
    return null;
  },
  useDocumentEditable: () => false,
}));
vi.mock("../../src/library/BacklinksPanel", () => ({ BacklinksPanel: () => null }));
vi.mock("../../src/library/LibraryScreen", () => ({}));
vi.mock("../../src/graph/GraphScreen", () => ({}));
vi.mock("../../src/page-actions/CoverPreview", () => ({}));
vi.mock("../../src/page-actions/CoverSheet", () => ({}));
vi.mock("../../src/page-actions/TrashView", () => ({}));
vi.mock("../../src/capture/CaptureSheet", () => ({}));
vi.mock("../../src/search/SearchSheet", () => ({
  SearchSheet: (props: SearchProps) => {
    native.screens.search = props;
    return null;
  },
}));
vi.mock("../../src/sharing/SharingSheet", () => ({}));
vi.mock("../../src/spaces/SpaceSettingsSheet", () => ({}));
vi.mock("../../src/import/ImportSheet", () => ({}));
vi.mock("../../src/tasks/TasksView", () => ({
  TasksView: (props: TasksProps) => {
    native.screens.tasks = props;
    return null;
  },
}));
vi.mock("../../src/notices/Inbox", () => ({}));
vi.mock("../../src/notices/watching/WatchBell", () => ({}));
vi.mock("../../src/database/DatabasePage", () => ({ DatabasePage: () => null }));
vi.mock("../../src/database/DatabaseRowPage", () => ({
  DatabaseRowPage: (props: { rowId: string; place?: Place }) => {
    native.screens.row = props;
    return null;
  },
}));
vi.mock("../../src/ink/pages", () => ({}));
vi.mock("../../src/features/FeaturePlacePage", () => ({
  FeaturePlacePage: (props: { spaceId: string; place: { path: string } }) => {
    native.screens.place = props;
    return null;
  },
}));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));

const t: Translate = (key, vars) => tIn("en", key, vars);
let nextAccount = 0;
const target = (id: string) => ({ type: "page" as const, id });
const shared = (role: PageFrame["role"] = "full"): PageFrame => ({
  ...page("note", "a"),
  role,
  tree: { parentId: null, section: "shared", sharedGrant: null, spaceRow: null, createdAt: 0 },
});
const member = { ...shared(), tree: { ...shared().tree!, section: "space" as const } };
const sidebar = { type: "sidebar" as const, hidden: [], homePageId: "home-id", inboxPageId: "inbox-id", captureTargetPageId: null };
const shortcuts = [sidebar, page("home-id", "personal"), page("inbox-id", "personal")];

type Fixture = Awaited<ReturnType<typeof fixture>>;
let prepared: { f: Fixture; accountId: string };
// Creating a database runs every migration with full syncs. Each case gets its own before its time starts.
beforeEach(async (context) => {
  const dir = makeTestTempDir("shell-toolbar-");
  const accountId = "shell-" + ++nextAccount;
  const opened: Fixture[] = [];
  context.onTestFinished(async () => {
    await Promise.all(opened.map((f) => f.close()));
    await removeTestTempDir(dir);
  });
  const f = await fixture(dir, { accountId });
  opened.push(f);
  prepared = { f, accountId };
});

/** The sidebar's reads of the replica that have not come back. */
const reads = new Set<Promise<unknown>>();
/**
 * React's `act`, which also waits for the sidebar's reads and draws them: the shell reads the replica again after a
 * change, and React's own does not wait for that, so on a busy machine a test would look at the toolbar before it.
 * The download queue reads the catalog on its own, and the toolbar offers a download once both agree: a test that
 * changes the catalog waits for `f.queue.settled()` itself, as some tests hold a transfer open.
 */
async function act(run: () => unknown) {
  await reactAct(async () => void (await run()));
  do await reactAct(async () => void (await Promise.all(reads)));
  while (reads.size);
}

async function mount(frames: Parameters<typeof catalog>[1], offline = false, galleryStatus?: GalleryStatus, featureSpaces?: MobileFeatureSpace[]) {
  const { f, accountId } = prepared;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as {
    createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
  };
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  const account = { identity: { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: accountId }, state: "offline" as const };
  const server = galleryStatus
    ? ({
        ...account.identity,
        descriptor: {
          operations: { commands: { pages: true, galleryCreate: true, galleryPlacement: true, galleryBlueprintVersion: 1 } },
          pageTypes: { creatable: ["document"] },
        },
      } as unknown as ServerProfile)
    : undefined;
  if (offline) f.network("offline");
  const release = Promise.withResolvers<void>();
  // Keep this before the first await: Vitest gives a late registration to whichever case is running by then.
  onTestFinished(async () => {
    release.resolve();
    await act(async () => root.unmount());
    native.queue = undefined;
    native.drawn = undefined;
    native.sidebar = undefined;
    native.screens = {};
    native.identity = undefined;
    native.drafts = undefined;
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });
  if (frames.some((frame) => frame.type === "sidebar"))
    await replaceCatalog(f.replica, "session", { incarnation: generation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
  else await catalog(f.replica, frames);
  await f.queue.settled();
  native.queue = f.queue;
  native.open.mockResolvedValue(f.replica);
  native.authorize.mockReturnValue(() => {});
  const reviewGallery = vi.fn(async (_commandId: string, _pageId: string, active: () => boolean) => {
    if (!active()) throw new Error();
    galleryStatus = undefined;
  });
  native.engine.mockResolvedValue({
    reviewGallery,
    ...(featureSpaces && { featureSpaces: { supported: () => true, read: async () => featureSpaces, subscribe: () => () => {} } }),
    // A server without web links and page links: nothing of them is on any screen.
    supportsPageLinks: () => false,
    readSidebarSnapshot: () => {
      const read = (async () => {
        const snapshot = await readSidebarSnapshot(f.replica);
        if (snapshot.gallery && galleryStatus) snapshot.gallery.status = galleryStatus;
        return snapshot;
      })();
      reads.add(read);
      const done = () => void reads.delete(read);
      read.then(done, done);
      return read;
    },
    readPendingPageCommands: async () => [],
    readNotSent: async () => [],
    readChangesLocked: async () => false,
    subscribe: () => () => {},
    getSnapshot: () => ({ phase: "idle" }),
    subscribeSidebar: (update: () => void) =>
      f.replica.subscribe(({ changes }) => {
        if (changes.some(({ table }) => ["sync_catalog", "sync_frames", "document_trash"].includes(table))) update();
      }),
  });
  const pins = vi.spyOn(f.queue, "pin");
  const manage = vi.fn();
  const props = () => native.shell.mock.lastCall![0];
  const config = () => JSON.parse(props().configuration);
  const event = (action: string, text?: string, shell = props(), row?: string) => shell.onShellEvent({ nativeEvent: { action, text, ...(row && { row }) } });
  const restore = async (id?: string, databaseId?: string) => {
    const nav = makeWindow();
    const navigation = id ? { ...nav, main: openTab(nav.main, { ...target(id), databaseId }) } : nav;
    await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  };
  const role = async (role: "member" | "guest") => {
    await act(async () => {
      await observeProfile(account.identity, async () => ({ role, id: accountId, name: "Owner", email: "", avatarUrl: null }));
    });
  };
  const render = async (userId = accountId) => {
    const current = userId === accountId ? account : { ...account, identity: { ...account.identity, userId } };
    await act(async () => root.render(<AppShell account={current} server={server} openAccount={vi.fn()} openOffline={manage} />));
  };
  await render();
  return { f, account, event, props, config, restore, pins, role, manage, release, render, reviewGallery };
}

it("loads the shell with inference disabled when the runtime omits __DEV__, even with the test opt-in", () => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  expect(typeof __DEV__).toBe("undefined");
  expect(inferenceChecks).toEqual([{ development: false, optIn: "1", enabled: false }]);
});

it.each([true, false])("has Trackers in the sidebar under a space where product management is on, and opens its page (%s)", async (on) => {
  const rows = new Map<string, { id: string; title: string; parentRow?: string }>();
  native.sidebar = async (update) => JSON.parse(update).rows.forEach((row: { id: string; title: string }) => rows.set(row.id, row));
  const features = on ? [{ id: PRODUCT_MANAGEMENT, name: "Product management" }] : [];
  const { event, props, config } = await mount([space("a"), member], false, undefined, [{ id: "a", features, trackers: [] }]);
  expect([...rows.keys()]).toContain("space:a");
  const place = "place:a/trackers";
  if (on) expect(rows.get(place)).toMatchObject({ title: t("trackers.title"), parentRow: "space:a" });
  else expect([...rows.keys()]).not.toContain(place);
  native.drawn = new Map();
  await act(async () => event("open", undefined, props(), place));
  expect(config().title === t("trackers.title")).toBe(on);
  if (on) expect(native.screens.place).toMatchObject({ spaceId: "a", place: { path: "trackers" } });
  else expect(native.screens.place).toBeUndefined();
});

it("lists the typing of a held row once under what was not sent, opens it, and lists nothing once it is discarded", async () => {
  const { f, account, event, props } = await mount([space("a"), member]);
  native.identity = account.identity;
  native.drafts = new DocumentDrafts(
    f.replica,
    () => true,
    () => "retry",
  );
  native.drawn = new Map();
  const drawn = (kind: "text" | "field" | "button") => [...native.drawn!.values()].filter((entry) => entry.kind === kind);
  const labels = () => drawn("button").map(({ text }) => text);
  const press = (label: string) => act(async () => drawn("button").find(({ text }) => text === label)!.press!());
  // A database row with typing from the editor and from its draft, which the trash holds: nothing in the catalog names it.
  await act(async () => {
    await f.replica.write(function* (tx) {
      const entry = { pageId: "r1", session: "session", generation, record: untold("typed in the row") };
      yield* appendDocumentEdit(tx, { ...entry, operationId: "edit-1", update: new Uint8Array([0, 0]), typed: "typed in the row" });
      yield* tx.run(
        { table: "document_drafts", key: "r1" },
        "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('r1', 'create-r1', 'session', ?, 'db')",
        [generation],
      );
      yield* tx.run({ table: "document_trash", key: "r1" }, "INSERT INTO document_trash(page_id, root, database_id) VALUES ('r1', 'r1', 'db')");
    });
  });
  const nav = makeWindow();
  const navigation = { ...nav, main: openTab(nav.main, { type: "destination" as const, id: "status" }) };
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  // Counted once in the sidebar's status row, and one button in the list it opens.
  expect(JSON.stringify(props())).toContain(t("offline.failed", { count: 1 }));
  expect(labels().filter((label) => label === t("documentReader.recoverDraft"))).toHaveLength(1);

  await press(t("documentReader.recoverDraft"));
  expect(drawn("field").map(({ text }) => text)).toEqual(["typed in the row"]);
  expect(drawn("text").map(({ text }) => text)).toContain(t("documentReader.draft.forbidden"));
  expect(labels()).toEqual(expect.arrayContaining([t("mobileDiscussion.retry"), t("documentReader.copyDraft"), t("documentReader.discardDraft")]));

  await press(t("documentReader.discardDraft"));
  await act(async () => native.alert.mock.lastCall![2]!.at(-1)!.onPress!());
  expect(drawn("field")).toEqual([]);
  expect((await readSidebarSnapshot(f.replica)).tree.documentRecovery).toBeUndefined();
  expect(JSON.stringify(props())).not.toContain(t("offline.failed", { count: 1 }));
});

it.each(["the recovery list", "its database"])("shows recovered text of a row this iPad can open, from %s, without saying that access is lost", async (from) => {
  const { f, account, event } = await mount([space("a"), member, { ...page(DB, "a"), kind: "database" } as PageFrame]);
  native.identity = account.identity;
  native.drafts = new DocumentDrafts(f.replica, () => true, () => "retry");
  native.drawn = new Map();
  const drawn = (kind: "text" | "field" | "button") => [...native.drawn!.values()].filter((entry) => entry.kind === kind);
  const projection = fakeProjection([schema, ...rowFrames(["r1"])]);
  projection.generation(generation);
  const model = new DatabaseReplica(f.replica, { ...projection.transport, session: async () => "session" });
  await act(async () => {
    await model.follow(selection);
    expect(await model.refresh(selection)).toBe("current");
    // The row's draft could not be placed after signing in again: its typing became recovered text.
    await f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "document_drafts", key: "r1" },
        "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES ('r1', 'create-r1', 'session', ?, ?)",
        [generation, DB],
      );
      yield* appendDocumentUpdate(tx, { pageId: "r1", operationId: "op", bytes: recoveryUpdate("typed here"), origin: "local" });
      yield* recordDraftText(tx, "r1", "op", "typed here");
      yield* endDraftAccess(tx, "r1", "dependencies");
    });
    // The catalog's own refresh, which the sidebar follows.
    await f.replica.write((tx) => tx.run({ table: "sync_catalog", key: "seq" }, "UPDATE sync_catalog SET session = session"));
  });
  const nav = makeWindow();
  const target = from === "its database" ? { type: "page" as const, id: "r1", databaseId: DB } : { type: "destination" as const, id: "status" };
  const navigation = { ...nav, main: openTab(nav.main, target) };
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  if (from === "the recovery list") await act(async () => drawn("button").find(({ text }) => text === t("documentReader.recoverDraft"))!.press!());
  expect(drawn("field").map(({ text }) => text)).toEqual(["typed here"]);
  const texts = drawn("text").map(({ text }) => text);
  expect(texts).toContain(`${t("documentReader.draft.dependencies")} ${t("mobileDocumentEditor.recoveredNote")}`);
  expect(texts).not.toContain(t("mobileSidebar.accessLost"));
  expect(texts).not.toContain(t("documentReader.draft.gone"));
});

it.each([
  ["the server can't be asked", new ConnectionError("offline", { delivery: "unsent" }), "offline.unavailable", 0],
  ["the person has left the space", new ConnectionError("forbidden", { delivery: "unsent" }), "error.forbidden", 1],
  ["the cover is no longer there", new Error("The edit is no longer available for review."), "mobileSidebar.editFailed", 0],
] as const)("says why Retry of a cover the space had no room for sent nothing when %s", async (_why, failure, message, syncs) => {
  const { f, account, event } = await mount([space("a"), member]);
  native.drawn = new Map();
  const held = {
    command: { id: "cover", type: "page.setCover", payload: { id: member.id }, base: {} },
    reason: "storage_limit:instance_limit",
    values: {},
    coverDraft: { kind: "file", filename: "cover.png" },
    coverCanRetry: true,
  } as unknown as NotSent;
  const resubmitNotSent = vi.fn(async (_id: string) => {
    throw failure;
  });
  Object.assign(await native.engine(), { readNotSent: async () => [held], resubmitNotSent });
  const nav = makeWindow();
  const navigation = { ...nav, main: openTab(nav.main, { type: "destination" as const, id: "status" }) };
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  // The catalog's own refresh, which the sidebar follows.
  await act(async () => void (await f.replica.write((tx) => tx.run({ table: "sync_catalog", key: "seq" }, "UPDATE sync_catalog SET session = session"))));
  native.wake.mockClear();
  await act(async () => [...native.drawn!.values()].find(({ kind, text }) => kind === "button" && text === t("surfaceSync.retry"))!.press!());
  expect(resubmitNotSent).toHaveBeenCalledExactlyOnceWith("cover");
  expect(native.alert.mock.calls).toEqual([[t(message)]]);
  // Only a sync can lock what the person may no longer change.
  expect(native.wake).toHaveBeenCalledTimes(syncs);
});

it("says that changes are locked where nothing may be shown of them, and nothing once they are free", async () => {
  const { f, account, event } = await mount([space("a"), member]);
  native.drawn = new Map();
  let locked = true;
  Object.assign(await native.engine(), { readChangesLocked: async () => locked });
  const nav = makeWindow();
  const navigation = { ...nav, main: openTab(nav.main, { type: "destination" as const, id: "status" }) };
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  const refresh = () => act(async () => void (await f.replica.write((tx) => tx.run({ table: "sync_catalog", key: "seq" }, "UPDATE sync_catalog SET session = session"))));
  const texts = () => [...native.drawn!.values()].map(({ text }) => text);
  await refresh();
  expect(texts()).toContain(t("mobileSidebar.changesLocked"));
  expect(texts()).not.toContain(t("common.copy"));
  locked = false;
  native.drawn = new Map();
  await refresh();
  expect(texts()).not.toContain(t("mobileSidebar.changesLocked"));
});

it("asks again with the newer version when a column changed once more before Replace, and says when it is gone", async () => {
  const { f, account, event } = await mount([space("a"), { ...page("tasks", "a"), kind: "database", role: "full" }]);
  native.drawn = new Map();
  const column = (name: string) => ({ name, type: "text", config: {} });
  const held = (current: string) =>
    ({
      command: { id: "rename", type: "property.update", payload: { databaseId: "tasks", id: "stage", name: "Mine" }, base: {}, dependsOn: [] },
      reason: "conflicted",
      outcome: null,
      values: { property: { intent: column("Mine"), base: column("Stage"), current: column(current) } },
    }) as unknown as NotSent;
  Object.assign(await native.engine(), { readNotSent: async () => [held("Theirs")] });
  const nav = makeWindow();
  const navigation = { ...nav, main: openTab(nav.main, { type: "destination" as const, id: "status" }) };
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  await act(async () => void (await f.replica.write((tx) => tx.run({ table: "sync_catalog", key: "seq" }, "UPDATE sync_catalog SET session = session"))));
  const text = (version: string) => expect.stringContaining(version);
  const replace = () => act(async () => native.alert.mock.lastCall![2]!.at(-1)!.onPress!());
  await act(async () => [...native.drawn!.values()].find(({ kind, text }) => kind === "button" && text === t("mobileDatabase.replaceValue"))!.press!());
  expect(native.alert).toHaveBeenLastCalledWith(t("mobileProperty.conflict"), text("Theirs"), expect.any(Array));
  for (const version of ["Newer", "Newest"]) {
    native.replaceColumn.mockRejectedValueOnce(new PropertyChangedAgain(held(version)));
    await replace();
    expect(native.alert).toHaveBeenLastCalledWith(t("mobileProperty.changedAgain"), text(version), expect.any(Array));
  }
  native.replaceColumn.mockRejectedValueOnce(new PropertyEditError("deleted", "The property was deleted."));
  await replace();
  expect(native.alert.mock.lastCall).toEqual([t("mobileProperty.deleted")]);
  // Each answer was about the version that was shown.
  expect(native.replaceColumn.mock.calls.map(([{ values }]) => (values.property!.current as { name: string }).name)).toEqual(["Theirs", "Newer", "Newest"]);
});

it("opens a search result's page itself at its block, one without a block at its top, and the same result again", async () => {
  const { restore, event, config } = await mount([space("a"), member, page("other", "a")], true);
  native.drawn = new Map();
  await restore("other");
  expect(native.screens.reader).toMatchObject({ pageId: "other", place: undefined });
  const search = async (locator: SearchLocator) => {
    await act(async () => event("search"));
    await act(async () => native.screens.search!.open({ id: locator.pageId, locator }));
  };
  await search({ pageId: "note", block: "passage", find: "word" });
  expect(config().title).toBe(member.title);
  const first = native.screens.reader!;
  expect(first).toMatchObject({ pageId: "note", place: { block: "passage", find: "word" } });
  // The same result chosen again is another visit, which shows the block again.
  await search({ pageId: "note", block: "passage", find: "word" });
  expect(native.screens.reader!.place).toMatchObject({ block: "passage", find: "word" });
  expect(native.screens.reader!.place!.visit).not.toBe(first.place!.visit);
  await search({ pageId: "other" });
  expect(native.screens.reader).toMatchObject({ pageId: "other", place: undefined });
});

it("opens a task's page at its block, or at its rank when the block has no ID", async () => {
  const { account, event } = await mount([space("a"), member], true);
  native.drawn = new Map();
  const tasks = async () => {
    const nav = makeWindow();
    const navigation = { ...nav, main: openTab(nav.main, { type: "destination" as const, id: "tasks" }) };
    await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  };
  await tasks();
  await act(async () => native.screens.tasks!.open("note", { pageId: "note", block: "b1", find: "Water the plants" }));
  expect(native.screens.reader).toMatchObject({ pageId: "note", place: { block: "b1", find: "Water the plants" } });
  await tasks();
  await act(async () => native.screens.tasks!.open("note", { pageId: "note", task: 4 }));
  expect(native.screens.reader).toMatchObject({ pageId: "note", place: { task: 4 } });
});

it("says that a database isn't available where somebody has a part of it, and nothing of what it is", async () => {
  const database = (id: string, more: object) => ({ ...page(id), kind: "database" as const, role: "viewer" as const, ...more });
  const { restore } = await mount([space(), database("part", { partial: true }), database("whole", {})]);
  native.drawn = new Map();
  const texts = () => [...native.drawn!.values()].map(({ text }) => text);
  await restore("part");
  expect(texts()).toContain(t("mobileSidebar.notAvailable"));
  await restore("whole");
  expect(texts()).not.toContain(t("mobileSidebar.notAvailable"));
});

it("opens a database row's page at the block of a search result", async () => {
  const row = { ...page("row", "a"), kind: "row" as const, parentId: "db" };
  const { event } = await mount([space("a"), member, { ...page("db", "a"), kind: "database" as const }, row], true);
  native.drawn = new Map();
  await act(async () => event("search"));
  await act(async () => native.screens.search!.open({ id: "row", locator: { pageId: "row", block: "passage" } }));
  expect(native.screens.row).toMatchObject({ rowId: "row", place: { block: "passage" } });
});

it("opens a confirmed gallery page only in the focused pane and waits for an explicit pin", async () => {
  const created = { ...member, id: "created", title: "Meeting notes" };
  const { f, account, event, props, config, role, pins, reviewGallery } = await mount([space("a"), member, created, page("other", "a")], true, {
    state: "applied",
    reason: null,
    openId: created.id,
    command: {
      id: "command",
      type: "gallery.create",
      base: {},
      dependsOn: [],
      payload: { id: created.id, workspaceId: "a", templateId: "builtin:meeting", locale: "en", blueprintVersion: 1, anchorDate: "2026-03-01" },
    },
  });
  await role("member");
  const nav = makeWindow();
  const navigation = openBeside({ ...nav, main: openTab(nav.main, target("other")) }, target("note"));
  await act(async () => event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation })));
  const before = config().pageDownload.token;
  await act(async () => props().onShellEvent({ nativeEvent: { row: "space:a", action: "spaceNew", text: "fromTemplate" } }));
  expect(config().pageDownload.label).toContain("note");
  const open = native.button.mock.calls.find(([button]) => button.label === t("common.open"))![0];
  await act(async () => open.onPress());
  expect(reviewGallery).toHaveBeenCalledWith("command", created.id, expect.any(Function));
  expect(config()).toMatchObject({ title: created.title, pageDownload: { label: expect.stringContaining(created.title), checked: false } });
  event("pageDownload", before);
  await act(async () => event("otherPane"));
  expect(config().pageDownload.label).toContain("other");
  await act(async () => event("otherPane"));
  expect(config().pageDownload.label).toContain(created.title);
  expect(pins).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], changes: [], manifests: [], chunks: [] });
  await act(async () => {
    event("pageDownload", config().pageDownload.token);
    await pins.mock.results[0]!.value;
    await f.queue.settled();
  });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: created.id }, true]]);
  expect(f.calls).toEqual({ bodies: [], changes: [], manifests: [], chunks: [] });
});

it("drops a removed space pin and rejects a stale dialog during another space's transfer", async () => {
  const other = [space("b"), page("busy", "b"), space("c")];
  const { f, restore, config, event, props, pins, manage, release } = await mount([space("a"), member, ...other]);
  await restore("note");
  await act(async () => {
    await f.queue.pin({ kind: "space", id: "a" }, true);
    await f.queue.settled();
  });
  const started = Promise.withResolvers<void>();
  f.wire.manifest = async () => {
    started.resolve();
    await release.promise;
    return [];
  };
  await act(async () => {
    await f.queue.pin({ kind: "page", id: "busy" }, true);
    await started.promise;
  });
  const old = props();
  const { token, checked } = config().pageDownload;
  expect(checked).toBe(true);
  const marks = JSON.parse(props().downloads);
  // The sidebar marks the pinned page and the one waiting on its held manifest, and nothing else.
  expect(marks).toEqual({
    pages: { note: "ready", busy: "queued" },
    legend: {
      ready: { symbol: "checkmark.circle.fill", label: t("mobileDownloads.ready"), checked: true },
      queued: { symbol: "clock", label: t("mobileDownloads.queued"), checked: false },
    },
  });
  event("pageDownload", token);
  const choices = native.alert.mock.lastCall![2]!;
  pins.mockClear();
  await act(async () => {
    await catalog(f.replica, [space("a"), { ...member, workspaceId: "c" }, ...other], "2");
  });
  expect(f.queue.getSnapshot().catalog.get("note")?.workspaceId).toBe("a");
  expect(config().pageDownload).toBeUndefined();
  event("manageDownload", token, old);
  event("pageDownload", token, old);
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  await act(async () => {
    await catalog(f.replica, [shared(), ...other], "3");
  });
  expect(f.queue.getSnapshot().catalogSpaces.has("a")).toBe(true);
  expect(config().subtitle).toBe(t("sidebar.shared"));
  expect.soft(config().pageDownload).toMatchObject({ checked: false, label: expect.stringContaining("Keep offline") });
  expect.soft(config().pageDownload.token).not.toBe(token);
  expect.soft(config().pageDownload.value).not.toContain("this space");
  await act(async () => {
    event("manageDownload", token, old);
    choices[0]!.onPress!();
    await Promise.all(pins.mock.results.map(({ value }) => value));
  });
  expect.soft(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  await act(async () => {
    event("pageDownload", config().pageDownload.token);
    await pins.mock.results[0]!.value;
    release.resolve();
    await f.queue.settled();
  });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: "note" }, true]]);
});

it("restores granted Home offline with zero listed spaces, then fences the account workspace on invalidation", async () => {
  const { f, account, restore, config, event, pins, manage } = await mount([...shortcuts, { ...page("child", "personal"), parentId: "home-id" }], true);
  await restore();
  expect.soft(config().title).toBe(t("home.title"));
  expect.soft(config().pageDownload?.label).toContain(t("documentReader.keepOffline"));
  const token = config().pageDownload.token;
  await act(async () => {
    native.authorize.mock.lastCall![0](account.identity);
    event("manageDownload", token);
    event("pageDownload", token);
  });
  expect(pins).not.toHaveBeenCalled();
  expect(manage).not.toHaveBeenCalled();
  expect(config().pageDownload).toBeUndefined();
  await restore("child");
  expect(config().pageDownload).toBeUndefined();
  expect(f.calls).toEqual({ bodies: [], changes: [], manifests: [], chunks: [] });
});

it("requires a fresh copy before checking the toolbar after a page is regranted", async () => {
  const remaining = [space("a"), space("b"), page("file", "b")];
  const frames = [member, ...remaining];
  const { f, restore, config, release } = await mount(frames);
  await restore("note");
  await act(async () => {
    await f.queue.pin({ kind: "space", id: "a" }, true);
    await f.queue.pin({ kind: "page", id: "note" }, true);
    await f.queue.settled();
  });
  expect(config().pageDownload?.checked).toBe(true);

  const started = Promise.withResolvers<AbortSignal>();
  let signal: AbortSignal | undefined;
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    started.resolve(args[0].signal);
    await release.promise;
    return chunk(...args);
  };
  try {
    await act(async () => {
      await f.queue.pin({ kind: "space", id: "b" }, true);
      signal = await started.promise;
    });
    await act(async () => catalog(f.replica, remaining, "2"));
    expect(config().pageDownload).toBeUndefined();
    await act(async () => catalog(f.replica, frames, "3"));
    await restore("note");
    expect(signal?.aborted).toBe(false);
    expect(await f.queue.readDocument("note")).toBeNull();
    expect(config().pageDownload).toMatchObject({ checked: false });
  } finally {
    await act(async () => {
      release.resolve();
      await f.queue.settled();
    });
  }
  expect(config().pageDownload?.checked).toBe(true);
}, 20_000);

describe("with a linked attachment and an independent copy downloaded", () => {
  const owner = page("owner", "a");
  const remaining = [space("a"), space("b"), page("file", "b"), space("c"), page("linked", "c"), page("independent", "c")];
  const frames = [owner, ...remaining];
  let shell: Awaited<ReturnType<typeof mount>>;
  beforeEach(async () => {
    shell = await mount(frames);
    const { f, restore } = shell;
    linkedAttachment(f);
    await restore("linked");
    await act(async () => {
      for (const id of ["owner", "linked", "independent"]) await f.queue.pin({ kind: "page", id }, true);
      await f.queue.settled();
    });
  });

  it("clears the toolbar check for a linked attachment until its manifest is reauthorized", async () => {
    const { f, restore, config, release } = shell;
    expect(config().pageDownload).toMatchObject({ checked: true, symbol: "checkmark.circle.fill" });
    const independent = await f.queue.readAsset("independent", independentAsset.id);
    expect(independent).toBeTruthy();

    const started = Promise.withResolvers<AbortSignal>();
    const chunk = f.wire.chunk;
    f.wire.chunk = async (...args) => {
      started.resolve(args[0].signal);
      await release.promise;
      return chunk(...args);
    };
    try {
      await act(async () => {
        await f.queue.pin({ kind: "space", id: "b" }, true);
        await started.promise;
      });
      await act(async () => catalog(f.replica, remaining, "2"));
      expect.soft(config().pageDownload?.checked).toBe(false);
      await act(async () => catalog(f.replica, frames, "3"));
      await restore("independent");
      expect(config().pageDownload?.checked).toBe(true);
      await restore("linked");
      expect((await started.promise).aborted).toBe(false);
      expect(await f.queue.readAsset("linked", linkedAsset.id)).toBeNull();
      expect(await f.queue.readAsset("independent", independentAsset.id)).toBe(independent);
      expect(config().pageDownload).toMatchObject({ checked: false });
    } finally {
      await act(async () => {
        release.resolve();
        await f.queue.settled();
      });
    }
    expect(f.calls.chunks).toHaveLength(6);
    expect(config().pageDownload).toMatchObject({ checked: true, symbol: "checkmark.circle.fill" });
  }, 20_000);
});

it.each(["member to guest", "full to viewer", "move"])("discards stale taps and Manage after %s while retaining a fresh share action", async (change) => {
  const { f, restore, config, event, role, props, pins, manage } = await mount([shared()]);
  await role("member");
  await restore("note");
  const old = props();
  const token = config().pageDownload.token;
  if (change === "member to guest") await role("guest");
  else
    await act(async () => {
      await catalog(f.replica, [change === "move" ? { ...shared(), workspaceId: "b" } : shared("viewer")], "2");
      // The queue reads a move apart from the sidebar, and there is no action until both agree (the next test).
      await f.queue.settled();
    });
  expect.soft(config().pageDownload.token).not.toBe(token);
  await act(async () => {
    event("manageDownload", token, old);
    event("pageDownload", token, old);
    event("pageDownload", token);
    await Promise.all(pins.mock.results.map(({ value }) => value));
    await f.queue.settled();
  });
  expect.soft(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  await act(async () => {
    event("pageDownload", config().pageDownload.token);
    event("pageDownload", config().pageDownload.token);
    await pins.mock.results[0]!.value;
    await f.queue.settled();
  });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: "note" }, true]]);
});

it("offers no action between the sidebar's read of a move and the queue's, then one with fresh authority", async () => {
  const { f, restore, config, event, role, props, pins, manage } = await mount([shared()]);
  await role("member");
  await restore("note");
  const old = props();
  const token = config().pageDownload.token;
  const queue = f.queue as unknown as { readData(now: number): Promise<unknown> };
  const read = queue.readData.bind(f.queue);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const late = vi.spyOn(queue, "readData").mockImplementation(async (now) => {
    reading.resolve();
    await release.promise;
    return read(now);
  });
  const pressOld = () => {
    for (const action of ["manageDownload", "pageDownload"]) {
      event(action, token, old);
      event(action, token);
    }
  };
  try {
    await act(async () => {
      await catalog(f.replica, [{ ...shared(), workspaceId: "b" }], "2");
      await reading.promise;
    });
    // The sidebar's read lands on its own; React renders it as each act ends.
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(props()).not.toBe(old);
    });
    expect(config().title).toBe("note");
    expect(config().pageDownload).toBeUndefined();
    await act(async () => pressOld());
  } finally {
    await act(async () => {
      release.resolve();
      await f.queue.settled();
    });
    late.mockRestore();
  }
  const fresh = config().pageDownload.token;
  expect(fresh).not.toBe(token);
  await act(async () => pressOld());
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  await act(async () => {
    event("pageDownload", fresh);
    await pins.mock.results[0]!.value;
    await f.queue.settled();
  });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: "note" }, true]]);
});

it("keeps the active split and tab action in Focus and rejects delayed choices after a pane switch and a move between pinned spaces", async () => {
  const spaces = [space("a"), space("b")];
  const { f, account, config, event, pins, manage } = await mount([...spaces, member, page("other", "b")]);
  const nav = makeWindow();
  const navigation = openBeside({ ...nav, main: openTab(nav.main, target("other")) }, target("note"));
  await act(async () => {
    event("restoreWorkspace", JSON.stringify({ version: 1, account: accountKey(account.identity), navigation, focus: true }));
  });
  expect(config()).toMatchObject({ focus: true, title: "note", pageDownload: { checked: false } });
  expect(pins).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
  await act(async () => {
    for (const { id } of spaces) await f.queue.pin({ kind: "space", id }, true);
    await f.queue.settled();
  });
  pins.mockClear();
  const first = config().pageDownload.token;
  event("pageDownload", first);
  const old = native.alert.mock.lastCall![2]!;
  await act(async () => event("otherPane"));
  expect(config().pageDownload.label).toContain("other");
  await act(async () => event("otherPane"));
  expect(config().pageDownload.token).not.toBe(first);
  old[1]!.onPress!();
  event("pageDownload", first);
  const second = config().pageDownload.token;
  event("pageDownload", second);
  const confirm = native.alert.mock.lastCall![2]![0]!.onPress!;
  await act(async () => {
    await catalog(f.replica, [...spaces, { ...member, workspaceId: "b" }, page("other", "b")], "2");
    await f.queue.settled();
  });
  expect(config().pageDownload).toMatchObject({ checked: true, label: expect.stringContaining("Manage") });
  expect(config().pageDownload.token).not.toBe(second);
  confirm();
  event("manageDownload", second);
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  event("pageDownload", config().pageDownload.token);
  await act(async () => {
    native.alert.mock.lastCall![2]![0]!.onPress!();
    await pins.mock.results[0]!.value;
    await f.queue.settled();
  });
  expect(config().pageDownload).toMatchObject({ checked: true, label: expect.stringContaining("separately"), value: expect.stringContaining("also kept") });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: "note" }, true]]);
});

it("does not revive the first A subscription or token after A → B → A", async () => {
  const { render, config, restore, event, props, pins, manage } = await mount([shared()]);
  await restore("note");
  const initial = props();
  const token = config().pageDownload.token;
  const opening = Promise.withResolvers<unknown>();
  native.engine.mockReturnValueOnce(opening.promise);
  await render("second");
  expect(config().pageDownload).toBeUndefined();
  const returning = Promise.withResolvers<unknown>();
  native.engine.mockReturnValueOnce(returning.promise);
  await render();
  expect(config().pageDownload).toBeUndefined();
  const original = await native.engine.mock.results[0]!.value;
  const staleSubscribe = vi.fn();
  await act(async () => opening.resolve({ ...original, subscribeSidebar: staleSubscribe }));
  expect(staleSubscribe).not.toHaveBeenCalled();
  expect(config().pageDownload).toBeUndefined();
  await act(async () => returning.resolve(original));
  expect(config().pageDownload.token).not.toBe(token);
  event("manageDownload", token, initial);
  event("pageDownload", token, initial);
  event("pageDownload", token);
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
});

it("requires the source database grant even for an unscoped projection and hides account descendants on demotion", async () => {
  const database = { ...page("db", "personal"), kind: "database" as const, parentId: "home-id" };
  const { f, restore, config, role, event, pins, manage } = await mount([...shortcuts, database, shared()]);
  await role("member");
  await restore("row", "db");
  expect(config().pageDownload).toBeUndefined();
  await act(async () => {
    await f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('source', 'db', 'session', ?, '{}')",
        [generation],
      );
      yield* tx.run(
        { table: "database_frames" },
        `INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes)
        VALUES ('source','row:row','row','row','db','{"row":{"pageType":"document","title":"Row"}}',45)`,
      );
    });
    await f.queue.settled();
  });
  const token = config().pageDownload.token;
  await role("guest");
  expect(config().pageDownload).toBeUndefined();
  event("manageDownload", token);
  event("pageDownload", token);
  await restore("db");
  expect(config().pageDownload).toBeUndefined();
  await restore();
  expect(config().title).toBe(t("sidebar.shared"));
  expect(config().pageDownload).toBeUndefined();
  await restore("note");
  expect(config().pageDownload.label).toContain("note");
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
});

it("does not grant a missing shortcut or its unlisted descendants from stale IDs", async () => {
  const { restore, config } = await mount([
    sidebar,
    { ...page("child", "personal"), parentId: "home-id" },
    { ...page("grandchild", "personal"), parentId: "child" },
    shared(),
  ]);
  await restore();
  expect(config().title).toBe(t("sidebar.shared"));
  expect(config().pageDownload).toBeUndefined();
  await restore("grandchild");
  expect(config().pageDownload).toBeUndefined();
  await restore("note");
  expect(config().pageDownload.label).toContain("note");
});

it("withholds the toolbar during a catalog grant reset even when a transfer delays queue publication", async () => {
  const { f, config, restore, event, pins, manage, release } = await mount([...shortcuts, page("busy", "personal")]);
  await restore();
  const started = Promise.withResolvers<void>();
  f.wire.manifest = async () => {
    started.resolve();
    await release.promise;
    return [];
  };
  await act(async () => {
    await f.queue.pin({ kind: "page", id: "busy" }, true);
    await started.promise;
  });
  const token = config().pageDownload.token;
  pins.mockClear();
  await act(async () => {
    await f.replica.write((tx) => markReset(tx, "grants_changed"));
    event("manageDownload", token);
    event("pageDownload", token);
  });
  expect(config().pageDownload).toBeUndefined();
  event("manageDownload", token);
  event("pageDownload", token);
  expect(manage).not.toHaveBeenCalled();
  expect(pins).not.toHaveBeenCalled();
  await act(async () => {
    release.resolve();
    await f.queue.settled();
  });
});

it("answers a tap on a browser-only plugin item with its name and where it works, and does nothing else", async () => {
  const plugins = [
    { id: "timer", title: "Timer", icon: "⏱️", enabled: true },
    { id: "example_nav", title: "Sunny board", icon: "☀", enabled: true },
  ];
  const { props, role, config, pins } = await mount([{ ...sidebar, plugins }, space("a"), member]);
  await role("member");
  const before = config();
  await act(async () => props().onShellEvent({ nativeEvent: { action: "open", row: "plugin:example_nav" } }));
  expect(native.alert.mock.calls).toEqual([["Sunny board", t("mobileSidebar.pluginInBrowser")]]);
  expect(config().title).toBe(before.title);
  expect(pins).not.toHaveBeenCalled();
});
