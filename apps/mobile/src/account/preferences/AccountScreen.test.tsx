vi.mock("../../capture/CaptureDestination", () => ({ CaptureSettings: "CaptureSettings" }));
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { ShortcutEvent } from "../../../modules/shell";
import { initialPreferences } from "./model";
import { AccountScreen } from "./AccountScreen";

const identity = { issuer: "https://notes.example.test", instanceId: "a".repeat(32), userId: "owner" };
const account = { identity, state: "online" };
const profile = {
  issuer: identity.issuer,
  instanceId: identity.instanceId,
  descriptor: {
    operations: { catalog: { trash: true, sidebarExtras: true }, accountAdmin: { security: true, preferences: true, deletion: true, administration: true } },
  },
};
const preferences = {
  ...initialPreferences,
  ready: true,
  catalogGuest: false,
  values: { ...initialPreferences.values, sidebarHidden: ["newSpace", "graph", "plugin:timer"] },
};
const moveShortcut = vi.fn().mockResolvedValue(undefined);
const setSidebar = vi.fn().mockResolvedValue(undefined);
vi.mock("./sidebarBranding", () => ({ useSidebarBranding: () => [true, vi.fn()] }));
vi.mock("./ReaderPreferences", () => ({ ReaderPreferences: "ReaderPreferences" }));
vi.mock("./AccountProvider", () => ({
  useAccountPreferences: () => ({
    ready: true,
    accounts: [account],
    account,
    profile: { profile },
    session: { setSidebar },
    view: { preferences, store: { moveShortcut } },
  }),
  useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }),
}));
vi.mock("../../connection", async () => ({
  ...(await import("../../connection/types")),
  ConnectionError: (await import("../../connection/errors")).ConnectionError,
  connection: {},
}));
vi.mock("@react-navigation/native", () => ({ useFocusEffect: vi.fn(), useIsFocused: () => true, useNavigation: vi.fn(), useLinkTo: vi.fn() }));
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("../../../modules/nibloft-about", () => ({ nibloftAbout: { buildNumber: vi.fn() } }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("react-native", () => ({
  KeyboardAvoidingView: "KeyboardAvoidingView",
  ScrollView: "ScrollView",
  View: "View",
  StyleSheet: { create: (rules: unknown) => rules },
}));
vi.mock("../../design/SettingsList", () => ({ SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../plugins/timer/core/TimerProvider", () => ({ useTimer: () => ({ snapshot: { enabled: true } }) }));
let fullWidth = false;
vi.mock("../../../modules/shell", () => ({
  NativeSidebarGrid: "NativeSidebarGrid",
  usesFullWidthSidebarShortcuts: () => fullWidth,
  setFullWidthSidebarShortcuts: (_account: string, value: boolean) => { fullWidth = value; },
}));
vi.mock("../../../modules/controls", () => ({ MenuButton: "MenuButton" }));
vi.mock("./SettingsHeader", () => ({ SettingsHeader: "SettingsHeader" }));
vi.mock("./SettingsUI", () => ({
  Choices: "Choices",
  SettingsText: "SettingsText",
  SettingsGroup: "SettingsGroup",
  SettingsSwitch: "SettingsSwitch",
}));
const current = vi.hoisted(() => vi.fn((): { profile?: { role: string } } => ({})));
vi.mock("../profile/current", () => ({ useAccountProfile: () => ({ authorization: 0, ...current() }) }));
vi.mock("../profile/ProfileSection", () => ({ ProfileSection: "ProfileSection" }));
vi.mock("../deletion/AccountDeletionRow", () => ({ AccountDeletionRow: "AccountDeletionRow" }));
vi.mock("../../security/AccountSecurity", () => ({ AccountSecurity: "AccountSecurity" }));
vi.mock("../../spaces/SpaceSettingsSheet", () => ({ SpaceSettingsSheet: "SpaceSettingsSheet" }));
vi.mock("../../downloads/OfflineSettings", () => ({ OfflineSettings: "OfflineSettings" }));
vi.mock("../../notifications/NotificationSettings", () => ({ NotificationSettings: "NotificationSettings" }));
vi.mock("../../import/AccountImport", () => ({ AccountImport: "AccountImport" }));

const state = new Map<number, unknown>();
let next = 0;
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  useState: (initial: unknown) => {
    const index = next++;
    const read = () => (state.has(index) ? state.get(index) : initial);
    return [read(), (value: unknown) => state.set(index, typeof value === "function" ? value(read()) : value)];
  },
}));

type Props = {
  configuration?: string;
  onShortcut?: (event: { nativeEvent: ShortcutEvent & { target?: number } }) => void;
  onChange?: (value: boolean) => void;
  children?: ReactNode;
  label?: string;
  title?: string;
  onProfile?: (profile: unknown) => void;
  onPress?: () => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  if (!isValidElement<Props>(node)) return [];
  if (typeof node.type === "function") return elements((node.type as (props: Props) => ReactNode)(node.props));
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}

function render() {
  next = 0;
  return elements(AccountScreen());
}

it("keeps My account personal even for a server owner", () => {
  state.clear();
  render().find(({ type }) => type === "ProfileSection")!.props.onProfile!({ id: identity.userId, role: "admin" });
  const screen = render();
  const labels = screen.map(({ props }) => props.label ?? props.title);
  expect(labels).not.toContain("admin.title");
  expect(labels).toEqual(expect.arrayContaining(["mobileDownloads.title", "account.appearance", "account.language", "account.sidebar", "account.emails"]));
  expect(screen.map(({ type }) => type)).toEqual(expect.arrayContaining(["ProfileSection", "NotificationSettings", "AccountImport", "AccountDeletionRow"]));
  expect(screen.find(({ type }) => type === "AccountSecurity")?.props).toMatchObject({ identity, member: true });
  expect(labels).not.toContain("workspace.settings");
  expect(screen.some(({ type }) => type === "SpaceSettingsSheet")).toBe(false);
});

function grids(screen = render()) {
  return screen
    .filter(({ type }) => type === "NativeSidebarGrid")
    .map(({ props }) => {
      const { items, hidden, fullWidth } = JSON.parse(props.configuration!) as { items: { id: string }[]; hidden: boolean; fullWidth: boolean };
      return { hidden, fullWidth, ids: items.map(({ id }) => id), edit: (nativeEvent: ShortcutEvent & { target?: number }) => props.onShortcut!({ nativeEvent }) };
    });
}

it("moves shortcuts after React Native supplies the event target tag, in both layouts", () => {
  state.clear();
  const screen = render();
  const [shown, hidden] = grids(screen);
  expect(shown!.ids).toEqual(["home", "tasks", "reminders", "library", "search", "capture"]);
  expect(hidden!.ids).toEqual(["graph", "timer"]);
  const switches = screen.filter(({ type }) => type === "SettingsSwitch").map(({ props }) => props.label);
  expect(switches).toEqual(expect.arrayContaining(["account.sidebarBranding", "favorites.title", "sidebar.shared", "trash.title"]));
  expect(switches).not.toContain("workspace.new");
  expect(switches).not.toContain("inbox.title");
  expect(screen.some(({ props }) => props.title === "mobileSidebar.reorder")).toBe(false);
  expect(shown!.fullWidth).toBe(false);
  const layoutSwitch = screen.find(({ props }) => props.label === "account.sidebarFullWidth")!.props;
  layoutSwitch.onChange!(true);
  const [fullWidthShown, fullWidthHidden] = grids();
  expect(fullWidthShown!.fullWidth).toBe(true);
  expect(fullWidthHidden!.fullWidth).toBe(true);
  moveShortcut.mockClear();
  shown!.edit({ action: "move", id: "capture", targetId: "home", target: 42 });
  fullWidthShown!.edit({ action: "move", id: "home", targetId: "tasks", target: 43 });
  expect(moveShortcut.mock.calls).toEqual([
    [{ id: "capture", target: "home", before: true, visible: shown!.ids }],
    [{ id: "home", target: "tasks", before: false, visible: shown!.ids }],
  ]);
  shown!.edit({ action: "move", id: "timer", targetId: "home", target: 44 });
  expect(moveShortcut).toHaveBeenCalledTimes(2);
  layoutSwitch.onChange!(false);
});

it("retains each rapid tap until SQLite publishes, and restores even the last hidden guest shortcut", async () => {
  state.clear();
  setSidebar.mockClear();
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  setSidebar.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  grids()[1]!.edit({ action: "show", id: "timer" });
  expect(grids()[0]!.ids).toContain("timer");
  grids()[0]!.edit({ action: "hide", id: "timer" });
  first.resolve();
  await first.promise;
  expect(grids()[1]!.ids).toContain("timer");
  last.resolve();
  await last.promise;
  expect(setSidebar.mock.calls).toEqual([
    ["plugin:timer", true],
    ["plugin:timer", false],
  ]);

  render().find(({ type }) => type === "ProfileSection")!.props.onProfile!({ id: identity.userId, role: "guest" });
  const guest = render();
  expect(grids(guest).map(({ ids }) => ids)).toEqual([["home", "reminders", "search"]]);
  expect(guest.map(({ props }) => props.label)).not.toContain("trash.title");
  const grid = grids(guest)[0]!;
  grid.edit({ action: "show", id: "timer" });
  grid.edit({ action: "move", id: "capture", targetId: "search" });
  expect(setSidebar).toHaveBeenCalledTimes(2);
  for (const id of grid.ids) grid.edit({ action: "hide", id });
  const remaining = grids();
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toMatchObject({ hidden: true, ids: grid.ids });
  remaining[0]!.edit({ action: "show", id: "search" });
  expect(grids()[0]).toMatchObject({ hidden: false, ids: ["search"] });
});

it("follows a newer sidebar role without granting access to account security from a sidebar read", () => {
  state.clear();
  render().find(({ type }) => type === "ProfileSection")!.props.onProfile!({ id: identity.userId, role: "guest" });
  current.mockReturnValueOnce({ profile: { role: "member" } });
  const promoted = render();
  expect(grids(promoted)[0]?.ids).toEqual(["home", "tasks", "reminders", "library", "search", "capture"]);
  expect(promoted.find(({ type }) => type === "AccountSecurity")?.props).toMatchObject({ member: false });
  promoted.find(({ type }) => type === "ProfileSection")!.props.onProfile!({ id: identity.userId, role: "member" });
  current.mockReturnValueOnce({ profile: { role: "guest" } });
  const demoted = render();
  expect(grids(demoted).map(({ ids }) => ids)).toEqual([["home", "reminders", "search"]]);
  expect(demoted.find(({ type }) => type === "AccountSecurity")?.props).toMatchObject({ member: false });
});
