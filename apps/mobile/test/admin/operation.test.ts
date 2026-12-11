import { expect, it, vi } from "vitest";
import { auditQuery, emptyFilters, validDates } from "../../src/admin/audit/api";
import { shareAuditFile } from "../../src/admin/audit/share";
import { writeAdmin } from "../../src/admin/operation";
import { membershipBlock, peopleApi, type OperatorUser } from "../../src/admin/people/api";
import { useAdminChange, type useAdminResource } from "../../src/admin/resource";
import { AdminMemory, AdminSession, mayOpenAdministration } from "../../src/admin/session";
import type { AdminSectionProps, AdminStepUp } from "../../src/admin/sections";
import { ConnectionError, apiError } from "../../src/connection/errors";
import type { AccountRequest } from "../../src/security/request";
import type { ServerProfile } from "../../src/connection/types";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [initial, vi.fn()],
  useSyncExternalStore: (_subscribe: unknown, load: () => unknown) => load(),
}));

const identity = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "me" };
const admin: OperatorUser = { id: "me", name: "Me", email: "me@example.test", role: "admin", disabled: false };
const other = { ...admin, id: "other", name: "Other" };
const unavailable = () => Promise.reject(new Error("Unexpected request"));
const request: AccountRequest = unavailable;
const direct: AdminStepUp = (_class, work, signal) => work(request, signal!);

function session(online = () => true) {
  return new AdminSession(identity, request, unavailable, online, vi.fn());
}

it("gates the entry by instance administrator role and matching server identity", () => {
  const profile = { issuer: identity.issuer, instanceId: identity.instanceId } as ServerProfile;
  expect(mayOpenAdministration("admin", identity, profile)).toBe(true);
  for (const role of ["member", "guest", undefined] as const) expect(mayOpenAdministration(role, identity, profile)).toBe(false);
  expect(mayOpenAdministration("admin", identity, { ...profile, instanceId: "b".repeat(32) })).toBe(false);
  expect(mayOpenAdministration("admin", identity, { ...profile, issuer: "https://other.example" })).toBe(false);
});

it("blocks disabling or demoting the last active administrator", () => {
  const users = [admin, { ...other, disabled: true }];
  expect(membershipBlock(users, admin, admin.id, { role: "member" })).toBe("error.lastAdmin");
  expect(membershipBlock(users, admin, admin.id, { disabled: true })).toBe("error.lastAdmin");
  expect(membershipBlock([admin, other], admin, admin.id, { role: "member" })).toBeUndefined();
});

it("blocks disabling the signed-in administrator even with another active administrator", () => {
  expect(membershipBlock([admin, other], admin, admin.id, { disabled: true })).toBe("error.selfDisable");
  expect(membershipBlock([admin, other], other, admin.id, { disabled: true })).toBeUndefined();
});

it("blocks a write offline before step-up and if the connection drops before dispatch", async () => {
  let online = false;
  const scope = session(() => online);
  const started = vi.fn();
  const sent = vi.fn();
  const stepUp: AdminStepUp = async (actionClass, action, signal) => {
    started(actionClass);
    online = false;
    return action(request, signal!);
  };
  const write = async (_request: AccountRequest, _signal: AbortSignal, beforeSend: () => void) => {
    beforeSend();
    sent();
  };
  expect(await writeAdmin(scope, stepUp, write)).toMatchObject({ kind: "failed", error: { code: "offline" } });
  expect(started).not.toHaveBeenCalled();
  online = true;
  expect(await writeAdmin(scope, stepUp, write)).toMatchObject({ kind: "failed", error: { code: "offline" } });
  expect(started).toHaveBeenCalledExactlyOnceWith("administration-users");
  expect(sent).not.toHaveBeenCalled();
});

it.each(["cancelled", "timeout"] as const)("leaves server state unchanged when step-up is %s", async (error) => {
  const send = vi.fn((_request, _signal, beforeSend) => {
    beforeSend();
    throw apiError(403, { error: "step_up_required", actionClass: "administration-users" });
  });
  const challenge: AdminStepUp = async (_class, write, signal) => {
    try {
      return await write(request, signal!);
    } catch (failure) {
      expect(failure).toMatchObject({ details: { actionClass: "administration-users" } });
      throw new ConnectionError(error);
    }
  };
  expect(await writeAdmin(session(), challenge, send)).toMatchObject({ kind: "failed", error: { code: error } });
  expect(send).toHaveBeenCalledOnce();
});

it("clears retained admin snapshots and invalidates their lifetime when access ends or the account changes", async () => {
  const from = session();
  const previous = from.resource<string[]>("accounts");
  previous.snapshot = { value: ["Old instance administrator"], at: 1 };
  previous.check = { observed: () => true };
  const otherAccount = session();
  expect(otherAccount.resource("accounts").snapshot).toBeUndefined();
  from.accessDenied();
  expect(from.signal.aborted).toBe(true);
  expect(previous).toEqual({ snapshot: undefined, check: undefined });
  expect(from.resource("accounts").snapshot).toBeUndefined();
  const send = vi.fn();
  await writeAdmin(from, direct, send);
  expect(send).not.toHaveBeenCalled();
});

it("retains the last read on sheet dismissal only for the current account settings", () => {
  const memory = new AdminMemory();
  const open = () => new AdminSession(identity, request, unavailable, () => false, vi.fn(), undefined, memory);
  const first = open();
  first.resource("accounts").snapshot = { value: [admin], at: 123 };
  first.stop();
  expect(first.signal.aborted).toBe(true);
  const reopenedOffline = open();
  expect(reopenedOffline.isOnline()).toBe(false);
  expect(reopenedOffline.resource("accounts").snapshot).toEqual({ value: [admin], at: 123 });
  expect(session().resource("accounts").snapshot).toBeUndefined();
  reopenedOffline.close();
  expect(open().resource("accounts").snapshot).toBeUndefined();
});

it("re-reads after a lost response and keeps writes blocked if that check cannot run", async () => {
  const scope = session();
  const list = {
    snapshot: { value: ["before"], at: 1 },
    resource: {},
    loading: false,
    error: undefined,
    notice: undefined,
    setNotice: vi.fn(),
    load: vi.fn().mockResolvedValue(undefined),
  } satisfies ReturnType<typeof useAdminResource<string[]>>;
  const options = { session: scope, stepUp: direct, online: true } satisfies AdminSectionProps;
  const state = list as ReturnType<typeof useAdminResource<string[]>>;
  const write = vi.fn((_request: AccountRequest, _signal: AbortSignal, beforeSend: () => void) => {
    beforeSend();
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  const check = { observed: (value: string[]) => value.includes("after") };
  useAdminChange(options, state).change(write, check);
  await vi.waitFor(() => expect(list.load).toHaveBeenCalledOnce());
  expect(list.setNotice).toHaveBeenCalledWith({ kind: "needsCheck" });
  expect(state.resource.check).toBe(check);
  const pending = useAdminChange(options, state);
  expect(pending.disabled).toBe(true);
  pending.change(write, check);
  expect(write).toHaveBeenCalledOnce();
});

it("preserves the server's refusal code and does not treat it as an unknown delivery", async () => {
  const error = apiError(409, { error: "last_admin" });
  const result = await writeAdmin(session(), direct, async (_request, _signal, beforeSend) => {
    beforeSend();
    throw error;
  });
  expect(result).toEqual({ kind: "failed", error });
});

it("only accepts invitation links for the issuing instance and strips links from cached summaries", async () => {
  const legitimate = identity.issuer + "/invite/example-token";
  const summary = { id: "key", email: null, role: "admin", page: null, usedAt: null, expiresAt: "", createdAt: "" };
  const signal = new AbortController().signal;
  const stub =
    (url: string): AccountRequest =>
    async <T>(_path: string, options?: { method?: string }) => ({
      data: (options?.method === "POST" ? { url, emailed: true } : { invitations: [{ ...summary, url }] }) as T,
      notModified: false,
      status: 200,
    });
  expect(await peopleApi(stub(legitimate)).invite({ role: "admin" }, identity.issuer, signal, () => {})).toEqual({ url: legitimate, emailed: true });
  for (const url of ["https://other.example/invite/example-token", identity.issuer + "/link/example-token", legitimate + "?extra=1"]) {
    await expect(peopleApi(stub(url)).invite({ role: "admin" }, identity.issuer, signal, () => {})).rejects.toMatchObject({ code: "malformed" });
  }
  expect(await peopleApi(stub(legitimate)).invitations(signal)).toEqual([summary]);
});

it("validates calendar dates and applies actor, action and date to the audit cursor query", () => {
  const filters = { actorId: "actor+1", action: "user.role_changed", from: "2024-02-29", to: "2024-03-01" } as const;
  expect(validDates(emptyFilters)).toBe(true);
  expect(validDates(filters)).toBe(true);
  expect(validDates({ ...filters, from: "2023-02-29" })).toBe(false);
  expect(validDates({ ...filters, to: "2024-02-28" })).toBe(false);
  expect(Object.fromEntries(new URLSearchParams(auditQuery(filters, "cursor+2")))).toEqual({
    ...filters,
    tz: String(new Date().getTimezoneOffset()),
    before: "cursor+2",
  });
});

it.each(["shared", "cancelled", "failed", "account switched"])("removes the backup-excluded audit file after it is %s", async (outcome) => {
  const signal = new AbortController();
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x41]);
  const files = {
    root: async () => "/Application Support/Replica-v1",
    randomId: () => "unique",
    mkdir: vi.fn(),
    create: vi.fn(),
    append: vi.fn(async () => {
      if (outcome === "account switched") signal.abort();
    }),
    remove: vi.fn(),
  };
  const share = vi.fn(async () => {
    if (outcome === "failed") throw new Error("Share failed");
    expect(files.remove).not.toHaveBeenCalled();
    return outcome;
  });
  const work = shareAuditFile(bytes, files, share, signal.signal, new Date("2024-01-02T00:00:00Z"));
  if (outcome === "failed" || outcome === "account switched") await expect(work).rejects.toThrow();
  else await work;
  expect(files.mkdir).toHaveBeenCalledWith("/Application Support/audit-export-unique", true);
  expect(files.create).toHaveBeenCalledWith("/Application Support/audit-export-unique/activity-log-2024-01-02.csv", true);
  expect(files.append).toHaveBeenCalledWith("/Application Support/audit-export-unique/activity-log-2024-01-02.csv", bytes);
  expect(files.remove).toHaveBeenCalledExactlyOnceWith("/Application Support/audit-export-unique");
  if (outcome === "account switched") expect(share).not.toHaveBeenCalled();
  else expect(share).toHaveBeenCalledExactlyOnceWith("file:///Application%20Support/audit-export-unique/activity-log-2024-01-02.csv");
});
