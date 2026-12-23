import { ConnectionError } from "../../src/connection/errors";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { CaptureQueue, pendingCaptureWork, type CaptureSender } from "../../src/capture/queue";
import { captureSender } from "../../src/capture/sender";
import { searchReplica } from "../../src/search/query";
import { body, catalog, identity, page, saveBody, searchFixture, sidebar, writeFault } from "../search/fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function open(...args: Parameters<typeof searchFixture>) {
  const f = await searchFixture(...args);
  cleanup.push(f.close);
  return f;
}

function server({ lose, refuse }: { lose?: string; refuse?: string } = {}) {
  const applied = new Map<string, string>();
  const calls: string[] = [];
  const sender: CaptureSender = {
    async send({ clientId, input }) {
      calls.push(clientId);
      if (clientId === refuse) return { kind: "refused", reason: "destination_removed" };
      if (applied.has(clientId)) return { kind: "applied" };
      applied.set(clientId, input.text);
      if (clientId === lose) throw new ConnectionError("cancelled", { delivery: "unknown" });
      return { kind: "applied" };
    },
  };
  return { sender, applied, calls };
}

it("keeps the confirmation's destination, local time, and id through reopen, and dedupes repeated confirmation", async () => {
  const f = await open();
  await catalog(f.replica, []);
  const queue = new CaptureQueue(f.replica);
  const local = new Date(2027, 0, 23, 9, 30);
  const input = { text: "First line\nMore text", title: "Optional title", url: "https://example.test" };
  await queue.confirm(input, "one", local);
  await queue.confirm(input, "one", local);
  const replica = await f.reopen();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = ? WHERE key = 'sidebar'", [
      JSON.stringify({ ...sidebar, captureTargetPageId: "other" }),
    ]);
  });
  const reopened = new CaptureQueue(replica);
  expect(await reopened.list()).toEqual([
    {
      id: "one",
      clientId: "one",
      state: "queued",
      reason: null,
      input: { ...input, now: "2027-01-23T09:30" },
      destination: { kind: "target", pageId: "target" },
    },
  ]);
  const { sender, calls } = server();
  await Promise.all([reopened.drain(sender), reopened.drain(sender)]);
  await reopened.drain(sender);
  expect(calls).toEqual(["one"]);
});

it("replays the same client id after a lost reply and keeps later captures in order", async () => {
  const f = await open();
  let now = 10_000;
  const first = new CaptureQueue(f.replica, undefined, () => now);
  await first.confirm({ text: "First" }, "one");
  await first.confirm({ text: "Second" }, "two");
  const { sender, applied, calls } = server({ lose: "one" });
  expect(await first.drain(sender)).toBe(11_000);
  expect(calls).toEqual(["one"]);
  expect(await first.edit("one", { text: "Can't replace an ambiguous send" }, "replacement")).toBe(false);
  expect(await first.delete("one")).toBe(false);
  const reopened = new CaptureQueue(await f.reopen(), undefined, () => now);
  expect((await reopened.list()).map(({ state }) => state)).toEqual(["dispatching", "queued"]);
  expect(await reopened.drain(sender)).toBe(11_000);
  expect(calls).toEqual(["one"]);
  now = 11_000;
  await reopened.drain(sender);
  expect(calls).toEqual(["one", "one", "two"]);
  expect([...applied.values()]).toEqual(["First", "Second"]);
  expect(await reopened.list()).toEqual([]);
});

it("backs off ambiguous delivery, then parks the draft and allows later captures to proceed", async () => {
  const { replica } = await open();
  let now = 10_000;
  const queue = new CaptureQueue(replica, undefined, () => now);
  await queue.confirm({ text: "Offline note with no destination" }, "one");
  await queue.confirm({ text: "Later note" }, "two");
  const calls: string[] = [];
  const sender: CaptureSender = {
    async send({ clientId }) {
      calls.push(clientId);
      if (clientId === "one") throw new ConnectionError("timeout");
      return { kind: "applied" };
    },
  };
  for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]) {
    expect(await queue.drain(sender)).toBe(now + delay);
    expect((await queue.list())[0]).toMatchObject({ state: "dispatching", retryAt: now + delay, clientId: "one" });
    now += delay;
  }
  await queue.drain(sender);
  expect(calls).toEqual([...Array(8).fill("one"), "two"]);
  expect(await queue.list()).toMatchObject([{ id: "one", state: "refused", input: { text: "Offline note with no destination" } }]);
  expect(await queue.edit("one", { text: "Offline note with no destination" }, "retry")).toBe(true);
  await queue.drain(sender);
  expect(calls.at(-1)).toBe("retry");
  expect(await queue.list()).toEqual([]);
});

it("parks a permanent transport error immediately and allows the note to be deleted", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  await queue.confirm({ text: "Keep on malformed reply" }, "one");
  let calls = 0;
  const sender: CaptureSender = {
    async send() {
      calls++;
      throw new ConnectionError("malformed");
    },
  };
  expect(await queue.drain(sender)).toBeUndefined();
  await queue.drain(sender);
  expect(calls).toBe(1);
  expect(await queue.list()).toMatchObject([{ id: "one", state: "refused", input: { text: "Keep on malformed reply" } }]);
  expect(await queue.delete("one")).toBe(true);
});

it("keeps refused text visible, allows editing a refused capture and deleting an unsent capture", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  await queue.confirm({ text: "Refused note" }, "one");
  await queue.confirm({ text: "Allowed note" }, "two");
  const { sender, applied } = server({ refuse: "one" });
  await queue.drain(sender);
  expect(await queue.list()).toMatchObject([{ id: "one", state: "refused", reason: "destination_removed", input: { text: "Refused note" } }]);
  expect(await queue.edit("one", { text: "Edited note" }, "one-edited")).toBe(true);
  expect(await queue.list()).toMatchObject([{ id: "one", clientId: "one-edited", input: { text: "Edited note" } }]);
  await queue.drain(sender);
  expect([...applied.values()]).toEqual(["Allowed note", "Edited note"]);
  await queue.confirm({ text: "Delete me" }, "three");
  expect(await queue.delete("three")).toBe(true);
  expect(await queue.list()).toEqual([]);
});

it("reports the server gap and accepts title-only or link-only capture", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  const adapter = captureSender({ commands: { pages: true } });
  expect(adapter.supported).toBe(false);
  await queue.confirm({ text: "", title: "Title only" }, "one");
  await queue.confirm({ text: "", url: "https://example.test" }, "two");
  expect(await adapter.send((await queue.list())[0]!)).toEqual({ kind: "retry-later", reason: "unsupported_server" });
  expect(() => queue.confirm({ text: "  " }, "empty")).toThrow();
  expect(await queue.list()).toHaveLength(2);
});

it.each([1, 2])("recovers a confirmed note if interrupted at write %s", async (step) => {
  const fault = writeFault();
  const f = await open(fault.driver);
  const queue = new CaptureQueue(f.replica);
  fault.interruptAfter(step);
  await expect(queue.confirm({ text: "Unsent" }, "one")).rejects.toThrow();
  const reopened = new CaptureQueue(await f.reopen());
  expect((await reopened.list()).map(({ id }) => id)).toEqual(step === 1 ? [] : ["one"]);
});

it("sign-out scrubs search data and exports captures before deleting the account", async () => {
  const { replica, manager } = await open();
  manager.registerUnsentWork(pendingCaptureWork);
  await catalog(replica, [{ ...page("p"), title: "Server title" }]);
  await replica.write((tx) => saveBody(tx, "p", body("xyzzysignedout")));
  const queue = new CaptureQueue(replica);
  await queue.confirm({ text: "Preserve my note" }, "one");
  await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
  let intent: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(manager, identity, {
    async load() {
      return intent;
    },
    async save(value) {
      intent = value;
    },
    async remove() {
      intent = null;
    },
  });
  await recovery.begin("sign_out", replica);
  expect(await queue.list()).toEqual([]);
  expect(await searchReplica(replica, "xyzzysignedout")).toEqual([]);
  await expect(queue.confirm({ text: "Too late" }, "two")).rejects.toThrow();
  expect(await recovery.finish()).toBe(false);
  expect(await searchReplica(replica, "xyzzysignedout")).toEqual([]);
  expect(await replica.read("SELECT id FROM replica_search_entries")).toEqual([]);
  expect(await replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'xyzzy'")).toEqual([]);
  expect(await replica.read("SELECT id FROM replica_search_data WHERE instr(hex(block), '78797A') > 0")).toEqual([]);
  expect(await recovery.deletionCounts()).toMatchObject({ notSent: 1, otherWork: false });
  await recovery.export(async (text) => {
    expect(JSON.parse(text.slice(text.indexOf("{")))).toMatchObject({ captures: [{ id: "one", input: { text: "Preserve my note" } }] });
    return true;
  }, String);
  expect(await recovery.getIntent()).toBeNull();
  const fresh = await manager.open(identity);
  try {
    expect(await new CaptureQueue(fresh).list()).toEqual([]);
  } finally {
    await fresh.close();
  }
});

it("replays a note after SIGKILL between confirmation and any send", async () => {
  const f = await open();
  await f.replica.close();
  const loader = fileURLToPath(new URL("../../../../packages/shared/node_modules/tsx/dist/loader.mjs", import.meta.url));
  const worker = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", loader, worker, f.root], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  expect(await once(child, "exit"), stderr).toEqual([null, "SIGKILL"]);
  const queue = new CaptureQueue(await f.reopen());
  const { sender, applied } = server();
  await queue.drain(sender);
  expect([...applied]).toEqual([["confirmed", "The process died after Add"]]);
  expect(await queue.list()).toEqual([]);
}, 45_000);

it("keeps a confirmed-not-applied capture editable and honours a persistent retry delay and backoff", async () => {
  const f = await open();
  let time = 10_000;
  let queue = new CaptureQueue(
    f.replica,
    () => true,
    () => time,
  );
  await queue.confirm({ text: "first" }, "one");
  await queue.confirm({ text: "second" }, "two");
  const calls: string[] = [];
  const sender: CaptureSender = {
    async send(note) {
      calls.push(note.clientId);
      return calls.length <= 2 ? { kind: "retry-later", retryAfterMs: calls.length === 1 ? 5_000 : 100 } : { kind: "applied" };
    },
  };
  expect(await queue.drain(sender)).toBe(15_000);
  expect(await queue.list()).toMatchObject([
    { id: "one", state: "queued", retryAt: 15_000 },
    { id: "two", state: "queued" },
  ]);
  queue = new CaptureQueue(
    await f.reopen(),
    () => true,
    () => time,
  );
  time = 14_999;
  expect(await queue.drain(sender)).toBe(15_000);
  expect(calls).toEqual(["one"]);
  time = 15_000;
  expect(await queue.drain(sender)).toBe(17_000);
  expect(await queue.edit("one", { text: "corrected" }, "unneeded")).toBe(true);
  expect(await queue.list()).toMatchObject([{ id: "one", clientId: "one", input: { text: "corrected" } }, { id: "two" }]);
  await queue.drain(sender);
  expect(calls).toEqual(["one", "one", "one", "two"]);
  expect(await queue.list()).toEqual([]);
});

it("reconfirm after a lost commit reply writes the latest input and preserves original destination", async () => {
  const fault = writeFault();
  const f = await open(fault.driver);
  const queue = new CaptureQueue(f.replica);
  await catalog(f.replica, []);
  fault.interruptAfter(2);
  await expect(queue.confirm({ text: "first draft" }, "stable")).rejects.toThrow();
  fault.interruptAfter(0);
  const reopened = await f.reopen();
  await reopened.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = ? WHERE key = 'sidebar'", [
      JSON.stringify({ ...sidebar, captureTargetPageId: "other" }),
    ]);
  });
  const clean = new CaptureQueue(reopened);
  await clean.confirm({ text: "corrected" }, "stable");
  expect(await clean.list()).toMatchObject([{ id: "stable", input: { text: "corrected" }, destination: { pageId: "target" } }]);
});

it("reconfirm preserves the payload of a capture already being sent", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  const original = { text: "Already sent", title: "Original title", url: "https://example.test/original" };
  await queue.confirm(original, "one");
  await queue.drain({
    async send() {
      await queue.confirm({ text: "Conflicting draft" }, "one");
      throw new Error("Reply lost");
    },
  });
  expect(await queue.list()).toMatchObject([{ id: "one", clientId: "one", state: "dispatching", input: original }]);
});

it("reconfirm preserves a queued capture awaiting a retry", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(
    replica,
    () => true,
    () => 10_000,
  );
  await queue.confirm({ text: "Retry this message" }, "one");
  expect(await queue.drain({ send: async () => ({ kind: "retry-later", retryAfterMs: 5_000 }) })).toBe(15_000);
  await queue.confirm({ text: "Conflicting draft" }, "one");
  expect(await queue.list()).toMatchObject([{ id: "one", clientId: "one", state: "queued", retryAt: 15_000, input: { text: "Retry this message" } }]);
});

it("reconfirm preserves the input under the new client ID after editing a refusal", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  await queue.confirm({ text: "First attempt" }, "one");
  const refused = server({ refuse: "one" });
  await queue.drain(refused.sender);
  expect(await queue.edit("one", { text: "Edited refusal" }, "replacement")).toBe(true);
  await queue.confirm({ text: "Conflicting draft" }, "one");
  expect(await queue.list()).toMatchObject([{ id: "one", clientId: "replacement", state: "queued", input: { text: "Edited refusal" } }]);
});

it("keeps a capture queued when capability discovery advertises capture but the command wire is absent", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(
    replica,
    () => true,
    () => 10_000,
  );
  const adapter = captureSender({ commands: { inboxCapture: true } });
  await queue.confirm({ text: "Keep locally" }, "one");
  expect(adapter.supported).toBe(false);
  await queue.drain(adapter);
  expect(await queue.list()).toMatchObject([{ id: "one", state: "queued", reason: "client_wire_unavailable", input: { text: "Keep locally" } }]);
});

it("keeps a refusal's reason and skips its id on every later drain until the note is edited", async () => {
  const { replica } = await open();
  const queue = new CaptureQueue(replica);
  await queue.confirm({ text: "refused" }, "one");
  await queue.confirm({ text: "other" }, "two");
  const calls: string[] = [];
  const sender: CaptureSender = {
    async send({ clientId }) {
      if (calls.includes(clientId)) throw new Error("Repeated a settled id");
      calls.push(clientId);
      return clientId === "one" ? { kind: "refused", reason: "destination_removed" } : { kind: "applied" };
    },
  };
  await queue.drain(sender);
  await queue.drain(sender);
  expect(calls).toEqual(["one", "two"]);
  expect(await queue.list()).toMatchObject([{ state: "refused", reason: "destination_removed", clientId: "one", input: { text: "refused" } }]);
  expect(await queue.edit("one", { text: "revised" }, "replacement")).toBe(true);
  await queue.drain(sender);
  expect(calls).toEqual(["one", "two", "replacement"]);
});

it("leaves an in-flight outcome unresolved if the account fences during send", async () => {
  const { replica } = await open();
  let active = true;
  const queue = new CaptureQueue(replica, () => active);
  await queue.confirm({ text: "in flight" }, "one");
  await queue.drain({
    async send() {
      active = false;
      return { kind: "applied" };
    },
  });
  expect(await replica.read("SELECT state, text FROM capture_queue")).toEqual([{ state: "dispatching", text: "in flight" }]);
});

it("includes captured notes in a corrupt replica's salvage export", async () => {
  const f = await open();
  f.manager.registerUnsentWork(pendingCaptureWork);
  await new CaptureQueue(f.replica).confirm({ text: "Surviving note" }, "one");
  await f.replica.close();
  const { open: openFile, readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { nodeSql } = await import("../storage/node-driver");
  const [partition] = await readdir(join(f.root, "accounts"));
  const directory = join(f.root, "accounts", partition!);
  const connection = await nodeSql.open(directory);
  const [table] = await connection.all<{ rootpage: number }>("SELECT rootpage FROM sqlite_schema WHERE name = 'download_pages'");
  const [config] = await connection.all<{ page_size: number }>("PRAGMA page_size");
  await connection.close();
  // Damage a separate table page while keeping the schema and capture page readable.
  const file = await openFile(join(directory, "replica.sqlite"), "r+");
  try {
    await file.write(Buffer.from([0]), 0, 1, (table!.rootpage - 1) * config!.page_size);
  } finally {
    await file.close();
  }
  const recovery = new AccountRecovery(f.manager, identity, {
    load: async () => null,
    save: async () => undefined,
    remove: async () => undefined,
  });
  let exported = "";
  expect(
    await recovery.exportBeforeDeletion(
      async (content) => {
        exported = content;
        return true;
      },
      (count) => `Unsent work: ${count}`,
    ),
  ).toBe(true);
  expect(exported).toContain("Unsent work: 1");
  expect(exported).toContain("Surviving note");
});

it.each([1, 2, 3, 4, 5, 6])("an interrupted drain at write %i replays without loss or duplicate application", async (step) => {
  const fault = writeFault();
  const f = await open(fault.driver);
  const queue = new CaptureQueue(f.replica);
  await queue.confirm({ text: "first" }, "one");
  await queue.confirm({ text: "second" }, "two");
  const { sender, applied } = server();
  fault.interruptAfter(step);
  await queue.drain(sender).catch(() => undefined);
  fault.interruptAfter(0);
  const reopened = new CaptureQueue(await f.reopen());
  await reopened.drain(sender);
  expect([...applied.entries()]).toEqual([
    ["one", "first"],
    ["two", "second"],
  ]);
  expect(await reopened.list()).toEqual([]);
});
