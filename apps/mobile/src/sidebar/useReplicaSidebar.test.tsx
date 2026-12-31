import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { AccountScreen } from "../account/preferences/AccountScreen";
import { initialPreferences } from "../account/preferences/model";
import { useSidebarBranding } from "../account/preferences/sidebarBranding";
import { profileApi, type Profile } from "../account/profile/api";
import { accountKey, type AccountConnection, type AccountIdentity, type ServerProfile } from "../connection/types";
import { useTemplateGallery } from "../gallery/useTemplateGallery";
import type { PageTree } from "../sync";
import { useTeamDiscovery } from "../teams/discovery";
import { buildSidebar, emptyTree } from "./model";
import { sidebarShortcuts } from "./shortcuts";
import { useReplicaSidebar } from "./useReplicaSidebar";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  open: vi.fn(),
  authorize: vi.fn(),
  teams: vi.fn(),
  account: undefined as AccountConnection | undefined,
  branding: new Map<string, boolean>(),
  toggle: vi.fn((_props: { label: string; value: boolean; onChange: (value: boolean) => void }) => null),
  guest: vi.fn((_props: { guest: boolean }) => null),
  security: vi.fn((_props: { member: boolean }) => null),
}));
vi.mock("../connection/runtime", () => ({
  connection: {
    forAccount: () => ({
      request: (path: string, options: unknown) =>
        path === "/api/account/email" ? Promise.resolve({ data: { enabled: true } }) : mocks.request(path, options),
    }),
    subscribeAuthorization: mocks.authorize,
    getSnapshot: () => ({ accounts: mocks.account ? [mocks.account] : [] }),
    pinAccount: async () => ({ request: mocks.teams }),
  },
  onConnectionPathChanged: () => ({ remove() {} }),
}));
vi.mock("../connection", async () => ({
  ...(await import("../connection/types")),
  ConnectionError: (await import("../connection/errors")).ConnectionError,
  connection: (await import("../connection/runtime")).connection,
}));
vi.mock("../account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({
    ready: true,
    accounts: [account],
    account,
    profile: { profile: { descriptor: { operations: { accountAdmin: { security: true } } } } },
    view: { preferences: initialPreferences },
  }),
  useAccountPresentation: () => ({ t, scheme: "light" }),
}));
function Container({ children }: { children: ReactNode }) {
  return children;
}
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: vi.fn(),
  useIsFocused: () => true,
  useNavigation: () => ({ setParams() {}, canGoBack: () => false, goBack() {} }),
  useRoute: () => ({ params: {} }),
  useLinkTo: () => () => {},
}));
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("../../modules/nibloft-about", () => ({ nibloftAbout: { buildNumber: vi.fn() } }));
vi.mock("../../modules/shell", () => ({
  showsSidebarBrand: (key: string) => mocks.branding.get(key) ?? true,
  setShowsSidebarBrand: (key: string, value: boolean) => mocks.branding.set(key, value),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Container }));
vi.mock("react-native", () => ({
  KeyboardAvoidingView: Container,
  ScrollView: Container,
  View: Container,
  Text: () => null,
  StyleSheet: { create: (rules: unknown) => rules },
  useWindowDimensions: () => ({ width: 1024, height: 768 }),
  Linking: {},
}));
vi.mock("../account/preferences/SettingsHeader", () => ({ SettingsHeader: () => null }));
vi.mock("../account/preferences/SettingsUI", () => ({
  Choices: () => null,
  SettingsText: () => null,
  SettingsGroup: Container,
  SettingsSwitch: mocks.toggle,
  SettingsButton: () => null,
  SettingsInput: () => null,
  styles: {},
}));
vi.mock("../account/preferences/SidebarShortcuts", () => ({ SidebarShortcuts: () => null }));
vi.mock("../design/SettingsNav", () => ({ SettingsNav: () => null }));
// Only the Security and Appearance sections are shown. The probe reads what the screen's settings model says about the account.
vi.mock("../account/preferences/sections/index", async () => {
  const { SecurityPane } = await import("../account/preferences/sections/SecurityPane");
  const { AppearancePane } = await import("../account/preferences/sections/AppearancePane");
  const { useSignedInSettings } = await import("../account/preferences/SettingsModel");
  const probed = (Inner: () => ReactNode) => () => {
    mocks.guest({ guest: useSignedInSettings().guest });
    return <Inner />;
  };
  return { panes: { security: { Pane: probed(SecurityPane) }, appearance: { Pane: probed(AppearancePane) } } };
});
vi.mock("../account/preferences/ReaderPreferences", () => ({ ReaderPreferences: () => null }));
vi.mock("../design/SettingsList", () => ({ SettingsSection: () => null, SettingsRow: () => null }));
vi.mock("../account/deletion/AccountDeletionRow", () => ({ AccountDeletionRow: () => null }));
vi.mock("../security/AccountSecurity", () => ({ AccountSecurity: mocks.security }));
vi.mock("../spaces/SpaceSettingsSheet", () => ({ SpaceSettingsSheet: () => null }));
vi.mock("../downloads/OfflineSettings", () => ({ OfflineSettings: () => null }));
vi.mock("../notifications/NotificationSettings", () => ({ NotificationSettings: () => null }));
vi.mock("../import/AccountImport", () => ({ AccountImport: () => null }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: {} }));
vi.mock("../sync/native", () => ({ openAccountSync: mocks.open, retainCoverPreparation: () => () => {} }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
let nextInstance = 0;
let identity: AccountIdentity;
let account: AccountConnection;
beforeEach(() => {
  // Restrictions outlive the last mounted consumer. Give each test its own account.
  identity = { issuer: "https://notes.example.test", instanceId: String(++nextInstance).padStart(32, "a"), userId: "u" };
  account = { identity, state: "online" };
});
const response = (role: Profile["role"]) => ({ data: { user: { id: "u", role, name: "Pat", email: "pat@example.test", avatarUrl: null } } });
const t = (key: string) => key;

function mount(initialRole: "guest" | "member" = "guest", server?: ServerProfile) {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  onTestFinished(async () => {
    await act(async () => root.unmount());
    mocks.branding.clear();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });
  let update!: () => void;
  const authorizations = new Set<(identity: AccountIdentity) => void>();
  mocks.authorize.mockImplementation((listen) => {
    authorizations.add(listen);
    return () => authorizations.delete(listen);
  });
  mocks.teams.mockResolvedValue({ status: 200, notModified: false, data: { teams: [] } });
  const sidebar = { type: "sidebar" as const, homePageId: null, inboxPageId: null, captureTargetPageId: null, hidden: [] };
  const shared: PageTree = { ...emptyTree, sidebar };
  const member: PageTree = {
    ...shared,
    spaces: [{ space: { type: "space", id: "s", name: "Space", kind: "shared", icon: null, role: "owner", order: 0 }, roots: [] }],
  };
  let tree = initialRole === "member" ? member : shared;
  let catalogReady = true;
  mocks.open.mockResolvedValue({
    subscribeSidebar: (listen: () => void) => {
      update = listen;
      return () => {};
    },
    readSidebarSnapshot: async () => ({
      catalogReady,
      tree,
      gallery: { session: "s", generation: "g", spaces: tree.spaces.map(({ space }) => space) },
    }),
    readPendingPageCommands: async () => [],
    readNotSent: async () => [],
    readChangesLocked: async () => false,
  });
  let current!: ReturnType<typeof useReplicaSidebar> & {
    showBrand: boolean;
    gallery: ReturnType<typeof useTemplateGallery>;
    teams: ReturnType<typeof useTeamDiscovery>;
  };
  function Home({ account }: { account: AccountConnection }) {
    const replica = useReplicaSidebar(account);
    const teams = useTeamDiscovery(account.identity, !replica.sidebarGuest, account.state === "online");
    const gallery = useTemplateGallery(account, replica, server);
    const [showBrand] = useSidebarBranding(accountKey(account.identity));
    useLayoutEffect(() => {
      current = { ...replica, showBrand, gallery, teams };
    });
    return null;
  }
  let displayName: string | undefined;
  const render = ({ id = identity, settings = false, state = account.state, section = "security" as "security" | "appearance" } = {}) =>
    act(async () => {
      mocks.account = { identity: id, state, displayName };
      root.render(
        <>
          <Home account={{ identity: id, state, displayName }} />
          {settings && <AccountScreen section={section} />}
        </>,
      );
    });
  const catalog = (hasSpaces: boolean, ready = true) =>
    act(async () => {
      catalogReady = ready;
      tree = hasSpaces ? member : shared;
      update();
    });
  // For demotions, refresh before the catalog loses its grants. Grant loss
  // separately invalidates every pending read, including My account's.
  const refreshHome = (settings = false) => {
    if (initialRole === "guest") return catalog(true);
    displayName = "Pat";
    return render({ settings });
  };
  const check = (guest: boolean) => {
    const model = buildSidebar({
      tree: current.tree,
      t,
      open: new Set(),
      closed: new Set(),
      commands: true,
      account: "Pat",
      creatable: [],
      guest: current.sidebarGuest,
      hidden: ["newSpace"],
    });
    expect(model.rows.slice(0, model.bodyStart).map(({ id }) => id)).toEqual(sidebarShortcuts({ t, guest, hidden: [] }).map(({ id }) => id));
    expect(model.rows.slice(model.footerStart).some(({ actions }) => actions.some(({ id }) => id === "newSpace"))).toBe(!guest);
    expect(model.rows[model.footerStart]!.actions.some(({ id }) => id === "gallery")).toBe(false);
  };
  const accountApi = profileApi({ request: mocks.request, getSmallAsset: vi.fn(), postSmallAsset: vi.fn() }, identity);
  return { render, catalog, refreshHome, check, accountApi, authorize: () => authorizations.forEach((listen) => listen(identity)), current: () => current };
}

it("filters sidebar workspace rows without changing the catalog and clears team context on a new authorization", async () => {
  const { render, current, authorize } = mount("member");
  mocks.request.mockResolvedValue(response("member"));
  mocks.teams.mockResolvedValue({ status: 200, notModified: false, data: { teams: [{ id: "team", name: "Team", role: "member", workspaceIds: ["s"] }] } });
  const workspaceRows = () =>
    buildSidebar({ tree: current().tree, t, open: new Set(), closed: new Set(), guest: false, account: "Pat", commands: true, creatable: [] }).rows.filter(
      ({ kind, workspaceId }) => kind === "section" && workspaceId,
    );
  await render();
  expect(workspaceRows()).toHaveLength(1);
  await act(async () => current().teams.select("personal"));
  expect(workspaceRows()).toHaveLength(0);
  expect(current().tree.spaces[0]?.space.id).toBe("s");
  await act(async () => authorize());
  expect(current().teams.context).toBe("all");
  expect(workspaceRows()).toHaveLength(1);
});

it("updates the mounted branding preference immediately from Appearance without a preference session, scoped to the account", async () => {
  const { render, current } = mount("member");
  mocks.request.mockResolvedValue(response("member"));
  await render({ settings: true, section: "appearance" });
  const toggle = () => mocks.toggle.mock.calls.findLast(([props]) => props.label === "account.sidebarBranding")![0];
  expect(toggle().value).toBe(true);
  expect(current().showBrand).toBe(true);
  await act(async () => toggle().onChange(false));
  expect(toggle().value).toBe(false);
  expect(current().showBrand).toBe(false);
  await render({ id: { ...identity, instanceId: "b".repeat(32) } });
  expect(current().showBrand).toBe(true);
  await render({ settings: true, section: "appearance" });
  expect(current().showBrand).toBe(false);
  await act(async () => toggle().onChange(true));
  expect(current().showBrand).toBe(true);
});

it("keeps a mounted sidebar in step with My account through promotion, demotion and account changes", async () => {
  const { render, catalog, check, accountApi, authorize, current } = mount();
  mocks.request.mockResolvedValue(response("guest"));
  await render();
  check(true);
  mocks.request.mockResolvedValue(response("member"));
  await act(async () => {
    expect((await accountApi.read()).role).toBe("member");
  });
  check(false);
  await catalog(true);
  check(false);

  const delayed = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockReturnValueOnce(delayed.promise).mockResolvedValue(response("guest"));
  const old = accountApi.read();
  await act(async () => {
    expect((await accountApi.read()).role).toBe("guest");
  });
  check(true);
  await act(async () => {
    delayed.resolve(response("member"));
    await old;
  });
  check(true);
  mocks.request.mockResolvedValue(response("member"));
  await act(async () => authorize());
  check(false);
  const preLoss = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockReturnValueOnce(preLoss.promise).mockRejectedValue(new Error("offline"));
  const beforeLoss = accountApi.read();
  await catalog(false);
  check(true);
  await act(async () => {
    preLoss.resolve(response("member"));
    await beforeLoss;
  });
  expect(current().profile).toBeUndefined();
  check(true);
  mocks.request.mockResolvedValue(response("member"));
  await catalog(true);
  check(false);
  const preLogin = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockReturnValueOnce(preLogin.promise).mockRejectedValue(new Error("offline"));
  const pending = accountApi.read();
  await act(async () => authorize());
  await act(async () => {
    preLogin.resolve(response("member"));
    await pending;
  });
  check(true);

  mocks.request.mockResolvedValue(response("member"));
  await act(async () => {
    await accountApi.read();
  });
  check(false);
  await catalog(false);
  const stale = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockReturnValueOnce(stale.promise).mockRejectedValue(new Error("offline"));
  const previous = accountApi.read();
  await render({ id: { ...identity, instanceId: "b".repeat(32) } });
  expect(current().profile).toBeUndefined();
  check(true);
  await render();
  expect(current().profile).toBeUndefined();
  await act(async () => {
    stale.resolve(response("member"));
    await previous;
  });
  check(true);
});

it.each(["member", "guest"] as const)("rechecks the signed %s role before offering New Space after the last grant disappears", async (role) => {
  const { render, catalog, current, check } = mount("member");
  const refresh = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockResolvedValueOnce(response("member")).mockReturnValueOnce(refresh.promise);
  await render();
  check(false);
  await catalog(false);
  expect(current().tree.spaces).toHaveLength(0);
  check(true);
  await act(async () => refresh.resolve(response(role)));
  expect(current().guest).toBe(role === "guest");
  check(role === "guest");
});

const roleChanges = [
  { from: "guest", to: "member" },
  { from: "member", to: "guest" },
] as const;

function checkSettings(expected: { guest: boolean; member: boolean }) {
  expect({ guest: mocks.guest.mock.lastCall?.[0].guest, member: mocks.security.mock.lastCall?.[0].member }).toEqual(expected);
}

it.each(roleChanges)("accepts Home's $from → $to refresh after closing My account cancels a later read", async ({ from, to }) => {
  const guest = to === "guest";
  const { render, refreshHome, check } = mount(from);
  const initial = response(from);
  const home = Promise.withResolvers<ReturnType<typeof response>>();
  const settings = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockResolvedValueOnce(initial).mockReturnValueOnce(home.promise).mockReturnValueOnce(settings.promise);
  await render();
  check(!guest);
  await refreshHome();
  await render({ settings: true });
  expect(mocks.request).toHaveBeenCalledTimes(3);
  const signal = mocks.request.mock.lastCall![1].signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  await render();
  expect(signal.aborted).toBe(true);
  await act(async () => home.resolve(response(to)));
  check(guest);
  await act(async () => settings.resolve(initial));
  check(guest);
});

it.each(roleChanges)("uses My account's $from → $to confirmation even when a later Home refresh fails", async ({ from, to }) => {
  const guest = to === "guest";
  const { render, refreshHome, check } = mount(from);
  const settings = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockResolvedValueOnce(response(from)).mockReturnValueOnce(settings.promise).mockRejectedValueOnce(new Error("offline"));
  await render();
  await render({ settings: true });
  checkSettings({ guest: !guest, member: false });
  await refreshHome(true);
  expect(mocks.request).toHaveBeenCalledTimes(3);
  await act(async () => settings.resolve(response(to)));
  checkSettings({ guest, member: !guest });
  check(guest);
});

it("keeps a newer signed demotion when My account's earlier member read finishes last", async () => {
  const { render, refreshHome, check } = mount("member");
  const settings = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockResolvedValueOnce(response("member")).mockReturnValueOnce(settings.promise).mockResolvedValueOnce(response("guest"));
  await render();
  await render({ settings: true });
  checkSettings({ guest: false, member: false });
  await refreshHome(true);
  checkSettings({ guest: true, member: false });
  await act(async () => settings.resolve(response("member")));
  checkSettings({ guest: true, member: false });
  check(true);
});

it("keeps a saved profile ahead of an older read even if another refresh fails", async () => {
  const { render, refreshHome, accountApi, current, check } = mount("member");
  mocks.request.mockResolvedValueOnce(response("member"));
  await render();
  const home = Promise.withResolvers<ReturnType<typeof response>>();
  const saved = response("guest");
  saved.data.user.name = "Robin";
  mocks.request.mockReturnValueOnce(home.promise).mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error("offline"));
  await refreshHome();
  await act(async () => {
    const save = accountApi.saveName("Robin");
    await expect(accountApi.read()).rejects.toThrow("offline");
    await save;
  });
  await act(async () => home.resolve(response("member")));
  expect(current().profile).toEqual(saved.data.user);
  check(true);
});

it("requires My account to confirm membership again after reauthorization", async () => {
  const { render, authorize, accountApi, check } = mount("member");
  mocks.request.mockResolvedValue(response("member"));
  await render();
  await render({ settings: true });
  checkSettings({ guest: false, member: true });
  mocks.request.mockRejectedValue(new Error("offline"));
  await act(async () => authorize());
  checkSettings({ guest: true, member: false });
  check(true);
  mocks.request.mockResolvedValue(response("member"));
  await act(async () => {
    await accountApi.read();
  });
  check(false);
  checkSettings({ guest: false, member: false });
  await render();
  await render({ settings: true });
  checkSettings({ guest: false, member: true });
});

it("opens from an offline catalog without a transfer and discards stale sheets and palette selections across A → B → A", async () => {
  const { render, check, current, authorize } = mount("member");
  const offline = { state: "offline" } as const;
  await render(offline);
  check(false);
  expect(current().gallery.role).toBe("member");
  const delayed = current().gallery.open;
  await act(async () => delayed());
  expect(current().gallery.visible).toBe(true);
  await render({ ...offline, id: { ...identity, instanceId: "b".repeat(32) } });
  expect(current().gallery.visible).toBe(false);
  await render(offline);
  await act(async () => delayed());
  expect(current().gallery.visible).toBe(false);
  await act(async () => current().gallery.open());
  expect(current().gallery.visible).toBe(true);
  await act(async () => authorize());
  check(true);
  expect(current().gallery.visible).toBe(false);
  expect(mocks.request).not.toHaveBeenCalled();
});

it("dismisses on signed demotion and grant loss and stays closed through a new signed confirmation", async () => {
  const { render, catalog, current, accountApi, check } = mount("member");
  mocks.request.mockResolvedValue(response("admin"));
  await render();
  expect(current().gallery.role).toBe("admin");
  await act(async () => current().gallery.open());
  mocks.request.mockResolvedValue(response("guest"));
  await act(async () => {
    await accountApi.read();
  });
  check(true);
  expect(current().gallery.visible).toBe(false);
  mocks.request.mockResolvedValue(response("member"));
  await act(async () => {
    await accountApi.read();
  });
  check(false);
  expect(current().gallery.visible).toBe(false);
  await act(async () => current().gallery.open());
  mocks.request.mockRejectedValue(new Error("offline"));
  await catalog(false);
  check(true);
  expect(current().gallery.visible).toBe(false);
  await catalog(true);
  check(true);
});

it("keeps the gallery closed without an offline grant or while sign-in is required", async () => {
  const { render, current, catalog } = mount();
  await render({ state: "offline" });
  expect(current().gallery.allowed).toBe(false);
  await catalog(true, false);
  expect(current().gallery.allowed).toBe(false);
  await catalog(true);
  expect(current().gallery.allowed).toBe(true);
  await render({ state: "needs_sign_in" });
  expect(current().gallery.allowed).toBe(false);
});

it.each(["guest", "invalidation"])("keeps gallery access restricted through offline A → B → A after %s", async (change) => {
  const { render, check, current, accountApi, authorize } = mount("member");
  const offline = { state: "offline" } as const;
  const other = { ...offline, id: { ...identity, instanceId: "b".repeat(32) } };
  await render(offline);
  check(false);
  const staleOpen = current().gallery.open;
  await act(async () => staleOpen());
  expect(current().gallery.visible).toBe(true);
  await act(async () => {
    if (change === "invalidation") authorize();
    else {
      mocks.request.mockResolvedValueOnce(response("guest"));
      await accountApi.read();
    }
  });
  check(true);
  expect(current().gallery.visible).toBe(false);
  const delayed = Promise.withResolvers<ReturnType<typeof response>>();
  mocks.request.mockReturnValueOnce(delayed.promise);
  const old = accountApi.read();
  await render(other);
  check(false);
  await render(offline);
  await act(async () => {
    delayed.resolve(response("member"));
    await old;
    staleOpen();
  });
  check(true);
  expect(current().gallery.visible).toBe(false);
  expect(current().profile).toBeUndefined();
  // Dismissing another unsigned subscription must not release the restriction.
  await render(other);
  await render(offline);
  check(true);
  mocks.request.mockResolvedValueOnce(response("member"));
  await act(async () => {
    await accountApi.read();
  });
  check(false);
  expect(current().gallery.visible).toBe(false);
  await render(other);
  await render(offline);
  expect(current().profile).toBeUndefined();
  check(false);
});

it.each([
  [true, 1, true],
  [true, undefined, false],
  [true, 2, false],
  [false, 1, false],
  [undefined, 1, false],
] as const)("gates native creation on a cached writable grant or signed membership and advertised support (%s, %s)", async (galleryCreate, galleryBlueprintVersion, enabled) => {
  const server = { ...identity, descriptor: { operations: { commands: { galleryCreate, galleryBlueprintVersion } } } } as unknown as ServerProfile;
  const { current, render, authorize } = mount("member", server);
  await render({ state: "offline" });
  expect(current().gallery.allowed).toBe(true);
  expect(!!current().gallery.creation?.enabled).toBe(enabled);
  mocks.request.mockResolvedValue(response("member"));
  await render();
  expect(!!current().gallery.creation?.enabled).toBe(enabled);
  await render({ state: "offline" });
  expect(!!current().gallery.creation?.enabled).toBe(enabled);
  await act(async () => authorize());
  expect(current().gallery.creation).toBeUndefined();
});
