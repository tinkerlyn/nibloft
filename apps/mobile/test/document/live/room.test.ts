import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { SocketClosed } from "../../../src/connection/socket";
import type { LiveServices, LiveTarget } from "../../../src/document/live/room";
import { CARET_INTERVAL, closeAction, CONNECT_TIMEOUT, HEARTBEAT, LiveRoom, PEERS_GRACE, SETTLE_DELAY } from "../../../src/document/live/room";
import { LiveRooms, ROOMS } from "../../../src/document/live/rooms";
import { awarenessFrame, readFrame, type AwarenessEntry } from "../../../src/document/live/protocol";
import { manualTime } from "../edit/session-fixture";

/** When a live room connects, what it sends and what ends it, with stand-in sockets on a clock the test moves. */

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

const frame = (page: string, ...parts: (number | Uint8Array)[]) =>
  Uint8Array.from([page.length, ...new TextEncoder().encode(page), ...parts.flatMap((part) => (typeof part === "number" ? [part] : [part.length, ...part]))]);
const text = (value: string) => new TextEncoder().encode(value);

function setup() {
  const time = manualTime();
  const state = {
    online: true,
    presence: true,
    discovery: true,
    access: { generation: "g" } as { generation: string } | undefined,
    token: "token-1",
  };
  const sockets: { page: string; sent: Uint8Array[]; open: boolean; message: (bytes: Uint8Array) => void; end: (event: SocketClosed) => void; rejected?: string }[] = [];
  const services: LiveServices = {
    access: vi.fn(async () => state.access),
    discovery: () => (state.discovery ? { path: "/collab?device=1", presence: state.presence } : undefined),
    online: () => state.online,
    connect: vi.fn(async (_path, live) => {
      const hello = await live.hello(state.token);
      const page = new TextDecoder().decode(hello.subarray(1, 1 + hello[0]!));
      const socket = { page, sent: [hello], open: true, message: live.message, rejected: live.rejected, end: (event: SocketClosed) => {
        socket.open = false;
        live.closed(event);
      } };
      sockets.push(socket);
      return { send: (bytes: Uint8Array) => void socket.sent.push(bytes), close: () => void (socket.open = false) };
    }),
    user: () => ({ name: "Me", color: "#123456" }),
    digest: async (value) => Uint8Array.from(value.slice(0, 7), (character) => character.charCodeAt(0)),
    randomBytes: (length) => new Uint8Array(length).fill(7),
    refresh: vi.fn(async () => undefined),
    timers: time.timers,
    clock: time.now,
    jitter: () => 0.5,
  };
  const target = (more: Partial<LiveTarget> = {}): LiveTarget & { read: ReturnType<typeof vi.fn> } => ({ shows: () => true, read: vi.fn(), ...more }) as never;
  const room = (page = "p") => {
    const made = new LiveRoom(page, services, () => true, () => {});
    stops.push(() => made.destroy());
    return made;
  };
  const last = () => sockets.at(-1)!;
  const authenticate = () => last().message(frame(last().page, 2, 2, text("readonly")));
  const open = () => sockets.filter((socket) => socket.open).length;
  /** The states this iPad sent as its presence, on the newest socket. */
  const presence = () =>
    last().sent.flatMap((bytes) => {
      const read = readFrame(last().page, bytes);
      return read?.type === "awareness" ? read.entries : [];
    }) as AwarenessEntry[];
  return { time, state, services, sockets, target, room, last, authenticate, open, presence };
}
const person = (page: string, clientId: number, name: string) => awarenessFrame(page, clientId, 1, JSON.stringify({ user: { name, color: "#16a34a" } }));

describe("a closed connection", () => {
  it("is followed by what the server's table says", () => {
    const table: [number, string, string | undefined, ReturnType<typeof closeAction>][] = [
      [0, "", undefined, "again"],
      [0, "signed_out", undefined, "stop"],
      [1000, "", undefined, "again"],
      [1001, "", undefined, "again"],
      [1006, "", undefined, "again"],
      [1009, "", undefined, "stop"],
      [1012, "", undefined, "again"],
      [4000, "access_token_expired", undefined, "token"],
      [4000, "session_ended", undefined, "token"],
      [4000, "session_expired", undefined, "unavailable"],
      [4000, "session_revoked", undefined, "unavailable"],
      [4000, "document_unavailable", undefined, "unavailable"],
      [4000, "mobile_generation_changed", undefined, "refresh"],
      [4000, "revalidate", undefined, "refresh"],
      [4205, "Reset Connection", undefined, "refresh"],
      [4401, "mixed_credentials", undefined, "stop"],
      [4401, "unauthorized", undefined, "stop"],
      [4403, "bad_token", "bad_token", "token"],
      [4403, "permission-denied", "document_unavailable", "unavailable"],
      [4403, "permission-denied", "mobile_generation_changed", "refresh"],
      [4403, "retry_in_60", "retry_in_60", "minute"],
      [4403, "permission-denied", "something new", "again"],
      [4429, "server_busy", undefined, "again"],
      [4429, "retry_in_60", undefined, "minute"],
    ];
    for (const [code, reason, denied, action] of table) expect([code, reason, denied, closeAction({ code, reason }, denied)]).toEqual([code, reason, denied, action]);
  });

  it("opens the next one with a renewed token at once, and backs off when that does not help", async () => {
    const f = setup();
    f.room().join(f.target());
    await f.time.quiet();
    f.last().end({ code: 4403, reason: "bad_token" });
    await f.time.advance(0);
    expect(f.sockets.map(({ rejected }) => rejected)).toEqual([undefined, "token-1"]);
    const opened = async (ms: number) => {
      const before = f.sockets.length;
      await f.time.advance(ms);
      return f.sockets.length - before;
    };
    // Refused again and again: twice as long each time, up to a minute.
    for (const wait of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      f.last().end({ code: 4403, reason: "bad_token" });
      expect([await opened(wait - 1), await opened(1)]).toEqual([0, 1]);
    }
    // A connection that lasted starts afresh.
    f.authenticate();
    await f.time.advance(30_000);
    f.last().end({ code: 1006, reason: "" });
    expect([await opened(999), await opened(1)]).toEqual([0, 1]);
  });

  it("is given up when nobody answers", async () => {
    const f = setup();
    f.room().join(f.target());
    await f.time.advance(CONNECT_TIMEOUT - 1);
    expect(f.open()).toBe(1);
    await f.time.advance(1);
    expect(f.open()).toBe(0);
    await f.time.advance(1_000);
    expect(f.sockets).toHaveLength(2);
    // An admitted one is not.
    f.authenticate();
    await f.time.advance(CONNECT_TIMEOUT * 3);
    expect(f.sockets).toHaveLength(2);
  });

  it("is not tried again after a refusal for good, until the app returns", async () => {
    const f = setup();
    const room = f.room();
    room.join(f.target());
    await f.time.quiet();
    f.last().end({ code: 0, reason: "signed_out" });
    await f.time.advance(3_600_000);
    expect(f.sockets).toHaveLength(1);
    room.wake();
    await f.time.quiet();
    expect(f.sockets).toHaveLength(2);
    // A minute's wait the server asked for stands even then.
    f.last().end({ code: 4429, reason: "retry_in_60" });
    room.wake();
    await f.time.advance(59_999);
    expect(f.sockets).toHaveLength(2);
    await f.time.advance(1);
    expect(f.sockets).toHaveLength(3);
  });
});

describe("what is sent", () => {
  it("sends nothing before the page shows and its access is known", async () => {
    const f = setup();
    let shows = false;
    f.state.access = undefined;
    const room = f.room();
    const pane = room.join(f.target({ shows: () => shows }));
    await f.time.advance(60_000);
    expect(f.services.access).not.toHaveBeenCalled();
    shows = true;
    pane.update();
    await f.time.advance(60_000);
    expect(f.services.access).toHaveBeenCalled();
    expect(f.services.connect).not.toHaveBeenCalled();
    f.state.access = { generation: "g" };
    room.changed();
    await f.time.quiet();
    expect(f.sockets).toHaveLength(1);
    // The token, the generation and the nonce, in the first frame alone; no name until the room is open to it.
    expect(f.last().sent).toEqual([frame("p", 2, 0, text(`token-1.g.${"07".repeat(16)}`))]);
    f.authenticate();
    await f.time.advance(SETTLE_DELAY - 1);
    expect(f.presence()).toEqual([]);
    await f.time.advance(1);
    expect(f.presence().map(({ state }) => state)).toEqual([{ user: { name: "Me", color: "#123456" } }]);
  });

  it("renews its presence, reads access again with it, and leaves when access is gone or was given anew", async () => {
    const f = setup();
    f.room().join(f.target());
    await f.time.quiet();
    f.authenticate();
    await f.time.advance(SETTLE_DELAY);
    await f.time.advance(HEARTBEAT * 3);
    expect(f.presence().map(({ clock }) => clock)).toEqual([1, 2, 3, 4]);
    // A restore: it joins again with the new generation.
    f.state.access = { generation: "h" };
    await f.time.advance(HEARTBEAT);
    expect([f.sockets.length, f.open()]).toEqual([2, 1]);
    expect(new TextDecoder().decode(f.last().sent[0])).toContain(".h.");
    f.authenticate();
    f.last().message(person("p", 5, "Ada"));
    // The time this iPad may show the page offline ran out, without a commit or a word from the server.
    f.state.access = undefined;
    await f.time.advance(HEARTBEAT);
    expect([f.sockets.length, f.open()]).toEqual([2, 0]);
  });

  it("keeps an idle connection open where the server relays no presence, and says no name there", async () => {
    const f = setup();
    f.state.presence = false;
    f.room().join(f.target());
    await f.time.quiet();
    f.authenticate();
    await f.time.advance(120_000);
    // The server closes a connection that is silent for 60 seconds, and takes four of these a minute.
    expect(f.last().sent.slice(1)).toEqual(Array.from({ length: 4 }, () => frame("p", 3)));
  });

  it("sends the caret where the person edits, at most five times a second, and takes it back with the focus", async () => {
    const f = setup();
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("Hello")]);
    doc.getXmlFragment("default").insert(0, [paragraph]);
    const block = Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(paragraph, 0, -1))).toString("base64");
    const at = (offset: number) => ({ from: { block, offset }, to: { block, offset } });
    let edits = true;
    const room = f.room();
    const pane = room.join(f.target({ doc: () => doc, edits: () => edits }));
    pane.select(at(1), true);
    await f.time.quiet();
    f.authenticate();
    // The editing document asks the room what it lacks; the reply says what the server holds.
    expect(readFrame("p", f.last().sent[1]!)).toEqual({ type: "vector", clocks: new Map([[doc.clientID, 7]]) });
    f.last().message(frame("p", 0, 0, Y.encodeStateVector(doc)));
    expect(f.presence()).toHaveLength(1);
    const offsets = () =>
      f.presence().map(({ state }) => {
        const { cursor } = state as { cursor?: { head: object } };
        return cursor && Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.head), doc)!.index;
      });
    for (let step = 0; step < 20; step++) {
      pane.select(at(step % 6), true);
      await f.time.advance(50);
    }
    expect(f.presence().length).toBeLessThanOrEqual(1 + 1_000 / CARET_INTERVAL);
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBe(19 % 6);

    // Typed, but not on the server yet: the caret stays where it was until the room says that the text came.
    (paragraph.get(0) as Y.XmlText).insert(5, "!");
    pane.select(at(6), true);
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBe(1);
    const update = Y.encodeStateAsUpdate(doc);
    f.last().message(Uint8Array.from([...frame("p", 0, 2), update.length, ...update]));
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBe(6);

    pane.select(at(6), false);
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBeUndefined();
    pane.select(at(2), true);
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBe(2);
    // The page takes no edits any more, as for a viewer.
    edits = false;
    pane.update();
    await f.time.advance(CARET_INTERVAL);
    expect(offsets().at(-1)).toBeUndefined();
  });
});

describe("what is received", () => {
  it("asks for a read, applies nothing, and knows its own edits when they come back", async () => {
    const f = setup();
    const doc = new Y.Doc();
    doc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
    const target = f.target({ doc: () => doc });
    f.room().join(target);
    const reader = f.target();
    f.room().join(reader);
    await f.time.quiet();
    f.sockets[0]!.message(frame("p", 2, 2, text("readonly")));
    f.sockets[1]!.message(frame("p", 2, 2, text("readonly")));
    // The read view cannot say what it lacks: it reads once for what it missed.
    expect([target.read.mock.calls.length, reader.read.mock.calls.length]).toEqual([0, 1]);
    const send = (update: Uint8Array) => f.sockets[0]!.message(Uint8Array.from([...frame("p", 0, 2), update.length, ...update]));
    send(Y.encodeStateAsUpdate(doc));
    expect(target.read.mock.lastCall![0]()).toBe(false);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(other);
    other.getXmlFragment("default").delete(0, 1);
    send(Y.encodeStateAsUpdate(other, before));
    expect(target.read.mock.lastCall![0]()).toBe(true);
    other.getXmlFragment("default").insert(0, [new Y.XmlElement("divider")]);
    send(Y.encodeStateAsUpdate(other, before));
    expect(target.read.mock.lastCall![0]()).toBe(true);
    expect(doc.getXmlFragment("default").toString()).toBe("<paragraph></paragraph>");
    // The session read it.
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    expect(target.read.mock.lastCall![0]()).toBe(false);
    // A frame this iPad cannot read changes nothing.
    f.sockets[0]!.message(Uint8Array.of(1, 112, 1, 9));
    expect(f.open()).toBe(2);
  });

  it("keeps the names over a short break, and forgets them after a longer one and at once in the background", async () => {
    const f = setup();
    const room = f.room();
    const pane = room.join(f.target());
    const changed = vi.fn();
    pane.subscribe(changed);
    const names = () => pane.peers().map(({ name }) => name);
    await f.time.quiet();
    f.authenticate();
    f.last().message(person("p", 5, "Ada"));
    f.last().message(person("p", 6, "Ben"));
    expect(names()).toEqual(["Ada", "Ben"]);
    changed.mockClear();
    f.last().end({ code: 1006, reason: "" });
    await f.time.advance(1_000);
    f.authenticate();
    f.last().message(person("p", 6, "Ben"));
    expect(changed).not.toHaveBeenCalled();
    await f.time.advance(SETTLE_DELAY);
    expect(names()).toEqual(["Ben"]);
    // No new connection: the names go.
    f.state.access = undefined;
    f.last().end({ code: 1006, reason: "" });
    await f.time.advance(PEERS_GRACE);
    expect(names()).toEqual([]);

    f.state.access = { generation: "g" };
    room.wake();
    await f.time.quiet();
    f.authenticate();
    f.last().message(person("p", 6, "Ben"));
    expect(names()).toEqual(["Ben"]);
    f.state.online = false;
    room.changed();
    expect([names(), f.open()]).toEqual([[], 0]);
    // What a closed socket still delivers is not heard.
    f.last().message(person("p", 7, "Cy"));
    expect(names()).toEqual([]);
  });

  it("reads the page and the catalog again when the server says that they changed", async () => {
    const f = setup();
    const target = f.target({ doc: () => new Y.Doc() });
    f.room().join(target);
    await f.time.quiet();
    f.authenticate();
    f.last().end({ code: 4000, reason: "revalidate" });
    expect(target.read).toHaveBeenCalledOnce();
    expect(f.services.refresh).toHaveBeenCalledOnce();
    await f.time.advance(1_000);
    f.last().end({ code: 4000, reason: "document_unavailable" });
    expect(f.services.refresh).toHaveBeenCalledTimes(2);
    await f.time.advance(59_999);
    expect(f.sockets).toHaveLength(2);
    await f.time.advance(1);
    expect(f.sockets).toHaveLength(3);
  });
});

describe("an account's rooms", () => {
  function rooms(f: ReturnType<typeof setup>) {
    let commit: (event: { changes: { table: string }[] }) => void = () => {};
    const watched = { stopped: false };
    const replica = {
      readSnapshot: async () => f.state.access,
      subscribe: (listener: typeof commit) => {
        commit = listener;
        return () => void (watched.stopped = true);
      },
    };
    const live = new LiveRooms(replica as never, f.services);
    stops.push(() => live.destroy());
    return { live, watched, commit: (table: string) => commit({ changes: [{ table }] }) };
  }

  it("shares one connection between the panes of a page, and closes it with the last", async () => {
    const f = setup();
    const { live } = rooms(f);
    const [first, second] = [live.open("p", f.target())!, live.open("p", f.target())!];
    await f.time.quiet();
    expect(f.sockets).toHaveLength(1);
    first.close();
    first.close();
    expect(f.open()).toBe(1);
    second.close();
    expect(f.open()).toBe(0);
  });

  it("opens no more than the server admits, and gives a free place to a page that waited", async () => {
    const f = setup();
    const { live } = rooms(f);
    const panes = Array.from({ length: ROOMS + 1 }, (_, index) => live.open(`page-${index}`, f.target())!);
    await f.time.quiet();
    expect(f.sockets.map(({ page }) => page)).toEqual(["page-0", "page-1", "page-2", "page-3"]);
    panes[1]!.close();
    await f.time.quiet();
    expect(f.last().page).toBe("page-4");
    expect(f.open()).toBe(ROOMS);
  });

  it("closes when a commit ends the page's access, and with the account", async () => {
    const f = setup();
    const { live, watched, commit } = rooms(f);
    const pane = live.open("p", f.target())!;
    await f.time.quiet();
    f.authenticate();
    f.last().message(person("p", 5, "Ada"));
    f.state.access = undefined;
    commit("document_updates");
    await f.time.quiet();
    expect(f.open()).toBe(1);
    commit("sync_frames");
    await f.time.quiet();
    expect([f.open(), pane.peers()]).toEqual([0, []]);
    f.state.access = { generation: "g" };
    commit("sync_recovery");
    await f.time.quiet();
    expect(f.open()).toBe(1);
    live.destroy();
    expect([f.open(), watched.stopped, live.open("p", f.target())]).toEqual([0, true, undefined]);
    live.wake();
    await f.time.advance(600_000);
    expect(f.open()).toBe(0);
  });
});
