// Signed in again to an account whose unsent work still waits for a decision: its shell is told so, and is opened anew after it.
import { act, useEffect } from "react";
import { expect, it, vi } from "vitest";
import type { RecoveryNotice } from "../../src/sync/native";
import { HomeScreen } from "../../src/home/HomeScreen";
import { nativeRoot } from "../database/native-tree";

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "ada" };
const ui = vi.hoisted(() => ({ notices: [] as unknown[], listeners: new Set<() => void>(), log: [] as string[] }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({ Image: "image", Pressable: "pressable", StyleSheet: { create: (rules: unknown) => rules }, Text: "text", View: "view" }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "view" }));
vi.mock("@react-navigation/native", () => ({ useLinkTo: () => () => {}, useNavigation: () => ({}) }));
vi.mock("../../src/document/input/DocumentInputPrototypeScreen", () => ({
  documentInputCheckRequested: () => false,
  documentInputPrototypeEnabled: () => false,
}));
vi.mock("../../src/account/profile/AccountEntry", () => ({ AccountEntry: "entry" }));
vi.mock("../../src/auth/logo", () => ({ nibloftLogo: 1 }));
vi.mock("../../src/connection", async () => await import("../../src/connection/types"));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }),
  useAccountPreferences: () => ({ account: { identity, state: "online" }, view: { preferences: { ready: false } } }),
}));
vi.mock("../../src/sync/native", () => ({
  getRecoverySnapshot: () => ui.notices,
  subscribeRecovery: (listener: () => void) => {
    ui.listeners.add(listener);
    return () => ui.listeners.delete(listener);
  },
}));
vi.mock("../../src/shell/AppShell", () => ({
  AppShell: ({ undecided }: { undecided: boolean }) => {
    useEffect(() => {
      ui.log.push(undecided ? "opened, undecided" : "opened");
      return () => void ui.log.push("closed");
    }, []);
    return null;
  },
}));

it("opens the account anew once its unsent work is decided about, and not for an expired session or another account", async () => {
  vi.stubGlobal("__DEV__", false);
  const tell = (...notices: RecoveryNotice[]) =>
    act(async () => {
      ui.notices = notices;
      for (const listener of ui.listeners) listener();
    });
  ui.notices = [{ identity, phase: "deferred" }];
  const tree = nativeRoot();
  try {
    await tree.render(<HomeScreen />);
    // Looked at again, and confirmed.
    await tell({ identity, phase: "choice" });
    await tell({ identity, phase: "confirm" });
    expect(ui.log).toEqual(["opened, undecided"]);
    await tell();
    expect(ui.log.splice(0)).toEqual(["opened, undecided", "closed", "opened"]);
    await tell({ identity, phase: "reauth" });
    await tell({ identity: { ...identity, userId: "luca" }, phase: "choice" });
    expect(ui.log).toEqual([]);
  } finally {
    await tree.unmount();
    vi.unstubAllGlobals();
  }
});
