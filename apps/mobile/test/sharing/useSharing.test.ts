import { afterEach, expect, it, vi } from "vitest";
import { apiError } from "../../src/connection/errors";
import type { SharingCache } from "../../src/sharing/cache";
import type { SharingClient } from "../../src/sharing/client";
import type { ShareAttempt } from "../../src/sharing/operation";
import { useSharing } from "../../src/sharing/useSharing";
import { pageId, shareList } from "./fixtures";

const hook = vi.hoisted(() => ({
  state: 0,
  initialRead: {} as unknown,
  initialWrite: undefined as unknown,
  setWrite: vi.fn(),
  cleanups: [] as (() => void)[],
  pendingAttempt: vi.fn(),
  refresh: vi.fn(),
  prepare: vi.fn(),
  send: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("../../src/sharing/operation", async (original) => ({
  ...(await original<typeof import("../../src/sharing/operation")>()),
  createSharingOperation: () => ({
    refresh: hook.refresh,
    prepare: hook.prepare,
    send: hook.send,
    pendingAttempt: hook.pendingAttempt,
    discard: hook.discard,
    picker: async () => ({ groups: [] }),
  }),
}));
vi.mock("react", () => {
  const effect = (run: () => void | (() => void)) => {
    const cleanup = run();
    if (cleanup) hook.cleanups.push(cleanup);
  };
  return {
    useMemo: (make: () => unknown) => make(),
    useCallback: (callback: unknown) => callback,
    useRef: (current: unknown) => ({ current }),
    useState: (initial: unknown) => {
      const index = hook.state++;
      if (index === 0) return [hook.initialRead, vi.fn()];
      if (index === 1) return [hook.initialWrite ?? initial, hook.setWrite];
      return [initial, vi.fn()];
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
});

afterEach(() => {
  for (const cleanup of hook.cleanups.splice(0)) cleanup();
  vi.resetAllMocks();
  hook.state = 0;
  hook.initialWrite = undefined;
});

it("blocks a second sheet write and aborts the active request on unmount", async () => {
  const snapshot = { list: shareList, readAt: 123 };
  hook.initialRead = { snapshot, live: true };
  hook.refresh.mockResolvedValue(snapshot);
  hook.pendingAttempt.mockResolvedValue(undefined);
  hook.prepare.mockResolvedValue({});
  let complete!: (result: { result: undefined }) => void;
  hook.send.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const cache = { context: async () => undefined, subscribe: () => () => {} } as unknown as SharingCache;
  const client = { groups: async () => [] } as unknown as SharingClient;
  const sync = vi.fn();
  const sheet = useSharing(client, cache, pageId, { role: "full", guest: false, online: true }, sync);
  const change = { kind: "removePerson", id: "editor" } as const;

  const first = sheet.send(change);
  await vi.waitFor(() => expect(hook.send).toHaveBeenCalledTimes(1));
  const signal = hook.send.mock.calls[0]![3] as AbortSignal;
  expect(signal.aborted).toBe(false);
  await expect(sheet.send(change)).resolves.toBe(false);
  expect(hook.prepare).toHaveBeenCalledTimes(1);

  for (const cleanup of hook.cleanups.splice(0)) cleanup();
  expect(signal.aborted).toBe(true);
  complete({ result: undefined });
  await expect(first).resolves.toBe(false);
  expect(sync).not.toHaveBeenCalled();
});

it("restores the original attempt on mount and retries it even if a fresh list could not be loaded", async () => {
  hook.initialRead = {};
  const attempt = {
    change: { kind: "invite", email: "guest@example.test", role: "viewer" },
    receipt: { key: "original-key", generation: "original-generation" },
    dispatched: true,
    failure: { message: "mobileSharing.writeUncertain", retry: "write" },
  } satisfies Partial<ShareAttempt>;
  hook.pendingAttempt.mockResolvedValue(attempt);
  hook.refresh.mockResolvedValue(undefined);
  hook.send.mockResolvedValue({ result: undefined });
  const cache = { context: async () => undefined, subscribe: () => () => {} } as unknown as SharingCache;
  const client = { groups: async () => [] } as unknown as SharingClient;
  const sync = vi.fn().mockResolvedValue(undefined);
  const permission = { role: "full", guest: false, online: true } as const;
  useSharing(client, cache, pageId, permission, sync);
  await vi.waitFor(() => expect(hook.setWrite).toHaveBeenCalledOnce());
  hook.initialWrite = hook.setWrite.mock.calls[0]![0]({});
  expect(hook.initialWrite).toEqual({ attempt, failure: attempt.failure });

  hook.state = 0;
  const reopened = useSharing(client, cache, pageId, permission, sync);
  await expect(reopened.retry(attempt.failure)).resolves.toBe(true);
  expect(hook.send).toHaveBeenCalledExactlyOnceWith(attempt, [], true, expect.any(AbortSignal), true);
  expect(hook.prepare).not.toHaveBeenCalled();
});

it("blocks a different change until a waiting receipt is discarded and the list is read", async () => {
  const snapshot = { list: shareList, readAt: 123 };
  hook.initialRead = { snapshot, live: true };
  const change = { kind: "removePerson", id: "editor" } as const;
  const attempt = {
    change,
    receipt: { key: "original-key", generation: "original-generation" },
    dispatched: true,
    failure: { message: "mobileSharing.writeUncertain", retry: "write" },
  } satisfies Partial<ShareAttempt>;
  hook.initialWrite = { attempt, failure: attempt.failure };
  hook.pendingAttempt.mockResolvedValue(attempt);
  hook.refresh.mockResolvedValue(snapshot);
  hook.discard.mockReturnValue(true);
  const cache = { context: async () => undefined, subscribe: () => () => {} } as unknown as SharingCache;
  const client = { groups: async () => [] } as unknown as SharingClient;
  const sheet = useSharing(client, cache, pageId, { role: "full", guest: false, online: true }, vi.fn());
  expect(sheet.waiting).toBe(attempt);
  await expect(sheet.send({ kind: "removeGroup", id: "study" })).resolves.toBe(false);
  expect(hook.prepare).not.toHaveBeenCalled();
  await sheet.discard();
  expect(hook.discard).toHaveBeenCalledExactlyOnceWith(attempt);
  expect(hook.refresh).toHaveBeenCalledTimes(2);
  expect(hook.send).not.toHaveBeenCalled();
});

it("refreshes the grants after a role conflict", async () => {
  const snapshot = { list: shareList, readAt: 123 };
  hook.initialRead = { snapshot, live: true };
  hook.pendingAttempt.mockResolvedValue(undefined);
  hook.refresh.mockResolvedValue(snapshot);
  hook.prepare.mockResolvedValue({});
  hook.send.mockRejectedValue(apiError(409, { error: "sharing_role_conflict", message: "Role changed", currentRole: "viewer" }));
  const cache = { context: async () => undefined, subscribe: () => () => {} } as unknown as SharingCache;
  const client = { groups: async () => [] } as unknown as SharingClient;
  const sheet = useSharing(client, cache, pageId, { role: "full", guest: false, online: true }, vi.fn());
  await expect(sheet.send({ kind: "person", id: "editor", role: "full" })).resolves.toBe(false);
  expect(hook.setWrite).toHaveBeenLastCalledWith({
    failure: { message: "mobileSharing.changedMeanwhile", currentRole: "viewer", retry: false },
    attempt: undefined,
  });
  expect(hook.refresh).toHaveBeenCalledTimes(2);
});
