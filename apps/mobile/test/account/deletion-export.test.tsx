import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { act, useEffect, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccountDeletionRow } from "../../src/account/deletion/AccountDeletionRow";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { pendingSurfaceInk } from "../../src/ink/sync/migration";
import type { AccountConnection } from "../../src/connection/types";
import { LOCALES, setLocaleResolver, t } from "../../src/reuse/i18n";
import { attach, loseFile } from "./attachment-fixture";
import { account, email, ipad, lockTeamEdit, lockedWork, stillLocked, type App } from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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
  share: vi.fn(async (..._args: unknown[]): Promise<boolean | "incomplete"> => true),
  submit: vi.fn(),
  resume: vi.fn(),
  alert: vi.fn(),
  /** Set for an account whose deletion is under way. */
  deleting: undefined as unknown,
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => children;
  return {
    AccessibilityInfo: { announceForAccessibility: native.announced },
    Alert: { alert: native.alert },
    findNodeHandle: () => 1,
    KeyboardAvoidingView: Container,
    Modal: (props: { visible: boolean; onDismiss: () => void; children: ReactNode }) => modal(props),
    ScrollView: Container,
    StyleSheet: { create: (rules: unknown) => rules },
    View: Container,
  };
});
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => children }));
vi.mock("@react-navigation/native", () => ({ useLinkTo: () => () => {} }));
vi.mock("../../src/design/SettingsList", () => ({
  SettingsRow: (props: Control) => control(props),
  SettingsSection: ({ footer, children }: { footer?: string; children: ReactNode }) => [footer && text(footer), children],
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
  const current = () => (native.deleting ? { ...preferences, account: native.deleting } : preferences);
  return { useAccountPreferences: current, useAccountPresentation: () => ({ t, scheme: "light" }) };
});
vi.mock("../../src/connection/runtime", () => {
  const none = { accounts: [] };
  let deleting = { accounts: [] as unknown[] };
  const getSnapshot = () => {
    if (!native.deleting) return none;
    if (deleting.accounts[0] !== native.deleting) deleting = { accounts: [native.deleting] };
    return deleting;
  };
  return { connection: { subscribe: () => () => {}, getSnapshot } };
});
vi.mock("../../src/account/deletion/authentication", () => ({ deletionAuthentication: vi.fn() }));
vi.mock("../../src/account/deletion/native", async () => {
  const fixture = await import("./deleted-account-fixture");
  return {
    accountDeletion: { open: async () => ({ email: fixture.email, submit: native.submit }), resume: native.resume },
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

function modal({ visible, onDismiss, children }: { visible: boolean; onDismiss: () => void; children: ReactNode }) {
  useEffect(() => {
    if (!visible) onDismiss();
  }, [visible]);
  return visible ? children : null;
}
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
  native.resume.mockReset();
  native.alert.mockClear();
  native.deleting = undefined;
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
const incomplete = recoveryMessages.en.exportIncomplete;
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

it.each(LOCALES)("says in %s that locked work is missing from the export, and keeps it locked", async (locale) => {
  setLocaleResolver(() => locale);
  const { app } = await launch();
  await lockTeamEdit(app, account);
  await draw(app);
  await openSheet(app);
  const message = recoveryMessages[locale].exportIncomplete;
  native.share.mockResolvedValueOnce(false);
  await tapExport();
  expect(native.texts).not.toContain(message);
  expect(native.announced).not.toHaveBeenCalled();
  await tapExport();
  const content = native.share.mock.calls[1]![0] as string;
  expect(content).toContain("own-board");
  expect(content).not.toContain("team-page");
  expect(native.texts).toContain(message);
  expect(native.texts).not.toContain(t("mobileDeletion.exported"));
  expect(native.announced.mock.calls).toEqual([[message]]);
  expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it.each(LOCALES)("says in %s that a missing file is not in the export, and not that it is still here", async (locale) => {
  setLocaleResolver(() => locale);
  const { device, app } = await launch();
  await loseFile(device, await attach(await app.open(account), "cell"));
  await openSheet(app);
  const message = recoveryMessages[locale].exportIncomplete;
  native.share.mockResolvedValueOnce(false);
  await tapExport();
  expect(native.announced).not.toHaveBeenCalled();
  await tapExport();
  expect(native.texts).toContain(message);
  expect(native.texts).not.toContain(t("mobileDeletion.exported"));
  expect(native.announced.mock.calls).toEqual([[message]]);
  // The file also still needs its own confirmation before the account can be deleted.
  await act(async () => find(t("mobileDeletion.email")).onChangeText!(email));
  expect(find(t("account.deleteAccountButton")).disabled).toBe(true);
});

const leaveUnfinished = async (app: App) => {
  const replica = await app.open(account);
  await replica.appendStaging(await replica.createStaging({ authored: true }), Uint8Array.of(1));
};

it.each(LOCALES)("says in %s that an unfinished file is not in the export, and still asks to confirm what goes", async (locale) => {
  setLocaleResolver(() => locale);
  const { app } = await launch();
  await leaveUnfinished(app);
  await openSheet(app);
  const { exportWithheld, exportIncomplete, nothingToExport } = recoveryMessages[locale];
  // Nothing else is unsent, so there is no file to share and no success to report.
  await tapExport();
  expect(native.share).not.toHaveBeenCalled();
  expect(native.texts).toContain(exportWithheld);
  expect(native.texts).not.toContain(nothingToExport);
  expect(native.announced.mock.calls).toEqual([[exportWithheld]]);

  await act(async () => draw(app));
  native.share.mockResolvedValueOnce(false);
  await tapExport();
  for (const text of [exportWithheld, exportIncomplete]) expect(native.texts).not.toContain(text);
  await tapExport();
  expect(native.texts).toContain(exportIncomplete);
  expect(native.texts).not.toContain(t("mobileDeletion.exported"));
  expect(native.announced.mock.calls).toEqual([[exportWithheld], [exportIncomplete]]);
  await act(async () => find(t("mobileDeletion.email")).onChangeText!(email));
  expect(native.texts).toContain(t("mobileDeletion.stagedFiles", { count: 1 }));
  expect(find(t("mobileDeletion.confirmFiles")).value).toBe(false);
  expect(find(t("account.deleteAccountButton")).disabled).toBe(true);
});

it("says so when a file went missing while the export ran", async () => {
  const { app } = await launch();
  await attach(await app.open(account), "cell");
  await openSheet(app);
  native.share.mockResolvedValueOnce("incomplete");
  await tapExport();
  expect(native.texts).not.toContain(exported);
  expect(native.announced.mock.calls).toEqual([[incomplete]]);
});

it.each(LOCALES)("says in %s that an export failed, and nothing about the server", async (locale) => {
  setLocaleResolver(() => locale);
  const { app } = await launch();
  await draw(app);
  await openSheet(app);
  native.share.mockRejectedValue(new Error("Injected share failure"));
  await tapExport();
  await tapExport();
  const { failed } = recoveryMessages[locale];
  expect(native.texts).toContain(failed);
  expect(native.texts).not.toContain(t("mobileDeletion.failed"));
  expect(native.announced.mock.calls).toEqual([[failed], [failed]]);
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
  expect(native.texts).toContain(incomplete);
  expect(native.announced.mock.calls).toEqual([[incomplete]]);
  expect(native.texts).toContain(t("mobileDeletion.otherWork"));
  expect(find(confirmFiles).value).toBe(false);
  await expectKept();
  expect(await (await app.open(account)).read("SELECT page_id FROM surface_ink_ops")).toEqual([{ page_id: "own-board" }]);
});

it.each([
  ["the server confirmed the deletion", undefined, "deleted", t("mobileDeletion.removing"), t("mobileDeletion.deleted")],
  ["a sign-in found the account again", true, "removed", recoveryMessages.en.removing, recoveryMessages.en.removed],
] as const)("says while and after the data goes only what is known when %s", async (_name, deletionDisproved, result, removing, removed) => {
  const { app } = await launch();
  native.app = app;
  native.deleting = { identity: account, state: "signed_out", deletionIntent: "confirmed", deletionDisproved } satisfies AccountConnection;
  native.resume.mockResolvedValue(result);
  await act(async () => root.render(<AccountDeletionRow />));
  expect([...native.texts]).toEqual([removing]);
  await act(async () => find(t("mobileDeletion.title")).onPress!());
  await until(() => native.announced.mock.calls.length > 0);
  expect(native.announced.mock.calls).toEqual([[removing]]);
  await act(async () => find(t("mobileAuth.tryAgain")).onPress!());
  await until(() => native.alert.mock.calls.length > 0);
  expect(native.alert.mock.calls).toEqual([[removed]]);
});
