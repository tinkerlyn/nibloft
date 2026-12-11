import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { SettingsButton, SettingsInput, SettingsSwitch } from "../../../src/account/preferences/SettingsUI";
import { instanceAdminSections } from "../../../src/admin/instance";
import { MailTestLimit } from "../../../src/admin/instance/MailSection";
import { AdminSession } from "../../../src/admin/session";
import { ConnectionError } from "../../../src/connection/errors";
import type { AdminSectionProps } from "../../../src/admin/sections";
import { SettingsConflict } from "../../../src/admin/instance/writes";
import { pickLogo } from "../../../src/admin/instance/logoPicker";
import { DEFAULT_INSTANCE_SETTINGS } from "../../../src/reuse/contracts";

const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  request: vi.fn(),
  browser: vi.fn(async (_url: string) => {}),
  confirm: vi.fn(),
  alert: vi.fn(),
  write: vi.fn(),
  receive: vi.fn(),
  refresh: vi.fn(),
  state: {} as Record<string, unknown>,
  draft: undefined as unknown,
  setDraft: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (work: unknown) => work,
  useMemo: (make: () => unknown) => make(),
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useState: (initial: unknown) => [
    initial === undefined ? mocks.draft : typeof initial === "function" ? initial() : initial,
    initial === undefined && mocks.draft ? mocks.setDraft : vi.fn(),
  ],
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("react-native", () => ({
  Image: "Image",
  View: "View",
  Linking: { openURL: mocks.browser },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  AppState: { currentState: "active" },
  Alert: { alert: mocks.alert },
}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key), scheme: "light", locale: "en" }),
}));
vi.mock("../../../src/account/preferences/SettingsUI", () => ({
  SettingsButton: (props: object) => <ButtonHost {...props} />,
  SettingsGroup: ({ children }: { children: ReactNode }) => <>{children}</>,
  SettingsText: ({ children }: { children: ReactNode }) => <>{children}</>,
  SettingsInput: (props: object) => <InputHost {...props} />,
  SettingsSwitch: (props: object) => <SwitchHost {...props} />,
  Choices: (props: object) => <ChoicesHost {...props} />,
  styles: {},
}));
vi.mock("../../../src/security/SecurityUI", () => ({
  SecurityRow: ({ children }: { children: ReactNode }) => <>{children}</>,
  useSecurityDate: () => (value: string) => value,
  useDestructiveConfirmation: () => mocks.confirm,
}));
vi.mock("../../../src/connection", () => ({ connection: { forAccount: () => ({}) } }));
vi.mock("../../../modules/connection-keychain", () => ({ connectionKeychain: { pickAccountFile: mocks.pick } }));
vi.mock("../../../modules/connection-keychain/operator-token-shield", () => ({ OperatorTokenShield: "OperatorTokenShield" }));
vi.mock("../../../src/admin/instance/controls", async (original) => ({
  ...(await original<typeof import("../../../src/admin/instance/controls")>()),
  useAdminSection: () => ({ ...mocks.state, write: mocks.write, receive: mocks.receive, refresh: mocks.refresh }),
}));

function ButtonHost(_props: object) {
  return null;
}
function InputHost(_props: object) {
  return null;
}
function SwitchHost(_props: object) {
  return null;
}
function ChoicesHost(_props: object) {
  return null;
}

type Element = ReactElement<Record<string, unknown>>;

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Element["props"]>(node)) return [];
  const children =
    typeof node.type === "function" && ![SettingsButton, SettingsInput, SettingsSwitch].includes(node.type as typeof SettingsButton)
      ? (node.type as (props: Element["props"]) => ReactNode)(node.props)
      : node.props.children;
  return [node, ...elements(children as ReactNode)];
}

function renderedText(nodes: Element[]): string {
  const values = (node: ReactNode): string => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(values).join(" ");
    return "";
  };
  return nodes.map(({ props }) => values(props.children as ReactNode)).join(" ");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__DEV__", false);
  mocks.state = {};
  mocks.draft = undefined;
});

function section(id: (typeof instanceAdminSections)[number]["id"], data: unknown, online = true, state = {}, extra: Partial<AdminSectionProps> = {}) {
  const session = new AdminSession(
    { issuer: "https://nibloft.example/test", instanceId: "a".repeat(32), userId: "admin" },
    mocks.request,
    vi.fn(),
    () => online,
    vi.fn(),
  );
  const entry = instanceAdminSections.find((section) => section.id === id)!;
  mocks.state = { online, disabled: !online, snapshot: { value: data, at: Date.UTC(2026, 6, 5) }, ...state };
  const Panel = entry.component;
  const props: AdminSectionProps = { session, online, stepUp: vi.fn(), ...extra };
  const nodes = elements(<Panel {...props} />);
  const button = (label: string) => nodes.find(({ type, props }) => type === SettingsButton && props.label === label)?.props;
  return { nodes, button, text: renderedText(nodes), props, Panel };
}

function press(target?: Element["props"]) {
  expect(target?.disabled).toBeFalsy();
  (target?.onPress as () => void)();
}

it("names all three security consequences and requires confirmation before the settings write", () => {
  mocks.draft = {
    base: DEFAULT_INSTANCE_SETTINGS,
    draft: { allowGuests: false, webhookPrivateNetworks: true, auditRetentionDays: 30 },
  };
  const ui = section("settings", DEFAULT_INSTANCE_SETTINGS);
  press(ui.button("common.save"));
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.confirm).toHaveBeenCalledOnce();
  const [, message, confirm] = mocks.confirm.mock.calls[0];
  expect(message).toContain("mobileInstance.confirmGuests");
  expect(message).toContain("mobileInstance.confirmWebhooks");
  expect(message).toContain("mobileInstance.confirmRetention");
  confirm();
  expect(mocks.write).toHaveBeenCalledOnce();
});

it("validates embed origins and makes settings and saved snapshots read-only offline", () => {
  mocks.draft = { base: DEFAULT_INSTANCE_SETTINGS, draft: { origins: "http://local.example/video" } };
  const invalid = section("settings", DEFAULT_INSTANCE_SETTINGS);
  expect(invalid.text).toContain("mobileInstance.invalidOrigins");
  expect(invalid.button("common.save")?.disabled).toBe(true);
  mocks.draft = { base: DEFAULT_INSTANCE_SETTINGS, draft: { appName: "Draft" } };
  const offline = section("settings", DEFAULT_INSTANCE_SETTINGS, false);
  expect(offline.text).toContain("mobileSharing.asOf");
  expect(offline.text).toContain("mobileInstance.draft");
  expect(offline.nodes.filter(({ type }) => type === SettingsInput).every(({ props }) => props.editable === false)).toBe(true);
  expect(offline.nodes.find(({ type, props }) => type === SettingsInput && props.label === "branding.name")?.props.value).toBe(
    DEFAULT_INSTANCE_SETTINGS.appName,
  );
  expect(offline.nodes.filter(({ type }) => type === SettingsSwitch).every(({ props }) => props.disabled)).toBe(true);
  (offline.button("common.save")?.onPress as () => void)();
  expect(mocks.write).not.toHaveBeenCalled();
});

it("holds an uncertain write behind a state check and never offers to resend", () => {
  const ui = section("settings", DEFAULT_INSTANCE_SETTINGS, true, { pending: true, disabled: true, notice: { key: "mobileInstance.checkNeeded" } });
  expect(ui.text).toContain("mobileInstance.checkNeeded");
  expect(ui.button("common.save")?.disabled).toBe(true);
  press(ui.button("mobileInstance.checkState"));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(mocks.write).not.toHaveBeenCalled();
});

it("labels the native logo preview, gates logo removal by confirmation and accepts only web-supported logo formats", async () => {
  const uri = "data:image/png;base64,abc";
  const ui = section("branding", { name: "Example", logoUrl: "/api/branding/logo?v=abcd", image: uri });
  expect(ui.nodes.some(({ props }) => props.accessibilityLabel === "branding.logo")).toBe(true);
  press(ui.button("branding.removeLogo"));
  expect(mocks.confirm).toHaveBeenCalledWith("branding.removeLogo", "mobileInstance.confirmLogo", expect.any(Function));
  expect(mocks.write).not.toHaveBeenCalled();

  mocks.pick.mockResolvedValueOnce({ filename: "logo.png", contentType: "image/png", base64: Buffer.alloc(1024 * 1024 + 1).toString("base64") });
  await expect(pickLogo()).rejects.toMatchObject({ code: "request_too_large" });
  mocks.pick.mockResolvedValueOnce({ filename: "logo.html", contentType: "text/html", base64: "YQ==" });
  await expect(pickLogo()).rejects.toMatchObject({ details: { serverCode: "bad_image" } });
  mocks.pick.mockResolvedValueOnce({ filename: "logo.svg", contentType: "image/svg+xml", base64: "YQ==" });
  await expect(pickLogo()).resolves.toMatchObject({ contentType: "image/svg+xml" });
});

it("shows the mail result and opens the relay browser handoff on the selected server", async () => {
  const ui = section(
    "mail",
    {
      provider: "smtp",
      from: "from@example.test",
      smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "fixture" },
      hasSecret: true,
    },
    true,
    { notice: { key: "mail.testSent", values: { to: "admin@example.test" } } },
  );
  expect(ui.text).toContain("smtp.example.test");
  expect(ui.text).toContain("mobileInstance.secretSet");
  expect(ui.text).toContain("admin@example.test");
  press(ui.button("mail.test"));
  expect(mocks.write).toHaveBeenCalledOnce();
  press(ui.button("mobileAdmin.browser"));
  await vi.waitFor(() => expect(mocks.browser).toHaveBeenCalledWith("https://nibloft.example/test/admin/mail"));
  expect(ui.text).toContain("mobileInstance.mailBrowser");
});

it("honors the mail test window and extends it when the server asks it to wait", () => {
  const limit = new MailTestLimit();
  for (let count = 0; count < 10; count++) limit.attempt(1_000 + count);
  expect(() => limit.attempt(60_999)).toThrow(expect.objectContaining({ code: "throttled" }));
  limit.attempt(61_000);
  limit.defer(62_000, 30_000);
  expect(() => limit.attempt(91_999)).toThrow(expect.objectContaining({ code: "throttled" }));
  limit.attempt(92_000);
});

it("shows the redacted backup schedule and confirms stopping it", () => {
  const ui = section("backups", {
    schedule: {
      frequency: "weekly",
      weekday: 1,
      time: "03:00",
      timeZone: "UTC",
      keep: 7,
      destination: { type: "webdav", url: "https://backup.example.test/folder", username: "u", hasPassword: true },
      lastSize: null,
    },
  });
  expect(ui.text).toContain("03:00");
  expect(ui.text).toContain("mobileInstance.backupBrowser");
  expect(ui.text).toContain("mobileInstance.secretSet");
  expect(ui.button("backup.runNow")).toBeUndefined();
  press(ui.button("backup.stop"));
  expect(mocks.confirm).toHaveBeenCalledWith("backup.stop", "mobileInstance.confirmBackup", expect.any(Function));
  expect(mocks.write).not.toHaveBeenCalled();
});

it("provides distinct sign-in and SCIM browser handoffs alongside the redacted settings", () => {
  const ui = section("sso", {
    label: "Company SSO",
    issuer: "https://sso.example.test",
    signup: "domains",
    signupRole: "guest",
    domains: ["example.test"],
    hasSecret: true,
    passwordLogin: false,
    scim: { enabled: true, url: "https://nibloft.example/api/scim/v2" },
  });
  expect(ui.text).toContain("mobileInstance.secretSet");
  expect(ui.text).toContain("sso.passwordLoginHelp");
  expect(ui.text).toContain("sso.scimOn");
  expect(ui.text).toContain("mobileInstance.ssoBrowser");
  expect(ui.text).toContain("mobileInstance.scimBrowser");
  const browser = ui.nodes.filter(({ type, props }) => type === SettingsButton && props.label === "mobileAdmin.browser");
  expect(browser.map(({ props }) => props.accessibilityLabel)).toHaveLength(2);
  expect(browser[0]?.props.accessibilityLabel).not.toEqual(browser[1]?.props.accessibilityLabel);
});

it("shows masked plugin settings and exposes a labeled enable switch", () => {
  const ui = section("plugins", {
    plugins: [
      {
        id: "timer",
        name: "Timer",
        version: "1.0",
        description: "Timer controls",
        enabled: true,
        builtin: true,
        settings: [{ key: "password", label: "Password", masked: true, set: true }],
      },
    ],
    broken: [],
  });
  expect(ui.text).toContain("mobileInstance.secretSet");
  expect(ui.text).toContain("mobileInstance.pluginsBrowser");
  expect(ui.button("plugins.saveSettings")).toBeUndefined();
  const toggle = ui.nodes.find(({ type, props }) => type === SettingsSwitch && props.label === "Timer");
  expect(toggle?.props.value).toBe(true);
  (toggle?.props.onChange as (enabled: boolean) => void)(false);
  expect(mocks.write).toHaveBeenCalledOnce();
});

it("offers update check and dismissal, with the show-again action after dismissal", () => {
  const current = {
    current: "1.0",
    checking: true,
    checkedAt: "2026-04-04T00:00:00Z",
    available: true,
    latest: { version: "2.0", url: "https://nibloft.example/release" },
  };
  const ui = section("updates", current);
  expect(ui.text).toContain("update.available");
  press(ui.button("update.checkNow"));
  press(ui.button("update.dismiss"));
  expect(mocks.write).toHaveBeenCalledTimes(2);
  const dismissed = section("updates", { ...current, dismissed: true });
  expect(dismissed.button("update.showAgain")).toBeDefined();
  expect(dismissed.button("update.dismiss")).toBeUndefined();
});

it("drops a signed-out section, and keys replacements to the new account and issuer", () => {
  const { Panel, props } = section("settings", DEFAULT_INSTANCE_SETTINGS);
  const previous = Panel(props);
  expect(previous?.key).toContain("admin");
  props.session.close();
  expect(Panel(props)).toBeNull();

  const newAccount = { ...props.session.identity, issuer: "https://other.example", userId: "another-admin" };
  const replacement = Panel({ ...props, session: new AdminSession(newAccount, mocks.request, vi.fn(), () => true, vi.fn()) });
  expect(replacement?.key).toContain("https://other.example");
  expect(replacement?.key).not.toEqual(previous?.key);
});

it("confirms turning mail off before sending a write", () => {
  const ui = section("mail", { provider: "resend", from: "from@example.test", smtp: null, hasSecret: true });
  press(ui.button("mail.stop"));
  expect(mocks.confirm).toHaveBeenCalledWith("mail.stop", "mobileInstance.confirmMail", expect.any(Function));
  expect(mocks.write).not.toHaveBeenCalled();
});

it("shows server refusal reasons using the sheet wording", () => {
  const plugin = section("plugins", { plugins: [], broken: [] }, true, {
    notice: { error: new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" }) },
  });
  expect(plugin.text).toContain("mobileAdmin.refused");
  expect(plugin.text).toContain("error.invalidInput");

  const settings = section("settings", DEFAULT_INSTANCE_SETTINGS, true, {
    notice: { error: new ConnectionError("forbidden", { status: 403, serverCode: "step_up_required", actionClass: "administration-users" }) },
  });
  expect(settings.text).toContain("mobileSecurity.timedOut");
});

it("keeps the browser handoff available on read failure and disables it offline", async () => {
  const failed = section("sso", undefined, true, { snapshot: undefined, failed: true, disabled: true });
  const handoff = failed.button("mobileAdmin.browser");
  press(handoff);
  await vi.waitFor(() => expect(mocks.browser).toHaveBeenCalledWith("https://nibloft.example/test/admin/sso"));

  const offline = section("sso", undefined, false, { snapshot: undefined });
  expect(offline.button("mobileAdmin.browser")?.disabled).toBe(true);
  (offline.button("mobileAdmin.browser")?.onPress as () => void)();
  expect(mocks.browser).toHaveBeenCalledOnce();
});

it("shows fresh values for untouched settings with an open draft", () => {
  mocks.draft = { base: DEFAULT_INSTANCE_SETTINGS, draft: { appName: "Draft" } };
  const current = { ...DEFAULT_INSTANCE_SETTINGS, allowGuests: false, peertubeOrigins: ["https://video.example"] };
  const ui = section("settings", current);
  expect(ui.nodes.find(({ type, props }) => type === SettingsSwitch && props.label === "guest.allow")?.props.value).toBe(false);
  expect(ui.nodes.find(({ type, props }) => type === SettingsInput && props.label === "admin.peertubeOrigins")?.props.value).toBe("https://video.example");
});

it("rebases onto the server response while preserving the other edits and naming the conflicts", () => {
  const baseline = DEFAULT_INSTANCE_SETTINGS;
  mocks.draft = { base: baseline, draft: { appName: "My draft", weekStart: "sunday", pageTypes: { file: true, notebook: true } } };
  const ui = section("settings", baseline);
  press(ui.button("common.save"));
  const intent = mocks.write.mock.calls[0][0];
  const fresh = { ...baseline, appName: "Other admin", pageTypes: { ...baseline.pageTypes, file: true } };
  const notice = intent.onError(new SettingsConflict(fresh, ["appName", "file"]));
  expect(mocks.receive).toHaveBeenCalledWith(fresh);
  expect(mocks.setDraft).toHaveBeenCalledWith({ base: fresh, draft: { weekStart: "sunday", pageTypes: { notebook: true } } });
  expect(notice).toEqual({ key: "mobileInstance.conflict", values: { fields: "branding.name, pageType.file" } });
});

it("offers the confirmed device revocation message before signing this iPad out", async () => {
  const signOut = vi.fn(async () => {});
  const execute = vi.fn(async () => ({ ok: true }));
  const ui = section(
    "settings",
    DEFAULT_INSTANCE_SETTINGS,
    true,
    {},
    {
      operator: { admission: { requestStepUp: 1, families: { deviceRevocation: true } }, execute },
      finishDeviceRevocation: signOut,
    },
  );
  press(ui.button("admin.revokeDeviceSessions"));
  const [intent] = mocks.write.mock.calls[0];
  expect(intent.keepsSnapshot).toBe(true);
  await intent.operate(new AbortController().signal);
  expect(execute).toHaveBeenCalledOnce();
  expect(mocks.alert).toHaveBeenCalledOnce();
  const [title, , buttons] = mocks.alert.mock.calls[0];
  expect(title).toBe("admin.deviceSessionsRevoked");
  expect(signOut).not.toHaveBeenCalled();
  buttons[0].onPress();
  expect(signOut).toHaveBeenCalledOnce();
});

it("names the affected account in each two-factor reset button", () => {
  const ui = section(
    "reset-two-factor",
    [
      { id: "a", name: "Ada", email: "ada@example.test" },
      { id: "b", name: "Bea", email: "bea@example.test" },
    ],
    true,
    {},
    {
      operator: { admission: { requestStepUp: 1, families: { userTwoFactor: true } }, execute: vi.fn() },
    },
  );
  expect(
    ui.nodes
      .filter(({ type, props }) => type === SettingsButton && props.label === "mobileOperator.resetTwoFactor")
      .map(({ props }) => props.accessibilityLabel),
  ).toEqual(["mobileOperator.resetTwoFactor · Ada", "mobileOperator.resetTwoFactor · Bea"]);
});
