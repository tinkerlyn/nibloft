import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { AccountConnection, ServerProfile } from "../../src/connection/types";
import { BrowserSetup } from "../../src/setup/BrowserSetup";
import { SpaceSettingsSheet } from "../../src/spaces/SpaceSettingsSheet";
import type { SpaceCatalog } from "../../src/sync/types";
import { SecuritySheet } from "../../src/security/SecurityUI";

const { dimensions, openURL, confirm, runWrite, writes } = vi.hoisted(() => ({
  dimensions: { width: 375, fontScale: 1 },
  writes: { pending: [] as import("../../src/spaces/admin").SpaceAttempt[] },
  openURL: vi.fn(async (_url: string) => {}),
  confirm: vi.fn((_title: string, _message: string, _actions: { style: string; onPress?: () => void }[]) => {}),
  runWrite: vi.fn(async (_change: unknown) => true),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
}));

vi.mock("react-native", () => ({
  Alert: { alert: confirm },
  Linking: { openURL },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  ScrollView: "ScrollView",
  View: "View",
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => dimensions,
}));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({
    scheme: "light",
    t: (key: string, values?: { action: string; name: string }) => (key === "mobileSpaces.pendingAction" ? `${values?.action} · ${values?.name}` : key),
  }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsGroup: "SettingsGroup", SettingsText: "SettingsText" }));

vi.mock("../../src/connection", () => ({ connection: {}, accountKey: () => "account" }));
vi.mock("../../src/connection/runtime", () => ({}));
vi.mock("../../src/sync/native", () => ({}));
vi.mock("../../src/spaces/useSpaceCatalog", () => ({ useSpaceCatalog: () => catalog }));
vi.mock("../../src/spaces/useSpaceAdmin", () => ({
  useSpaceAdmin: () => ({
    pending: writes.pending,
    blocked: (id?: string) => writes.pending.some(({ change }) => "space" in change && change.space === id),
    revision: 0,
    run: runWrite,
  }),
  useAnnounce: vi.fn(),
}));
vi.mock("../../src/spaces/SpaceIdentityForm", () => ({ SpaceIdentityForm: "SpaceIdentityForm" }));
vi.mock("../../src/spaces/MembershipControls", () => ({ MembershipControls: "MembershipControls" }));

const catalog: SpaceCatalog = {
  spaces: [{ type: "space", id: "team", kind: "shared", role: "owner", name: "Team", icon: null, order: 0 }],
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
    contractVersion: 2,
    descriptor: {
      issuer,
      instanceId,
      contractVersion: 2,
      minContractVersion: 2,
      oauthMetadataUrl: issuer + "/.well-known/oauth-authorization-server",
      version: "test",
      sourceCodeUrl: "https://github.com/tinkerlyn/nibloft",
      branding: { name: "Nibloft", logoUrl: null },
      operations: {
        catalog: { snapshot: true },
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

function headerDirection(node: ReactNode): string | undefined {
  if (!isValidElement<{ children?: ReactNode; style?: { flexDirection?: string }[] }>(node)) return;
  if (node.type === "View") return Object.assign({}, ...(node.props.style ?? [])).flexDirection;
  return Children.toArray(node.props.children).map(headerDirection).find(Boolean);
}

it.each([
  [1, "row"],
  [3.1, "column"],
] as const)("lays out the title and Done button in a %s scale as a %s", (fontScale, direction) => {
  dimensions.fontScale = fontScale;
  const sheet = SecuritySheet({ title: "Space settings", children: null, close: vi.fn(), dismiss: vi.fn(), swipe: true });
  expect(headerDirection(sheet)).toBe(direction);
});

function renderSheet(props: Parameters<typeof SpaceSettingsSheet>[0]) {
  const element = SpaceSettingsSheet(props);
  return element.type(element.props);
}

it("hands space creation and management to the browser on an older server", () => {
  openURL.mockClear();
  const props = { account, server: serverProfile(false), guest: false, close: vi.fn() };
  const creation = settingsButtons(renderSheet(props));
  expect(creation.map(({ label }) => label)).toEqual(["Team", "mobileSpaces.openBrowser"]);
  expect(creation[1]?.disabled).toBeFalsy();
  creation[1]?.onPress();

  const management = settingsButtons(renderSheet({ ...props, initialSpace: "team" }));
  expect(management.map(({ label }) => label)).toEqual(["tokens.spaces", "mobileSpaces.openBrowser"]);
  expect(management.at(-1)?.disabled).toBeFalsy();
  management.at(-1)?.onPress();
  expect(openURL.mock.calls).toEqual([[issuer + "/"], [issuer + "/workspace/team"]]);
});

it("offers native creation, rename, icon and delete on S16, with invitations in the browser", () => {
  const props = { account, server: serverProfile(true), guest: false, instanceAdmin: true, close: vi.fn() };
  const management = settingsButtons(renderSheet({ ...props, initialSpace: "team" }));
  expect(management.map(({ label }) => label)).toEqual(["tokens.spaces", "common.rename", "link.chooseIcon", "workspace.delete", "mobileSpaces.openBrowser"]);
  expect(management.every(({ disabled }) => !disabled)).toBe(true);
  expect(settingsButtons(renderSheet(props)).map(({ label }) => label)).toEqual(["Team"]);
  management.at(-1)?.onPress();
  expect(openURL).toHaveBeenLastCalledWith(issuer + "/admin/invite");
  management.find(({ label }) => label === "workspace.delete")?.onPress();
  expect(runWrite).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith("workspace.delete", "workspace.confirmDelete\n\nmobileSpaces.localWork", [
    expect.objectContaining({ style: "cancel" }),
    expect.objectContaining({ style: "destructive" }),
  ]);
  confirm.mock.calls[0]?.[2].find(({ style }) => style === "destructive")?.onPress?.();
  expect(runWrite).toHaveBeenCalledWith({ kind: "delete", space: "team" });
});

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

it("shows which space a pending deletion affects and leaves browser fallback available", () => {
  writes.pending = [{ key: "delete-key", generation: "generation", change: { kind: "delete", space: "team" } }];
  const original = catalog.spaces;
  catalog.spaces = [...original, { type: "space", id: "other", name: "Other", kind: "shared", icon: null, role: "owner", order: 1 }];
  try {
    const base = serverProfile(true);
    const server = { ...base, descriptor: { ...base.descriptor, operations: { ...base.descriptor.operations, commands: { sidebar: true } } } };
    const props = { account, server, guest: false, instanceAdmin: true, initialSpace: "team", close: vi.fn() };
    const actions = settingsButtons(renderSheet(props));
    expect(actions.find(({ label }) => label === "workspace.delete")?.disabled).toBe(true);
    expect(actions.find(({ label }) => label === "mobileSpaces.openBrowser")?.disabled).toBe(false);
    const retry = actions.find(({ label }) => label === "mobileAuth.tryAgain");
    expect(retry?.accessibilityLabel).toBe("mobileAuth.tryAgain · workspace.delete · Team");
    retry?.onPress();
    expect(runWrite).toHaveBeenLastCalledWith(undefined, "delete-key");
    const list = settingsButtons(renderSheet({ ...props, initialSpace: undefined }));
    expect(list.some(({ label, disabled }) => label === "mobileSidebar.moveLater" && !disabled)).toBe(true);
    const other = settingsButtons(renderSheet({ ...props, initialSpace: "other" }));
    expect(other.find(({ label }) => label === "workspace.delete")?.disabled).toBe(false);
    const older = settingsButtons(renderSheet({ ...props, initialSpace: undefined, server: serverProfile(false) }));
    expect(older.find(({ label }) => label === "mobileSpaces.openBrowser")?.disabled).toBe(false);
  } finally {
    writes.pending = [];
    catalog.spaces = original;
  }
});
