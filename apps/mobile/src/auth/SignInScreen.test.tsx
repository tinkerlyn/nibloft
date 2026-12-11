import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { recoveryMessages } from "../account/recovery/messages";
import type { ServerProfile } from "../connection/types";
import { AuthButton, SignInScreen } from "./SignInScreen";
import type { AuthorizationFlow, AuthState } from "./authorization";

vi.mock("../setup/BrowserSetup", () => ({ BrowserSetupAssistant: "BrowserSetupAssistant" }));
vi.mock("../setup/SetupEntry", () => ({ SetupEntry: "SetupEntry" }));
vi.mock("../connection", () => import("../connection/types"));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  findNodeHandle: () => 1,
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
  useRef: () => ({ current: null }),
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
