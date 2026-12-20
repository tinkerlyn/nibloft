import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import type { SecurityApi } from "../../src/security/api";
import { endedMessage, SessionsSection, type SecurityActions } from "../../src/security/SecuritySections";

const ui = vi.hoisted(() => ({
  sections: new Map<unknown, { data?: unknown; loading?: boolean; failed?: boolean; refresh: () => void }>(),
  enabled: new Map<unknown, boolean>(),
  confirm: vi.fn(),
  run: vi.fn(),
  announce: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: ui.announce },
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", dateOrder: null, t: tIn.bind(null, "en") }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  SettingsButton: "SettingsButton",
  SettingsInput: "SettingsInput",
  SettingsText: "SettingsText",
  styles: {},
}));
vi.mock("../../src/design/SettingsList", () => ({ SettingsCell: "SettingsCell", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection" }));
vi.mock("../../src/security/SecurityUI", () => ({
  ActionStatus: "ActionStatus",
  CopySecret: "CopySecret",
  RowBadge: "RowBadge",
  RowMenu: "RowMenu",
  SecretText: "SecretText",
  SecurityGroup: "SecurityGroup",
  SecuritySheet: "SecuritySheet",
  SectionStatus: "SectionStatus",
  useDestructiveConfirmation: () => ui.confirm,
  useSecurityDate: () => (value: string) => value,
}));
vi.mock("../../src/security/controls", () => ({
  useSection: (read: unknown, _online: boolean, enabled = true) => {
    ui.enabled.set(read, enabled);
    return ui.sections.get(read) ?? { refresh: vi.fn() };
  },
  useSecurityAction: () => ({ run: ui.run, notify: ui.notify }),
}));
vi.mock("../../src/security/api", () => ({ securityApi: vi.fn() }));
vi.mock("../../src/security/online", () => ({
  refreshAfterWrite: vi.fn(),
  sessionActionDisabled: (current: boolean, online: boolean, busy: boolean, failed: boolean) => busy || (!current && (!online || failed)),
}));

const t = tIn.bind(null, "en");
const api = { sessions: vi.fn(), browserSessions: vi.fn() } as unknown as SecurityApi;
const devices = [
  { id: "other", deviceName: "Kitchen iPad", lastUsedAt: "2026-12-18", current: false },
  { id: "mine", deviceName: "Desk iPad", lastUsedAt: "2026-12-19", current: true },
];
const browsers = [{ id: "b".repeat(32), createdAt: "2026-12-10", expiresAt: "2027-01-09" }];

function access(overrides: Partial<SecurityActions> = {}): SecurityActions {
  return {
    online: true,
    canUseBrowser: true,
    otherSessions: true,
    perform: vi.fn(),
    countImports: vi.fn(async () => 0),
    endCurrent: vi.fn(),
    browser: vi.fn(),
    ...overrides,
  };
}

type Props = Record<string, unknown> & { children?: ReactNode; accessory?: ReactNode };
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children), ...elements(node.props.accessory)];
}
const render = (actions: SecurityActions) => elements(SessionsSection({ api, access: actions }));
const of = (tree: ReactElement<Props>[], type: string) => tree.filter((element) => element.type === type);
const row = (tree: ReactElement<Props>[], label: string) => of(tree, "SettingsRow").find((element) => element.props.label === label);

beforeEach(() => {
  vi.clearAllMocks();
  ui.sections.clear();
  ui.sections.set(api.sessions, { data: devices, refresh: vi.fn() });
  ui.sections.set(api.browserSessions, { data: browsers, refresh: vi.fn() });
});

it("lists this iPad first with its badge, then the other iPads, then the browser sessions without anything but their dates", () => {
  const tree = render(access());
  const labels = of(tree, "SettingsRow").map((element) => element.props.label);
  expect(labels).toEqual(["Desk iPad", "Kitchen iPad", t("account.sessions.browser"), t("mobileSecurity.endOthers")]);
  expect(of(tree, "RowBadge").map((element) => element.props.label)).toEqual([t("mobileSecurity.thisIPad")]);
  expect(row(tree, t("account.sessions.browser"))?.props.detail).toBe(t("mobileSecurity.signedInOn", { date: "2026-12-10" }));
  expect(of(tree, "RowMenu").map((element) => element.props.label)).toEqual([
    t("mobileSecurity.actionsFor", { name: "Desk iPad" }),
    t("mobileSecurity.actionsFor", { name: "Kitchen iPad" }),
    t("mobileSecurity.browserActions", { date: "2026-12-10" }),
  ]);
});

it("asks before ending a browser session, naming it, and ends it with step-up through perform", () => {
  const actions = access();
  const tree = render(actions);
  const menu = of(tree, "RowMenu")[2];
  (menu.props.onPick as (id: string) => void)("end");
  expect(ui.confirm).toHaveBeenCalledWith(
    t("mobileSecurity.endSession"),
    t("mobileSecurity.confirmBrowserSession", { date: "2026-12-10" }),
    expect.any(Function),
  );
  expect(ui.run).not.toHaveBeenCalled();
  (ui.confirm.mock.calls[0][2] as () => void)();
  expect(ui.run).toHaveBeenCalledTimes(1);
});

it("asks before ending every other session, says what ends, and never ends this iPad's own session", () => {
  const actions = access();
  const tree = render(actions);
  const endOthers = row(tree, t("mobileSecurity.endOthers"));
  expect(endOthers?.props.destructive).toBe(true);
  (endOthers?.props.onPress as () => void)();
  expect(ui.confirm).toHaveBeenCalledWith(
    t("mobileSecurity.endOthersQuestion"),
    t("mobileSecurity.confirmEndOthers"),
    expect.any(Function),
    t("mobileSecurity.endOthers"),
  );
  (ui.confirm.mock.calls[0][2] as () => void)();
  expect(actions.endCurrent).not.toHaveBeenCalled();
  expect(ui.run).toHaveBeenCalledTimes(1);
  // Once ended, it says how many sessions the server ended and reloads both lists.
  (ui.run.mock.calls[0][1] as (ended: unknown) => void)({ browserSessions: 2, deviceSessions: 1 });
  expect(ui.announce).toHaveBeenCalledWith("3 other sessions were ended.");
  expect(ui.notify).toHaveBeenCalledWith("3 other sessions were ended.");
  expect(ui.sections.get(api.sessions)?.refresh).toHaveBeenCalledTimes(1);
  expect(ui.sections.get(api.browserSessions)?.refresh).toHaveBeenCalledTimes(1);
});

it("counts what End All Other Sessions ended, and falls back to plain words when the server gave no counts", () => {
  expect(endedMessage(t, { browserSessions: 1, deviceSessions: 0 })).toBe("1 other session was ended.");
  expect(endedMessage(t, { browserSessions: 0, deviceSessions: 0 })).toBe("There were no other sessions to end.");
  expect(endedMessage(t, null)).toBe(t("mobileSecurity.othersEnded"));
  expect(endedMessage(tIn.bind(null, "de"), { browserSessions: 1, deviceSessions: 1 })).toBe("2 andere Sitzungen wurden beendet.");
});

it("keeps session actions unavailable offline instead of queueing them", () => {
  const tree = render(access({ online: false }));
  expect(row(tree, t("mobileSecurity.endOthers"))?.props.disabled).toBe(true);
  const [mine, other, browser] = of(tree, "RowMenu").map((element) => (element.props.items as { disabled: boolean }[])[0].disabled);
  expect({ mine, other, browser }).toEqual({ mine: false, other: true, browser: true });
  (of(tree, "RowMenu")[2].props.onPick as (id: string) => void)("end");
  expect(ui.confirm).not.toHaveBeenCalled();
});

it("keeps handing browser sessions to the web on a server that cannot list them", () => {
  const tree = render(access({ otherSessions: false }));
  expect(ui.enabled.get(api.browserSessions)).toBe(false);
  expect(row(tree, t("mobileAccount.openSecurity"))).toBeDefined();
  expect(row(tree, t("mobileSecurity.endOthers"))).toBeUndefined();
  expect(row(tree, t("account.sessions.browser"))).toBeUndefined();
  expect(of(tree, "SettingsSection").find((element) => element.props.footer === t("mobileSecurity.browserSessions"))).toBeDefined();
});
