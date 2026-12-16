import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyView } from "../../../src/downloads/model";

const native = vi.hoisted(() => ({
  requestCardImage: vi.fn(),
  cancelRequest: vi.fn(async () => {}),
  readCredential: vi.fn(),
  request: vi.fn(),
  requestBinary: vi.fn(),
}));
vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("expo-crypto", () => ({}));
vi.stubGlobal("__DEV__", false);
const { connection } = await import("../../../src/connection/runtime");
const { cardPreviews } = await import("../../../src/document/read/cardPreview");

const jpeg = { mime: "image/jpeg", width: 1800, height: 1200, base64: "/9j/2Q==" } as const;
const identity = { issuer: "https://notes.example", instanceId: "a".repeat(32), userId: "one" };
const preview = { url: "https://cdn.example/path?size=640", host: "cdn.example" };
const queue = { getSnapshot: () => emptyView, canPreview: vi.fn(async () => true) };
const access = () => cardPreviews(queue, identity, "page", "7");

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(connection, "getSnapshot").mockReturnValue({ ready: true, accounts: [{ identity, state: "online" }], profiles: [] });
  native.requestCardImage.mockResolvedValue(jpeg);
});
afterEach(() => vi.restoreAllMocks());

it("requests just the preview, with no account headers, credential lookup or authenticated route", async () => {
  const cards = access();
  expect(native.requestCardImage).not.toHaveBeenCalled();
  await expect(cards.load(preview, new AbortController().signal, "link")).resolves.toEqual({
    uri: "data:image/jpeg;base64,/9j/2Q==",
    width: 1800,
    height: 1200,
  });
  expect(native.requestCardImage).toHaveBeenCalledExactlyOnceWith(expect.any(String), preview.url, preview.host, true, 8000, "link");
  expect(native.request).not.toHaveBeenCalled();
  expect(native.requestBinary).not.toHaveBeenCalled();
  expect(native.readCredential).not.toHaveBeenCalled();
  expect(queue.canPreview).toHaveBeenCalledTimes(2);
  expect(queue.canPreview).toHaveBeenCalledWith("page", "7");
});

it("refuses a host mismatch at dispatch, even if a stale button is pressed", async () => {
  await expect(access().load({ ...preview, host: "another.example" }, new AbortController().signal, "link")).rejects.toMatchObject({ code: "invalid_url" });
  expect(native.requestCardImage).not.toHaveBeenCalled();
});

it.each([{ mime: "image/svg+xml" }, { width: 0 }, { height: null }, { base64: "" }])("rejects malformed display results with %o", async (invalid) => {
  native.requestCardImage.mockResolvedValueOnce({ ...jpeg, ...invalid });
  await expect(access().load(preview, new AbortController().signal, "document")).rejects.toMatchObject({ code: "malformed" });
});

it("blocks offline, signed-out, recovering, wrong-account and unreadable cards", async () => {
  const cards = access();
  const signal = new AbortController().signal;
  queue.canPreview.mockResolvedValueOnce(false);
  expect(await cards.load(preview, signal, "link")).toBeUndefined();
  for (const account of [
    { identity, state: "offline" },
    { identity, state: "signed_out" },
    { identity, state: "online", recoveryPending: "session_revoked" },
    { identity: { ...identity, userId: "two" }, state: "online" },
  ] as const) {
    vi.mocked(connection.getSnapshot).mockReturnValue({ ready: true, accounts: [account], profiles: [] });
    expect(await cards.load(preview, signal, "link")).toBeUndefined();
  }
  expect(native.requestCardImage).not.toHaveBeenCalled();
  expect(cards.scope).not.toEqual(cardPreviews(queue, { ...identity, userId: "two" }, "page", "7").scope);
  expect(cards.scope).not.toEqual(cardPreviews(queue, identity, "page", "8").scope);
});

it("drops a completed thumbnail when the page grant disappears during the request", async () => {
  queue.canPreview.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await access().load(preview, new AbortController().signal, "link")).toBeUndefined();
  expect(native.requestCardImage).toHaveBeenCalledOnce();
});

it("cancels the actual native transfer and ignores a late completion", async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<typeof jpeg>();
  native.requestCardImage.mockReturnValue(pending.promise);
  const load = access().load(preview, controller.signal, "link");
  await vi.waitFor(() => expect(native.requestCardImage).toHaveBeenCalledOnce());
  controller.abort();
  pending.resolve(jpeg);
  await expect(load).rejects.toMatchObject({ code: "cancelled" });
  expect(native.cancelRequest).toHaveBeenCalledExactlyOnceWith(native.requestCardImage.mock.calls[0]![0]);
});

it.each(["offline", "timeout", "malformed", "response_too_large"])("never retries a native %s failure", async (error) => {
  native.requestCardImage.mockResolvedValue({ error });
  await expect(access().load(preview, new AbortController().signal, "link")).rejects.toMatchObject({ code: error });
  expect(native.requestCardImage).toHaveBeenCalledOnce();
});

it.runIf(process.platform === "darwin")("checks the native request and decodes only bounded static rasters", { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-card-image-"));
  try {
    const binary = join(dir, "check");
    execFileSync("xcrun", [
      "swiftc",
      "modules/connection-keychain/ios/ConnectionHTTP.swift",
      "modules/connection-keychain/ios/CardImage.swift",
      "test/document/read/CardImageTests.swift",
      "-o",
      binary,
    ]);
    execFileSync(binary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
