import { beforeEach, expect, it, vi } from "vitest";
import { useAdminSection } from "../../../src/admin/instance/controls";
import { AdminMemory, AdminSession } from "../../../src/admin/session";
import type { AdminSectionProps } from "../../../src/admin/sections";
import { UncertainWrite, type Send } from "../../../src/admin/instance/writes";
import { ConnectionError } from "../../../src/connection/errors";

const hooks = vi.hoisted(() => {
  const values: { value?: unknown; deps?: unknown[]; dispose?: () => void }[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  const slot = () => (values[cursor++] ??= {});
  const changed = (a: unknown[] | undefined, b: unknown[]) => !a || a.length !== b.length || a.some((value, i) => value !== b[i]);
  return {
    useState(initial?: unknown) {
      const current = slot();
      if (!Object.hasOwn(current, "value")) current.value = typeof initial === "function" ? initial() : initial;
      return [
        current.value,
        (value: unknown) => {
          current.value = typeof value === "function" ? value(current.value) : value;
        },
      ];
    },
    useSyncExternalStore(_subscribe: unknown, getSnapshot: () => unknown) {
      return getSnapshot();
    },
    useRef(initial: unknown) {
      const current = slot();
      return (current.value ??= { current: initial });
    },
    useCallback(value: unknown, deps: unknown[]) {
      const current = slot();
      if (changed(current.deps, deps)) Object.assign(current, { value, deps });
      return current.value;
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const current = slot();
      if (!changed(current.deps, deps)) return;
      current.deps = deps;
      effects.push(() => {
        current.dispose?.();
        current.dispose = effect() ?? undefined;
      });
    },
    render<T>(work: () => T) {
      cursor = 0;
      const result = work();
      const scheduled = effects;
      effects = [];
      scheduled.forEach((effect) => effect());
      return result;
    },
    reset() {
      values.forEach((current) => current.dispose?.());
      values.length = 0;
      effects = [];
    },
  };
});
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...hooks, useLayoutEffect: hooks.useEffect }));

beforeEach(hooks.reset);

const identity = { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "admin" };

function setup(stepUpOverride?: AdminSectionProps["stepUp"]) {
  let online = true;
  let network = true;
  const memory = new AdminMemory();
  const revoke = vi.fn();
  const session = new AdminSession(identity, vi.fn(), vi.fn(), () => network, revoke, undefined, memory);
  const stepUp: AdminSectionProps["stepUp"] = stepUpOverride ?? ((_class, action, signal) => action(session.request, signal ?? session.signal));
  const read = vi.fn(async (_signal: AbortSignal) => "old");
  const render = () => hooks.render(() => useAdminSection({ session, stepUp, online }, "settings", read));
  return {
    render,
    read,
    session,
    memory,
    revoke,
    setNetwork: (value: boolean) => {
      network = value;
    },
    setOnline: (value: boolean) => {
      online = network = value;
    },
  };
}

it("reads after a lost reply and reports the observed state after reconnecting without resending", async () => {
  const fixture = setup();
  fixture.render();
  await vi.waitFor(() => expect(fixture.render().snapshot?.value).toBe("old"));
  const write = vi.fn(async () => {
    fixture.setOnline(false);
    throw new ConnectionError("offline", { delivery: "unknown" });
  });
  const action = { run: (_request: unknown, _signal: unknown, send: Send) => send(write), observe: (latest: string) => latest === "new" };
  fixture.render().write(action);
  await vi.waitFor(() => expect(fixture.render().pending).toBe(true));
  expect(fixture.read).toHaveBeenCalledOnce();
  expect(fixture.render().notice?.key).toBe("mobileInstance.checkNeeded");
  fixture.render().write(action);

  fixture.read.mockResolvedValueOnce("new");
  fixture.setOnline(true);
  fixture.render();
  await vi.waitFor(() => expect(fixture.render().notice?.key).toBe("mobileInstance.observed"));
  expect(fixture.render().snapshot?.value).toBe("new");
  expect(write).toHaveBeenCalledOnce();
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

it("clears previous data when a fresh read finds the account has lost administrator access", async () => {
  const { read, render } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  read.mockRejectedValueOnce(new ConnectionError("forbidden", { status: 403 }));
  render().refresh();
  await vi.waitFor(() => expect(render().notice?.key).toBe("mobileAdmin.accessEnded"));
  expect(render().snapshot).toBeUndefined();
  expect(render().disabled).toBe(true);
});

it("a 403 in an instance section ends shell admin access and clears AdminMemory", async () => {
  // Review probe from the original seam check.
  const { memory, read, render, revoke, session } = setup();
  const otherSection = memory.resource<string[]>("accounts");
  otherSection.snapshot = { value: ["alice@example.com"], at: 1 };
  read.mockRejectedValueOnce(new ConnectionError("forbidden", { status: 403, serverCode: "forbidden" }));
  render();
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(true));
  expect(session.signal.aborted).toBe(true);
  expect(otherSection.snapshot).toBeUndefined();
  expect(memory.resource("accounts").snapshot).toBeUndefined();
});

it("ends the whole sheet when an instance write is forbidden", async () => {
  const { memory, render, revoke } = setup();
  memory.resource("audit").snapshot = { value: ["private audit"], at: 1 };
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  render().write({
    run: async (_request, _signal, send) =>
      send(async () => {
        throw new ConnectionError("forbidden", { status: 403, serverCode: "forbidden" });
      }),
    observe: () => false,
  });
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(true));
  expect(memory.resource("audit").snapshot).toBeUndefined();
});

it("uses the sheet lock for the browser ceremony and the write", async () => {
  const ceremony = Promise.withResolvers<void>();
  const response = Promise.withResolvers<string>();
  const authorize: AdminSectionProps["stepUp"] = async (_class, action, signal) => {
    await ceremony.promise;
    return action(vi.fn(), signal!);
  };
  const { render, session } = setup(authorize);
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const dispatch = vi.fn(() => response.promise);
  render().write({
    run: (_request, _signal, send) => send(dispatch),
    observe: () => false,
    accept: (result) => result,
  });
  expect(session.isBusy()).toBe(true);
  expect(render().disabled).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  await expect(session.exclusive(async () => {})).rejects.toMatchObject({ code: "locked" });
  ceremony.resolve();
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(session.isBusy()).toBe(true);
  response.resolve("new");
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("new"));
  expect(session.isBusy()).toBe(false);
});

it("guards the write callback while a lost reply still needs a check, even when dispatch is online again", async () => {
  const { render, setNetwork, session } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const dispatch = vi.fn(async () => {
    setNetwork(false);
    throw new ConnectionError("offline", { delivery: "unknown" });
  });
  const action = { run: (_request: unknown, _signal: unknown, send: Send) => send(dispatch), observe: () => false };
  render().write(action);
  await vi.waitFor(() => expect(render().pending && !session.isBusy()).toBe(true));
  setNetwork(true);
  expect(render().disabled).toBe(true);
  render().write(action);
  await Promise.resolve();
  expect(session.isBusy()).toBe(false);
  expect(dispatch).toHaveBeenCalledOnce();
});

it("shows the cached time and data after leaving and reopening a section offline", async () => {
  const { render, read, setOnline } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const lastLoaded = render().snapshot;
  hooks.reset();
  setOnline(false);
  expect(render().snapshot).toEqual(lastLoaded);
  expect(render().disabled).toBe(true);
  expect(read).toHaveBeenCalledOnce();
});

it("keeps admin access when the server requests a different step-up class", async () => {
  const { render, revoke, session } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const challenge = new ConnectionError("forbidden", { status: 403, serverCode: "step_up_required", actionClass: "administration-users" });
  render().write({
    run: (_request, _signal, send) =>
      send(async () => {
        throw challenge;
      }),
    observe: () => false,
  });
  await vi.waitFor(() => expect(render().notice).toEqual({ error: challenge }));
  expect(revoke).not.toHaveBeenCalled();
  expect(session.signal.aborted).toBe(false);
});

it("holds the sheet lock throughout operator review and reloads a refused approval", async () => {
  const { read, render, session } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const approval = Promise.withResolvers<string>();
  const operate = vi.fn(() => approval.promise);
  const outdated = new ConnectionError("approval_invalid");
  render().write({ operate, observe: () => undefined });
  expect(session.isBusy()).toBe(true);
  expect(render().disabled).toBe(true);
  await expect(session.exclusive(async () => {})).rejects.toMatchObject({ code: "locked" });
  read.mockResolvedValueOnce("fresh");
  approval.reject(outdated);
  await vi.waitFor(() => expect(render().notice).toEqual({ error: outdated }));
  expect(operate).toHaveBeenCalledOnce();
  expect(render().snapshot?.value).toBe("fresh");
  expect(session.isBusy()).toBe(false);
});

it("ends administrator access when a closed browser flow is followed by a demotion refusal", async () => {
  const { read, render, revoke, session } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  read.mockRejectedValueOnce(new ConnectionError("forbidden", { status: 403, serverCode: "forbidden" }));
  render().write({
    operate: async () => {
      throw new ConnectionError("cancelled");
    },
    observe: () => undefined,
  });
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(true));
  expect(session.signal.aborted).toBe(true);
});

it.each([
  [true, "mobileInstance.observed"],
  [false, "mobileInstance.notObserved"],
  [undefined, "mobileInstance.unconfirmed"],
] as const)("reports the operator readback outcome for observation %s without another approval", async (observed, notice) => {
  const { render, read } = setup();
  render();
  await vi.waitFor(() => expect(render().snapshot?.value).toBe("old"));
  const operate = vi.fn(async () => {
    throw new UncertainWrite();
  });
  render().write({ operate, observe: () => observed });
  await vi.waitFor(() => expect(render().notice?.key).toBe(notice));
  expect(operate).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
});
