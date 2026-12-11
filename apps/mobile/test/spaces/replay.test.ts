import { expect, it, vi } from "vitest";
import { assertSpaceWrite, spaceAdminClient, type SpaceAttempt, type SpaceChange } from "../../src/spaces/admin";
import { ConnectionError } from "../../src/connection/errors";
import { writeSpace } from "../../src/spaces/operation";
import type { SyncEngine } from "../../src/sync";
import type { SpaceCatalog } from "../../src/sync/types";

const operations = { spaceAdmin: { spaces: true, membership: true, writeReceipts: true, expectedRoles: true, memberLookup: true } };
const signal = new AbortController().signal;
const ID = "0190a000-0000-7000-8000-000000000001";

function fixture(respond: (path: string, options: unknown) => Promise<unknown>) {
  let pending: SpaceAttempt | undefined;
  const store = {
    sending: false,
    pending: async () => pending,
    attempts: async () => (pending ? [pending] : []),
    put: vi.fn(async (attempt: SpaceAttempt) => {
      pending = attempt;
    }),
    clear: vi.fn(async () => {
      pending = undefined;
    }),
    assertAvailable: () => {},
  };
  const catalog: SpaceCatalog = {
    generation: "generation",
    session: "session",
    reset: null,
    spaces: [{ type: "space", id: ID, kind: "shared", role: "owner", name: "Team", icon: null, order: 0 }],
  };
  const engine = {
    spaceAdmin: store as unknown as SyncEngine["spaceAdmin"],
    refreshSpaceCatalog: vi.fn(async () => catalog),
    newSpaceAdminKey: () => "receipt-" + Math.random(),
    removeConfirmedSpace: vi.fn(async () => {}),
  };
  const request = vi.fn(async (path: string, options: unknown) => ({ status: 200, notModified: false as const, data: await respond(path, options) }));
  const client = spaceAdminClient(request as never);
  const guard = (change: SpaceChange) => assertSpaceWrite(operations, change, true, false);
  return { services: { engine, client, accountId: "owner", guard }, store, engine, request };
}

it("settles a creation replay with lost access without sending the follow-up icon", async () => {
  let first = true;
  const f = fixture(async () => {
    if (first) {
      first = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return { workspace: { id: ID }, accessLost: true };
  });
  await expect(writeSpace(f.services, { kind: "create", name: "Lost", icon: "🌊" }, signal)).rejects.toMatchObject({ code: "timeout" });
  await expect(writeSpace(f.services, undefined, signal)).resolves.toMatchObject({ accessLost: true, created: undefined, refreshed: true });
  expect(f.request.mock.calls.map(([path]) => path)).toEqual(["/api/workspaces", "/api/workspaces"]);
  expect(f.engine.refreshSpaceCatalog).toHaveBeenCalledTimes(2);
  expect(await f.store.pending()).toBeUndefined();
});

it.each(["mobile_generation_changed", "expired", "idempotency_key_reused"])(
  "stops replay after a definitive %s refusal and refreshes without purging",
  async (code) => {
    let dispatches = 0;
    const f = fixture(async () => {
      if (++dispatches === 1) throw new ConnectionError("timeout", { delivery: "unknown" });
      if (dispatches === 2) throw new ConnectionError("api_error", { status: 409, serverCode: code });
      return { ok: true };
    });
    await expect(writeSpace(f.services, { kind: "delete", space: ID }, signal)).rejects.toMatchObject({ code: "timeout" });
    await expect(writeSpace(f.services, undefined, signal)).rejects.toMatchObject({ details: { serverCode: code }, outcomeUnknown: true });
    expect(await f.store.pending()).toBeUndefined();
    expect(f.engine.removeConfirmedSpace).not.toHaveBeenCalled();
    expect(f.engine.refreshSpaceCatalog).toHaveBeenCalledWith(true);
    await expect(writeSpace(f.services, undefined, signal)).resolves.toBeUndefined();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request.mock.calls[1]?.[1]).toMatchObject({
      idempotencyKey: (f.request.mock.calls[0]?.[1] as { idempotencyKey: string }).idempotencyKey,
    });
    await expect(writeSpace(f.services, { kind: "identity", space: ID, name: "New name" }, signal)).resolves.toMatchObject({ refreshed: true });
  },
);

it("rechecks live capabilities after saving a write and before replaying it", async () => {
  const f = fixture(async () => ({ ok: true }));
  const guard = vi.fn((change: SpaceChange) => {
    if (f.store.put.mock.calls.length > 0) throw new ConnectionError("offline");
    f.services.guard(change);
  });
  const services = { ...f.services, guard };
  await expect(writeSpace(services, { kind: "delete", space: ID }, signal)).rejects.toMatchObject({ code: "offline" });
  const pending = await f.store.pending();
  expect(pending).toBeDefined();
  expect(f.request).not.toHaveBeenCalled();
  await expect(writeSpace(services, undefined, signal, pending?.key)).rejects.toMatchObject({ code: "offline" });
  expect(f.request).not.toHaveBeenCalled();
  expect(await f.store.pending()).toEqual(pending);
});
