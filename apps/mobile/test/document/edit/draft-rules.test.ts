import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { uuid7 } from "../../../src/sync/outbox";
import { catalog, fixture, page, space } from "../../downloads/fixtures";
import { recheckDocumentGrant } from "./access-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const engineFor = (replica: Parameters<typeof SyncEngine.open>[0], transport: Partial<SyncTransport> = { supportsSidebarCommands: () => true }) =>
  SyncEngine.open(replica, { transport: transport as SyncTransport, digest: async () => new Uint8Array(32), randomBytes });

/** Drafts created on this iPad, confirmed by the catalog, with clocks the test moves. */
async function drafts(titles: string[]) {
  const root = makeTestTempDir("nibloft-draft-rules-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space()]);
  let wall = Date.now();
  let mono = 1_000;
  const open = () => new DocumentDrafts(f.replica, () => true, () => uuid7(randomBytes(16), wall), () => true, () => wall, () => mono);
  const store = open();
  const transport: Partial<SyncTransport> = { supportsSidebarCommands: () => true };
  const edits = new SidebarEdits(engineFor(f.replica, transport));
  const ids: string[] = [];
  for (const title of titles) {
    const id = randomUUID();
    ids.push(id);
    await edits.create({ id, workspaceId: "w", title, parentId: null, linkInParent: false });
    await store.save(id, `Typed in ${title}`);
  }
  await catalog(f.replica, [space(), ...ids.map((id) => page(id))], "2");
  await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
  return {
    f,
    ids,
    store,
    transport,
    /** The drafts of a relaunched app on the same replica: its sender has scheduled nothing. */
    open,
    advance(ms: number) {
      wall += ms;
      mono += ms;
    },
    skew(ms: number) {
      wall += ms;
    },
  };
}

describe("drafts", () => {
  it("retries a 408 from a proxy with the same IDs and shows no refusal", async () => {
    const { ids, store } = await drafts(["Note"]);
    const send = vi.fn().mockRejectedValueOnce(apiError(408, "<html>Request Timeout</html>")).mockResolvedValue(undefined);
    await store.flush(send, () => true);
    expect((await store.read(ids[0]!))?.issue).toBeUndefined();
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![2]).toEqual(send.mock.calls[0]![2]);
  });

  it("sends a newer draft in the same pass while an older one keeps failing with 500", async () => {
    const { ids, store, advance } = await drafts(["Older", "Newer"]);
    const [older, newer] = ids;
    const sent: string[] = [];
    const send = vi.fn(async (pageId: string) => {
      sent.push(pageId);
      if (pageId === older) throw apiError(500, { error: "internal" });
    });
    await store.flush(send, () => true);
    expect(sent).toEqual([older, newer]);
    await store.save(newer!, "Typed in Newer, and more");
    for (let i = 0; i < 3; i++) {
      advance(61_000);
      await store.flush(send, () => true);
    }
    expect(sent.filter((id) => id === newer)).toHaveLength(2);
    expect(sent.filter((id) => id === older).length).toBeGreaterThanOrEqual(3);
    expect((await store.read(older!))?.issue).toBeUndefined();
  });

  it("keeps a refused draft locked through catalog changes and Retry until the exact page grant returns", async () => {
    const { f, ids, store, transport } = await drafts(["Note"]);
    const [id] = ids;
    const send = vi.fn().mockRejectedValueOnce(new ConnectionError("api_error", { status: 404, serverCode: "not_found" })).mockResolvedValue(undefined);
    await store.flush(send, () => true);
    const restored = { ...page(id!), title: "Renamed" };
    expect(await store.read(id!)).toBeUndefined();
    await catalog(f.replica, [space(), restored], "3");
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(1);
    await store.retry(id!);
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(store.discard(id!)).rejects.toMatchObject({ code: "forbidden" });
    await recheckDocumentGrant(f.replica, restored, transport);
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![2]).toEqual(send.mock.calls[0]![2]);
  });

  it("shows unsupported_page_type as rejected and sends it again only after Retry", async () => {
    const { f, ids, store } = await drafts(["Note"]);
    const [id] = ids;
    const send = vi.fn().mockRejectedValueOnce(apiError(409, { error: "unsupported_page_type" })).mockResolvedValue(undefined);
    await store.flush(send, () => true);
    expect(await store.read(id!)).toMatchObject({ issue: "rejected" });
    await catalog(f.replica, [space(), { ...page(id!), title: "Renamed" }], "3");
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(1);
    await store.retry(id!);
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("shows a clock refusal as its own wait, keeps the text editable, and sends the same ID once the clocks agree", async () => {
    const { ids, store, advance } = await drafts(["Note"]);
    const [id] = ids;
    const send = vi.fn().mockRejectedValueOnce(apiError(409, { error: "document_clock_skew" })).mockResolvedValue(undefined);
    await store.flush(send, () => true);
    const waiting = await store.read(id!);
    expect(waiting).toMatchObject({ issue: "clock", text: "Typed in Note" });
    expect(waiting?.base).toBeDefined();
    // Typing goes on while the draft waits.
    await store.save(id!, "Typed in Note while waiting", waiting?.base);
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(1);
    advance(30_000);
    await store.flush(send, () => true);
    const sent = send.mock.calls.map((call) => call[2].map(({ id }: { id: string }) => id));
    // The refused row alone, again under its ID, then the row typed while waiting.
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).toHaveLength(1);
    expect(sent[2]).toHaveLength(1);
    expect(sent[2]).not.toEqual(sent[0]);
    expect((await store.read(id!))?.issue).toBeUndefined();
  });

  it("locks a clock-refused draft on access loss and resumes its wait only after the exact page grant returns", async () => {
    const { f, ids, store, advance, transport } = await drafts(["Note"]);
    const [id] = ids;
    const recovery = async () => (await engineFor(f.replica).readSidebarSnapshot()).tree.documentRecovery;
    const send = vi.fn().mockRejectedValueOnce(apiError(409, { error: "document_clock_skew" })).mockResolvedValue(undefined);
    await store.flush(send, () => true);
    expect(await store.read(id!)).toMatchObject({ issue: "clock", text: "Typed in Note", base: expect.any(Uint8Array) });
    // Still being sent: the sidebar's "couldn't be saved" list leaves it out.
    expect(await recovery()).toBeUndefined();
    // The page's owner makes this account a viewer, so the rows cannot be sent.
    await catalog(f.replica, [space(), { ...page(id!), role: "viewer" }], "3");
    for (let i = 0; i < 3; i++) {
      advance(10 * 60_000);
      store.sender.resume();
      await store.flush(send, () => true);
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(await store.read(id!)).toBeUndefined();
    await expect(store.discard(id!)).rejects.toMatchObject({ code: "forbidden" });
    expect(await recovery()).toBeUndefined();
    // Edit rights return: the wait shows again and the same ID is sent.
    await catalog(f.replica, [space(), page(id!)], "4");
    expect(await store.read(id!)).toBeUndefined();
    await recheckDocumentGrant(f.replica, page(id!), transport);
    expect(await store.read(id!)).toMatchObject({ issue: "clock" });
    store.sender.resume();
    await store.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![2]).toEqual(send.mock.calls[0]![2]);
    expect((await store.read(id!))?.issue).toBeUndefined();
    expect(await recovery()).toBeUndefined();
  });

  it("sends a draft an earlier launch left as soon as the sender is attached, and later saves 2 seconds after each", async () => {
    const { ids, open, advance } = await drafts(["Note"]);
    const store = open();
    const timers = new Set<{ run: () => void; at: number }>();
    let now = 0;
    const send = vi.fn(async () => undefined);
    store.sender.attach(
      { wire: { send }, online: () => true },
      {
        setTimeout: (run, ms) => {
          const timer = { run, at: now + ms };
          timers.add(timer);
          return timer;
        },
        clearTimeout: (handle) => timers.delete(handle as never),
      },
    );
    const run = async (to: number) => {
      for (;;) {
        const [next] = [...timers].filter(({ at }) => at <= to).sort((a, b) => a.at - b.at);
        if (!next) break;
        timers.delete(next);
        advance(next.at - now);
        now = next.at;
        next.run();
        await store.sender.settled();
      }
      advance(to - now);
      now = to;
    };
    // The first pass after attaching finds the draft that is already waiting.
    await run(0);
    expect(send).toHaveBeenCalledTimes(1);
    await store.save(ids[0]!, "Typed in Note, and later");
    await run(1_999);
    expect(send).toHaveBeenCalledTimes(1);
    await run(2_000);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
