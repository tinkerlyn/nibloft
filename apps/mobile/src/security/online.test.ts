import { expect, it, vi } from "vitest";
import { ConnectionError } from "../connection/errors";
import { supportsSecurity } from "./api";
import { OnlineMutations, refreshAfterWrite, sectionState, securityConnection, securityNotice, sessionActionDisabled } from "./online";

it("requires an explicit security capability", () => {
  expect(supportsSecurity(undefined)).toBe(false);
  expect(supportsSecurity({ accountAdmin: {} })).toBe(false);
  expect(supportsSecurity({ accountAdmin: { security: false } })).toBe(false);
  expect(supportsSecurity({ accountAdmin: { security: true } })).toBe(true);
});

it.each(["sessions", "passkeys", "two-step status", "API tokens", "agent connections"])(
  "retains only the last successful %s view when offline, reloading or failed",
  (section) => {
    const loaded = sectionState({}, { data: [section] });
    const online = sectionState(loaded, "loading");
    expect(online).toEqual({ data: [section], loading: true, failed: false });
    expect(sectionState(online, "offline")).toEqual({ data: [section], loading: false, failed: false });
    expect(sectionState(online, "failed")).toEqual({ data: [section], loading: false, failed: true });
    expect(sectionState(online, { data: [] })).toEqual({ data: [] });
  },
);

it("does not send offline, closed or concurrent mutations and never queues a retry", async () => {
  let online = false;
  const scope = new OnlineMutations(() => online);
  const send = vi.fn(async () => "sent");
  await expect(scope.run(send)).rejects.toMatchObject({ code: "cancelled" });
  scope.activate();
  await expect(scope.run(send)).rejects.toMatchObject({ code: "offline" });
  expect(send).not.toHaveBeenCalled();
  online = true;
  const first = scope.run(send);
  await expect(scope.run(send)).rejects.toMatchObject({ code: "locked" });
  await expect(first).resolves.toBe("sent");
  expect(send).toHaveBeenCalledOnce();
});

it("cancels work on panel exit and ignores late responses; another instance keeps its own action", async () => {
  const a = new OnlineMutations(() => true);
  const b = new OnlineMutations(() => true);
  a.activate();
  b.activate();
  let deliver: (value: string) => void = () => {};
  let interrupted: AbortSignal | undefined;
  const waiting = a.run((signal) => {
    interrupted = signal;
    return new Promise((resolve) => {
      deliver = resolve;
    });
  });
  a.deactivate();
  expect(interrupted?.aborted).toBe(true);
  await expect(b.run(async () => "b")).resolves.toBe("b");
  deliver("late a");
  await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
});

it("cancels in-flight work when its sheet closes and skips a closed sheet's callbacks", async () => {
  const scope = new OnlineMutations(() => true);
  scope.activate();
  const owner = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const work = vi.fn(async (signal: AbortSignal) => {
    requestSignal = signal;
    owner.abort();
    return "late";
  });
  await expect(scope.run(work, owner.signal)).rejects.toMatchObject({ code: "cancelled" });
  expect(requestSignal?.aborted).toBe(true);
  await expect(scope.run(work, owner.signal)).rejects.toMatchObject({ code: "cancelled" });
  expect(work).toHaveBeenCalledOnce();
});

it("cancels the pending operation when the account or its capability becomes unavailable", async () => {
  let available = true;
  const scope = new OnlineMutations(() => available);
  scope.activate();
  const outcome = scope.run(async (signal) => {
    available = false;
    scope.cancelIfUnavailable();
    expect(signal.aborted).toBe(true);
    return "lost";
  });
  await expect(outcome).rejects.toMatchObject({ code: "cancelled" });
});

it("refuses security writes if the current discovery flag disappears", async () => {
  let advertised = true;
  const scope = new OnlineMutations(() => securityConnection(true, true, { accountAdmin: { security: advertised } }, false));
  const send = vi.fn(async () => {});
  scope.activate();
  await scope.run(send);
  advertised = false;
  await expect(scope.run(send)).rejects.toMatchObject({ code: "offline" });
  expect(send).toHaveBeenCalledOnce();
  const operations = { accountAdmin: { security: true } };
  expect(securityConnection(false, true, operations, false)).toBe(false);
  expect(securityConnection(true, false, operations, false)).toBe(false);
  expect(securityConnection(true, true, operations, true)).toBe(false);
});

it("only allows offline sign-out on the current iPad", () => {
  expect(sessionActionDisabled(true, false, false, false)).toBe(false);
  expect(sessionActionDisabled(false, false, false, false)).toBe(true);
  expect(sessionActionDisabled(true, true, true, false)).toBe(true);
  expect(sessionActionDisabled(false, true, false, true)).toBe(true);
  expect(sessionActionDisabled(false, true, false, false)).toBe(false);
});

it.each(["timeout", "offline", "server_error"] as const)("refreshes after a %s write failure", async (code) => {
  const refresh = vi.fn();
  const error = new ConnectionError(code, { delivery: "unknown" });
  await expect(
    refreshAfterWrite(async () => {
      throw error;
    }, refresh),
  ).rejects.toBe(error);
  expect(refresh).toHaveBeenCalledOnce();
});

it("does not refresh or retry a cancelled write", async () => {
  const refresh = vi.fn();
  const work = vi.fn(async () => {
    throw new ConnectionError("cancelled");
  });
  await expect(refreshAfterWrite(work, refresh)).rejects.toMatchObject({ code: "cancelled" });
  expect(refresh).not.toHaveBeenCalled();
  expect(work).toHaveBeenCalledOnce();
});

it("shows an app-update notice without an offline retry after a contract upgrade", () => {
  expect(securityNotice(false, true)).toEqual({ message: "mobileAuth.appUpdate", retry: false });
  expect(securityNotice(false, false)).toEqual({ message: "mobileSecurity.offline", retry: true });
  expect(securityNotice(true, false)).toBeUndefined();
});

it("lets local sign-out finish despite a network loss but rejects a stale panel", async () => {
  const scope = new OnlineMutations(() => false);
  scope.activate();
  const end = vi.fn(async (signal: AbortSignal) => {
    scope.cancelIfUnavailable();
    expect(signal.aborted).toBe(false);
  });
  await scope.run(end, undefined, false);
  scope.deactivate();
  await expect(scope.run(end, undefined, false)).rejects.toMatchObject({ code: "cancelled" });
  expect(end).toHaveBeenCalledOnce();
});
