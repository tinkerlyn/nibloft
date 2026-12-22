import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { RecoveryPresenter } from "../../src/account/recovery/RecoveryPresenter";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { accountKey, type AccountConnection, type AccountIdentity } from "../../src/connection/types";
import { LOCALES, setLocaleResolver, t } from "../../src/reuse/i18n";
import type { RecoveryNotice } from "../../src/sync/native";
import { attach, loseFile } from "./attachment-fixture";
import { ipad, lockTeamEdit, lockedWork, revokedSession, settle, stillLocked, type App } from "./deleted-account-fixture";

const native = vi.hoisted(() => ({
  notices: [] as unknown[],
  accounts: [] as unknown[],
  states: new Map<string, unknown[]>(),
  rendering: { name: "", next: 0 },
  flow: {
    reviewErase: vi.fn(async () => true),
    cancelErase: vi.fn(async () => {}),
    eraseLocked: vi.fn(async () => true),
    decideLater: vi.fn(async () => {}),
    export: vi.fn(async () => true),
    confirmation: vi.fn(async () => {}),
    discard: vi.fn(async () => true),
    finish: vi.fn(async () => false),
  },
  /** The account's own recovery in place of the mocked one. */
  real: undefined as unknown,
  action: Promise.resolve() as Promise<unknown>,
  share: vi.fn(async (..._args: unknown[]) => true),
  acted: vi.fn(),
  announced: vi.fn(),
  /** What the action left to say about the account. */
  removal: undefined as undefined | "deleted" | "removed",
  deletedMessage: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: () => {},
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  // Keeps each component's state between renders, by its place in the tree.
  useState: (initial: unknown) => {
    const { name } = native.rendering;
    const index = native.rendering.next++;
    const states = native.states.get(name) ?? [];
    native.states.set(name, states);
    if (!(index in states)) states[index] = initial;
    return [states[index], (value: unknown) => void (states[index] = value)];
  },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: native.announced },
  Alert: { alert: vi.fn() },
  Button: "Button",
  Modal: "Modal",
  Text: "Text",
  View: "View",
  useColorScheme: () => "light",
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("../../src/auth/mobileAuth", () => ({ ExpiredAccountSignIn: "ExpiredAccountSignIn" }));
vi.mock("../../src/connection/runtime", () => ({
  connection: { subscribe: () => () => {}, getSnapshot: () => ({ accounts: native.accounts, profiles: [] }) },
}));
vi.mock("../../src/sync/native", () => ({
  getRecoverySnapshot: () => native.notices,
  subscribeRecovery: () => () => {},
  startAccountSync: () => {},
  recoveryAction: (identity: unknown, action: (flow: unknown) => Promise<unknown>) => {
    native.acted(identity);
    const result = action(native.real ?? native.flow).then(() => native.removal);
    native.action = result.catch(() => undefined);
    return result;
  },
}));
vi.mock("../../src/account/deletion/native", () => ({
  isDeletionSheetPresented: () => false,
  subscribeDeletionSheet: () => () => {},
  startDeletionRecovery: () => {},
  presentRecoveredDeletion: native.deletedMessage,
}));
vi.mock("../../src/account/recovery/native", () => ({ shareWork: native.share }));

const account: AccountIdentity = { issuer: "https://notes.example.test", instanceId: "1".repeat(32), userId: "deleted-account" };
const neighbour: AccountIdentity = { ...account, userId: "other-account" };
const deleted: AccountConnection = { identity: account, state: "signed_out", displayName: "Deleted person", deletionIntent: "confirmed" };
const deletedElsewhere: AccountConnection = { identity: account, state: "needs_sign_in", deletedElsewhere: true };
const locked: RecoveryNotice = { identity: account, phase: "choice", locked: true };

type Props = { children?: ReactNode; title?: string; onPress?: () => void; onRequestClose?: () => void; disabled?: boolean };
type Node = { type: unknown; props: Props };

function nodes(node: ReactNode): Node[] {
  if (!isValidElement<Props>(node)) return [];
  if (typeof node.type !== "function") return [{ type: node.type, props: node.props }, ...Children.toArray(node.props.children).flatMap(nodes)];
  native.rendering = { name: node.type.name + ":" + node.key, next: 0 };
  return nodes((node.type as (props: Props) => ReactNode)(node.props));
}

function screen() {
  const all = nodes(<RecoveryPresenter>{null}</RecoveryPresenter>);
  const buttons = all.filter(({ type }) => type === "Button");
  return {
    titles: buttons.map(({ props }) => props.title),
    signIn: all.find(({ type }) => type === "ExpiredAccountSignIn")?.props,
    texts: all.filter(({ type }) => type === "Text").map(({ props }) => props.children),
    async press(title: string) {
      buttons.find(({ props }) => props.title === title)!.props.onPress!();
      await native.action;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async close() {
      all.find(({ type }) => type === "Modal")!.props.onRequestClose!();
      await native.action;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

const copy = recoveryMessages.en;
beforeEach(() => {
  setLocaleResolver(() => "en");
  native.states.clear();
  native.notices = [locked];
  native.accounts = [deleted];
  for (const action of Object.values(native.flow)) action.mockClear();
  native.real = undefined;
  native.share.mockClear();
  native.acted.mockClear();
  native.deletedMessage.mockClear();
  native.announced.mockClear();
  native.removal = undefined;
});

it("keeps the work locked by default and erases it only after a separate confirmation", async () => {
  const first = screen();
  expect(first.titles).toEqual([copy.keepLocked, copy.exportOther, copy.erase]);
  expect(first.texts).toContain(copy.lockedTitle);
  await first.press(copy.erase);
  expect(native.flow.reviewErase).toHaveBeenCalledTimes(1);
  expect(native.flow.eraseLocked).not.toHaveBeenCalled();

  const second = screen();
  expect(second.titles).toEqual([copy.keepLocked, copy.eraseConfirm]);
  expect(second.texts).toContain(copy.eraseTitle);
  expect(second.texts).toContain(copy.eraseWarning);
  expect(second.texts).toContain("Deleted person · notes.example.test");
  await second.press(copy.eraseConfirm);
  expect(native.flow.eraseLocked).toHaveBeenCalledTimes(1);
  expect(native.acted.mock.calls).toEqual([[account], [account]]);
});

it("offers the same two steps for an account deleted elsewhere", async () => {
  native.accounts = [deletedElsewhere, { identity: neighbour, state: "online" }];
  const first = screen();
  expect(first.titles).toEqual([copy.keepLocked, copy.exportOther, copy.erase]);
  await first.press(copy.erase);
  expect(native.flow.eraseLocked).not.toHaveBeenCalled();
  const second = screen();
  expect(second.titles).toEqual([copy.keepLocked, copy.eraseConfirm]);
  expect(second.texts).toContain(copy.eraseWarning);
  await second.press(copy.eraseConfirm);
  expect(native.flow.eraseLocked).toHaveBeenCalledTimes(1);
  expect(native.acted.mock.calls).toEqual([[account], [account]]);
});

it.each(LOCALES)("explains in %s that nothing can be exported when everything left is locked", async (code) => {
  setLocaleResolver(() => code);
  const texts = recoveryMessages[code];
  expect(screen().texts).not.toContain(texts.nothingToExport);
  native.notices = [{ ...locked, nothingToExport: true }];
  for (const account of [deleted, deletedElsewhere]) {
    native.accounts = [account];
    expect(screen().titles).toEqual([texts.keepLocked, texts.erase]);
    expect(screen().texts).toContain(texts.nothingToExport);
  }
  expect(texts.nothingToExport.trim()).not.toBe("");
  if (code !== "en") expect(texts.nothingToExport).not.toBe(copy.nothingToExport);
  // The confirmation to erase is about the locked work only.
  await screen().press(texts.erase);
  expect(screen().titles).toEqual([texts.keepLocked, texts.eraseConfirm]);
  expect(screen().texts).not.toContain(texts.nothingToExport);
  expect(native.flow.export).not.toHaveBeenCalled();
});

it("only defers when the sheet is closed, and only cancels when the confirmation is closed", async () => {
  await screen().close();
  expect(native.flow.decideLater).toHaveBeenCalledTimes(1);
  await screen().press(copy.erase);
  await screen().close();
  expect(native.flow.cancelErase).toHaveBeenCalledTimes(1);
  expect(native.flow.decideLater).toHaveBeenCalledTimes(1);
  expect(native.flow.eraseLocked).not.toHaveBeenCalled();
  expect(screen().titles).toEqual([copy.keepLocked, copy.exportOther, copy.erase]);
});

it("closes an open confirmation once a later sign-in found the account again", async () => {
  await screen().press(copy.erase);
  expect(screen().titles).toContain(copy.eraseConfirm);
  native.accounts = [{ ...deleted, deletionDisproved: true }];
  expect(screen().titles).toEqual([copy.keepLocked, copy.exportOther]);
  expect(screen().texts).toContain(copy.noAccessBody);
});

it("does not open the confirmation when the review is refused, and leaves it when the erase is", async () => {
  native.flow.reviewErase.mockImplementationOnce(async () => false);
  await screen().press(copy.erase);
  expect(screen().titles).toContain(copy.exportOther);
  await screen().press(copy.erase);
  native.flow.eraseLocked.mockImplementationOnce(async () => false);
  await screen().press(copy.eraseConfirm);
  expect(screen().titles).toEqual([copy.keepLocked, copy.exportOther, copy.erase]);
});

it("reports a failed erase and keeps both answers available", async () => {
  await screen().press(copy.erase);
  native.flow.eraseLocked.mockImplementationOnce(async () => {
    throw new Error("Injected storage failure");
  });
  await screen().press(copy.eraseConfirm);
  expect(screen().texts).toContain(copy.failed);
  expect(screen().titles).toEqual([copy.keepLocked, copy.eraseConfirm]);
});

it("never carries an open confirmation over to another account", async () => {
  await screen().press(copy.erase);
  expect(screen().titles).toContain(copy.eraseConfirm);
  native.notices = [{ ...locked, identity: neighbour }];
  native.accounts = [deleted, { ...deleted, identity: neighbour }];
  expect(screen().titles).toEqual([copy.keepLocked, copy.exportOther, copy.erase]);
});

const noConfirmation: [string, AccountConnection[]][] = [
  ["the deletion is not confirmed yet", [{ ...deleted, deletionIntent: "pending" }]],
  ["the iPad still asks whether the account was deleted", [{ identity: account, state: "needs_sign_in", deletionUnsettled: true }]],
  ["a later sign-in found the deleted account again", [{ ...deleted, deletionDisproved: true }]],
  ["the account was only signed out", [{ identity: account, state: "signed_out" }]],
  ["the session ended", [{ identity: account, state: "needs_sign_in" }]],
  ["the account signed in again and waits for its access", [{ identity: account, state: "online" }]],
  [
    "another account was deleted",
    [
      { identity: account, state: "signed_out" },
      { ...deleted, identity: neighbour },
    ],
  ],
  [
    "another account was deleted elsewhere",
    [
      { identity: account, state: "needs_sign_in" },
      { ...deletedElsewhere, identity: neighbour },
    ],
  ],
  ["the same account was deleted on another server", [{ ...deleted, identity: { ...account, instanceId: "2".repeat(32) } }]],
];

it.each(noConfirmation)("only keeps the work locked, or exports the rest, when %s", async (_name, accounts) => {
  native.accounts = accounts;
  expect(screen().titles).toEqual([copy.keepLocked, copy.exportOther]);
  expect(screen().texts).toEqual(expect.arrayContaining([copy.lockedTitle, copy.noAccessBody]));
  expect(screen().texts).not.toContain(copy.lockedBody);
  native.notices = [{ ...locked, nothingToExport: true }];
  expect(screen().titles).toEqual([copy.keepLocked]);
  expect(screen().texts).toContain(copy.nothingToExport);
  // A discard confirmation left open before the work locked offers nothing to delete either.
  native.notices = [{ ...locked, phase: "confirm" }];
  expect(screen().titles).toEqual([copy.keepLocked]);
  expect(screen().texts).not.toContain(copy.warning);
  await screen().press(copy.keepLocked);
  expect(native.flow.confirmation.mock.calls).toEqual([[false]]);
  expect(native.flow.decideLater).toHaveBeenCalledTimes(1);
});

it.each([
  ["signed out", [{ identity: account, state: "signed_out" }]],
  ["deleted", [deleted]],
  ["deleted elsewhere", [deletedElsewhere]],
])("keeps the usual export and discard for unlocked work of an account that was %s", async (_name, accounts) => {
  native.accounts = accounts;
  native.notices = [{ identity: account, phase: "choice" }];
  expect(screen().titles).toEqual([copy.export, copy.discard, copy.later]);
  expect(screen().texts).toEqual(expect.arrayContaining([copy.title, copy.body]));
  await screen().press(copy.discard);
  expect(native.flow.confirmation.mock.calls).toEqual([[true]]);
  native.notices = [{ identity: account, phase: "confirm" }];
  expect(screen().titles).toEqual([copy.cancel, copy.discard]);
  expect(screen().texts).toEqual(expect.arrayContaining([copy.confirm, copy.warning]));
  await screen().press(copy.discard);
  expect(native.flow.discard).toHaveBeenCalledTimes(1);
  expect(native.flow.confirmation).toHaveBeenCalledTimes(1);
});

it.each(LOCALES)("offers no export or discard in %s until the work could be checked", async (code) => {
  setLocaleResolver(() => code);
  const texts = recoveryMessages[code];
  const tryAgain = t("mobileDiscussion.retry");
  if (code === "en") expect(tryAgain).toBe("Retry");
  native.accounts = [{ identity: account, state: "signed_out" }];
  for (const phase of ["choice", "confirm"] as const) {
    native.notices = [{ identity: account, phase, unchecked: true }];
    expect(screen().titles).toEqual([tryAgain, texts.later]);
    expect(screen().texts).toContain(texts.failed);
    expect(screen().texts).not.toContain(texts.body);
    native.notices = [{ ...locked, phase, unchecked: true }];
    expect(screen().titles).toEqual([tryAgain, texts.keepLocked]);
    expect(screen().texts).toEqual(expect.arrayContaining([texts.lockedTitle, texts.noAccessBody, texts.failed]));
    expect(screen().texts).not.toContain(texts.nothingToExport);
  }
  await screen().press(tryAgain);
  expect(native.flow.finish).toHaveBeenCalledTimes(1);
  expect(native.flow.export).not.toHaveBeenCalled();
  expect(native.flow.discard).not.toHaveBeenCalled();
});

it("keeps the erase of a deleted account while its exportable work can't be checked", async () => {
  native.notices = [{ ...locked, unchecked: true }];
  expect(screen().titles).toEqual([copy.keepLocked, copy.erase]);
  expect(screen().texts).toContain(copy.failed);
  expect(screen().texts).not.toContain(copy.nothingToExport);
  // Without a known lock there is nothing to erase it for.
  native.notices = [{ identity: account, phase: "choice", unchecked: true }];
  expect(screen().titles).not.toContain(copy.erase);
});

it("defers when the sheet for locked work is closed", async () => {
  native.accounts = [{ identity: account, state: "needs_sign_in" }];
  await screen().close();
  expect(native.flow.decideLater).toHaveBeenCalledTimes(1);
  expect(native.flow.confirmation).not.toHaveBeenCalled();
  expect(native.flow.discard).not.toHaveBeenCalled();
});

it("asks for the sign-in first after a session expired", () => {
  native.accounts = [{ identity: account, state: "needs_sign_in" }];
  native.notices = [{ identity: account, phase: "reauth" }];
  expect(screen().signIn).toMatchObject({ identity: account, signOutTitle: copy.signOut });
  expect(screen().titles).toEqual([]);
});

it("shows a failure only for the account it happened to", async () => {
  native.accounts = [
    { identity: account, state: "signed_out" },
    { identity: neighbour, state: "signed_out" },
  ];
  native.flow.export.mockImplementationOnce(async () => {
    throw new Error("Injected share failure");
  });
  await screen().press(copy.exportOther);
  expect(screen().texts).toContain(copy.failed);
  expect(native.announced.mock.calls).toEqual([[copy.failed]]);
  native.notices = [{ ...locked, identity: neighbour }];
  expect(screen().texts).not.toContain(copy.failed);
  await screen().press(copy.keepLocked);
  expect(native.acted.mock.calls).toEqual([[account], [neighbour]]);
});

it.each(["deleted", "removed", undefined] as const)("passes on what is known once the account is gone (%s)", async (removal) => {
  native.removal = removal;
  await screen().press(copy.keepLocked);
  expect(native.deletedMessage.mock.calls).toEqual(removal ? [[removal]] : []);
});

const exportsWith = (result: "exported" | "incomplete" | "withheld" | "empty") =>
  native.flow.export.mockImplementationOnce(async (...args: unknown[]) => {
    (args[2] as (result: string) => void)(result);
    return result === "exported";
  });

const shortfalls = [
  ["incomplete", "exportIncomplete"],
  ["withheld", "exportWithheld"],
] as const;
it.each(LOCALES.flatMap((code) => shortfalls.map(([result, key]) => [code, result, key] as const)))(
  "says in %s that an export was %s, beside every choice that offers one",
  async (code, result, key) => {
    setLocaleResolver(() => code);
    const texts = recoveryMessages[code];
    const message = texts[key];
    if (code !== "en") expect(message).not.toBe(copy[key]);
    const choices: [AccountConnection, RecoveryNotice, string][] = [
      [deleted, locked, texts.exportOther],
      [{ ...deleted, deletionDisproved: true }, locked, texts.exportOther],
      [{ identity: account, state: "signed_out" }, { identity: account, phase: "choice" }, texts.export],
    ];
    for (const [entry, notice, button] of choices) {
      native.states.clear();
      native.announced.mockClear();
      native.accounts = [entry];
      native.notices = [notice];
      expect(screen().texts).not.toContain(message);
      exportsWith(result);
      await screen().press(button);
      expect(screen().texts).toContain(message);
      expect(native.announced.mock.calls).toEqual([[message]]);
      // The next try takes it away: closing the share sheet, or a complete export, says nothing.
      await screen().press(button);
      expect(screen().texts).not.toContain(message);
      exportsWith("exported");
      await screen().press(button);
      expect(screen().texts).not.toContain(message);
      expect(native.announced).toHaveBeenCalledTimes(1);
    }
  },
);

it("keeps that answer to the account, the choice and the recovery it was about", async () => {
  native.accounts = [deleted, { ...deleted, identity: neighbour }];
  exportsWith("incomplete");
  await screen().press(copy.exportOther);
  native.notices = [{ ...locked, identity: neighbour }, locked];
  expect(screen().texts).not.toContain(copy.exportIncomplete);
  native.notices = [locked];
  expect(screen().texts).toContain(copy.exportIncomplete);
  await screen().press(copy.erase);
  expect(screen().texts).not.toContain(copy.exportIncomplete);

  native.states.clear();
  exportsWith("incomplete");
  await screen().press(copy.exportOther);
  native.notices = [];
  screen();
  native.notices = [locked];
  expect(screen().texts).not.toContain(copy.exportIncomplete);
});

it("keeps every deferred account reachable and says which work is locked", async () => {
  native.notices = [{ ...locked, phase: "deferred" }];
  expect(screen().titles).toEqual([copy.lockedTitle]);
  native.notices = [
    { ...locked, phase: "deferred" },
    { identity: neighbour, phase: "deferred" },
  ];
  const titles = [copy.lockedTitle + " (Deleted person · notes.example.test)", copy.title + " (other-account · notes.example.test)"];
  expect(screen().titles).toEqual(titles);
  await screen().press(titles[1]!);
  expect(native.acted.mock.calls).toEqual([[neighbour]]);
  expect(native.flow.decideLater.mock.calls).toEqual([[false]]);
});

it.each(LOCALES)("explains in %s why locked work stays locked, without claiming a deletion", (code) => {
  setLocaleResolver(() => code);
  const texts = recoveryMessages[code];
  native.accounts = [{ identity: account, state: "needs_sign_in" }];
  expect(screen().titles).toEqual([texts.keepLocked, texts.exportOther]);
  expect(screen().texts).toEqual(expect.arrayContaining([texts.lockedTitle, texts.noAccessBody]));
  if (code !== "en") expect(texts.noAccessBody).not.toBe(copy.noAccessBody);
});

/** Shows what `publishNotice` in sync/native.ts publishes for the account's own recovery. */
async function publish(app: App) {
  const recovery = app.recovery(account);
  const intent = (await recovery.getIntent())!;
  const offered = !intent.locked || intent.phase !== "choice" || intent.deferred || (await recovery.hasExportableWork());
  native.real = recovery;
  native.accounts = [...app.client.getSnapshot().accounts];
  native.notices = [
    {
      identity: account,
      phase: intent.deferred ? "deferred" : intent.phase,
      ...(intent.locked && { locked: true }),
      ...(!offered && { nothingToExport: true }),
    },
  ];
  return screen();
}

it("keeps locked work through a revoked session", async () => {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  device.server.session = revokedSession;
  await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
  expect(await settle(app)).toBe(false);
  const sheet = await publish(app);
  expect(sheet.titles).toEqual([copy.keepLocked]);
  expect(sheet.texts).toEqual(expect.arrayContaining([copy.noAccessBody, copy.nothingToExport]));
  await sheet.press(copy.keepLocked);
  expect((await publish(app)).titles).toEqual([copy.lockedTitle]);
  expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it.each(["signed out", "deleted, with locked work"] as const)("says that a missing file is not in the export of an account that was %s", async (state) => {
  const device = await ipad();
  const app = device.launch();
  if (state !== "signed out") await lockTeamEdit(app, account);
  await loseFile(device, await attach(await app.open(account), "cover"));
  if (state === "signed out") await app.client.signOut(account);
  else await app.deleteAccount();
  await app.recovery(account).finish();
  const button = state === "signed out" ? copy.export : copy.exportOther;
  native.share.mockResolvedValueOnce(false);
  await (await publish(app)).press(button);
  expect(native.announced).not.toHaveBeenCalled();
  await (await publish(app)).press(button);
  const content = native.share.mock.calls[1]![0] as string;
  expect(content).toContain('"separateFile": null');
  expect(content).not.toContain("team-page");
  expect(native.announced.mock.calls).toEqual([[copy.exportIncomplete]]);
  const after = await publish(app);
  expect(after.texts).toContain(copy.exportIncomplete);
  // Each choice stays the person's own.
  expect(after.titles).toEqual(state === "signed out" ? [copy.export, copy.discard, copy.later] : [copy.keepLocked, copy.exportOther, copy.erase]);
  if (state !== "signed out") expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it.each(["export", "discard"] as const)("shows work as locked when it locked after the %s was offered", async (choice) => {
  const device = await ipad();
  const app = device.launch();
  // Nothing is locked yet: the edit in the team page is the only unsent work.
  await lockTeamEdit(app, account);
  const replica = await app.open(account);
  const holds = (sql: string) =>
    replica.write(function* (tx) {
      yield* tx.run({ table: "document_edit_holds" }, sql);
    });
  await app.client.signOut(account);
  expect(await app.recovery(account).finish()).toBe(false);
  await holds("DELETE FROM document_edit_holds");
  const key = accountKey(account);
  const { locked: _locked, ...unlocked } = JSON.parse(device.journals.get(key)!) as { locked?: true };
  device.journals.set(key, JSON.stringify({ ...unlocked, phase: choice === "discard" ? "confirm" : "choice" }));

  const before = await publish(app);
  expect(before.titles).toContain(copy[choice]);
  await holds("INSERT INTO document_edit_holds (page_id) VALUES ('team-page')");
  await before.press(copy[choice]);
  expect(native.share).not.toHaveBeenCalled();
  expect(await app.recovery(account).getIntent()).toMatchObject({ phase: "choice", locked: true });
  const after = await publish(app);
  expect(after.titles).toEqual([copy.keepLocked]);
  expect(after.texts).toContain(copy.nothingToExport);
  expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it.each(LOCALES)("names the scope and the permanence of the erase in %s", async (code) => {
  setLocaleResolver(() => code);
  const texts = recoveryMessages[code];
  expect(screen().titles).toEqual([texts.keepLocked, texts.exportOther, texts.erase]);
  await screen().press(texts.erase);
  expect(screen().titles).toEqual([texts.keepLocked, texts.eraseConfirm]);
  expect(screen().texts).toContain(texts.eraseWarning);
  for (const key of ["lockedTitle", "lockedBody", "exportOther", "keepLocked", "erase", "eraseTitle", "eraseWarning", "eraseConfirm"] as const) {
    expect(texts[key].trim()).not.toBe("");
    if (code !== "en") expect(texts[key]).not.toBe(copy[key]);
  }
});
