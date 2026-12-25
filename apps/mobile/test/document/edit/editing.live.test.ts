import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { SocketClosed } from "../../../src/connection/socket";
import { DocumentEditing } from "../../../src/document/edit/editing";
import { LIVE_READ_DELAY, PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { blockText, type Delivery } from "../../../src/document/input/protocol";
import { readFrame } from "../../../src/document/live/protocol";
import { page } from "../../downloads/fixtures";
import { author, world } from "./session-fixture";
import { ViewModel } from "./view";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/** An open page's live room together with its editing session, on a real replica, with stand-in sockets. */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const utf8 = (text: string) => [...new TextEncoder().encode(text)];

async function setup() {
  const w = await world(cleanup);
  const web = author();
  cleanup.push(async () => web.destroy());
  w.server.web("p", web.append("alpha"));
  const d = await w.launch();
  await d.download("p");
  const requests: string[] = [];
  const sockets: { open: boolean; sent: Uint8Array[]; message(bytes: Uint8Array): void }[] = [];
  const editing = new DocumentEditing(
    {
      replica: d.replica,
      drafts: d.drafts,
      downloads: { holdForEditing: () => () => undefined },
      wire: {
        changes: async (generation, documents, beforeSend) => {
          beforeSend.checkAtDispatch?.();
          requests.push("changes");
          return w.server.changes(generation, documents);
        },
        snapshot: async (pageId, generation, stateVector, beforeSend) => {
          beforeSend.checkAtDispatch?.();
          requests.push("snapshot");
          return w.server.snapshotAt(pageId, generation, stateVector);
        },
      },
      available: d.alive,
      active: () => true,
      newId: w.newId,
      tracking: { user: { id: "ipad", name: "iPad" }, now: w.time.real },
      timers: w.time.timers,
      clock: w.time.now,
    },
    undefined,
    {
      discovery: () => ({ path: "/collab?device=1", presence: true }),
      online: () => true,
      connect: async (_path, live) => {
        const socket = {
          open: true,
          sent: [await live.hello("token")],
          message: live.message,
          end: (event: SocketClosed) => live.closed(event),
        };
        sockets.push(socket);
        return { send: (bytes) => void socket.sent.push(bytes), close: () => void (socket.open = false) };
      },
      user: () => ({ name: "iPad", color: "#16a34a" }),
      digest: async () => new Uint8Array(6),
      randomBytes: (length) => new Uint8Array(length),
      timers: w.time.timers,
      clock: w.time.now,
    },
  );
  cleanup.push(async () => editing.destroy());
  let view: ViewModel | undefined;
  const pane = editing.open("p", (delivery: Delivery) => {
    if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
    else view?.receive(delivery);
  });
  const room = editing.joinEditor("p", pane)!;
  await w.time.advance(0);
  const socket = () => sockets.at(-1)!;
  /** The room says that the page changed, and with it the server's copy. */
  const changed = (update: Uint8Array) => {
    w.server.web("p", update);
    socket().message(Uint8Array.from([1, ...utf8("p"), 0, 2, ...length(update), ...update]));
  };
  const length = (bytes: Uint8Array) => (bytes.length < 128 ? [bytes.length] : [(bytes.length % 128) + 128, Math.floor(bytes.length / 128)]);
  return { w, d, web, editing, pane, room, requests, sockets, socket, changed, text: () => view!.blocks.map(blockText), view: () => view! };
}

it("reads an open page soon after its room says that it changed, and never for the iPad's own typing", async () => {
  const f = await setup();
  expect(f.pane.session.state).toEqual({ status: "open", readOnly: null });
  expect(f.sockets).toHaveLength(1);
  f.socket().message(Uint8Array.from([1, ...utf8("p"), 2, 2, 8, ...utf8("readonly")]));
  await f.w.time.advance(PROBE_INTERVAL);
  f.requests.length = 0;
  f.changed(f.web.append("beta"));
  await f.w.time.advance(LIVE_READ_DELAY - 1);
  expect([f.requests, f.text()]).toEqual([[], ["alpha"]]);
  await f.w.time.advance(1);
  await f.w.time.advance(0);
  expect([f.requests, f.text()]).toEqual([["snapshot"], ["alpha", "beta"]]);

  // The iPad types; its update comes back from the room.
  const [first] = f.view().blocks;
  f.pane.receive({ type: "edits", revision: f.view().revision, edits: [{ sequence: 1, edit: { type: "insert", at: { block: first!.ref, offset: 5 }, text: "!" } }] });
  await f.w.time.advance(0);
  const updates = (await f.d.replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE origin = 'local'")).map(({ bytes }) => bytes);
  expect(updates.length).toBeGreaterThan(0);
  f.requests.length = 0;
  for (const update of updates) f.changed(update);
  await f.w.time.advance(LIVE_READ_DELAY);
  expect(f.requests).toEqual([]);
});

it("sends a caret only while the page takes edits, and leaves the room when access or the account ends", async () => {
  const f = await setup();
  f.socket().message(Uint8Array.from([1, ...utf8("p"), 2, 2, 8, ...utf8("readonly")]));
  await f.w.time.advance(1_000);
  const states = () =>
    f.socket().sent.flatMap((bytes) => {
      const frame = readFrame("p", bytes);
      return frame?.type === "awareness" ? frame.entries.map(({ state }) => Object.keys(state as object)) : [];
    });
  const point = { block: f.view().blocks[0]!.ref, offset: 2 };
  f.room.select({ from: point, to: point }, true);
  await f.w.time.advance(200);
  expect(states()).toEqual([["user"], ["user", "cursor"]]);
  // Made a viewer: the page still shows, read-only.
  await f.d.publish({ frames: [{ ...page("p"), role: "viewer" }] });
  await f.w.time.advance(200);
  expect(states().at(-1)).toEqual(["user"]);
  // The page is taken away.
  await f.d.publish({ frames: [] });
  await f.w.time.advance(0);
  expect(f.socket().open).toBe(false);
  const count = f.sockets.length;
  await f.w.time.advance(120_000);
  expect(f.sockets).toHaveLength(count);
  // The account ends: no room is opened any more.
  f.editing.destroy();
  expect(f.editing.joinEditor("p", f.pane)).toBeUndefined();
  expect(f.sockets.filter(({ open }) => open)).toEqual([]);
});

it("reads the read view's page in turn with the sessions', inside their share of the requests", async () => {
  const f = await setup();
  await f.w.time.advance(PROBE_INTERVAL);
  const at: number[] = [];
  const readAgain = vi.fn(async () => void at.push(f.w.time.now()));
  await f.d.publish({ frames: [page("p"), page("q")] });
  const reader = f.editing.joinReader("q", readAgain)!;
  await f.w.time.advance(0);
  expect(f.sockets).toHaveLength(2);
  const [editorSocket, readerSocket] = f.sockets;
  const change = (id: string) => Uint8Array.from([1, ...utf8(id), 0, 2, 2, 0, 0]);
  f.requests.length = 0;
  for (let second = 0; second < 60; second++) {
    f.changed(f.web.append(`line ${second}`));
    editorSocket!.message(change("p"));
    readerSocket!.message(change("q"));
    await f.w.time.advance(1_000);
  }
  expect(readAgain.mock.calls.length).toBeGreaterThanOrEqual(4);
  expect(readAgain.mock.calls.length + f.requests.length).toBeLessThanOrEqual(10);
  reader.close();
  expect(readerSocket!.open).toBe(false);
  const calls = readAgain.mock.calls.length;
  await f.w.time.advance(60_000);
  expect(readAgain).toHaveBeenCalledTimes(calls);
});
