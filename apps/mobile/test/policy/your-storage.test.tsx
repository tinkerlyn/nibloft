import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { YourStorage } from "../../src/policy/YourStorage";
import { storageChanged } from "../../src/policy/member-storage";

const ui = vi.hoisted(() => ({
  text: new Map<object, string>(),
  figures: new Map<object, string>(),
  path: (_available: boolean) => {},
  app: { currentState: "active", change: new Set<() => void>() },
  announce: vi.fn(),
  request: vi.fn(),
  accounts: [] as unknown[],
  connection: new Set<() => void>(),
}));
const identity = { issuer: "https://storage.example.test", instanceId: "a".repeat(32), userId: "member" };

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => {
  function useShown(shown: Map<object, string>, value: string | undefined) {
    useLayoutEffect(() => {
      if (value === undefined) return;
      const key = {};
      shown.set(key, value);
      return () => {
        shown.delete(key);
      };
    }, [shown, value]);
  }
  return {
    AccessibilityInfo: { announceForAccessibility: ui.announce },
    AppState: {
      get currentState() {
        return ui.app.currentState;
      },
      addEventListener: (_event: string, change: () => void) => {
        ui.app.change.add(change);
        return { remove: () => ui.app.change.delete(change) };
      },
    },
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
    Text: ({ children }: { children: string }) => {
      useShown(ui.text, children);
      return null;
    },
    View: ({ children, accessibilityLabel }: { children?: ReactNode; accessibilityLabel?: string }) => {
      useShown(ui.figures, accessibilityLabel);
      return children ?? null;
    },
  };
});
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({
    scheme: "light",
    locale: "en",
    t: (key: string, params?: object) => (params ? key + " " + JSON.stringify(params) : key),
  }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsGroup: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    getSnapshot: () => ({ accounts: ui.accounts }),
    subscribe: (listener: () => void) => {
      ui.connection.add(listener);
      return () => ui.connection.delete(listener);
    },
    subscribeAuthorization: () => () => {},
    pinAccount: async () => ({ request: ui.request }),
  },
  onConnectionPathChanged: (listen: typeof ui.path) => {
    ui.path = listen;
    return { remove() {} };
  },
}));

let root: { render(node: ReactNode): void; unmount(): void };
beforeEach(() => {
  ui.app.currentState = "active";
  ui.accounts = [{ identity, state: "online" }];
  ui.announce.mockClear();
  ui.request.mockReset();
  ui.request.mockResolvedValue({
    status: 200,
    notModified: false,
    data: { memberStorage: { allocationBytes: 5 * 1024 * 1024, usedBytes: 2 * 1024 * 1024, reservedBytes: 0, availableBytes: 3 * 1024 * 1024 } },
  });
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => typeof root };
  root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

/** Runs a change and its effects, then what the reads those started lead to. */
async function run(change: () => void) {
  await act(async () => change());
  await act(() => new Promise<void>((resolve) => setImmediate(resolve)));
}
const show = (props: { workspaceId?: string; adding?: number; textScale?: number } = {}) =>
  run(() => root.render(<YourStorage identity={identity} workspaceId="space" {...props} />));
const text = () => [...ui.text.values()];
const figures = () => [...ui.figures.values()];
const read = ["policy.storage.used, 2 MB", "policy.storage.allocation, 5 MB", "policy.storage.uploading, 0 bytes", "policy.storage.available, 3 MB"];
const appState = (state: string) =>
  run(() => {
    ui.app.currentState = state;
    for (const change of ui.app.change) change();
  });

it("reads each figure as one phrase and explains that they are a guide", async () => {
  await show();
  expect(figures()).toEqual(read);
  expect(text()).toContain("policy.storage.advice");
  expect(ui.announce).not.toHaveBeenCalled();
});

it("shows nothing at all where the server has no figures or no space applies", async () => {
  ui.request.mockResolvedValue({ status: 200, notModified: false, data: { revision: 1 } });
  await show({ textScale: 2 });
  expect([text(), figures()]).toEqual([[], []]);
  ui.request.mockClear();
  await show({ workspaceId: undefined });
  expect([text(), figures()]).toEqual([[], []]);
  expect(ui.request).not.toHaveBeenCalled();
});

it("warns in words, aloud too, about a selection that may not fit", async () => {
  await show({ adding: 4 * 1024 * 1024, textScale: 1 });
  const warning = 'policy.storage.mayNotFit {"size":"4 MB"}';
  expect(text()).toEqual(expect.arrayContaining(["policy.storage.title", warning]));
  expect(ui.announce).toHaveBeenCalledExactlyOnceWith(warning);
});

it("replaces the figures while they are checked again", async () => {
  await show();
  const reply = Promise.withResolvers<unknown>();
  ui.request.mockReturnValueOnce(reply.promise);
  await run(() => storageChanged(identity));
  expect(figures()).toEqual([]);
  expect(text()).toEqual(["policy.storage.checking"]);
  await run(() => reply.resolve({ status: 200, notModified: false, data: {} }));
  expect(text()).toEqual([]);
});

it("drops the figures in the background and offline, and reads them again on return", async () => {
  await show();
  // A system picker over the app is no reason to read again.
  await appState("inactive");
  expect(figures()).toEqual(read);
  expect(ui.request).toHaveBeenCalledTimes(1);
  await appState("background");
  expect(figures()).toEqual([]);
  await appState("active");
  expect(figures()).toEqual(read);
  expect(ui.request).toHaveBeenCalledTimes(2);

  await run(() => ui.path(false));
  expect(figures()).toEqual([]);
  await run(() => ui.path(true));
  expect(figures()).toEqual(read);
  expect(ui.request).toHaveBeenCalledTimes(3);

  await run(() => {
    ui.accounts = [{ identity, state: "needs_sign_in" }];
    for (const change of ui.connection) change();
  });
  expect(figures()).toEqual([]);
  expect(ui.request).toHaveBeenCalledTimes(3);
});

it("never shows one space's figures under another", async () => {
  await show();
  const reply = Promise.withResolvers<unknown>();
  ui.request.mockReturnValueOnce(reply.promise);
  await show({ workspaceId: "other" });
  expect(figures()).toEqual([]);
  expect(ui.request.mock.calls.at(-1)![0]).toBe("/api/mobile/v1/workspaces/other/policy");
  await run(() => reply.reject(new Error("offline")));
  expect(figures()).toEqual([]);
});
