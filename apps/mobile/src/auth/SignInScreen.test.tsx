import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { recoveryMessages } from "../account/recovery/messages";
import type { ServerProfile } from "../connection/types";
import { AuthButton, SignInScreen } from "./SignInScreen";
import type { AuthorizationFlow, AuthState } from "./authorization";

vi.mock("./logo", () => ({ nibloftLogo: 1 }));
vi.mock("../setup/BrowserSetup", () => ({ BrowserSetupAssistant: "BrowserSetupAssistant" }));
vi.mock("../setup/SetupEntry", () => ({ SetupEntry: "SetupEntry" }));
vi.mock("../connection", () => import("../connection/types"));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  findNodeHandle: () => 1,
  Image: "Image",
  Keyboard: { dismiss: vi.fn() },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (rules: unknown) => rules },
  Text: "Text",
  TextInput: "TextInput",
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ width: 820 }),
  View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: () => {},
  useRef: (initial: unknown = null) => ({ current: initial }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

const identity = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "first" };
const profile = { issuer: identity.issuer, instanceId: identity.instanceId } as ServerProfile;

function render(state: AuthState) {
  const start = vi.fn();
  const signOut = vi.fn();
  const flow = { getState: () => state, getIncoming: () => undefined, start } as unknown as AuthorizationFlow;
  const screen = SignInScreen({
    flow,
    accounts: [identity],
    reauthenticate: { profile, account: identity },
    expiredAccount: { identity, label: "First account", signOutTitle: recoveryMessages.en.signOut, signOutDisabled: false, signOut },
  });
  return { screen, start, signOut };
}

function elements(node: ReactNode): { type: unknown; props: { children?: ReactNode; title?: string; onPress?: () => void } }[] {
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}

it("offers sign-in and explicit sign-out on the expired-account lock screen", () => {
  const { screen, start, signOut } = render({ kind: "idle" });
  const buttons = elements(screen).filter(({ type }) => type === AuthButton);
  expect(buttons.map(({ props }) => props.title)).toEqual(["Sign in again", "Add another account", "Sign out of this account"]);
  buttons[0]?.props.onPress?.();
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ source: { profile, privateSession: true } }));
  expect(signOut).not.toHaveBeenCalled();
  buttons.at(-1)?.props.onPress?.();
  expect(signOut).toHaveBeenCalledOnce();
});

it("names the account that needs to sign in again after the browser authorizes another user", () => {
  const { screen, signOut } = render({ kind: "signedIn", account: { ...identity, userId: "second" } });
  const nodes = elements(screen);
  expect(nodes.map(({ props }) => props.children)).toContain("Sign in again as First account on https://nibloft.example");
  expect(nodes.filter(({ type }) => type === AuthButton).map(({ props }) => props.title)).toContain("Sign in again");
  expect(signOut).not.toHaveBeenCalled();
});

type Props = {
  children?: ReactNode;
  title?: string;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  textContentType?: string;
  autoComplete?: string;
  secureTextEntry?: boolean;
  accessibilityLabel?: string;
  value?: string;
};

function nodes(node: ReactNode): { type: unknown; props: Props }[] {
  if (!isValidElement<Props>(node)) return [];
  const own = { type: node.type, props: node.props };
  // Render the small function components (Field, AuthLink) so their children are visible too.
  if (typeof node.type === "function" && node.type !== AuthButton) {
    return [own, ...nodes((node.type as (props: Props) => ReactNode)(node.props))];
  }
  return [own, ...Children.toArray(node.props.children).flatMap(nodes)];
}

function renderForm(state: AuthState) {
  const flow = {
    getState: () => state,
    getIncoming: () => undefined,
    submitPassword: vi.fn(() => Promise.resolve(state)),
    submitCode: vi.fn(() => Promise.resolve(state)),
    useBrowser: vi.fn(),
    backToCredentials: vi.fn(),
  };
  const screen = SignInScreen({ flow: flow as unknown as AuthorizationFlow, accounts: [] });
  return { flow, all: nodes(screen) };
}

it("gives the email and password fields AutoFill semantics, without writing text back into them", () => {
  const { flow, all } = renderForm({ kind: "credentials", profile: { ...profile, issuer: "https://app.nibloft.com" } });
  const fields = all.filter(({ type }) => type === "TextInput");
  expect(fields.map(({ props }) => [props.textContentType, props.autoComplete, !!props.secureTextEntry])).toEqual([
    ["username", "username", false],
    ["password", "current-password", true],
  ]);
  expect(fields.every(({ props }) => props.value === undefined)).toBe(true);
  expect(all.map(({ props }) => props.children)).toContain("app.nibloft.com");

  fields[0]!.props.onChangeText?.("member@example.test");
  fields[1]!.props.onChangeText?.("secret");
  all.find(({ type, props }) => type === AuthButton && props.title === "Sign in")!.props.onPress?.();
  expect(flow.submitPassword).toHaveBeenCalledWith(expect.anything(), "member@example.test", "secret");

  const other = all.find(({ props }) => props.title === "Other sign-in options");
  other!.props.onPress?.();
  expect(flow.useBrowser).toHaveBeenCalledWith(expect.anything(), 1, []);
});

it("does not send an empty form", () => {
  const { flow, all } = renderForm({ kind: "credentials", profile });
  all.find(({ type, props }) => type === AuthButton && props.title === "Sign in")!.props.onPress?.();
  expect(flow.submitPassword).not.toHaveBeenCalled();
});

it("asks for the code with one-time-code AutoFill and offers another account", () => {
  const { flow, all } = renderForm({ kind: "code", profile, challenge: {} as never, error: "bad_code" });
  const field = all.find(({ type }) => type === "TextInput")!;
  expect([field.props.textContentType, field.props.autoComplete]).toEqual(["oneTimeCode", "one-time-code"]);
  expect(all.map(({ props }) => props.children)).toContain("Wrong code.");
  field.props.onChangeText?.("123456");
  all.find(({ type, props }) => type === AuthButton && props.title === "Sign in")!.props.onPress?.();
  expect(flow.submitCode).toHaveBeenCalledWith(expect.anything(), "123456");
  all.find(({ props }) => props.title === "Sign in with another account")!.props.onPress?.();
  expect(flow.backToCredentials).toHaveBeenCalled();
});

it("offers exactly two ways in on the first screen", () => {
  const flow = { getState: () => ({ kind: "idle" }), getIncoming: () => undefined, start: vi.fn() };
  const screen = SignInScreen({ flow: flow as unknown as AuthorizationFlow, accounts: [] });
  const buttons = nodes(screen).filter(({ type }) => type === AuthButton);
  expect(buttons.map(({ props }) => props.title)).toEqual(["Sign in with nibloft.com", "Connect custom server"]);
  buttons[0]!.props.onPress?.();
  expect(flow.start).toHaveBeenCalledWith(expect.objectContaining({ source: { address: "https://app.nibloft.com" } }));
});
