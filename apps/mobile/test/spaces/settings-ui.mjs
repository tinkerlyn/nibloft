import { createRequire } from "node:module";
import { createElement, useLayoutEffect } from "react";
import { expect, vi } from "vitest";
import { SpaceSettingsSheet } from "../../src/spaces/SpaceSettingsSheet";

const ui = vi.hoisted(() => ({ controls: new Map(), prompt: vi.fn(), storage: false, figures: new Map(), texts: new Map() }));
function container({ children }) {
  return children;
}
function useShown(shown, value) {
  useLayoutEffect(() => {
    if (value === undefined) return;
    const key = {};
    shown.set(key, value);
    return () => {
      shown.delete(key);
    };
  }, [shown, value]);
}
function View({ children, accessibilityLabel }) {
  useShown(ui.figures, accessibilityLabel);
  return children ?? null;
}
function Text({ children }) {
  useShown(ui.texts, children);
  return null;
}
function Control(props) {
  const name = props.label ?? props.accessibilityLabel ?? "sheet";
  useLayoutEffect(() => {
    ui.controls.set(name, props);
    return () => ui.controls.delete(name);
  });
  return props.children ?? null;
}

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  ActionSheetIOS: { showActionSheetWithOptions: ui.prompt },
  findNodeHandle: () => 73,
  useWindowDimensions: () => ({ width: 1024 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (rules) => rules, hairlineWidth: 1 },
  Pressable: Control,
  Text,
  View,
}));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: container }));
vi.mock("../../src/design/Sheet", () => ({ Sheet: Control }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsList: container, SettingsCell: container, SettingsRow: Control, SettingsSection: container }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", t: (key) => key }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  styles: {},
  Choices: Control,
  SettingsButton: Control,
  SettingsInput: Control,
  SettingsGroup: container,
  SettingsText: () => null,
}));
vi.mock("../../src/security/SecurityUI", () => ({ useDestructiveConfirmation: () => vi.fn() }));
// Most of these tests script and count the space administration requests alone. `storage` adds the person's own figures.
vi.mock("../../src/policy/YourStorage", async (original) => {
  const { YourStorage } = await original();
  return { YourStorage: (props) => (ui.storage ? createElement(YourStorage, props) : null) };
});
vi.mock("../../src/connection/runtime", () => ({
  onConnectionPathChanged: () => ({ remove() {} }),
  connection: {
    getSnapshot: () => ui.client.getSnapshot(),
    subscribe: (listener) => ui.client.subscribe(listener),
    pinAccount: (identity) => ui.client.pinAccount(identity),
    subscribeAuthorization: (listener) => ui.client.subscribeAuthorization(listener),
  },
}));
vi.mock("../../src/connection", async () => ({
  ...(await import("../../src/connection/types")),
  connection: (await import("../../src/connection/runtime")).connection,
}));

export function mountSettings(ipad, space, { storage = false } = {}) {
  ui.client = ipad.client;
  ui.storage = storage;
  ui.prompt.mockClear();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client");
  const { flushSync } = requireWeb("react-dom");
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  const control = (label) => ui.controls.get(label);
  const close = vi.fn();
  const press = (label) =>
    flushSync(() => {
      expect(control(label)?.onPress, label).toBeDefined();
      expect(control(label).disabled, label).toBeFalsy();
      control(label).onPress();
    });
  const wait = (check) => vi.waitFor(check, { timeout: 10000, interval: 10 });
  flushSync(() =>
    root.render(
      createElement(SpaceSettingsSheet, {
        account: { identity: ipad.identity, state: "online" },
        server: ipad.profile,
        initialSpace: space,
        guest: false,
        engine: ipad.engine,
        close,
      }),
    ),
  );
  return {
    close,
    control,
    press,
    wait,
    prompt: ui.prompt,
    /** What the storage section shows: each figure with its label, and every line of text. */
    figures: () => [...ui.figures.values()],
    texts: () => [...ui.texts.values()],
    type: (label, text) => flushSync(() => control(label).onChangeText(text)),
    decide: (index) => flushSync(() => ui.prompt.mock.lastCall[1](index)),
    async unmount() {
      flushSync(() => root.unmount());
      await new Promise((resolve) => setImmediate(resolve));
      vi.unstubAllGlobals();
      ui.client = undefined;
    },
  };
}
