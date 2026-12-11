import { describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { createSpaceOrder, prepareSpaceMove, spaceOrderBlock, supportsSpaceList, type OrderContext } from "../../src/spaces/order";
import type { SpaceCatalog, SpaceFrame } from "../../src/sync/types";

const frame = (id: string, role: SpaceFrame["role"] = "owner"): SpaceFrame => ({
  type: "space",
  id,
  role,
  kind: id === "personal" ? "personal" : "shared",
  name: id,
  order: 0,
  icon: null,
});
const supported: OrderContext = {
  account: "account-a",
  guest: false,
  online: true,
  operations: { catalog: { snapshot: true }, commands: { sidebar: true } },
};
function fixture(role: SpaceFrame["role"] = "owner") {
  let context = { ...supported };
  const catalog: SpaceCatalog = { session: "session-a", generation: "generation-a", reset: null, spaces: [frame("personal"), frame("team", role)] };
  const moved = { ...catalog, spaces: [...catalog.spaces].reverse() };
  const signal = new AbortController().signal;
  const read = vi.fn(async () => catalog);
  const refresh = vi.fn(async () => catalog);
  const send = vi.fn<Parameters<typeof createSpaceOrder>[0]["send"]>(async (_ids, _scope, _signal, guard) => {
    await guard();
    refresh.mockResolvedValueOnce(moved);
    return { outcome: "applied" };
  });
  const operation = createSpaceOrder({ read, refresh, send, context: () => context });
  const run = () => operation.run(prepareSpaceMove(supported, catalog, "team", -1), signal);
  return { catalog, moved, signal, read, refresh, send, operation, run, set: (patch: Partial<OrderContext>) => (context = { ...context, ...patch }) };
}

describe("online space order", () => {
  it.each(["owner", "editor", "commenter", "viewer"] as const)("moves a %s’s shared space within their own sidebar", async (role) => {
    const f = fixture(role);
    expect(await f.run()).toEqual({ notice: "saved" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]?.[0]).toEqual(["team", "personal"]);
    expect(f.refresh).toHaveBeenCalledTimes(2);
  });

  it("uses explicit discovery and requires a complete catalog", () => {
    const { catalog } = fixture();
    expect(supportsSpaceList()).toBe(false);
    expect(spaceOrderBlock({ ...supported, operations: { commands: { sidebar: true } } }, catalog)).toBe("unavailable");
    expect(spaceOrderBlock({ ...supported, operations: { catalog: { snapshot: true }, commands: { pages: true } } }, catalog)).toBe("unavailable");
    expect(spaceOrderBlock(supported, { ...catalog, reset: "access_changed" })).toBe("changed");
    expect(spaceOrderBlock(supported)).toBe("changed");
    expect(spaceOrderBlock(supported, { ...catalog, spaces: Array.from({ length: 1001 }, (_, index) => frame(String(index))) })).toBe("limit");
    expect(() => prepareSpaceMove(supported, catalog, "missing", 1)).toThrow("boundary");
    expect(() => prepareSpaceMove(supported, catalog, "personal", -1)).toThrow("boundary");
    expect(() => prepareSpaceMove(supported, catalog, "team", 1)).toThrow("boundary");
  });

  it.each([
    [{ guest: true }, "guest"],
    [{ online: false }, "offline"],
    [{ operations: {} }, "unavailable"],
    [{ account: "account-b" }, "changed"],
  ] as const)("blocks %j after the row is tapped and before transport dispatch", async (change, notice) => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
      f.set(change);
      await guard();
      throw new Error("Would have written");
    });
    expect(await f.run()).toEqual({ notice });
    expect(f.refresh).toHaveBeenCalledOnce();
  });

  it("never creates a command when offline at submission", async () => {
    const f = fixture();
    f.set({ online: false });
    expect(await f.run()).toEqual({ notice: "offline" });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it.each(["session", "generation", "reset", "role", "membership", "order"] as const)("blocks a changed %s at the wire fence", async (change) => {
    const f = fixture();
    const changed = {
      session: { ...f.catalog, session: "session-b" },
      generation: { ...f.catalog, generation: "generation-b" },
      reset: { ...f.catalog, reset: "generation_changed" },
      role: { ...f.catalog, spaces: [frame("personal"), frame("team", "viewer")] },
      membership: { ...f.catalog, spaces: [frame("personal")] },
      order: f.moved,
    }[change];
    f.read.mockResolvedValueOnce(f.catalog).mockResolvedValueOnce(changed);
    expect(await f.run()).toEqual({ notice: "changed" });
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.refresh).toHaveBeenCalledOnce();
  });

  it("blocks an already-stale sheet before any wire dispatch", async () => {
    const f = fixture();
    f.refresh.mockResolvedValueOnce(f.moved);
    expect(await f.run()).toEqual({ notice: "changed" });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("refreshes after a known refusal", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
      await guard();
      throw new ConnectionError("forbidden", { status: 403 });
    });
    expect(await f.run()).toEqual({ notice: "refused" });
    expect(f.refresh).toHaveBeenCalledTimes(2);
  });

  it("only refreshes after a refused command receipt", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
      await guard();
      return { outcome: "refused" };
    });
    expect(await f.run()).toEqual({ notice: "refused" });
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each([true, false])("reads the order after a lost reply and reports a matching order only when observed (%s)", async (applied) => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
      await guard();
      if (applied) f.refresh.mockResolvedValueOnce(f.moved);
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    expect(await f.run()).toEqual({ notice: applied ? "saved" : "notObserved" });
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("retains the unresolved intent for read-only reconciliation after reconnecting", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
      await guard();
      f.refresh.mockRejectedValueOnce(new ConnectionError("offline"));
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    const result = await f.run();
    expect(result.notice).toBe("uncertain");
    expect(result.check).toBeDefined();
    f.refresh.mockResolvedValueOnce(f.moved);
    expect(await f.operation.reconcile(result.check!, f.signal)).toEqual({ notice: "saved" });
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("fences an aborted sheet before sending", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    expect(await f.operation.run(prepareSpaceMove(supported, f.catalog, "team", -1), controller.signal)).toEqual({ notice: "changed" });
    expect(f.send).not.toHaveBeenCalled();
  });
});

it("observes the requested order after a lost reply when the browser added another space", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    f.refresh.mockResolvedValueOnce({ ...f.moved, spaces: [frame("new"), ...f.moved.spaces] });
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  expect(await f.run()).toEqual({ notice: "saved" });
  expect(f.send).toHaveBeenCalledOnce();
});

it("requires every requested space to remain visible when reconciling a lost reply", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    f.refresh.mockResolvedValueOnce({ ...f.moved, spaces: f.moved.spaces.slice(0, -1) });
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  expect(await f.run()).toEqual({ notice: "notObserved" });
});

it("reports an accepted save and a pending check when the server list cannot be refreshed", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    f.refresh.mockRejectedValueOnce(new ConnectionError("offline"));
    return { outcome: "applied" };
  });
  const result = await f.run();
  expect(result).toMatchObject({ notice: "savedPendingRefresh", check: { applied: true } });
  f.refresh.mockResolvedValueOnce(f.moved);
  expect(await f.operation.reconcile(result.check!, f.signal)).toEqual({ notice: "saved" });
  expect(f.send).toHaveBeenCalledOnce();
});

it("shows a newer differing order even when the previous change was accepted", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    return { outcome: "applied" };
  });
  expect(await f.run()).toEqual({ notice: "changed" });
});

it.each(["mobile_generation_changed", "commands_reset"])("reconciles a %s response with real scope and never resends", async (serverCode) => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    f.refresh.mockResolvedValueOnce({ ...f.moved, generation: "generation-b" });
    throw new ConnectionError("api_error", { status: 409, serverCode });
  });
  expect(await f.run()).toEqual({ notice: "changed" });
  expect(f.refresh).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledOnce();
});

it("rejects a reset catalog even when its generation and order happen to match", async () => {
  const f = fixture();
  const check = { move: prepareSpaceMove(supported, f.catalog, "team", -1) };
  f.refresh.mockResolvedValueOnce({ ...f.moved, reset: "access_changed" });
  expect(await f.operation.reconcile(check, f.signal)).toEqual({ notice: "changed" });
});

it("reconciles a block at the second wire guard without dispatching a second command", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    f.read.mockResolvedValueOnce({ ...f.catalog, session: "changed" });
    f.refresh.mockResolvedValueOnce(f.moved);
    await guard();
    throw new Error("Would have resent");
  });
  expect(await f.run()).toEqual({ notice: "saved" });
  expect(f.refresh).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledOnce();
});

it("reports a read failure without reconciling when the wire guard never ran", async () => {
  const f = fixture();
  f.send.mockRejectedValueOnce(new ConnectionError("timeout"));
  expect(await f.run()).toEqual({ notice: "readFailed" });
  expect(f.refresh).toHaveBeenCalledOnce();
});

it("reports an unsent request without a follow-up read", async () => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    throw new ConnectionError("offline", { delivery: "unsent" });
  });
  expect(await f.run()).toEqual({ notice: "readFailed" });
  expect(f.refresh).toHaveBeenCalledOnce();
});

it.each(["account", "abort"] as const)("fences a changed %s before starting a reconciliation read", async (change) => {
  const f = fixture();
  const controller = new AbortController();
  const check = { move: prepareSpaceMove(supported, f.catalog, "team", -1) };
  if (change === "account") f.set({ account: "b" });
  else controller.abort();
  expect(await f.operation.reconcile(check, controller.signal)).toEqual({ notice: "changed" });
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each(["account", "abort"] as const)("fences a changed %s during a reconciliation read", async (change) => {
  const f = fixture();
  const controller = new AbortController();
  const check = { move: prepareSpaceMove(supported, f.catalog, "team", -1) };
  f.refresh.mockImplementationOnce(async () => {
    if (change === "account") f.set({ account: "b" });
    else controller.abort();
    return f.moved;
  });
  expect(await f.operation.reconcile(check, controller.signal)).toEqual({ notice: "changed" });
});

it("does not submit or reconcile against a cached read while the server is backing off", async () => {
  const f = fixture();
  f.refresh.mockResolvedValueOnce({ ...f.catalog, refreshDeferred: true });
  expect(await f.run()).toEqual({ notice: "readFailed" });
  expect(f.send).not.toHaveBeenCalled();
  const check = { move: prepareSpaceMove(supported, f.catalog, "team", -1) };
  f.refresh.mockResolvedValueOnce({ ...f.moved, refreshDeferred: true });
  expect(await f.operation.reconcile(check, f.signal)).toEqual({ notice: "uncertain", check });
});

it.each(["receipt", "response"])("reports clock skew specifically for a %s", async (source) => {
  const f = fixture();
  f.send.mockImplementationOnce(async (_ids, _scope, _signal, guard) => {
    await guard();
    if (source === "response") throw new ConnectionError("api_error", { status: 409, serverCode: "clock_skew" });
    return { outcome: "refused", reason: "clock_skew" };
  });
  expect(await f.run()).toEqual({ notice: "clockSkew" });
});
