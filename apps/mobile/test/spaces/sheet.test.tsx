import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { AccountConnection, ServerProfile } from "../../src/connection/types";
import { BrowserSetup } from "../../src/setup/BrowserSetup";
import { SpaceSettingsSheet } from "../../src/spaces/SpaceSettingsSheet";
import type { SpaceCatalog } from "../../src/sync/types";
import { Sheet } from "../../src/design/Sheet";
import { SpaceIdentityForm } from "../../src/spaces/SpaceIdentityForm";
import { IconPickerAnchor } from "../../src/icons/IconPicker";
import { YourStorage } from "../../src/policy/YourStorage";
import { FeatureSettings } from "../../src/features/FeatureSettings";
import type { GrantDraft } from "../../src/spaces/GrantForm";
import {
  openNotificationTarget,
  queueNotificationTarget,
  requestAccountChange,
  useNotificationTarget,
  clearNotificationTarget,
  type NavigationGuard,
} from "../../src/notifications/navigation";

const { dimensions, openURL, confirm, runWrite, writes, prompt } = vi.hoisted(() => ({
  dimensions: { width: 375, fontScale: 1 },
  prompt: vi.fn((_options: unknown, _pick: (index: number) => void) => {}),
  writes: { created: undefined as string | undefined, pending: [] as import("../../src/spaces/admin").SpaceAttempt[] },
  openURL: vi.fn(async (_url: string) => {}),
  confirm: vi.fn((_title: string, _message: string, _actions: { style: string; onPress?: () => void }[]) => {}),
  runWrite: vi.fn(async (_change: unknown) => true),
}));
const discovery = vi.hoisted(() => ({ teams: [] as import("../../src/teams/client").Team[] }));

let cursor = 0;
const state = new Map<number, unknown>();
const refs = new Map<number, { current: unknown }>();
const effects: (() => void)[] = [];
beforeEach(() => {
  state.clear();
  dimensions.width = 375;
  refs.clear();
  effects.length = 0;
  writes.pending = [];
  writes.created = undefined;
  discovery.teams = [];
  vi.clearAllMocks();
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (initial: unknown) => {
    const index = cursor++;
    return [state.has(index) ? state.get(index) : initial, (value: unknown) => state.set(index, value)];
  },
  useRef: (initial: unknown) => {
    const index = cursor++;
    if (!refs.has(index)) refs.set(index, { current: initial });
    return refs.get(index);
  },
  useImperativeHandle: (ref: { current: unknown } | undefined, make: () => unknown) => {
    if (ref) ref.current = make();
  },
  useEffect: (effect: () => void) => effects.push(effect),
  useLayoutEffect: vi.fn(),
}));

vi.mock("react-native", () => ({
  Alert: { alert: confirm },
  Pressable: "Pressable",
  ActionSheetIOS: { showActionSheetWithOptions: prompt },
  findNodeHandle: () => 73,
  Linking: { openURL },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  ScrollView: "ScrollView",
  View: "View",
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => dimensions,
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: "NativePopoverAnchor" }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol", NativeSheetContent: "NativeSheetContent", NativeSheetBar: "NativeSheetBar" }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsList: "SettingsList", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({
    scheme: "light",
    locale: "en",
    t: (key: string, values?: { action: string; name: string }) =>
      key === "workspace.confirmDelete" ? "Delete " + values?.name : key === "mobileSpaces.pendingAction" ? `${values?.action} · ${values?.name}` : key,
  }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  styles: {},
  Choices: "Choices",
  SettingsInput: "SettingsInput",
  SettingsButton: "SettingsButton",
  SettingsGroup: "SettingsGroup",
  SettingsText: "SettingsText",
}));

vi.mock("../../src/connection", () => ({ connection: {}, accountKey: () => "account" }));
vi.mock("../../src/connection/runtime", () => ({}));
vi.mock("../../src/sync/native", () => ({}));
vi.mock("../../src/spaces/useSpaceCatalog", () => ({ useSpaceCatalog: () => ({ catalog, revision: 0 }) }));
vi.mock("../../src/spaces/useSpaceAdmin", () => ({
  useSpaceAdmin: () => ({
    created: writes.created,
    discard: vi.fn(),
    busy: false,
    locked: () => false,
    beginDecision: () => vi.fn(),
    pending: writes.pending,
    blocked: (id?: string) => writes.pending.some(({ change }) => "space" in change && change.space === id),
    revision: 0,
    run: runWrite,
  }),
  useAnnounce: vi.fn(),
  useRetryWait: () => 0,
}));
vi.mock("../../src/teams/discovery", () => ({ useTeamDiscovery: () => ({ status: "ready", teams: discovery.teams }), refreshTeams: vi.fn() }));
vi.mock("../../src/spaces/MembershipControls", () => ({ MembershipControls: "MembershipControls" }));

const catalog: SpaceCatalog = {
  spaces: [
    { type: "space", id: "team", kind: "shared", role: "owner", name: "Team", icon: "icon:kept", order: 0 },
    { type: "space", id: "other", name: "Other", kind: "shared", icon: null, role: "viewer", order: 1 },
  ],
  session: "session",
  generation: "generation",
  reset: null,
};
const issuer = "https://notes.example.test";
const instanceId = "a".repeat(32);
const account: AccountConnection = { identity: { issuer, instanceId, userId: "owner" }, state: "online" };

function serverProfile(advertised: boolean): ServerProfile {
  return {
    issuer,
    instanceId,
    contractVersion: 4,
    descriptor: {
      issuer,
      instanceId,
      contractVersion: 4,
      minContractVersion: 4,
      oauthMetadataUrl: issuer + "/.well-known/oauth-authorization-server",
      version: "test",
      sourceCodeUrl: "https://github.com/tinkerlyn/nibloft",
      branding: { name: "Nibloft", logoUrl: null },
      operations: {
        catalog: { snapshot: true },
        commands: { sidebar: true },
        ...(advertised && {
          spaceAdmin: {
            spaces: true,
            membership: true,
            memberLookup: true,
            setupAssistant: true,
            bootstrap: true,
            tour: true,
            writeReceipts: true,
            expectedRoles: true,
            features: true,
          },
        }),
      },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    },
  };
}

type Button = { label: string; accessibilityLabel?: string; disabled?: boolean; onPress: () => void };
function settingsButtons(node: ReactNode): Button[] {
  if (!isValidElement<Button & { children?: ReactNode }>(node)) return [];
  if (node.type === "SettingsButton") return [node.props];
  return Children.toArray(node.props.children).flatMap(settingsButtons);
}

it("opens browser setup when setup stays browser-only", () => {
  openURL.mockClear();
  vi.stubGlobal("__DEV__", false);
  try {
    const server = serverProfile(false);
    const setup = BrowserSetup({ address: server.issuer });
    const action = Children.toArray(setup.props.children).find((node) => isValidElement(node) && typeof node.type === "function");
    if (!isValidElement(action) || typeof action.type !== "function") throw new Error("Missing browser setup action");
    const render = action.type as (props: unknown) => ReactNode;
    const [button] = settingsButtons(render(action.props));
    expect(button).toMatchObject({ label: "mobileSetup.openSetup", disabled: false });
    button?.onPress();
    expect(openURL.mock.calls).toEqual([[issuer + "/setup"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

type Element = Button & {
  children?: ReactNode;
  value?: string;
  choices?: { value: string; label: string }[];
  onChange: (selection: string) => void;
  onChangeText: (text: string) => void;
  onSheetCommand: (event: { nativeEvent: { command: string } }) => void;
  onAccessibilityEscape: () => void;
  edit: (draft: GrantDraft) => void;
  cancel: () => void;
};

function elements(node: ReactNode): { type: unknown; props: Element }[] {
  if (!isValidElement<Element>(node)) return [];
  if (node.type === SpaceIdentityForm) return elements(SpaceIdentityForm(node.props as unknown as Parameters<typeof SpaceIdentityForm>[0]));
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}

const close = vi.fn();
const transitionRef: { current: NavigationGuard | null } = { current: null };
type Props = Parameters<typeof SpaceSettingsSheet>[0];
function render(overrides: Partial<Props> = {}) {
  cursor = 0;
  effects.length = 0;
  const wrapper = SpaceSettingsSheet({
    account,
    server: serverProfile(true),
    initialSpace: "team",
    guest: false,
    engine: {} as Props["engine"],
    close,
    transitionRef,
    ...overrides,
  });
  const sheet = wrapper.type(wrapper.props);
  expect(sheet.type).toBe(Sheet);
  const modal = Sheet(sheet.props);
  const tree = elements(modal);
  return {
    sheet: sheet.props as Parameters<typeof Sheet>[0],
    modal: modal.props,
    type: (type: string) => tree.find((node) => node.type === type)?.props,
    picker: () => tree.find((node) => node.type === IconPickerAnchor)?.props as unknown as Parameters<typeof IconPickerAnchor>[0] | undefined,
    storage: () => tree.find((node) => node.type === YourStorage)?.props as unknown as Parameters<typeof YourStorage>[0] | undefined,
    features: () => tree.find((node) => node.type === FeatureSettings)?.props as unknown as Parameters<typeof FeatureSettings>[0] | undefined,
    control: (label: string) => tree.find(({ props }) => props.label === label || props.accessibilityLabel === label)?.props,
    text: (value: string) => tree.some(({ props }) => props.children === value),
  };
}
const decide = (index: number) => prompt.mock.calls.at(-1)![1](index);

it("uses the grouped creation sheet directly, guards Cancel and selects a confirmed creation", () => {
  const create = () => render({ initialSpace: undefined });
  expect(create().sheet).toMatchObject({ title: "workspace.new", grouped: true, leading: "cancel", primary: { enabled: false } });
  expect(create().type("Choices")).toBeUndefined();
  create().control("workspace.name")!.onChangeText("Study");
  create().sheet.onCancel();
  decide(1);
  expect(close).not.toHaveBeenCalled();
  expect(create().control("workspace.name")?.value).toBe("Study");
  create().sheet.primary!.onPress();
  expect(runWrite).toHaveBeenCalledWith({ kind: "create", name: "Study", icon: null }, undefined);
  expect(create().control("icon.add")).toBeDefined();
  create().picker()!.onPick("🌊");
  expect(create().control("icon.change")).toMatchObject({ accessibilityValue: "🌊" });
  create().sheet.primary!.onPress();
  expect(runWrite).toHaveBeenLastCalledWith({ kind: "create", name: "Study", icon: "🌊" }, undefined);
  writes.created = "other";
  create();
  effects[0]!();
  expect(create().type("Choices")?.value).toBe("other");
  expect(create().sheet.dirty).toBe(false);
});

it("shows the person's own storage for the selected space only, never to guests or while creating", () => {
  expect(render().storage()).toMatchObject({ identity: account.identity, workspaceId: "team" });
  render().type("Choices")!.onChange("other");
  expect(render().storage()?.workspaceId).toBe("other");
  expect(render({ guest: true }).storage()).toBeUndefined();
  state.clear();
  expect(render({ initialSpace: undefined }).storage()).toBeUndefined();
});

it("has the features of a space for its owners only, from a server that lets a device switch them", () => {
  expect(render().features()).toMatchObject({ spaceId: "team", online: true });
  const server = serverProfile(true);
  delete server.descriptor.operations.spaceAdmin!.features;
  expect(render({ server }).features()).toBeUndefined();
  expect(render({ guest: true }).features()).toBeUndefined();
  render().type("Choices")!.onChange("other");
  expect(render().features()).toBeUndefined();
});

it("keeps personal creation as the default and requires an explicit eligible team destination", () => {
  discovery.teams = [
    { id: "owner-team", name: "Owner team", role: "owner", workspaceIds: [] },
    { id: "admin-team", name: "Admin team", role: "admin", workspaceIds: [] },
    { id: "member-team", name: "Member team", role: "member", workspaceIds: [] },
  ];
  const create = () => render({ initialSpace: undefined });
  const choice = () => create().type("Choices");
  expect(choice()).toMatchObject({
    value: "personal",
    choices: [
      { value: "personal", label: "Personal" },
      { value: "team:owner-team", label: "Team · Owner team" },
      { value: "team:admin-team", label: "Team · Admin team" },
    ],
  });
  create().control("workspace.name")!.onChangeText("Study");
  choice()!.onChange("team:admin-team");
  expect(create().control("icon.add")).toBeUndefined();
  create().sheet.primary!.onPress();
  expect(runWrite).toHaveBeenLastCalledWith({ kind: "create", teamId: "admin-team", name: "Study", icon: null }, undefined);

  discovery.teams = discovery.teams.filter(({ id }) => id !== "admin-team");
  expect(create().sheet.primary?.enabled).toBe(false);
  create().sheet.primary!.onPress();
  expect(runWrite).toHaveBeenCalledTimes(1);
  choice()!.onChange("personal");
  create().sheet.primary!.onPress();
  expect(runWrite).toHaveBeenLastCalledWith({ kind: "create", name: "Study", icon: null }, undefined);
});

it.each(["outside or swipe", "Escape", "Close", "accessibility escape", "Cancel", "switch", "notification"])(
  "guards a dirty rename for %s with a single anchored decision",
  (action) => {
    render().control("common.rename")!.onPress();
    render().control("workspace.name")!.onChangeText("Draft");
    const view = render();
    expect(view.modal.allowSwipeDismissal).toBe(false);
    expect(view.type("NativeSheetContent")).toMatchObject({ modalInPresentation: true });
    const go = vi.fn();
    const attempt = () => {
      const command = { nativeEvent: { command: "close" } };
      switch (action) {
        case "outside or swipe":
          return view.modal.onRequestClose();
        case "Escape":
          return view.type("NativeSheetContent")!.onSheetCommand(command);
        case "Close":
          return view.type("NativeSheetBar")!.onSheetCommand(command);
        case "accessibility escape":
          return view.type("NativeSheetContent")!.onAccessibilityEscape();
        case "Cancel":
          return view.control("common.cancel")!.onPress();
        case "switch":
          return view.type("Choices")!.onChange("other");
        case "notification": {
          const target = { account: account.identity, destination: { pageId: "page" } };
          queueNotificationTarget(target);
          return openNotificationTarget(target, account, true, close, go, transitionRef.current!);
        }
      }
    };
    attempt();
    view.sheet.onCancel();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]![0]).toMatchObject({
      anchor: 73,
      destructiveButtonIndex: 0,
      cancelButtonIndex: 1,
      options: ["mobileSpaces.discardChanges", "mobileSpaces.keepEditing"],
    });
    decide(1);
    expect(close).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
    expect(render().control("workspace.name")?.value).toBe("Draft");
    expect(render().type("Choices")?.value).toBe("team");
    attempt();
    decide(0);
    expect(close).toHaveBeenCalledTimes(action === "switch" || action === "Cancel" ? 0 : 1);
    expect(go).toHaveBeenCalledTimes(action === "notification" ? 1 : 0);
    if (action === "switch" || action === "Cancel") {
      expect(render().type("Choices")?.value).toBe(action === "switch" ? "other" : "team");
      expect(render().sheet.dirty).toBe(false);
    }
    expect(runWrite).not.toHaveBeenCalled();
  },
);

it("only submits the name for rename and saves a picked icon at once", () => {
  render().control("common.rename")!.onPress();
  render().control("workspace.name")!.onChangeText("Renamed");
  render().control("common.save")!.onPress();
  expect(runWrite.mock.calls[0]![0]).toStrictEqual({ kind: "identity", name: "Renamed", space: "team" });
  state.clear();
  expect(render().picker()).toMatchObject({ open: false, account: "account", icon: "icon:kept" });
  render().control("link.chooseIcon")!.onPress();
  expect(render().picker()?.open).toBe(true);
  expect(render().sheet.dirty).toBe(false);
  // Picking the icon the space already has changes nothing.
  render().picker()!.onPick("icon:kept");
  expect(runWrite).toHaveBeenCalledTimes(1);
  expect(render().picker()?.open).toBe(false);
  render().control("link.chooseIcon")!.onPress();
  render().picker()!.onPick("🌊");
  expect(runWrite.mock.calls[1]![0]).toStrictEqual({ kind: "identity", space: "team", icon: "🌊" });
  render().control("link.chooseIcon")!.onPress();
  render().picker()!.onPick(null);
  expect(runWrite.mock.calls[2]![0]).toStrictEqual({ kind: "identity", space: "team", icon: null });
});

it("offers the picker only to those who may change the icon, and not while editing", () => {
  render().control("common.rename")!.onPress();
  expect(render().control("link.chooseIcon")?.disabled).toBe(true);
  render().control("link.chooseIcon")!.onPress();
  expect(render().picker()?.open).toBe(false);
  state.clear();
  const viewer = render({ initialSpace: "other" });
  expect(viewer.control("library.space")).toMatchObject({ disabled: true, accessibilityRole: "image" });
});

it.each<GrantDraft>([
  { kind: "member", email: "part", role: "viewer", expectedRole: null },
  { kind: "group", email: "", role: "viewer", expectedRole: null, target: { id: "g", name: "Team" } },
  { kind: "member", email: "", role: "commenter", expectedRole: "viewer", target: { id: "u", name: "Person" } },
])("preserves member and group drafts until discard ($kind, $expectedRole)", (draft) => {
  render().type("MembershipControls")!.edit(draft);
  expect(render().sheet.dirty).toBe(true);
  render().type("MembershipControls")!.cancel();
  decide(1);
  expect(render().sheet.dirty).toBe(true);
  render().type("Choices")!.onChange("other");
  decide(0);
  expect(render().sheet.dirty).toBe(false);
  expect(render().type("Choices")?.value).toBe("other");
  expect(render().control("workspace.delete")).toBeUndefined();
});

it("shows unavailable states on older servers without handing off to the browser", () => {
  const server = serverProfile(false);
  const view = render({ server });
  expect(view.control("common.rename")).toBeUndefined();
  expect(view.control("workspace.delete")).toBeUndefined();
  expect(view.text("mobileSpaces.managementUnavailable")).toBe(true);
  expect(view.text("mobileSpaces.membersUnavailable")).toBe(true);
  state.clear();
  expect(render({ server, initialSpace: undefined }).sheet.primary).toBeUndefined();
  expect(openURL).not.toHaveBeenCalled();
});

it("confirms the named cascading delete and warns about local work", () => {
  render().control("workspace.delete")!.onPress();
  expect(runWrite).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith("workspace.delete", "Delete Team\n\nmobileSpaces.deleteHelp\n\nmobileSpaces.localWork", [
    expect.objectContaining({ style: "cancel" }),
    expect.objectContaining({ style: "destructive" }),
  ]);
  confirm.mock.calls[0]![2][1]!.onPress!();
  expect(runWrite).toHaveBeenCalledWith({ kind: "delete", space: "team" }, undefined);
});

it("keeps reorder available and scopes retry to the pending receipt", () => {
  writes.pending = [{ key: "delete-key", generation: "generation", change: { kind: "delete", space: "team" } }];
  const view = render();
  expect(view.control("workspace.delete")?.disabled).toBe(true);
  expect(view.control("mobileSidebar.moveLater")?.disabled).toBe(false);
  const retry = view.control("mobileAuth.tryAgain")!;
  expect(retry.accessibilityLabel).toBe("mobileAuth.tryAgain · workspace.delete · Team");
  retry.onPress();
  expect(runWrite).toHaveBeenCalledWith(undefined, "delete-key");
});

it("identifies each pending grant or creation and retries only the chosen receipt from New Space", () => {
  writes.pending = [
    { key: "create-key", generation: "generation", change: { kind: "create", name: "Study", icon: null } },
    { key: "group-key", generation: "generation", change: { kind: "group", space: "team", grant: { id: "g", expectedRole: null, role: "viewer" } } },
    {
      key: "leave-key",
      generation: "generation",
      spaceName: "Former",
      change: { kind: "member", space: "gone", grant: { id: "owner", expectedRole: "viewer", role: null } },
    },
  ];
  const view = render({ initialSpace: undefined });
  expect(view.control("mobileAuth.tryAgain · common.create · Study")).toBeDefined();
  expect(view.control("mobileAuth.tryAgain · workspace.leave · Former")).toBeDefined();
  view.control("mobileAuth.tryAgain · mobileSpaces.addGroup · Team")!.onPress();
  expect(runWrite.mock.calls).toEqual([[undefined, "group-key"]]);
});

it("closes cleanly and keeps cached settings read-only offline", () => {
  const view = render({ account: { ...account, state: "offline" } });
  expect(view.type("Choices")?.value).toBe("team");
  expect(view.control("workspace.delete")?.disabled).toBe(true);
  expect(view.control("common.rename")?.disabled).toBe(true);
  view.sheet.onCancel();
  expect(prompt).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("keeps both choices visible when UIKit hides the popover cancel button", () => {
  dimensions.width = 1024;
  render().control("common.rename")!.onPress();
  render().control("workspace.name")!.onChangeText("Draft");
  render().sheet.onCancel();
  expect(prompt.mock.calls[0]![0]).toMatchObject({
    options: ["mobileSpaces.discardChanges", "mobileSpaces.keepEditing", "common.cancel"],
    cancelButtonIndex: 2,
  });
  decide(2);
  expect(render().control("workspace.name")?.value).toBe("Draft");
  expect(close).not.toHaveBeenCalled();
  render().sheet.onCancel();
  decide(0);
  expect(close).toHaveBeenCalledOnce();
});

it("never displays cached space details or creation actions to guests", () => {
  const view = render({ guest: true });
  expect(view.type("Choices")).toBeUndefined();
  expect(view.type("MembershipControls")).toBeUndefined();
  expect(view.text("mobileSpaces.guestHelp")).toBe(true);
  state.clear();
  expect(render({ guest: true, initialSpace: undefined }).sheet.primary).toBeUndefined();
});

it("defers a notification's account switch before it can unmount the dirty shell", () => {
  render().control("common.rename")!.onPress();
  render().control("workspace.name")!.onChangeText("Draft");
  render();
  const select = vi.fn();
  const destination = { ...account.identity, userId: "another-account" };
  const tap = { account: destination, destination: { pageId: "other-account-page" } };
  const request = () => {
    requestAccountChange("current", destination, select, transitionRef.current);
    queueNotificationTarget(tap);
    expect(useNotificationTarget()).toBeUndefined();
  };
  request();
  expect(select).not.toHaveBeenCalled();
  decide(1);
  expect(select).not.toHaveBeenCalled();
  expect(render().control("workspace.name")?.value).toBe("Draft");
  request();
  decide(0);
  expect(select).toHaveBeenCalledOnce();
  expect(useNotificationTarget()).toBe(tap);
  clearNotificationTarget(tap);
});
