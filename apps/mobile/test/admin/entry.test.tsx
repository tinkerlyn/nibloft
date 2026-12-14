import { isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AdministrationEntry } from "../../src/admin/AdministrationEntry";
import type { AdminMemory } from "../../src/admin/session";
import type { ServerProfile } from "../../src/connection/types";

const state = vi.hoisted(() => ({
  foreground: "active",
  focus: true,
  role: "admin",
  handlers: new Set<(value: string) => void>(),
  cleanups: [] as (() => void)[],
  renderEffects: [] as (() => void)[],
  hooks: [] as unknown[],
  next: 0,
  profile: vi.fn(),
}));

vi.mock("react", async (original) => {
  function memo<T>(make: () => T, dependencies: unknown[]) {
    const index = state.next++;
    const old = state.hooks[index] as { value: T; dependencies: unknown[] } | undefined;
    if (old && dependencies.every((value, i) => Object.is(value, old.dependencies[i]))) return old.value;
    const value = make();
    state.hooks[index] = { value, dependencies };
    return value;
  }
  return {
    ...(await original<typeof import("react")>()),
    useMemo: memo,
    useCallback: <T,>(callback: T, dependencies: unknown[]) => memo(() => callback, dependencies),
    useState: (initial: unknown) => {
      const index = state.next++;
      if (!(index in state.hooks)) state.hooks[index] = typeof initial === "function" ? initial() : initial;
      return [
        state.hooks[index],
        (value: unknown) => {
          state.hooks[index] = value;
        },
      ];
    },
    useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
    useLayoutEffect: (effect: () => void | (() => void), dependencies?: unknown[]) => {
      const index = state.next;
      memo(() => {
        state.renderEffects.push(() => {
          state.cleanups[index]?.();
          state.cleanups[index] = effect() ?? (() => {});
        });
      }, dependencies ?? [Symbol()]);
    },
  };
});

vi.mock("@react-navigation/native", () => ({ useIsFocused: () => state.focus }));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    get currentState() {
      return state.foreground;
    },
    addEventListener(_event: string, handler: (value: string) => void) {
      state.handlers.add(handler);
      return { remove: () => state.handlers.delete(handler) };
    },
  },
  View: "View",
  findNodeHandle: vi.fn(),
}));
vi.mock("../../modules/browser-auth", () => ({ browserAuth: {} }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: {} }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const t = tIn.bind(null, "en");
  return { useAccountPresentation: () => ({ t }) };
});
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsButton: "SettingsButton", SettingsGroup: "SettingsGroup", styles: {} }));
vi.mock("../../src/design/SettingsList", () => ({ SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../src/account/profile/api", () => ({ profileApi: () => ({ read: state.profile }) }));
vi.mock("../../src/connection", async () => ({
  ...(await import("../../src/connection/types")),
  connection: { subscribeAuthorization: () => () => {}, forAccount: vi.fn() },
}));
vi.mock("../../src/connection/runtime", () => ({}));
vi.mock("../../src/security/browser", () => ({}));
vi.mock("../../src/security/SecurityUI", () => ({ SecuritySheet: "SecuritySheet" }));
vi.mock("../../src/admin/AdminUI", () => ({ AdminFeedback: "AdminFeedback", Handoff: "Handoff", adminError: String }));
vi.mock("../../src/admin/sections", () => ({ adminSections: [] }));

const account = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "me" };
const profile = { issuer: account.issuer, instanceId: account.instanceId } as ServerProfile;
type Props = Parameters<typeof AdministrationEntry>[0];

function entry(props: Props = { identity: account, profile, online: true }) {
  const root = AdministrationEntry(props);
  const component = root.type as (props: Props) => ReturnType<typeof AdministrationEntry>;
  return {
    key: root.key,
    render(current = props) {
      state.next = 0;
      const tree = component(current);
      for (const effect of state.renderEffects.splice(0)) effect();
      const elements = tree.props.children;
      return {
        button: elements[0] && elements[0].props.children.props,
        sheet: isValidElement<{ memory: AdminMemory }>(elements[2]) ? elements[2].props : undefined,
      };
    },
  };
}

function unmount() {
  for (const dispose of state.cleanups.splice(0)) dispose?.();
  state.hooks = [];
  state.next = 0;
}

afterEach(() => {
  unmount();
  state.handlers.clear();
  state.foreground = "active";
  state.role = "admin";
  state.focus = true;
  vi.useRealTimers();
});

async function openSheet(visible: ReturnType<typeof entry>) {
  visible.render();
  await Promise.resolve();
  visible.render().button.onPress();
  await Promise.resolve();
  const sheet = visible.render().sheet;
  if (!sheet) throw new Error("Missing administration sheet");
  return sheet;
}

it("clears the previous account's memory when the server or account changes", async () => {
  state.profile.mockImplementation(async () => ({ role: state.role }));
  const previous = entry();
  const sheet = await openSheet(previous);
  const accounts = sheet.memory.resource("accounts");
  accounts.snapshot = { value: ["From the old account"], at: 1 };
  accounts.check = { observed: () => false };
  const changed = entry({ identity: { ...account, userId: "different" }, profile, online: true });
  const foreign = entry({ identity: { ...account, issuer: "https://foreign.example" }, profile, online: true });
  expect(changed.key).not.toBe(previous.key);
  expect(foreign.key).not.toBe(previous.key);
  unmount();
  expect(accounts.snapshot).toBeUndefined();
  expect(accounts.check).toBeUndefined();
  const fresh = await openSheet(changed);
  expect(fresh.memory.resource("accounts").snapshot).toBeUndefined();
});

it("clears loaded reads and closes the sheet on background", async () => {
  state.profile.mockImplementation(async () => ({ role: state.role }));
  const visible = entry();
  const sheet = await openSheet(visible);
  const accounts = sheet.memory.resource("accounts");
  accounts.snapshot = { value: ["Sensitive row"], at: 1 };
  for (const handler of state.handlers) handler("background");
  expect(visible.render().sheet).toBeUndefined();
  expect(accounts.snapshot).toBeUndefined();
});

it("closes on a lost administrator role and restores the entry after promotion", async () => {
  vi.useFakeTimers();
  state.profile.mockImplementation(async () => ({ role: state.role }));
  const visible = entry();
  await openSheet(visible);
  state.role = "member";
  await vi.advanceTimersByTimeAsync(10_000);
  expect(visible.render().button).toBeFalsy();
  expect(visible.render().sheet).toBeUndefined();
  state.role = "admin";
  await vi.advanceTimersByTimeAsync(10_000);
  expect(visible.render().button.label).toBe("Administration");
});

it("keeps the role probe interval stable when the connection publishes equivalent objects", async () => {
  vi.useFakeTimers();
  state.profile.mockClear();
  state.profile.mockImplementation(async () => ({ role: "admin" }));
  const visible = entry();
  visible.render();
  await Promise.resolve();
  for (let i = 0; i < 10; i++) {
    visible.render({ identity: { ...account }, profile: { ...profile }, online: true });
    await Promise.resolve();
  }
  expect(state.profile).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(state.profile).toHaveBeenCalledTimes(2);
});

it("limits automatic role probes through repeated focus changes", async () => {
  vi.useFakeTimers();
  state.profile.mockClear();
  state.profile.mockImplementation(async () => ({ role: "admin" }));
  const visible = entry();
  visible.render();
  await Promise.resolve();
  for (let i = 0; i < 10; i++) {
    state.focus = false;
    visible.render();
    state.focus = true;
    visible.render();
    await Promise.resolve();
  }
  expect(state.profile).toHaveBeenCalledOnce();
});

it("keeps a role check in flight when connection status changes", async () => {
  let probeSignal: AbortSignal | undefined;
  let resolveProbe: (profile: { role: string }) => void = () => {};
  state.profile.mockImplementation(
    (signal: AbortSignal) =>
      new Promise((resolve) => {
        probeSignal = signal;
        resolveProbe = resolve;
      }),
  );
  const visible = entry();
  visible.render();
  visible.render({ identity: account, profile, online: false });
  expect(probeSignal?.aborted).toBe(false);
  resolveProbe({ role: "admin" });
  await Promise.resolve();
  expect(visible.render().button.label).toBe("Administration");
});

it("rechecks the role on a connection render after the probe interval", async () => {
  vi.useFakeTimers();
  state.profile.mockImplementation(async () => ({ role: state.role }));
  const visible = entry();
  await openSheet(visible);
  state.role = "member";
  vi.setSystemTime(Date.now() + 10_000);
  visible.render({ identity: account, profile: { ...profile }, online: true });
  await Promise.resolve();
  expect(visible.render().sheet).toBeUndefined();
});

it("opens the profile menu's Administration sheet after verifying the role, without a second settings row", async () => {
  const onDismiss = vi.fn();
  state.profile.mockResolvedValue({ role: "admin" });
  const visible = entry({ identity: account, profile, online: true, onDismiss });
  expect(visible.render().sheet).toBeUndefined();
  await Promise.resolve();
  const result = visible.render();
  expect(result.button).toBeFalsy();
  expect(result.sheet).toBeDefined();
  for (const handler of state.handlers) handler("background");
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("dismisses a stale profile menu request if the administrator role was revoked", async () => {
  const onDismiss = vi.fn();
  state.profile.mockResolvedValue({ role: "member" });
  const visible = entry({ identity: account, profile, online: true, onDismiss });
  expect(visible.render().sheet).toBeUndefined();
  await Promise.resolve();
  expect(onDismiss).toHaveBeenCalledOnce();
});
