import { beforeEach, expect, it, vi } from "vitest";
import { presentRecoveredDeletion } from "../../src/account/deletion/native";
import { recoveryMessages } from "../../src/account/recovery/messages";
import { LOCALES, setLocaleResolver, t } from "../../src/reuse/i18n";
import { account, deletedWithLockedEdit, ipad, signIn } from "./deleted-account-fixture";

const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Alert: { alert }, AppState: {} }));
vi.mock("../../src/connection/runtime", () => ({ connection: { getSnapshot: () => ({ accounts: [] }) } }));
vi.mock("../../src/sync/native", () => ({}));
vi.mock("../../src/account/preferences/runtime", () => ({}));

beforeEach(() => alert.mockClear());

it.each(LOCALES)("claims the deletion on the server in %s only when it was confirmed", (code) => {
  setLocaleResolver(() => code);
  presentRecoveredDeletion("deleted");
  presentRecoveredDeletion("removed");
  const { removed, removing } = recoveryMessages[code];
  expect(alert.mock.calls).toEqual([[t("mobileDeletion.deleted")], [removed]]);
  expect(removed).not.toBe(t("mobileDeletion.deleted"));
  expect(removing).not.toBe(t("mobileDeletion.removing"));
  if (code !== "en") expect(removed).not.toBe(recoveryMessages.en.removed);
});

it("still reports a deletion that the server confirmed", async () => {
  const device = await ipad();
  const app = device.launch();
  await app.open(account);
  expect(await app.deleteAccount()).toBe("deleted");
});

it("reports no deletion when the cleanup ends after the account signed in again", async () => {
  const { device, app } = await deletedWithLockedEdit();
  const { promise, resolve } = Promise.withResolvers<void>();
  const flow = app.recovery(account);
  const finish = flow.finish.bind(flow);
  flow.finish = async () => {
    const result = await finish();
    await promise;
    return result;
  };
  const late = app.deletion.resume(account);
  await vi.waitFor(async () => expect(await flow.settledAtLockedChoice()).toBe(true));
  expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
  resolve();
  expect(await late).toBe("recovery");
  expect(device.entry(account)).toMatchObject({ status: "active" });
});
