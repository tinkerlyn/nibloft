import { beforeEach, expect, it, vi } from "vitest";
import type { ConnectionClient } from "../../src/connection/client";
import { apiError } from "../../src/connection/errors";
import { uploadTransport } from "../../src/database/files/transport";
import { inkTransports } from "../../src/ink/sync/transport";
import { storageChanged } from "../../src/policy/member-storage";
import { connectionTransport } from "../../src/sync/wire";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));
vi.mock("../../src/policy/member-storage", () => ({ storageChanged: vi.fn() }));

const identity = { issuer: "https://storage.example.test", instanceId: "a".repeat(32), userId: "member" };
const { signal } = new AbortController();
const refusal = apiError(413, { error: "storage_limit", reason: "pool_limit" });
const send = vi.fn(async (_path: string): Promise<unknown> => {
  throw refusal;
});
const connection = {
  getSnapshot: () => ({ ready: true, accounts: [], profiles: [] }),
  pinAccount: async () => ({
    request: async (path: string) =>
      path.endsWith("/sessions/current") ? { status: 200, notModified: false, data: { user: { id: "member" }, session: { id: "session" } } } : send(path),
    postFilePage: () => send("file page"),
    postCoverImage: () => send("cover"),
  }),
} as unknown as ConnectionClient;
beforeEach(() => vi.clearAllMocks());

async function transport() {
  const opened = connectionTransport(connection, identity);
  return { ...opened, id: await opened.session() };
}

it.each(["page.deletePermanently", "page.duplicate", "page.move", "page.setCover", "row.duplicate"])(
  "has storage read again after %s, even when its reply was refused or lost",
  async (type) => {
    const { commands, id } = await transport();
    await expect(commands({ incarnation: "one", commands: [{ id: "command", type, payload: {} } as never] }, id)).rejects.toBe(refusal);
    expect(storageChanged).toHaveBeenCalledExactlyOnceWith(identity);
  },
);

it("doesn't read storage again for edits that add no files", async () => {
  const { commands, id } = await transport();
  const edits = [
    { id: "rename", type: "page.rename", payload: {} },
    { id: "cells", type: "row.setCells", payload: { values: {} } },
  ];
  await expect(commands({ incarnation: "one", commands: edits as never }, id)).rejects.toBe(refusal);
  expect(storageChanged).not.toHaveBeenCalled();
});

it("has storage read again after a File page or a cover was sent", async () => {
  const { sendFilePage, prepareCover, id } = await transport();
  await expect(sendFilePage!(id, "key", {}, {} as never, signal)).rejects.toBe(refusal);
  expect(storageChanged).toHaveBeenCalledTimes(1);
  await expect(prepareCover!("page", { session: id, generation: "one" }, { kind: "file" } as never)).rejects.toThrow();
  expect(storageChanged).toHaveBeenCalledTimes(2);
});

it("has storage read again once an upload to a Files cell starts and ends", async () => {
  const uploads = uploadTransport(connection, identity);
  await expect(uploads.start({} as never, signal)).rejects.toBe(refusal);
  expect(storageChanged).toHaveBeenCalledTimes(1);
  await expect(uploads.finalize({ incarnation: "one", stageId: "stage", requestId: "request" }, signal)).rejects.toBe(refusal);
  expect(storageChanged).toHaveBeenCalledTimes(2);
  await expect(uploads.status({ incarnation: "one", stageId: "stage" }, signal)).rejects.toBe(refusal);
  expect(storageChanged).toHaveBeenCalledTimes(2);
});

it("has storage read again after a refused stroke, and not after one that was saved", async () => {
  const { surfaces } = inkTransports(connection, identity, async () => "one");
  const answer = (result: object) => send.mockResolvedValueOnce({ status: 200, notModified: false, data: { results: [result] } });
  answer({ opId: "one", outcome: "applied", status: 200 });
  await surfaces.ops("page", [], undefined as never);
  expect(storageChanged).not.toHaveBeenCalled();
  answer({ opId: "two", outcome: "rejected", status: 413, error: "storage_limit", message: "Full." });
  await surfaces.ops("page", [], undefined as never);
  expect(storageChanged).toHaveBeenCalledExactlyOnceWith(identity);
});
