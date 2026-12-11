import { expect, it, vi } from "vitest";
import { auditQuery, emptyFilters, validDates } from "../../src/admin/audit/api";
import { removeAbandonedAuditExports, shareAuditFile } from "../../src/admin/audit/share";
import { writeAdmin } from "../../src/admin/operation";
import { membershipBlock, peopleApi, type OperatorUser } from "../../src/admin/people/api";
import { useAdminChange, type useAdminResource } from "../../src/admin/resource";
import { adminReadLifetimeMs, AdminMemory, AdminSession, mayOpenAdministration } from "../../src/admin/session";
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
    list: async () => [],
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
  const work = shareAuditFile(async () => bytes, files, share, signal.signal, new Date("2024-01-02T00:00:00Z"));
  if (outcome === "failed" || outcome === "account switched") await expect(work).rejects.toThrow();
  else await work;
  expect(files.mkdir).toHaveBeenCalledWith("/Application Support/audit-export-unique", true);
  expect(files.create).toHaveBeenCalledWith("/Application Support/audit-export-unique/activity-log-2024-01-02.csv", true);
  expect(files.append).toHaveBeenCalledWith("/Application Support/audit-export-unique/activity-log-2024-01-02.csv", bytes);
  expect(files.remove).toHaveBeenCalledExactlyOnceWith("/Application Support/audit-export-unique");
  if (outcome === "account switched") expect(share).not.toHaveBeenCalled();
  else expect(share).toHaveBeenCalledExactlyOnceWith("file:///Application%20Support/audit-export-unique/activity-log-2024-01-02.csv");
});

it("ends the administration session on a server refusal to write", async () => {
  const revoke = vi.fn();
  const scope = new AdminSession(identity, request, unavailable, () => true, revoke);
  const snapshot = scope.resource("accounts");
  snapshot.snapshot = { value: [admin], at: 1 };
  const error = apiError(403, { error: "forbidden" });
  await expect(
    writeAdmin(scope, direct, async (_request, _signal, beforeSend) => {
      beforeSend();
      throw error;
    }),
  ).resolves.toEqual({ kind: "failed", error });
  expect(revoke).toHaveBeenCalledExactlyOnceWith(true);
  expect(scope.signal.aborted).toBe(true);
  expect(snapshot.snapshot).toBeUndefined();
});

it("expires cached reads after five minutes and retains reconciliation metadata", () => {
  vi.useFakeTimers();
  try {
    const memory = new AdminMemory();
    const scope = new AdminSession(identity, request, unavailable, () => true, vi.fn(), undefined, memory);
    memory.onClear(scope.stop);
    memory.retainReads();
    const resource = scope.resource("accounts");
    resource.snapshot = { value: [admin], at: Date.now() };
    resource.check = { observed: () => true };
    vi.advanceTimersByTime(adminReadLifetimeMs - 1);
    expect(resource.snapshot?.value).toEqual([admin]);
    vi.advanceTimersByTime(1);
    expect(scope.signal.aborted).toBe(true);
    expect(resource.snapshot).toBeUndefined();
    expect(resource.check).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

function listState(scope: AdminSession) {
  return {
    snapshot: { value: ["before"], at: 1 },
    resource: scope.resource<string[]>("accounts"),
    loading: false,
    error: undefined,
    notice: undefined,
    setNotice: vi.fn(),
    load: vi.fn().mockResolvedValue(undefined),
  } satisfies ReturnType<typeof useAdminResource<string[]>>;
}

it.each(["dismiss", "background"] as const)("keeps a sent write check after %s", async (exit) => {
  const memory = new AdminMemory();
  const scope = new AdminSession(identity, request, unavailable, () => true, vi.fn(), undefined, memory);
  memory.onClear(scope.stop);
  const list = listState(scope);
  list.resource.snapshot = list.snapshot;
  const check = { observed: () => true, invitation: true as const };
  let reject!: (error: unknown) => void;
  const pending = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  const onSaved = vi.fn();
  useAdminChange({ session: scope, stepUp: direct, online: true }, list).change(
    async (_request, _signal, beforeSend) => {
      beforeSend();
      return pending;
    },
    check,
    onSaved,
  );
  if (exit === "background") memory.clearReads();
  else scope.stop();
  expect(memory.resource("accounts").check).toBe(check);
  if (exit === "background") expect(list.resource.snapshot).toBeUndefined();
  reject(new ConnectionError("cancelled"));
  await vi.waitFor(() => expect(scope.isBusy()).toBe(false));
  expect(onSaved).not.toHaveBeenCalled();
  expect(list.load).not.toHaveBeenCalled();
});

it("session.exclusive rejects a second operation before the first settles", async () => {
  const scope = session();
  let resolve!: () => void;
  const first = new Promise<void>((done) => {
    resolve = done;
  });
  const work = scope.exclusive(() => first);
  const second = vi.fn();
  await expect(scope.exclusive(async () => second())).rejects.toMatchObject({ code: "locked" });
  expect(second).not.toHaveBeenCalled();
  resolve();
  await work;
  expect(scope.isBusy()).toBe(false);
});

it("a second press of a stale enabled control is ignored before request dispatch", async () => {
  const scope = session();
  const list = listState(scope);
  let resolve!: () => void;
  const pinned = new Promise<void>((done) => {
    resolve = done;
  });
  const stepUp: AdminStepUp = async (_class, action, signal) => {
    await pinned;
    return action(request, signal!);
  };
  const exclusive = vi.spyOn(scope, "exclusive");
  const work = vi.fn();
  const { change } = useAdminChange({ session: scope, stepUp, online: true }, list);
  change(async () => work(), { observed: () => false });
  change(async () => work(), { observed: () => false });
  expect(exclusive).toHaveBeenCalledOnce();
  resolve();
  await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
});

it("sweeps only abandoned audit directories and tries each one after a removal failure", async () => {
  const root = async () => "/Application Support/Replica-v1";
  const list = vi.fn().mockResolvedValue(["audit-export-old", "Replica-v1", "audit-export-older"]);
  const remove = vi.fn().mockRejectedValueOnce(new Error("locked"));
  await expect(removeAbandonedAuditExports({ root, list, remove })).rejects.toThrow("locked");
  expect(remove.mock.calls).toEqual([["/Application Support/audit-export-old"], ["/Application Support/audit-export-older"]]);
});

it("sweeps abandoned CSVs before fetching and preserves the original share failure", async () => {
  const order: string[] = [];
  const original = new Error("Share failed");
  const files = {
    root: async () => "/Application Support/Replica-v1",
    list: async () => ["audit-export-abandoned"],
    remove: async (path: string) => {
      order.push(path);
      if (path.endsWith("audit-export-active")) throw new Error("Cleanup failed");
    },
    randomId: () => "active",
    mkdir: vi.fn(),
    create: vi.fn(),
    append: vi.fn(),
  };
  const exportCsv = () =>
    shareAuditFile(
      async () => {
        order.push("fetch");
        return new Uint8Array();
      },
      files,
      async () => {
        throw original;
      },
      new AbortController().signal,
    );
  await expect(exportCsv()).rejects.toBe(original);
  expect(order).toEqual(["/Application Support/audit-export-abandoned", "fetch", "/Application Support/audit-export-active"]);
});

it("does not start a write if its preflight rejects the reviewed row", async () => {
  const scope = session();
  const write = vi.fn();
  useAdminChange({ session: scope, stepUp: direct, online: true }, listState(scope)).change(write, { observed: () => false }, undefined, () => false);
  await vi.waitFor(() => expect(scope.isBusy()).toBe(false));
  expect(write).not.toHaveBeenCalled();
});

it("keeps the sheet and its section in place while an operation is busy", async () => {
  const scope = session();
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  const held = scope.exclusive(() => waiting);
  const leave = vi.fn();
  scope.leave(leave);
  expect(leave).not.toHaveBeenCalled();
  resolve();
  await held;
  scope.leave(leave);
  expect(leave).toHaveBeenCalledOnce();
});
