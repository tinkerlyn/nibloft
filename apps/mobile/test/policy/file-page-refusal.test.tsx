import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { PendingFile } from "../../src/file/create";
import { useFilePages } from "../../src/file/useFilePages";
import type { SyncEngine } from "../../src/sync";

const ui = vi.hoisted(() => ({
  alert: vi.fn((_title: string, _message: string, _actions?: { text: string; onPress?: () => void }[]) => {}),
  read: vi.fn(),
  check: vi.fn(async (_connection: unknown, _identity: unknown, _workspaceId: string | undefined) => {}),
}));
const identity = { issuer: "https://storage.example.test", instanceId: "a".repeat(32), userId: "member" };

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({ Alert: { alert: ui.alert } }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: {} }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => "page" }));
vi.mock("../../src/policy/member-storage", async (original) => ({
  ...(await original<typeof import("../../src/policy/member-storage")>()),
  readMemberStorage: ui.read,
  checkStorageRetry: ui.check,
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: { identity, state: "online" } }),
  useAccountPresentation: () => ({ locale: "en" }),
}));

const refused = (failure: PendingFile["failure"]): PendingFile => ({
  id: "file",
  title: "Report",
  destination: { workspaceId: "space", parentId: null },
  failure,
});
const visible = vi.fn(async (_id: string): Promise<PendingFile | undefined> => undefined);
const review = vi.fn(async () => {});
const drain = vi.fn(async () => {});
const spaces = vi.fn(async () => ({ spaces: [{ id: "space" }] }));
const engine = { filePages: { subscribe: () => () => {}, visible, review }, drain, sync: async () => {}, readSpaceCatalog: spaces } as unknown as SyncEngine;

let root: { render(node: ReactNode): void; unmount(): void };
let show: (item: PendingFile) => void;
function Files() {
  ({ show } = useFilePages(engine, undefined, false, (key) => key, "main", vi.fn(), vi.fn(), true));
  return null;
}
beforeEach(async () => {
  vi.clearAllMocks();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => typeof root };
  root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  await act(async () => root.render(<Files />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function run(change: () => void) {
  change();
  await new Promise((resolve) => setImmediate(resolve));
}
function open(item: PendingFile) {
  visible.mockResolvedValue(item);
  return run(() => show(item));
}
const shown = () => {
  const [, message, actions = []] = ui.alert.mock.lastCall!;
  return { message, actions };
};

it("names the limit and what is available now before it offers Retry, and retries only when asked", async () => {
  ui.read.mockResolvedValue({ allocationBytes: 0, usedBytes: 0, reservedBytes: 0, availableBytes: 0 });
  await open(refused({ message: "policy.storageLimit", reason: "member_allocation", retry: true }));
  expect(ui.read).toHaveBeenCalledExactlyOnceWith({}, identity, "space");
  expect(shown().message).toBe("policy.storage.memberAllocation\n\npolicy.storage.available · 0 bytes");
  expect(shown().actions.map(({ text }) => text)).toEqual(["common.cancel", "mobileSidebar.discard", "surfaceSync.retry"]);
  expect([review, drain].flatMap(({ mock }) => mock.calls)).toEqual([]);
  await run(() => shown().actions[2]!.onPress!());
  expect(ui.check).toHaveBeenCalledExactlyOnceWith({}, identity, "space");
  expect(review).toHaveBeenCalledExactlyOnceWith("file", "retry");
  expect(ui.check.mock.invocationCallOrder[0]!).toBeLessThan(review.mock.invocationCallOrder[0]!);
  expect(drain).toHaveBeenCalledOnce();
});

const full = refused({ message: "policy.storageLimit", reason: "pool_limit", retry: true });
async function offered(item = full) {
  ui.read.mockResolvedValue(undefined);
  await open(item);
  const { actions } = shown();
  ui.alert.mockClear();
  return { discard: actions[1]!.onPress!, retry: actions[2]!.onPress! };
}

it("reads the account's own policy for a file under a page shared on its own", async () => {
  const { retry } = await offered();
  spaces.mockResolvedValueOnce({ spaces: [] });
  await run(retry);
  expect(ui.check).toHaveBeenCalledExactlyOnceWith({}, identity, undefined);
  expect(review).toHaveBeenCalledOnce();
});

it("keeps the file and says why when the server can't be asked, and lets the person try again", async () => {
  const { retry } = await offered();
  ui.check.mockRejectedValueOnce(new ConnectionError("offline"));
  await run(retry);
  expect(ui.alert).toHaveBeenCalledExactlyOnceWith("offline.unavailable");
  expect([review, drain].flatMap(({ mock }) => mock.calls)).toEqual([]);
  await run(retry);
  expect(review).toHaveBeenCalledExactlyOnceWith("file", "retry");
});

it("sends nothing for a space the person has left, and syncs so the file is locked", async () => {
  const { retry } = await offered();
  ui.check.mockRejectedValueOnce(new ConnectionError("forbidden", { delivery: "unsent" }));
  await run(retry);
  expect(ui.alert).toHaveBeenCalledExactlyOnceWith("error.forbidden");
  expect(review).not.toHaveBeenCalled();
  expect(drain).toHaveBeenCalledOnce();
});

it("sends nothing when access to the file ended during the check", async () => {
  const { retry } = await offered();
  const answer = Promise.withResolvers<void>();
  ui.check.mockImplementationOnce(() => answer.promise);
  await run(retry);
  visible.mockResolvedValue(undefined);
  await run(() => answer.resolve());
  for (const sent of [review, drain, ui.alert]) expect(sent).not.toHaveBeenCalled();
});

it("asks and retries once for two taps", async () => {
  const { retry } = await offered();
  const answer = Promise.withResolvers<void>();
  ui.check.mockImplementationOnce(() => answer.promise);
  await run(retry);
  await run(retry);
  await run(() => answer.resolve());
  expect(ui.check).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledOnce();
});

it("asks nothing before Discard", async () => {
  const { discard } = await offered();
  await run(discard);
  expect(ui.check).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledExactlyOnceWith("file", "discard");
});

it.each([
  ["no figures", undefined],
  ["no limit", { allocationBytes: null, usedBytes: 0, reservedBytes: 0, availableBytes: null }],
])("keeps the general message, Retry and Discard with %s and no reason", async (_name, storage) => {
  ui.read.mockResolvedValue(storage);
  await open(refused({ message: "policy.storageLimit", retry: true }));
  expect(shown().message).toBe("policy.storageLimit");
  expect(shown().actions).toHaveLength(3);
});

it("doesn't read the figures for other refusals", async () => {
  await open(refused({ message: "typedCreate.tooLargeWithLimit", limit: 7 }));
  expect(ui.read).not.toHaveBeenCalled();
  expect(shown().message).toBe("typedCreate.tooLargeWithLimit");
  expect(shown().actions).toHaveLength(2);
});

it("stays silent when access to the file ended during the read, and opens one alert for two taps", async () => {
  const item = refused({ message: "policy.storageLimit", retry: true });
  let answer = Promise.withResolvers<undefined>();
  ui.read.mockImplementation(() => answer.promise);
  await open(item);
  visible.mockResolvedValue(undefined);
  await run(() => answer.resolve(undefined));
  expect(ui.alert).not.toHaveBeenCalled();

  answer = Promise.withResolvers();
  await open(item);
  await open(item);
  await run(() => answer.resolve(undefined));
  expect(ui.alert).toHaveBeenCalledOnce();
});
