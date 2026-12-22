import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { act, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccountDeletionRow } from "../../src/account/deletion/AccountDeletionRow";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { pendingSurfaceInk } from "../../src/ink/sync/migration";
import { LOCALES, setLocaleResolver, t } from "../../src/reuse/i18n";
import { account, email, ipad, lockTeamEdit, lockedWork, stillLocked, type App } from "./deleted-account-fixture";

type Control = {
  label: string;
  disabled?: boolean;
  value?: unknown;
  onPress?: () => void;
  onChange?: (value: boolean) => void;
  onChangeText?: (value: string) => void;
};
const native = vi.hoisted(() => ({
  app: undefined as unknown,
  controls: new Map<string, unknown>(),
  texts: new Set<string>(),
  announced: vi.fn(),
  /** What the person does with the share sheet: true shares the file, false closes the sheet. */
  share: vi.fn(async (..._args: unknown[]) => true),
  submit: vi.fn(),
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => children;
  return {
    AccessibilityInfo: { announceForAccessibility: native.announced },
    Alert: { alert: vi.fn() },
    findNodeHandle: () => 1,
    KeyboardAvoidingView: Container,
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => (visible ? children : null),
    ScrollView: Container,
    StyleSheet: { create: (rules: unknown) => rules },
    View: Container,
  };
});
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => children }));
vi.mock("@react-navigation/native", () => ({ useLinkTo: () => () => {} }));
vi.mock("../../src/design/SettingsList", () => ({
  SettingsRow: (props: Control) => control(props),
  SettingsSection: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  SettingsButton: (props: Control) => control(props),
  SettingsInput: (props: Control) => control(props),
  SettingsSwitch: (props: Control) => control(props),
  SettingsText: ({ children }: { children: string }) => text(children),
  styles: {},
}));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { t } = await import("../../src/reuse/i18n");
  const fixture = await import("./deleted-account-fixture");
  const preferences = {
    account: { identity: fixture.account, state: "online" },
    profile: { profile: { descriptor: { operations: { accountAdmin: { deletion: true } } } } },
  };
  return { useAccountPreferences: () => preferences, useAccountPresentation: () => ({ t, scheme: "light" }) };
});
vi.mock("../../src/connection/runtime", () => {
  const snapshot = { accounts: [] };
  return { connection: { subscribe: () => () => {}, getSnapshot: () => snapshot } };
});
vi.mock("../../src/account/deletion/authentication", () => ({ deletionAuthentication: vi.fn() }));
vi.mock("../../src/account/deletion/native", async () => {
  const fixture = await import("./deleted-account-fixture");
  return {
    accountDeletion: { open: async () => ({ email: fixture.email, submit: native.submit }) },
    canDeleteOnline: () => true,
    getDeletionNetwork: () => true,
    hasRemainingAccount: () => true,
    holdDeletionSheet: () => () => {},
    subscribeDeletionNetwork: () => () => {},
  };
});
vi.mock("../../src/account/recovery/native", () => ({ shareWork: native.share }));
// The account's own recovery, as sync/native.ts calls it.
vi.mock("../../src/sync/native", () => {
  const app = () => native.app as App;
  const recoveries: unknown[] = [];
  return {
    deletionWorkCounts: async (identity: typeof account) => ({ ...(await app().recovery(identity).deletionCounts()), unfinishedImports: 0 }),
    exportDeletionWork: (identity: typeof account, ...args: Parameters<ReturnType<App["recovery"]>["exportBeforeDeletion"]>) =>
      app()
        .recovery(identity)
        .exportBeforeDeletion(...args),
    getRecoverySnapshot: () => recoveries,
    subscribeDeletionWork: async (identity: typeof account, listener: () => void) => (await app().open(identity)).subscribe(listener),
    subscribeRecovery: () => () => {},
  };
});

function control(props: Control) {
  useLayoutEffect(() => {
    native.controls.set(props.label, props);
    return () => void native.controls.delete(props.label);
  });
  return null;
}
function text(value: string) {
  useLayoutEffect(() => {
    native.texts.add(value);
    return () => void native.texts.delete(value);
  });
  return null;
}

const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  setLocaleResolver(() => "en");
  native.share.mockReset().mockResolvedValue(true);
  native.announced.mockClear();
  native.submit.mockClear();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const find = (label: string) => native.controls.get(label) as Control;
async function until(done: () => boolean) {
  await vi.waitFor(
    async () => {
      await act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(done()).toBe(true);
    },
    { timeout: 10_000, interval: 5 },
  );
}
async function openSheet(app: App) {
  native.app = app;
  await act(async () => root.render(<AccountDeletionRow />));
  await act(async () => find(t("mobileDeletion.title")).onPress!());
  await until(() => native.texts.has(email) && !native.texts.has(t("common.loading")));
}
async function tapExport() {
  await act(async () => find(t("mobileDeletion.export")).onPress!());
  await until(() => !find(t("mobileDeletion.export")).disabled);
}

async function launch() {
  const device = await ipad();
  const start = () => {
    const app = device.launch();
    app.manager.registerUnsentWork(pendingSurfaceInk);
    return app;
  };
  return { device, start, app: start() };
}
const draw = async (app: App) =>
  (await app.open(account)).write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops VALUES (7, 'op', 'own-board', ?, NULL, 'queued', NULL, 4)", [
      '[{"op":"delete","id":"stroke","baseRev":7}]',
    ]);
  });
/** Locked work is in a copy that was set aside, and the account has a new, empty one. */
async function besideSetAside() {
  const { device, start, app: before } = await launch();
  await lockTeamEdit(before, account);
  await before.quit();
  const active = await device.directory(account);
  const quarantine = active.replace("/accounts/", "/quarantine/");
  await device.files.mkdir(join(quarantine, ".."), false);
  await device.files.move(active, quarantine);
  await device.files.mkdir(active, false);
  const image = () => readFile(join(quarantine, "replica.sqlite"));
  const original = await image();
  return { app: start(), expectKept: async () => expect(original.equals(await image())).toBe(true) };
}

const nothing = recoveryMessages.en.nothingToExport;
const exported = t("mobileDeletion.exported");
const confirmFiles = t("mobileDeletion.confirmFiles");
const deleteButton = t("account.deleteAccountButton");

it("says that there is nothing to export beside a set-aside copy, and still asks to confirm what goes", async () => {
  const { app, expectKept } = await besideSetAside();
  await openSheet(app);
  await tapExport();
  expect(native.share).not.toHaveBeenCalled();
  expect(native.texts).toContain(nothing);
  expect(native.texts).not.toContain(exported);
  expect(native.announced.mock.calls).toEqual([[nothing]]);
  // Asked again, it answers again.
  await tapExport();
  expect(native.announced.mock.calls).toEqual([[nothing], [nothing]]);

  expect(native.texts).toContain(t("mobileDeletion.nonExportable"));
  expect(native.texts).toContain(t("mobileDeletion.otherWork"));
  await act(async () => find(t("mobileDeletion.email")).onChangeText!(email));
  expect(find(confirmFiles).value).toBe(false);
  expect(find(deleteButton).disabled).toBe(true);
  await act(async () => find(confirmFiles).onChange!(true));
  expect(find(deleteButton).disabled).toBe(false);
  expect(native.submit).not.toHaveBeenCalled();
  await expectKept();
});

it("says so when all unsent work is locked, and keeps it locked", async () => {
  const { app } = await launch();
  await lockTeamEdit(app, account);
  await openSheet(app);
  await tapExport();
  expect(native.share).not.toHaveBeenCalled();
  expect(native.texts).toContain(nothing);
  expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it.each(LOCALES)("shares no empty file when there is no unsent work (%s)", async (locale) => {
  setLocaleResolver(() => locale);
  const { app } = await launch();
  await openSheet(app);
  await tapExport();
  expect(native.share).not.toHaveBeenCalled();
  expect(native.texts).toContain(recoveryMessages[locale].nothingToExport);
  expect(native.texts).not.toContain(t("mobileDeletion.exported"));
});

it("exports real work, and claims nothing when the person closes the share sheet", async () => {
  const { app } = await launch();
  await draw(app);
  await openSheet(app);
  native.share.mockResolvedValueOnce(false);
  await tapExport();
  expect(native.share).toHaveBeenCalledTimes(1);
  expect(native.texts).not.toContain(nothing);
  expect(native.texts).not.toContain(exported);
  expect(native.announced).not.toHaveBeenCalled();

  await tapExport();
  expect(native.share).toHaveBeenCalledTimes(2);
  expect(native.share.mock.calls[1]![0]).toContain("own-board");
  expect(native.texts).toContain(exported);
  expect(native.announced.mock.calls).toEqual([[exported]]);
  // Closing the sheet the next time takes the old answer away.
  native.share.mockResolvedValueOnce(false);
  await tapExport();
  expect(native.texts).not.toContain(exported);
  expect(await (await app.open(account)).read("SELECT page_id FROM surface_ink_ops")).toEqual([{ page_id: "own-board" }]);
});

it("never calls an export complete that lacks the set-aside copy", async () => {
  const { app, expectKept } = await besideSetAside();
  await draw(app);
  await openSheet(app);
  await tapExport();
  expect(native.share).toHaveBeenCalledOnce();
  const content = native.share.mock.calls[0]![0] as string;
  expect(JSON.parse(content.slice(content.indexOf("{")))).toMatchObject({ surfaceInkOps: [{ page_id: "own-board" }], unreadable: ["quarantine"] });
  expect(native.texts).not.toContain(exported);
  expect(native.texts).not.toContain(nothing);
  expect(native.texts).toContain(t("mobileDeletion.otherWork"));
  expect(find(confirmFiles).value).toBe(false);
  await expectKept();
  expect(await (await app.open(account)).read("SELECT page_id FROM surface_ink_ops")).toEqual([{ page_id: "own-board" }]);
});
