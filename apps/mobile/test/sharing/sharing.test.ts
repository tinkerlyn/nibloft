import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import type { RequestOptions } from "../../src/connection/client";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { tIn } from "../../src/reuse/i18n";
import { SharingCache } from "../../src/sharing/cache";
import { parseShareList, sharingClient, sharingClientForSession } from "../../src/sharing/client";
import {
  allowsChange,
  canReadShares,
  changeTarget,
  directShareForEmail,
  expectedDirectRole,
  guestRoleForMenu,
  needsShareConfirmation,
  pageShareDestination,
  sharingModel,
  supportsSharing,
  type ShareChange,
} from "../../src/sharing/model";
import { SharingFlight } from "../../src/sharing/flight";
import { createSharingOperation, sharingFailure, sharingOptions } from "../../src/sharing/operation";
import { pageActions } from "../../src/sidebar/model";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import { fixtureRoles, frame, groups, pageId, shareList, sidebar, watermark } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const owner = { role: "full", guest: false, online: true } as const;
const person: ShareChange = { kind: "person", id: "editor", role: "viewer" };
const invitation: ShareChange = { kind: "invite", email: "someone@example.test", role: "viewer" };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("sharing permissions", () => {
  it.each(fixtureRoles)("shows the expected grants and controls for $fixture online and offline", ({ role, guest }) => {
    const permission = { role, guest, online: true };
    const manage = role === "full";
    const online = sharingModel(shareList, groups, permission);
    expect(online.people.map(({ grant, editable }) => [grant.userId, editable])).toEqual([
      ["editor", manage],
      ["viewer", false],
      ["guest", manage],
    ]);
    expect(online.groups.map(({ grant, editable }) => [grant.groupId, editable])).toEqual(
      guest
        ? []
        : [
            ["study", manage],
            ["lab", false],
          ],
    );
    expect(online.pending.map(({ id }) => id)).toEqual(manage ? ["invitation"] : []);
    expect(online.invite).toBe(manage);
    expect(online.writable).toBe(manage);
    const offline = { ...permission, online: false };
    const cached = sharingModel(shareList, [], offline);
    expect(cached.people).toEqual(online.people);
    expect(cached.groups).toEqual(online.groups);
    expect(cached.pending).toEqual(online.pending);
    expect(cached.writable).toBe(false);
    expect(allowsChange(person, shareList, groups, offline)).toBe(false);
  });

  it("offers sharing for readable pages and reserves private sharing for an advertised capability", () => {
    const menu = {
      page: frame("viewer"),
      variant: "shared",
      editable: false,
      t: (key: Parameters<typeof tIn>[1]) => tIn("en", key),
      commands: false,
      creatable: [],
    } as const;
    expect(pageShareDestination("full", false, true)).toBe("private");
    expect(pageShareDestination("full", false, false)).toBe("link");
    expect(pageShareDestination("viewer", false, true)).toBe("link");
    expect(pageShareDestination("full", true, true)).toBe("link");
    expect(pageShareDestination(undefined, false, true)).toBeUndefined();
    expect(supportsSharing(undefined)).toBe(false);
    expect(supportsSharing({ sharing: { grants: false } })).toBe(false);
    expect(supportsSharing({ sharing: { grants: true } })).toBe(true);
    expect(canReadShares(undefined)).toBe(false);
    expect(pageActions(menu).some(({ id }) => id === "share")).toBe(true);
    expect(pageActions({ ...menu, page: { ...menu.page, role: undefined as never } }).some(({ id }) => id === "share")).toBe(false);
    expect(sharingModel(shareList, groups, { guest: false, online: true }).people).toEqual([]);
  });

  it("changes and removes direct grants, respects guest limits, and can add a direct grant for an inherited group", () => {
    expect(sharingModel(shareList, groups, owner).candidates.map(({ id }) => id)).toEqual(["lab", "research"]);
    expect(allowsChange(person, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "removePerson", id: "editor" }, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "removePerson", id: "viewer" }, shareList, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "person", id: "viewer", role: "full" }, shareList, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "person", id: "guest", role: "full" }, shareList, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "person", id: "guest", role: "viewer" }, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "group", id: "study", role: "viewer" }, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "group", id: "lab", role: "full" }, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "group", id: "absent", role: "full" }, shareList, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "removeGroup", id: "lab" }, shareList, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "removeGroup", id: "study" }, shareList, groups, owner)).toBe(true);
    expect(sharingModel(shareList, groups, { ...owner, guest: true }).writable).toBe(false);
  });

  it("handles pending invitations and instance guest settings", () => {
    expect(allowsChange(invitation, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ ...invitation, role: "full" } as never, shareList, groups, owner)).toBe(false);
    expect(guestRoleForMenu("full")).toBeUndefined();
    expect(guestRoleForMenu("editor")).toBe("editor");
    const mixedCase = { ...shareList, pendingGuests: [{ ...shareList.pendingGuests[0]!, email: "GUEST@Example.Test" }] };
    expect(changeTarget({ ...invitation, email: " guest@example.test " }, mixedCase)).toBe("invitation");
    expect(directShareForEmail(shareList, " AMARA@Example.Test ")?.userId).toBe("editor");
    expect(directShareForEmail(shareList, "sam@example.test")).toBeUndefined();
    expect(allowsChange(invitation, { ...shareList, guestsAllowed: false }, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "withdraw", id: "invitation" }, shareList, groups, owner)).toBe(true);
    expect(allowsChange({ kind: "withdraw", id: "invitation" }, { ...shareList, pendingGuests: [] }, groups, owner)).toBe(false);
    expect(allowsChange({ kind: "withdraw", id: "invitation" }, { ...shareList, guestsAllowed: false }, groups, owner)).toBe(true);
  });

  it("keeps the reply fields the account received and discards unknown data", () => {
    const raw = { ...shareList, pendingGuests: shareList.pendingGuests.map((guest) => ({ ...guest, token: "secret" })) };
    expect(parseShareList(raw)).toEqual(shareList);
    expect(() => parseShareList({ ...raw, shares: [{ ...raw.shares[0], role: "unknown" }] })).toThrow(ConnectionError);
    expect(() => parseShareList({ ...raw, pendingGuests: [{ ...raw.pendingGuests[0], expiresAt: "invalid" }] })).toThrow(ConnectionError);
  });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-sharing-"));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  cleanups.push(() => removeTestTempDir(root));
  const replica = await manager.open(testIdentity);
  cleanups.push(() => replica.close());
  const cache = new SharingCache(replica);
  const frames = [frame("full"), sidebar];
  await replaceCatalog(replica, "session", watermark(frames), frames, Date.now());
  const context = (await cache.context(pageId))!;
  const snapshot = { list: shareList, readAt: 123 };
  await cache.save(pageId, context, snapshot);
  return { manager, replica, cache, context, snapshot, frames };
}

describe("sharing replica", () => {
  it("survives a refresh of the same catalog and deletes on loss of page access", async () => {
    const { replica, cache, snapshot, frames, context } = await fixture();
    await replaceCatalog(replica, "session", watermark(frames, "1"), frames, Date.now());
    expect(await cache.read(pageId)).toEqual(snapshot);
    await replaceCatalog(replica, "session", watermark([sidebar], "2"), [sidebar], Date.now());
    expect(await cache.read(pageId)).toBeUndefined();
    expect(await replica.read("SELECT * FROM sharing_snapshots")).toEqual([]);
    const renamed = [{ ...frame("full"), title: "Regranted page" }, sidebar];
    await replaceCatalog(replica, "session", watermark(renamed, "3"), renamed, Date.now());
    expect(await cache.save(pageId, context, snapshot)).toBe(false);
    expect(await cache.read(pageId)).toBeUndefined();
  });

  it.each(["role", "generation", "session"] as const)("prunes the snapshot when the %s changes", async (change) => {
    const { replica, cache, snapshot, context } = await fixture();
    const frames = [frame(change === "role" ? "viewer" : "full"), sidebar];
    await replaceCatalog(
      replica,
      change === "session" ? "next" : "session",
      watermark(frames, "0", change === "generation" ? "b".repeat(32) : undefined),
      frames,
      Date.now(),
    );
    expect(await cache.read(pageId)).toBeUndefined();
    expect(await cache.save(pageId, context, snapshot)).toBe(false);
    expect(await replica.read("SELECT * FROM sharing_snapshots")).toEqual([]);
  });

  it("hides older lists and refuses new reads while a generation reset is pending", async () => {
    const { cache, replica, context, snapshot } = await fixture();
    await replica.write((tx) => markReset(tx, "generation_changed"));
    expect(await cache.read(pageId)).toBeUndefined();
    expect(await cache.save(pageId, context, snapshot)).toBe(false);
    const request = vi.fn();
    const operation = createSharingOperation(sharingClient(request), cache, pageId, false);
    await expect(operation.refresh()).rejects.toMatchObject({ details: { serverCode: "mobile_generation_changed" } });
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the previous account’s cache partitioned on account switch", async () => {
    const { manager, cache, snapshot, frames } = await fixture();
    const other = await manager.open({ ...testIdentity, accountId: "other-account" });
    cleanups.push(() => other.close());
    await replaceCatalog(other, "session", watermark(frames), frames, Date.now());
    const otherCache = new SharingCache(other);
    expect(await otherCache.read(pageId)).toBeUndefined();
    await otherCache.save(pageId, (await otherCache.context(pageId))!, { ...snapshot, readAt: 456 });
    expect(await cache.read(pageId)).toEqual(snapshot);
    expect(await otherCache.read(pageId)).toMatchObject({ readAt: 456 });
  });

  it("scrubs sharing in a retained replica while recovery waits for unsent work", async () => {
    const { manager, cache, replica } = await fixture();
    let intent: RecoveryIntent | null = { reason: "session_revoked", phase: "choice" };
    const recovery = new AccountRecovery(manager, testIdentity, {
      load: async () => intent,
      save: async (value) => {
        intent = value;
      },
      remove: async () => {
        intent = null;
      },
    });
    expect(await replica.read("SELECT * FROM sharing_snapshots")).toHaveLength(1);
    expect(await recovery.finish()).toBe(false);
    expect(intent).toMatchObject({ phase: "choice", scrubbed: true });
    expect(await replica.read("SELECT * FROM sharing_snapshots")).toEqual([]);
    expect(await cache.read(pageId)).toBeUndefined();
  });

  it("purges saved sharing when signing out", async () => {
    const { manager, cache, replica } = await fixture();
    let intent: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(manager, testIdentity, {
      load: async () => intent,
      save: async (value) => {
        intent = value;
      },
      remove: async () => {
        intent = null;
      },
    });
    await recovery.begin("sign_out", replica);
    expect(await cache.read(pageId)).toBeUndefined();
    expect(await recovery.finish()).toBe(true);
    const clean = await manager.open(testIdentity);
    cleanups.push(() => clean.close());
    expect(await clean.read("SELECT * FROM sharing_snapshots")).toEqual([]);
  });

  it("clears the old list if a live read is refused after access was revoked", async () => {
    const { cache, replica } = await fixture();
    const client = sharingClient(async () => {
      throw apiError(404, { error: "not_found" });
    });
    const operation = createSharingOperation(client, cache, pageId, false);
    await expect(operation.refresh()).rejects.toMatchObject({ details: { serverCode: "not_found" } });
    expect(await replica.read("SELECT * FROM sharing_snapshots")).toEqual([]);
  });
});

function mockResponse(data: unknown, writes = vi.fn(), reads = vi.fn()) {
  return sharingClient(async <T>(path: string, options?: RequestOptions) => {
    if (options?.method) {
      writes(path, options);
      return { status: 200, notModified: false, data: { ok: true } as T };
    }
    reads(path);
    return { status: 200, notModified: false, data: data as T };
  });
}

describe("sharing request and reply guards", () => {
  it.each([
    [404, "not_found", "mobileSharing.manageDenied", "read"],
    [404, "user_not_found", "error.userNotFound", "read"],
    [404, "group_not_found", "error.groupNotFound", "read"],
    [403, "guest_forbidden", "error.guestForbidden", "read"],
    [403, "guests_off", "error.guestsOff", "read"],
    [403, "mobile_route_not_allowed", "mobileSharing.unavailable", false],
    [400, "guest_role", "error.guestRole", "read"],
    [400, "invalid_input", "mobileSharing.refused", "read"],
    [400, "clock_skew", "mobileSharing.clockSkew", "read"],
    [409, "mobile_generation_changed", "mobileSharing.generationChanged", "sync"],
    [401, "session_revoked", "mobileSharing.sessionEnded", false],
    [429, "too_many_requests", "mobileSharing.rateLimited", "write"],
  ] as const)("maps %s %s to a specific message and retry", (status, error, message, retry) => {
    expect(sharingFailure(apiError(status, { error }), true)).toMatchObject({ message, retry });
  });

  it("hides stale generations and distinguishes losing read access from losing management", () => {
    expect(sharingFailure(apiError(409, { error: "mobile_generation_changed" }))).toMatchObject({ hide: true });
    expect(sharingFailure(apiError(404, { error: "not_found" }))).toMatchObject({ message: "mobileSharing.accessDenied", hide: true });
    expect(sharingFailure(apiError(404, { error: "not_found" }), true).hide).toBeUndefined();
  });

  it("keeps only a validated role from a typed 409 sharing conflict", () => {
    const body = { error: "sharing_role_conflict", message: "Role changed", currentRole: "viewer" };
    expect(apiError(409, body).details.currentSharingRole).toBe("viewer");
    expect(apiError(400, body).details.currentSharingRole).toBeUndefined();
    expect(apiError(409, { ...body, currentRole: "owner" }).details.currentSharingRole).toBeUndefined();
  });

  it("replays a malformed success reply only when the write has a receipt", () => {
    const error = new ConnectionError("malformed", { status: 200 });
    expect(sharingFailure(error, true, person, true)).toEqual({ message: "mobileSharing.writeUncertain", retry: "write" });
    expect(sharingFailure(error, true, person)).toEqual({ message: "mobileSharing.refused", retry: "read" });
  });

  it("rejects malformed or incomplete write, invitation, and group replies", async () => {
    const invalid = (data: unknown) => sharingClient(async <T>() => ({ status: 200, notModified: false, data: data as T }));
    const notModified = sharingClient(async () => ({ status: 304, notModified: true }));
    await expect(notModified.read(pageId)).rejects.toMatchObject({ code: "malformed" });
    await expect(invalid({}).change(pageId, person)).rejects.toMatchObject({ code: "malformed" });
    await expect(
      invalid({ shared: 0, invitation: shareList.pendingGuests[0], emailed: false, url: "https://example.test/guest" }).change(pageId, invitation),
    ).rejects.toMatchObject({ code: "malformed" });
    await expect(invalid({ groups: [{ id: "group", name: "Group", memberCount: -1 }] }).groups()).rejects.toMatchObject({ code: "malformed" });
  });

  it("checks the live target before any send, and uses the fresh list when the target changed", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const changed = { ...shareList, shares: shareList.shares.filter(({ userId }) => userId !== "editor") };
    const operation = createSharingOperation(mockResponse(changed, writes), cache, pageId, false);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, false, signal)).rejects.toMatchObject({ code: "cancelled" });
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({
      details: { serverCode: "shares_changed" },
      snapshot: { list: changed },
    });
    expect(writes).not.toHaveBeenCalled();
    expect((await cache.read(pageId))?.list).toEqual(changed);
  });

  it("normalizes the email and points the invite refusal at the existing person", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const operation = createSharingOperation(mockResponse(shareList, writes), cache, pageId, false);
    const attempt = await operation.prepare({ ...invitation, email: " Amara@Example.TEST " }, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({
      details: { serverCode: "already_shared" },
      person: { userId: "editor", email: "amara@example.test" },
    });
    expect(writes).not.toHaveBeenCalled();
  });

  it("allows a timed retry and an unsent retry, and blocks retrying any uncertain write", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new ConnectionError("timeout", { delivery: "unknown" });
      })
      .mockImplementationOnce(() => {
        throw new ConnectionError("offline", { delivery: "unsent" });
      })
      .mockImplementationOnce(() => {
        throw apiError(429, { error: "too_many_requests" }, 30_000);
      });
    const operation = createSharingOperation(mockResponse(shareList, writes), cache, pageId, false);
    const signal = new AbortController().signal;
    const uncertain = await operation.prepare(person, snapshot, groups, owner);
    await expect(operation.send(uncertain, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(uncertain.failure).toMatchObject({ message: "mobileSharing.writeUncertain", retry: "read" });
    await expect(operation.send(uncertain, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(operation.send(uncertain, groups, true, signal)).rejects.toMatchObject({ code: "forbidden" });
    const safe = await operation.prepare(person, snapshot, groups, owner);
    await expect(operation.send(safe, groups, true, signal)).rejects.toMatchObject({ code: "offline" });
    expect(safe.failure?.retry).toBe("write");
    await expect(operation.send(safe, groups, true, signal, true)).rejects.toMatchObject({ code: "throttled" });
    expect(safe.failure?.retryAfter).toBeGreaterThan(Date.now() + 29_000);
    await expect(operation.send(safe, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    vi.spyOn(Date, "now").mockReturnValue(safe.failure?.retryAfter ?? 0);
    try {
      await expect(operation.send(safe, groups, true, signal, true)).resolves.toEqual({ result: undefined });
    } finally {
      vi.restoreAllMocks();
    }
    expect(writes).toHaveBeenCalledTimes(4);
  });

  it("keeps one key, generation, target and body on an uncertain retry, then mints a fresh key for a new change", async () => {
    const { cache, snapshot, context } = await fixture();
    const writes = vi.fn().mockImplementationOnce(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    const client = mockResponse(shareList, writes);
    const entropy = vi.fn((length: number) => randomBytes(length));
    const options = sharingOptions({ writeReceipts: true, expectedRoles: true }, { randomBytes: entropy, pin: async () => client });
    const operation = createSharingOperation(client, cache, pageId, false, options);
    const signal = new AbortController().signal;
    const change = { kind: "person", id: "editor", role: "viewer" } as const;
    const input = { ...change } satisfies ShareChange;
    const before = Date.now();
    const attempt = await operation.prepare(input, snapshot, groups, owner);
    expect(attempt.receipt?.key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const timestamp = Number.parseInt(attempt.receipt!.key.slice(0, 13).replace("-", ""), 16);
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
    Object.assign(input, { id: "other", role: "full" });
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(await operation.pendingAttempt()).toBe(attempt);
    await expect(operation.prepare(change, snapshot, groups, owner)).rejects.toMatchObject({ code: "forbidden" });
    const otherPage = createSharingOperation(client, cache, "other-page", false, options);
    await expect(otherPage.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(operation.send(attempt, groups, true, signal, true)).resolves.toEqual({ result: undefined });
    expect(entropy).toHaveBeenCalledExactlyOnceWith(16);
    expect(writes.mock.calls[0]).toEqual(writes.mock.calls[1]);
    expect(writes).toHaveBeenLastCalledWith(
      `/api/pages/${pageId}/shares`,
      expect.objectContaining({
        body: { userId: change.id, role: change.role, expectedRole: "editor" },
        generation: context.generation,
        idempotencyKey: attempt.receipt?.key,
      }),
    );
    expect(await operation.pendingAttempt()).toBeUndefined();
    const next = await operation.prepare(change, snapshot, groups, owner);
    expect(next.receipt?.key).not.toBe(attempt.receipt?.key);
    expect(entropy).toHaveBeenCalledTimes(2);
  });

  it("recovers a dismissed write in the same live cache and reads the list after restarting", async () => {
    const { cache, replica, snapshot } = await fixture();
    const dismissal = new AbortController();
    const writes = vi.fn(() => {
      dismissal.abort();
      throw new ConnectionError("cancelled");
    });
    const client = mockResponse(shareList, writes);
    const options = sharingOptions({ writeReceipts: true }, { randomBytes, pin: async () => client });
    const operation = createSharingOperation(client, cache, pageId, false, options);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, dismissal.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(attempt.failure?.retry).toBe("write");
    const reopened = createSharingOperation(client, cache, pageId, false, options);
    expect(await reopened.pendingAttempt()).toBe(attempt);
    const restarted = createSharingOperation(client, new SharingCache(replica), pageId, false, options);
    expect(await restarted.pendingAttempt()).toBeUndefined();
    expect((await restarted.refresh()).list).toEqual(shareList);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("binds a receipt write to the live device session even if the cached catalog is unchanged", async () => {
    const { cache, snapshot, context } = await fixture();
    const writes = vi.fn();
    const client = mockResponse(shareList, writes);
    const request = async <T>(path: string) => {
      if (path !== "/api/mobile/v1/sessions/current") writes(path);
      return { status: 200, notModified: false as const, data: { session: { id: "replacement-session" } } as T };
    };
    const operation = createSharingOperation(client, cache, pageId, false, {
      receipts: { randomBytes, pin: (session, signal) => sharingClientForSession(request, session, signal) },
    });
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    expect(attempt.context.session).toBe(context.session);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "signed_out" });
    expect(writes).not.toHaveBeenCalled();
    expect(await operation.pendingAttempt()).toBeUndefined();
  });

  it("fences an overlapping receipt write and a receipt retry when discovery withdraws support", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    let reject!: (error: ConnectionError) => void;
    const client = sharingClient(async <T>(path: string, options?: RequestOptions) => {
      if (options?.method) {
        writes(path);
        if (writes.mock.calls.length > 1) throw new ConnectionError("server_error", { status: 500 });
        return new Promise<never>((_resolve, onReject) => {
          reject = onReject;
        });
      }
      return { status: 200, notModified: false, data: shareList as T };
    });
    const options = { receipts: { randomBytes, pin: async () => client } };
    const operation = createSharingOperation(client, cache, pageId, false, options);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    const competing = await operation.prepare(person, snapshot, groups, owner);
    const signal = new AbortController().signal;
    const send = operation.send(attempt, groups, true, signal);
    await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
    expect(await operation.pendingAttempt()).toMatchObject({ failure: { message: "mobileSharing.writeUncertain", retry: "write" } });
    expect(operation.discard(attempt)).toBe(false);
    await expect(operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(operation.send(competing, groups, true, signal)).rejects.toMatchObject({ code: "forbidden" });
    reject(new ConnectionError("timeout", { delivery: "unknown" }));
    await expect(send).rejects.toMatchObject({ code: "timeout" });
    const legacy = createSharingOperation(client, cache, pageId, false);
    await expect(legacy.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ details: { serverCode: "expired" } });
    expect(attempt.failure?.retry).toBe("read");
    expect(await legacy.pendingAttempt()).toBeUndefined();
    expect(writes).toHaveBeenCalledOnce();
  });

  it("sends a group DELETE expectation when only expected roles are advertised", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const client = mockResponse(shareList, writes);
    const entropy = vi.fn((length: number) => randomBytes(length));
    const operation = createSharingOperation(
      client,
      cache,
      pageId,
      false,
      sharingOptions({ expectedRoles: true }, { randomBytes: entropy, pin: async () => client }),
    );
    const attempt = await operation.prepare({ kind: "removeGroup", id: "study" }, snapshot, groups, owner);
    await operation.send(attempt, groups, true, new AbortController().signal);
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      `/api/pages/${pageId}/group-shares/study`,
      expect.objectContaining({
        method: "DELETE",
        body: { expectedRole: "editor" },
        idempotencyKey: undefined,
        generation: undefined,
      }),
    );
    expect(entropy).not.toHaveBeenCalled();
  });

  it("only treats the typed unknown-person response as permission to fall back to a guest invitation", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const client = sharingClient(async <T>(path: string, options?: RequestOptions) => {
      if (path.startsWith("/api/users/lookup")) throw apiError(404, { error: "not_found" });
      if (options?.method) writes(path);
      return { status: 200, notModified: false, data: shareList as T };
    });
    const operation = createSharingOperation(client, cache, pageId, false, { emailLookup: true });
    const attempt = await operation.prepare(invitation, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ details: { serverCode: "not_found" } });
    expect(attempt.failure).toEqual({ message: "mobileSharing.readFailed", retry: "read" });
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(["lookup", "session check"] as const)("reports a %s timeout before dispatch as a read failure", async (stage) => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const timeout = () => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    };
    const client = mockResponse(shareList, writes);
    const operation = createSharingOperation({ ...client, lookup: async () => timeout() }, cache, pageId, false, {
      emailLookup: true,
      receipts: { randomBytes, pin: async () => (stage === "session check" ? timeout() : client) },
    });
    const attempt = await operation.prepare(stage === "lookup" ? invitation : person, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "timeout" });
    expect(attempt.failure).toEqual({ message: "mobileSharing.readFailed", retry: "read" });
    expect(writes).not.toHaveBeenCalled();
  });

  it("keeps a lookup throttle as a timed retry without dispatching a write", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn();
    const lookup = vi.fn(async () => {
      throw apiError(429, { error: "too_many_requests" }, 60_000);
    });
    const client = { ...mockResponse(shareList, writes), lookup };
    const operation = createSharingOperation(client, cache, pageId, false, { emailLookup: true });
    const attempt = await operation.prepare(invitation, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "throttled" });
    expect(attempt.failure).toMatchObject({ message: "mobileSharing.rateLimited", retry: "write" });
    expect(attempt.failure?.retryAfter).toBeGreaterThan(Date.now());
    await expect(operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    expect(lookup).toHaveBeenCalledOnce();
    expect(writes).not.toHaveBeenCalled();
  });

  it("keeps the original receipt when only a retry's session check fails", async () => {
    const { cache, snapshot } = await fixture();
    const timeout = new ConnectionError("timeout", { delivery: "unknown" });
    const writes = vi.fn().mockImplementationOnce(() => {
      throw timeout;
    });
    const client = mockResponse(shareList, writes);
    const pin = vi.fn().mockResolvedValueOnce(client).mockRejectedValueOnce(timeout).mockResolvedValue(client);
    const operation = createSharingOperation(client, cache, pageId, false, { receipts: { randomBytes, pin } });
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    await expect(operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "timeout" });
    expect(attempt.failure).toEqual({ message: "mobileSharing.readFailed", retry: "write" });
    expect(await operation.pendingAttempt()).toBe(attempt);
    expect(writes).toHaveBeenCalledOnce();
    await operation.send(attempt, groups, true, signal, true);
    expect(writes.mock.calls[0]).toEqual(writes.mock.calls[1]);
  });

  it("replays a looked-up person grant without resolving the email again", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn().mockImplementationOnce(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    const lookup = vi.fn().mockResolvedValueOnce({ id: "first", name: "Alex" }).mockResolvedValue({ id: "second" });
    const client = { ...mockResponse(shareList, writes), lookup };
    const operation = createSharingOperation(client, cache, pageId, false, {
      emailLookup: true,
      expectedRoles: true,
      receipts: { randomBytes, pin: async () => client },
    });
    const attempt = await operation.prepare(invitation, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(attempt.recipientName).toBe("Alex");
    expect(await operation.send(attempt, groups, true, signal, true)).toEqual({ result: { shared: true } });
    expect(lookup).toHaveBeenCalledOnce();
    expect(writes.mock.calls[0]).toEqual(writes.mock.calls[1]);
    expect(writes.mock.calls[1]![1]).toMatchObject({ body: { userId: "first", role: "viewer", expectedRole: null } });
  });

  it.each(["session", "generation"] as const)("forgets a receipt after the catalog %s changes and blocks old replay", async (scope) => {
    const { cache, replica, snapshot, frames } = await fixture();
    const writes = vi.fn().mockImplementationOnce(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    const client = mockResponse(shareList, writes);
    const pin = vi.fn(async () => client);
    const operation = createSharingOperation(client, cache, pageId, false, { receipts: { randomBytes, pin } });
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "timeout" });
    expect(await operation.pendingAttempt()).toBe(attempt);
    await replaceCatalog(
      replica,
      scope === "session" ? "new-session" : "session",
      watermark(frames, "1", scope === "generation" ? "b".repeat(32) : undefined),
      frames,
      Date.now(),
    );
    expect(await operation.pendingAttempt()).toBeUndefined();
    expect(cache.pendingWrites.size).toBe(0);
    await expect(operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject(
      scope === "session" ? { code: "signed_out" } : { details: { serverCode: "mobile_generation_changed" } },
    );
    expect(pin).toHaveBeenCalledOnce();
    expect(writes).toHaveBeenCalledOnce();
  });

  it("only restores a pending receipt to a full non-guest manager with a current catalog", async () => {
    const { cache, snapshot, context } = await fixture();
    const writes = vi.fn().mockImplementationOnce(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    const client = mockResponse(shareList, writes);
    const options = { receipts: { randomBytes, pin: async () => client } };
    const operation = createSharingOperation(client, cache, pageId, false, options);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "timeout" });
    expect(await createSharingOperation(client, cache, pageId, true, options).pendingAttempt()).toBeUndefined();
    const read = vi.spyOn(cache, "context");
    try {
      read.mockResolvedValueOnce({ ...context, role: "editor" });
      expect(await operation.pendingAttempt()).toBeUndefined();
      read.mockResolvedValueOnce({ ...context, reset: "generation_changed" });
      expect(await operation.pendingAttempt()).toBeUndefined();
      expect(await operation.pendingAttempt()).toBe(attempt);
    } finally {
      read.mockRestore();
    }
  });

  it("rechecks the catalog scope after the live session check before dispatching", async () => {
    const { cache, replica, snapshot, frames } = await fixture();
    const writes = vi.fn();
    const client = mockResponse(shareList, writes);
    const operation = createSharingOperation(client, cache, pageId, false, {
      receipts: {
        randomBytes,
        pin: async () => {
          await replaceCatalog(replica, "new-session", watermark(frames, "1"), frames, Date.now());
          return client;
        },
      },
    });
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "signed_out" });
    expect(writes).not.toHaveBeenCalled();
  });

  it("discards a throttled receipt and requires a new key for the next change", async () => {
    const { cache, snapshot } = await fixture();
    const writes = vi.fn().mockImplementationOnce(() => {
      throw apiError(429, { error: "too_many_requests" }, 2_500_000_000);
    });
    const client = mockResponse(shareList, writes);
    const options = { receipts: { randomBytes, pin: async () => client } };
    const operation = createSharingOperation(client, cache, pageId, false, options);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    const signal = new AbortController().signal;
    await expect(operation.send(attempt, groups, true, signal)).rejects.toMatchObject({ code: "throttled" });
    await expect(operation.prepare(person, snapshot, groups, owner)).rejects.toMatchObject({ code: "forbidden" });
    expect(operation.discard(attempt)).toBe(true);
    expect(await operation.pendingAttempt()).toBeUndefined();
    await expect(operation.send(attempt, groups, true, signal, true)).rejects.toMatchObject({ code: "forbidden" });
    const next = await operation.prepare(person, snapshot, groups, owner);
    expect(next.receipt?.key).not.toBe(attempt.receipt?.key);
    await operation.send(next, groups, true, signal);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it("excludes an inherited person grant from the expected direct role", () => {
    expect(expectedDirectRole({ kind: "person", id: "viewer", role: "editor" }, shareList)).toBeNull();
  });

  it("refuses a generation reset during preparation and a generation change before dispatch", async () => {
    const { cache, replica, snapshot, frames } = await fixture();
    const writes = vi.fn();
    const operation = createSharingOperation(mockResponse(shareList, writes), cache, pageId, false);
    const attempt = await operation.prepare(person, snapshot, groups, owner);
    await replica.write((tx) => markReset(tx, "generation_changed"));
    await expect(operation.prepare(person, snapshot, groups, owner)).rejects.toMatchObject({ details: { serverCode: "mobile_generation_changed" } });
    await replaceCatalog(replica, "session", watermark(frames, "0", "b".repeat(32)), frames, Date.now());
    await expect(operation.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({
      details: { serverCode: "mobile_generation_changed" },
    });
    expect(writes).not.toHaveBeenCalled();
  });

  it("refuses an older frame or guests-disabled write after the preflight read", async () => {
    const { cache, context, snapshot } = await fixture();
    const writes = vi.fn();
    const disabled = createSharingOperation(mockResponse({ ...shareList, guestsAllowed: false }, writes), cache, pageId, false);
    const attempt = await disabled.prepare(invitation, snapshot, groups, owner);
    await expect(disabled.send(attempt, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "forbidden" });

    const operation = createSharingOperation(mockResponse(shareList, writes), cache, pageId, false);
    const next = await operation.prepare(person, snapshot, groups, owner);
    const contextSpy = vi
      .spyOn(cache, "context")
      .mockResolvedValueOnce(context)
      .mockResolvedValueOnce(context)
      .mockResolvedValueOnce({ ...context, frame: "changed-frame" });
    await expect(operation.send(next, groups, true, new AbortController().signal)).rejects.toMatchObject({ details: { serverCode: "catalog_changed" } });
    contextSpy.mockRestore();
    expect(writes).not.toHaveBeenCalled();
  });

  it("refuses to send after a session change or a lost management role, and drops a read that was dismissed", async () => {
    const { cache, context, snapshot } = await fixture();
    const writes = vi.fn();
    const operation = createSharingOperation(mockResponse(shareList, writes), cache, pageId, false);

    const other = await operation.prepare(person, snapshot, groups, owner);
    let spy = vi.spyOn(cache, "context").mockResolvedValueOnce({ ...context, session: "another-session" });
    await expect(operation.send(other, groups, true, new AbortController().signal)).rejects.toMatchObject({ code: "signed_out" });
    spy.mockRestore();

    const demoted = await operation.prepare(person, snapshot, groups, owner);
    spy = vi
      .spyOn(cache, "context")
      .mockResolvedValueOnce(context)
      .mockResolvedValueOnce(context)
      .mockResolvedValueOnce({ ...context, role: "editor" });
    await expect(operation.send(demoted, groups, true, new AbortController().signal)).rejects.toMatchObject({
      details: { serverCode: "manage_sharing_denied" },
    });
    spy.mockRestore();
    expect(writes).not.toHaveBeenCalled();

    const dismissal = new AbortController();
    const dismissed = createSharingOperation(
      mockResponse(
        shareList,
        writes,
        vi.fn(() => dismissal.abort()),
      ),
      cache,
      pageId,
      false,
    );
    const save = vi.spyOn(cache, "save");
    await expect(dismissed.refresh(dismissal.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
  });

  it("discards a late reply that could not be saved and stores only guest-visible fields", async () => {
    const { cache } = await fixture();
    const guest = createSharingOperation(mockResponse(shareList), cache, pageId, true);
    expect((await guest.refresh()).list).toMatchObject({ groupShares: [], pendingGuests: [] });
    expect((await cache.read(pageId))?.list).toMatchObject({ groupShares: [], pendingGuests: [] });
    const save = vi.spyOn(cache, "save").mockResolvedValueOnce(false);
    await expect(guest.refresh()).rejects.toMatchObject({ details: { serverCode: "catalog_changed" } });
    save.mockRestore();
  });
});

describe("sharing cache and UI boundaries", () => {
  it("allows unrelated catalog writes while rejecting a changed page frame", async () => {
    const { replica, context, cache, snapshot, frames } = await fixture();
    const unrelated = [...frames, { ...frame("viewer"), id: "other-page" }];
    await replaceCatalog(replica, "session", watermark(unrelated, "1"), unrelated, Date.now());
    expect(await cache.save(pageId, context, snapshot)).toBe(true);
    const renamed = [{ ...frame("full"), title: "New title" }, sidebar];
    await replaceCatalog(replica, "session", watermark(renamed, "2"), renamed, Date.now());
    expect(await cache.save(pageId, context, snapshot)).toBe(false);
  });

  it("bars corrupt roles, stale scope rows and reads whose identity is fenced in flight", async () => {
    const { replica, cache, frames } = await fixture();
    const availability = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await new SharingCache(replica, availability).context(pageId)).toBeUndefined();
    availability.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await new SharingCache(replica, availability).read(pageId)).toBeUndefined();
    await replica.write((tx) => tx.run({ table: "sharing_snapshots" }, "UPDATE sharing_snapshots SET session = 'older'"));
    expect(await cache.read(pageId)).toBeUndefined();
    const invalid = [{ ...frame("full"), role: "invalid" as never }, sidebar];
    await replaceCatalog(replica, "session", watermark(invalid, "1"), invalid, Date.now());
    expect(await cache.context(pageId)).toBeUndefined();
    const engine = SyncEngine.open(replica, {
      transport: {} as SyncTransport,
      digest: async () => new Uint8Array(32),
      randomBytes: (length) => new Uint8Array(length),
    });
    await replaceCatalog(replica, "session", watermark(frames, "2"), frames, Date.now());
    expect(await engine.sharing.context(pageId)).toBeDefined();
    const restored = vi.spyOn(replica, "restoredFromBackup", "get").mockReturnValue(true);
    expect(await engine.sharing.context(pageId)).toBeUndefined();
    restored.mockRestore();
    engine.freeze();
    expect(await engine.sharing.context(pageId)).toBeUndefined();
  });

  it("admits one connected write, cancels it on dismissal, and confirms destructive or self-downgrade actions", () => {
    const flight = new SharingFlight();
    expect(flight.start(false)).toBeUndefined();
    const first = flight.start(true)!;
    expect(flight.start(true)).toBeUndefined();
    flight.cancel();
    expect(first.signal.aborted).toBe(true);
    const next = flight.start(true)!;
    flight.finish(first);
    expect(flight.start(true)).toBeUndefined();
    flight.finish(next);
    expect(flight.start(true)).toBeDefined();
    const self = { ...shareList, shares: shareList.shares.map((grant) => (grant.userId === "editor" ? { ...grant, role: "full" as const } : grant)) };
    expect(needsShareConfirmation(person, "editor", self)).toBe(true);
    expect(needsShareConfirmation(person, "other", self)).toBe(false);
    expect(needsShareConfirmation({ kind: "removePerson", id: "editor" }, "editor", self)).toBe(true);
    expect(needsShareConfirmation({ kind: "removeGroup", id: "study" }, "editor", self)).toBe(true);
    const group = { kind: "group", id: "study", role: "viewer" } as const;
    const fullGroup = { ...self, groupShares: self.groupShares.map((grant) => (grant.groupId === group.id ? { ...grant, role: "full" as const } : grant)) };
    expect(needsShareConfirmation(group, "editor", fullGroup, [{ ...groups[0]!, mine: true }])).toBe(true);
    expect(needsShareConfirmation(group, "editor", fullGroup, [{ ...groups[0]!, mine: false }])).toBe(false);
  });
});
