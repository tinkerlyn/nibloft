import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionClient, RequestOptions } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountConnection, AccountIdentity } from "../connection/types";
import type { MemberStorage } from "../reuse/storage";
import {
  checkStorageRetry,
  memberStorage,
  ownStorage,
  readMemberStorage,
  storageChanged,
  storageRetryFailure,
  watchMemberStorage,
} from "./member-storage";

const figures = (usedBytes: number): MemberStorage => ({ allocationBytes: 100, usedBytes, reservedBytes: 0, availableBytes: 100 - usedBytes });
const settle = () => new Promise((resolve) => setImmediate(resolve));

let users = 0;
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

function fixture(state: Partial<AccountConnection> = {}) {
  // What the module remembers per account must not reach the next test.
  const identity: AccountIdentity = { issuer: "https://storage.example.test", instanceId: "a".repeat(32), userId: "user-" + ++users };
  const account: AccountConnection = { identity, state: "online", ...state };
  const authorization = new Set<(changed: AccountIdentity) => void>();
  const reads: { path: string; options: RequestOptions; answer(memberStorage?: unknown): Promise<unknown>; fail(error: unknown): Promise<unknown> }[] = [];
  const connection = {
    getSnapshot: () => ({ ready: true, profiles: [], accounts: [account] }),
    subscribeAuthorization: (listener: (changed: AccountIdentity) => void) => {
      authorization.add(listener);
      return () => authorization.delete(listener);
    },
    pinAccount: async () => ({
      request: (path: string, options: RequestOptions) => {
        const reply = Promise.withResolvers<unknown>();
        reads.push({
          path,
          options,
          answer: (memberStorage) => {
            reply.resolve({ status: 200, notModified: false, data: { revision: 1, ...(memberStorage !== undefined && { memberStorage }) } });
            return settle();
          },
          fail: (error) => {
            reply.reject(error);
            return settle();
          },
        });
        return reply.promise;
      },
    }),
  } as unknown as ConnectionClient;
  const watch = (space: string) => {
    const listener = vi.fn();
    const stop = watchMemberStorage(connection, identity, space, listener);
    stops.push(stop);
    return { listener, stop };
  };
  return {
    identity,
    connection,
    reads,
    watch,
    view: (space: string) => memberStorage(identity, space),
    reauthorize: () => authorization.forEach((notify) => notify(identity)),
  };
}

it.each([
  ["an allocation", { allocationBytes: 5, usedBytes: 2, reservedBytes: 1, availableBytes: 2 }],
  ["an allocation of nothing", { allocationBytes: 0, usedBytes: 0, reservedBytes: 0, availableBytes: 0 }],
  ["no allocation", { allocationBytes: null, usedBytes: 2, reservedBytes: 0, availableBytes: 9 }],
  ["no allocation and no limit", { allocationBytes: null, usedBytes: 2, reservedBytes: 0, availableBytes: null }],
])("keeps %s as the server sent it", (_name, storage) => {
  expect(ownStorage({ ...storage, later: "field" })).toEqual(storage);
});

it.each([
  undefined,
  null,
  "5",
  {},
  { allocationBytes: 5, usedBytes: 2, reservedBytes: 1 },
  { usedBytes: 2, reservedBytes: 1, availableBytes: 2 },
  { allocationBytes: 5, usedBytes: null, reservedBytes: 0, availableBytes: 5 },
  { allocationBytes: 5, usedBytes: -1, reservedBytes: 0, availableBytes: 5 },
  { allocationBytes: "5", usedBytes: 2, reservedBytes: 1, availableBytes: 2 },
  { allocationBytes: 5, usedBytes: 2.5, reservedBytes: 1, availableBytes: 2 },
])("shows nothing for unknown figures %#", (value) => {
  expect(ownStorage(value)).toBeUndefined();
});

it("reads the space's policy once and shows nothing until it is answered", async () => {
  const f = fixture();
  const { listener } = f.watch("space/1");
  await settle();
  expect(f.view("space/1")).toBeUndefined();
  expect(listener).not.toHaveBeenCalled();
  expect(f.reads).toHaveLength(1);
  expect(f.reads[0]!.path).toBe("/api/mobile/v1/workspaces/space%2F1/policy");
  expect(f.reads[0]!.options).toMatchObject({ retryRead: false, timeoutMs: 3_000 });
  await f.reads[0]!.answer(figures(10));
  expect(f.view("space/1")).toEqual(figures(10));
  expect(listener).toHaveBeenCalledOnce();
});

it("withdraws the figures after a change and folds changes during a read into one more", async () => {
  const f = fixture();
  f.watch("space");
  await settle();
  await f.reads[0]!.answer(figures(10));
  storageChanged(f.identity);
  expect(f.view("space")).toBe("checking");
  await settle();
  for (let change = 0; change < 5; change++) storageChanged(f.identity);
  await settle();
  expect(f.reads).toHaveLength(2);
  // Read before the last change: never shown.
  await f.reads[1]!.answer(figures(20));
  expect(f.view("space")).toBe("checking");
  expect(f.reads).toHaveLength(3);
  await f.reads[2]!.answer(figures(30));
  expect(f.view("space")).toEqual(figures(30));
  expect(f.reads).toHaveLength(3);
});

it("reads every space of the account on display again, and no other account", async () => {
  const f = fixture();
  const other = fixture();
  f.watch("one");
  f.watch("two");
  other.watch("one");
  await settle();
  await Promise.all([f.reads[0]!.answer(figures(1)), f.reads[1]!.answer(figures(1)), other.reads[0]!.answer(figures(50))]);
  storageChanged(f.identity);
  await settle();
  expect(f.reads.slice(2).map(({ path }) => path.split("/").at(-2))).toEqual(["one", "two"]);
  expect([f.view("one"), f.view("two"), other.view("one")]).toEqual(["checking", "checking", figures(50)]);
  expect(other.reads).toHaveLength(1);
});

it("drops a late reply for a space that is no longer selected", async () => {
  const f = fixture();
  const first = f.watch("first");
  await settle();
  first.stop();
  f.watch("second");
  await settle();
  expect(f.reads[0]!.options.signal?.aborted).toBe(true);
  await f.reads[0]!.answer(figures(10));
  expect([f.view("first"), f.view("second")]).toEqual([undefined, undefined]);
  await f.reads[1]!.answer(figures(20));
  expect([f.view("first"), f.view("second")]).toEqual([undefined, figures(20)]);
});

it("keeps nothing once the last screen has closed", async () => {
  const f = fixture();
  const one = f.watch("space");
  const two = f.watch("space");
  await settle();
  expect(f.reads).toHaveLength(1);
  await f.reads[0]!.answer(figures(10));
  one.stop();
  expect(f.view("space")).toEqual(figures(10));
  two.stop();
  expect(f.view("space")).toBeUndefined();
  storageChanged(f.identity);
  await settle();
  expect(f.reads).toHaveLength(1);
});

it("removes figures from an earlier authorization at once and ignores its late reply", async () => {
  const f = fixture();
  f.watch("space");
  await settle();
  await f.reads[0]!.answer(figures(10));
  storageChanged(f.identity);
  await settle();
  f.reauthorize();
  expect(f.view("space")).toBeUndefined();
  await settle();
  expect(f.reads).toHaveLength(3);
  expect(f.reads[1]!.options.signal?.aborted).toBe(true);
  await f.reads[1]!.answer(figures(20));
  expect(f.view("space")).toBeUndefined();
  await f.reads[2]!.answer(figures(30));
  expect(f.view("space")).toEqual(figures(30));
});

it.each([
  ["an older server", new ConnectionError("forbidden", { status: 403, serverCode: "mobile_route_not_allowed" })],
  ["a server without the route", new ConnectionError("api_error", { status: 404, serverCode: "not_found" })],
  ["a guest", new ConnectionError("forbidden", { status: 403, serverCode: "guest_forbidden" })],
  ["no connection", new ConnectionError("offline")],
])("shows nothing and doesn't ask again for %s", async (_name, error) => {
  const f = fixture();
  f.watch("space");
  await settle();
  await f.reads[0]!.answer(figures(10));
  storageChanged(f.identity);
  await settle();
  await f.reads[1]!.fail(error);
  expect(f.view("space")).toBeUndefined();
  await settle();
  expect(f.reads).toHaveLength(2);
});

it("shows nothing where the policy has no figures of the person's own", async () => {
  const f = fixture();
  f.watch("space");
  await settle();
  await f.reads[0]!.answer();
  expect(f.view("space")).toBeUndefined();
});

it("waits as long as the server asks before any space of the account is read again", async () => {
  vi.setSystemTime(1_800_000_000_000);
  const f = fixture();
  f.watch("one");
  await settle();
  await f.reads[0]!.fail(new ConnectionError("throttled", { status: 429, retryAfterMs: 30_000 }));
  storageChanged(f.identity);
  f.watch("two");
  expect(await readMemberStorage(f.connection, f.identity, "one")).toBeUndefined();
  await settle();
  expect(f.reads).toHaveLength(1);
  vi.setSystemTime(1_800_000_030_000);
  storageChanged(f.identity);
  await settle();
  expect(f.reads).toHaveLength(3);
});

it.each<Partial<AccountConnection>>([{ state: "offline" }, { state: "needs_sign_in" }, { recoveryPending: "session_revoked" }, { deletionIntent: "pending" }])(
  "sends nothing for an account that isn't available %#",
  async (state) => {
    const f = fixture(state);
    f.watch("space");
    expect(await readMemberStorage(f.connection, f.identity, "space")).toBeUndefined();
    await settle();
    expect(f.reads).toEqual([]);
  },
);

describe("before a storage refusal is retried", () => {
  const missing = () => new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
  const outcome = (check: Promise<void>) =>
    check.then(
      () => "allowed",
      (error: unknown) => error,
    );

  it("reads the space's policy once, and lets the person try even if the space still looks full", async () => {
    const f = fixture();
    const check = outcome(checkStorageRetry(f.connection, f.identity, "space/1"));
    await settle();
    await f.reads[0]!.answer(figures(100));
    expect(await check).toBe("allowed");
    expect(f.reads.map(({ path }) => path)).toEqual(["/api/mobile/v1/workspaces/space%2F1/policy"]);
    expect(f.reads[0]!.options).toMatchObject({ retryRead: false, timeoutMs: 3_000 });
  });

  it("asks again each time and never answers from figures on display", async () => {
    const f = fixture();
    f.watch("space");
    await settle();
    await f.reads[0]!.answer(figures(10));
    for (const read of [1, 2]) {
      const check = outcome(checkStorageRetry(f.connection, f.identity, "space"));
      await settle();
      expect(f.reads).toHaveLength(read + 1);
      await f.reads[read]!.answer(figures(20));
      expect(await check).toBe("allowed");
    }
  });

  it("reads the account's own policy for a page shared on its own", async () => {
    const f = fixture();
    const check = outcome(checkStorageRetry(f.connection, f.identity, undefined));
    await settle();
    expect(f.reads.map(({ path }) => path)).toEqual(["/api/mobile/v1/account/policy"]);
    await f.reads[0]!.answer();
    expect(await check).toBe("allowed");
  });

  it.each(["guest_forbidden", "mobile_route_not_allowed"])("goes ahead where no policy can be read (%s)", async (serverCode) => {
    const f = fixture();
    const check = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[0]!.fail(new ConnectionError("forbidden", { status: 403, serverCode }));
    expect(await check).toBe("allowed");
    expect(f.reads).toHaveLength(1);
  });

  it("tells a space the person has left from a server without policies", async () => {
    const f = fixture();
    const left = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[0]!.fail(missing());
    expect(f.reads[1]!.path).toBe("/api/mobile/v1/account/policy");
    await f.reads[1]!.answer();
    const error = await left;
    expect(error).toMatchObject({ code: "forbidden", details: { delivery: "unsent" } });
    expect(storageRetryFailure(error)).toBe("error.forbidden");

    const older = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[2]!.fail(missing());
    await f.reads[3]!.fail(missing());
    expect(await older).toBe("allowed");
  });

  it("refuses when the server can't be asked, also after the space's own answer", async () => {
    const f = fixture();
    const first = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[0]!.fail(new ConnectionError("offline"));
    expect(storageRetryFailure(await first)).toBe("offline.unavailable");

    const second = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[1]!.fail(missing());
    await f.reads[2]!.fail(new ConnectionError("offline"));
    expect(storageRetryFailure(await second)).toBe("offline.unavailable");

    const other = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[3]!.fail(new ConnectionError("server_error", { status: 500 }));
    expect(storageRetryFailure(await other)).toBe("mobileSidebar.editFailed");
  });

  it("sends nothing while the server asks the account to wait", async () => {
    vi.setSystemTime(1_800_000_000_000);
    const f = fixture();
    const first = outcome(checkStorageRetry(f.connection, f.identity, "space"));
    await settle();
    await f.reads[0]!.fail(new ConnectionError("throttled", { status: 429, retryAfterMs: 30_000 }));
    expect(await first).toMatchObject({ code: "throttled" });
    const again = await outcome(checkStorageRetry(f.connection, f.identity, "space"));
    expect(again).toMatchObject({ code: "throttled", details: { delivery: "unsent" } });
    expect(f.reads).toHaveLength(1);
  });

  it.each<Partial<AccountConnection>>([
    { state: "offline" },
    { state: "needs_sign_in" },
    { recoveryPending: "session_revoked" },
    { deletionIntent: "pending" },
  ])("sends nothing for an account that isn't available %#", async (state) => {
    const f = fixture(state);
    expect(storageRetryFailure(await outcome(checkStorageRetry(f.connection, f.identity, "space")))).toBe("offline.unavailable");
    expect(f.reads).toEqual([]);
  });
});
