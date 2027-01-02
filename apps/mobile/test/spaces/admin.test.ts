import { expect, it, vi } from "vitest";
import { assertSpaceWrite, isLastOwner, spaceAdminCapabilities, spaceAdminClient, type SpaceAttempt, type SpaceChange } from "../../src/spaces/admin";
import { ConnectionError } from "../../src/connection/errors";
import { writeSpace } from "../../src/spaces/operation";
import type { SyncEngine } from "../../src/sync";
import type { SpaceCatalog } from "../../src/sync/types";

const operations = { spaceAdmin: { spaces: true, membership: true, writeReceipts: true, expectedRoles: true, memberLookup: true } };
const create: SpaceChange = { kind: "create", name: "Team", icon: null };
const signal = new AbortController().signal;

function fixture(options: { online?: boolean; guest?: boolean; role?: "editor" | "owner" } = {}) {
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
    spaces: [{ type: "space", id: "team", kind: "shared", role: options.role ?? "owner", name: "Team", icon: null, order: 0 }],
  };
  const engine = {
    spaceAdmin: store as unknown as SyncEngine["spaceAdmin"],
    refreshSpaceCatalog: vi.fn(async () => catalog),
    newSpaceAdminKey: () => "receipt",
    removeConfirmedSpace: vi.fn(async () => {}),
  };
  const send = vi.fn(async (_attempt: SpaceAttempt, _signal: AbortSignal) => ({ id: "team", accessLost: false as const }));
  const client = { send, read: vi.fn(), lookup: vi.fn(), groups: vi.fn(), assertSession: vi.fn(), directory: vi.fn() };
  const guard = (change: SpaceChange) => assertSpaceWrite(operations, change, options.online ?? true, options.guest ?? false);
  return { engine, client, accountId: "owner", guard, store, send };
}

it("blocks offline changes before persistence or a server request", async () => {
  const local = fixture({ online: false });
  await expect(writeSpace(local, create, signal)).rejects.toMatchObject({ code: "offline" });
  expect(local.store.put).not.toHaveBeenCalled();
  expect(local.engine.refreshSpaceCatalog).not.toHaveBeenCalled();
  expect(local.send).not.toHaveBeenCalled();
});

it("enforces guest and non-owner restrictions before a write", async () => {
  const guest = fixture({ guest: true });
  await expect(writeSpace(guest, create, signal)).rejects.toMatchObject({ details: { serverCode: "guest_forbidden" } });
  expect(guest.send).not.toHaveBeenCalled();
  const editor = fixture({ role: "editor" });
  await expect(writeSpace(editor, { kind: "delete", space: "team" }, signal)).rejects.toMatchObject({ code: "forbidden" });
  expect(editor.store.put).not.toHaveBeenCalled();
  expect(editor.send).not.toHaveBeenCalled();
});

it("requires the server's discovery flags for native writes and expected roles", () => {
  expect(spaceAdminCapabilities(undefined)).toEqual({ spaces: false, readMembers: false, writeMembers: false, lookup: false, features: false });
  expect(spaceAdminCapabilities({ spaceAdmin: { ...operations.spaceAdmin, expectedRoles: false } })).toMatchObject({
    spaces: true,
    readMembers: true,
    writeMembers: false,
  });
  expect(() => assertSpaceWrite({}, create, true, false)).toThrow(ConnectionError);
  expect(spaceAdminCapabilities({ spaceAdmin: { ...operations.spaceAdmin, writeReceipts: false } })).toMatchObject({
    spaces: false,
    readMembers: true,
    writeMembers: false,
  });
});

it("protects the last direct owner and permits a change when two owners are visible", () => {
  const member = { userId: "owner", name: "Owner", email: "owner@example.test", role: "owner" as const };
  expect(isLastOwner({ members: [member], groups: [] }, "owner")).toBe(true);
  expect(isLastOwner({ members: [member, { ...member, userId: "second" }], groups: [] }, "owner")).toBe(false);
  expect(isLastOwner({ members: [member], groups: [] }, "viewer")).toBe(false);
});

it("sends renames and deletions of an owned space", async () => {
  const local = fixture();
  for (const change of [
    { kind: "identity", space: "team", name: "New name" },
    { kind: "identity", space: "team", icon: "🌊" },
    { kind: "delete", space: "team" },
  ] as const) {
    await expect(writeSpace(local, change, signal)).resolves.toBeDefined();
  }
  expect(local.send).toHaveBeenCalledTimes(3);
});

it("blocks a replacement key until the pending request receives a definitive answer", async () => {
  const local = fixture();
  local.send.mockRejectedValueOnce(new ConnectionError("timeout", { delivery: "unknown" }));
  await expect(writeSpace(local, create, signal)).rejects.toMatchObject({ code: "timeout" });
  expect(await local.store.pending()).toMatchObject({ change: create });
  await expect(writeSpace(local, create, signal)).rejects.toMatchObject({ code: "locked" });
  local.send.mockRejectedValueOnce(new ConnectionError("api_error", { status: 409, serverCode: "expired" }));
  await expect(writeSpace(local, undefined, signal)).rejects.toMatchObject({ details: { serverCode: "expired" }, outcomeUnknown: true });
  expect(await local.store.pending()).toBeUndefined();
  expect(local.send.mock.calls[0]?.[0]).toEqual(local.send.mock.calls[1]?.[0]);
});

it("does not rebase a draft onto a replaced session or generation", async () => {
  for (const scope of [
    { session: "new", generation: "generation" },
    { session: "session", generation: "new" },
  ]) {
    const local = fixture();
    await expect(writeSpace({ ...local, scope }, create, signal)).rejects.toMatchObject({ details: { serverCode: "mobile_generation_changed" } });
    expect(local.store.put).not.toHaveBeenCalled();
    expect(local.send).not.toHaveBeenCalled();
  }
});

it("exposes a committed creation even if the second icon receipt needs recovery", async () => {
  const local = fixture();
  const onCreated = vi.fn();
  local.send.mockResolvedValueOnce({ id: "team", accessLost: false }).mockRejectedValueOnce(new ConnectionError("timeout"));
  await expect(writeSpace({ ...local, onCreated }, { ...create, icon: "🌊" }, signal)).rejects.toMatchObject({ code: "timeout" });
  expect(onCreated).toHaveBeenCalledWith("team");
  expect(await local.store.pending()).toMatchObject({ change: { kind: "identity", space: "team", icon: "🌊" } });
});

it("rejects a lookup reply that does not match the entered email", async () => {
  const request = vi.fn().mockResolvedValue({ data: { user: { id: "p", name: "Person", email: "someone-else@example.com" } } });
  await expect(spaceAdminClient(request).lookup("team", "person@example.com", signal)).rejects.toMatchObject({ code: "malformed" });
});
