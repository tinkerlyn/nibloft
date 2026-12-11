import { afterEach, expect, it, vi } from "vitest";
import type { SharingCache } from "../../src/sharing/cache";
import type { SharingClient } from "../../src/sharing/client";
import { useSharing } from "../../src/sharing/useSharing";
import { pageId, shareList } from "./fixtures";

const hook = vi.hoisted(() => ({
  state: 0,
  initialRead: {} as unknown,
  cleanups: [] as (() => void)[],
  refresh: vi.fn(),
  prepare: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../../src/sharing/operation", () => ({
  createSharingOperation: () => ({ refresh: hook.refresh, prepare: hook.prepare, send: hook.send }),
}));
vi.mock("react", () => ({
  useMemo: (make: () => unknown) => make(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [hook.state++ === 0 ? hook.initialRead : initial, vi.fn()],
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hook.cleanups.push(cleanup);
  },
}));

afterEach(() => {
  for (const cleanup of hook.cleanups.splice(0)) cleanup();
  vi.resetAllMocks();
  hook.state = 0;
});

it("blocks a second sheet write and aborts the active request on unmount", async () => {
  const snapshot = { list: shareList, readAt: 123 };
  hook.initialRead = { snapshot, live: true };
  hook.refresh.mockResolvedValue(snapshot);
  hook.prepare.mockResolvedValue({});
  let complete!: (result: { result: undefined }) => void;
  hook.send.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const cache = { subscribe: () => () => {} } as unknown as SharingCache;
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
