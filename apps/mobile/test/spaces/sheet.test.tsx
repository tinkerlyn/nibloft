import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { AccountConnection, ServerProfile } from "../../src/connection/types";
import { BrowserSetup } from "../../src/setup/BrowserSetup";
import { SpaceSettingsSheet } from "../../src/spaces/SpaceSettingsSheet";
import type { SpaceCatalog } from "../../src/sync/types";
import { SecuritySheet } from "../../src/security/SecurityUI";

const { dimensions, openURL } = vi.hoisted(() => ({
  dimensions: { width: 375, fontScale: 1 },
  openURL: vi.fn(async (_url: string) => {}),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
}));

vi.mock("react-native", () => ({
  Linking: { openURL },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  ScrollView: "ScrollView",
  View: "View",
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => dimensions,
}));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }) }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsGroup: "SettingsGroup", SettingsText: "SettingsText" }));

vi.mock("../../src/connection", () => ({ connection: {}, accountKey: () => "account" }));
vi.mock("../../src/connection/runtime", () => ({}));
vi.mock("../../src/sync/native", () => ({}));
vi.mock("../../src/spaces/useSpaceCatalog", () => ({ useSpaceCatalog: () => catalog }));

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
        ...(advertised && { spaceAdmin: { spaces: true, membership: true, memberLookup: true, setupAssistant: true, bootstrap: true, tour: true } }),
      },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    },
  };
}

type Button = { label: string; disabled?: boolean; onPress: () => void };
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

it.each([false, true])("hands space creation and management to the browser with S16 advertised = %s", (advertised) => {
  openURL.mockClear();
  const props = { account, server: serverProfile(advertised), guest: false, close: vi.fn() };
  const creation = settingsButtons(SpaceSettingsSheet(props));
  expect(creation.map(({ label }) => label)).toEqual(["Team", "mobileSpaces.openBrowser"]);
  expect(creation[1]?.disabled).toBe(false);
  creation[1]?.onPress();

  const management = settingsButtons(SpaceSettingsSheet({ ...props, initialSpace: "team" }));
  expect(management.map(({ label }) => label)).toEqual([
    "tokens.spaces",
    "common.rename",
    "link.chooseIcon",
    "workspace.delete",
    "workspace.leave",
    "mobileSpaces.openBrowser",
  ]);
  expect(management.slice(1, -1).every(({ disabled }) => disabled)).toBe(true);
  expect(management.at(-1)?.disabled).toBe(false);
  management.at(-1)?.onPress();
  expect(openURL.mock.calls).toEqual([[issuer + "/"], [issuer + "/workspace/team"]]);
});

it("opens browser setup even when discovery advertises native bootstrap", () => {
  openURL.mockClear();
  vi.stubGlobal("__DEV__", false);
  try {
    const server = serverProfile(true);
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
