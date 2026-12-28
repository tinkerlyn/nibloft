import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { startMobileGeneration } from "../../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../../server/test/helpers.ts";
import { ConnectionClient } from "../../../src/connection/client";
import { personColor } from "../../../src/document/live/presence";
import { authFrame, readFrame } from "../../../src/document/live/protocol";
import { HEARTBEAT, LiveRoom, PEERS_GRACE } from "../../../src/document/live/room";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { wsTransport } from "../../connection/ws-transport.mjs";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/**
 * The live room's client against the real server: it joins with the account's own connection (tokens, their renewal and
 * the account's end), over Node's `ws` in place of the native socket. The rooms' timers run on a clock the test moves;
 * sockets and the server run in real time, and every wait for them is on what they did.
 */

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const ok = (response) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const until = (check) => vi.waitFor(check, { timeout: 8_000, interval: 10 });
const sha256 = async (text) => new Uint8Array(createHash("sha256").update(text).digest());

async function fixture() {
  const local = await startConnectionServers({ collab: true });
  cleanup.push(local.close);
  const ca = readFileSync(local.caPath);
  const instance = local.instances[0];
  const { collab, db } = instance.app;
  const sqlite = db.$client;
  const owner = new Client(instance.app);
  owner.cookie = instance.cookie;
  const wall = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const mono = () => performance.now() + offset;
  const timers = new Set();
  const manual = {
    setTimeout: (run, ms) => {
      const timer = { run, at: mono() + ms };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.delete(timer),
  };
  const quiet = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Moves the clock and runs what comes due on the way, in its order. */
  async function advance(ms) {
    offset += ms;
    for (;;) {
      const [next] = [...timers].filter(({ at }) => at <= mono()).sort((a, b) => a.at - b.at);
      if (!next) return;
      timers.delete(next);
      next.run();
      await quiet();
    }
  }
  const workspaceId = ok(await owner.post("/api/workspaces", { name: "Notes" })).workspace.id;
  const page = async (title = "Journal") => {
    const id = await owner.createPage(workspaceId, title);
    ok(await owner.put(`/api/pages/${id}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }] } }));
    return id;
  };
  const connections = (pageId) => collab.documents.get(pageId)?.getConnectionsCount() ?? 0;
  const generation = () => sqlite.prepare("SELECT incarnation FROM sync_instance WHERE id = 1").get().incarnation;

  /** A person signed in on an iPad: their connection, and rooms as an account's slot would open them. */
  async function iPad(cookie, name, headers) {
    let catalog = { profiles: [], accounts: [] };
    const tokens = new Map();
    const { transport, sockets } = wsTransport(ca, { headers });
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => void (catalog = structuredClone(value)),
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(tokens.get(key) ?? null),
        write: async (key, value) => void tokens.set(key, structuredClone(value)),
        remove: async (key) => void tokens.delete(key),
      },
      transport: local.transport,
      socketTransport: transport,
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      clock: () => ({ elapsedMs: mono(), wallMs: Date.now(), bootId: "live-room" }),
    });
    const profile = await client.connectServer(instance.issuer);
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
    const state = { online: true, readable: true, generation: undefined };
    const refresh = vi.fn(async () => undefined);
    const services = {
      access: async () => (state.readable ? { generation: state.generation ?? generation() } : undefined),
      discovery: () => ({ path: profile.descriptor.operations.documents.livePath, presence: true }),
      online: () => state.online,
      connect: async (path, options) => (await client.pinAccount(identity)).openSocket(path, options),
      user: () => ({ name, color: personColor(identity.userId) }),
      digest: sha256,
      randomBytes: (length) => new Uint8Array(randomBytes(length)),
      refresh,
      timers: manual,
      clock: mono,
      jitter: () => 0.5,
    };
    /** A page in a pane. `doc`: the editing document, where the person edits. */
    function open(pageId, doc) {
      const room = new LiveRoom(pageId, services, () => true, () => {});
      const read = vi.fn((lacks) => lacks?.());
      const pane = room.join({ shows: () => true, read, ...(doc && { doc: () => doc, edits: () => true }) });
      cleanup.push(() => room.destroy());
      return { room, pane, read, names: () => pane.peers().map((peer) => peer.name) };
    }
    /** The newest of `count` sockets was admitted, as this iPad knows, and its presence is out. */
    async function joined(pageId, count = 1) {
      await until(() => expect(sockets).toHaveLength(count));
      await until(() => expect(sockets.at(-1).received.some((bytes) => readFrame(pageId, bytes)?.type === "authenticated")).toBe(true));
      await until(() => expect(connections(pageId)).toBeGreaterThan(0));
      await advance(1_000);
    }
    return { client, identity, tokens, sockets, state, refresh, open, joined, live: () => sockets.filter((socket) => socket.open) };
  }
  const member = await inviteUser(instance.app, owner, { name: "Writer", email: "writer@example.test", password: "writer-password" });
  ok(await owner.put(`/api/workspaces/${workspaceId}/members`, { userId: await member.id(), role: "editor" }));
  return { ca, instance, collab, sqlite, owner, member, workspaceId, page, iPad, advance, connections, generation };
}

/** The editing document of the iPad, as its session builds it: what the server stored. */
function editingDoc(f, pageId) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, f.sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId).state);
  cleanup.push(() => doc.destroy());
  return doc;
}
const refOf = (doc) => {
  const [paragraph] = doc.getXmlFragment("default").toArray();
  return Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(paragraph, 0, -1))).toString("base64");
};

it("shows two people to each other, with a caret where one of them edits, and asks for a read when the page changes", async () => {
  const f = await fixture();
  const id = await f.page();
  const [writer, reader] = [await f.iPad(f.member.cookie, "Writer"), await f.iPad(f.instance.cookie, "Owner")];
  const doc = editingDoc(f, id);
  const editor = writer.open(id, doc);
  const viewer = reader.open(id);
  await writer.joined(id);
  await reader.joined(id);
  // The read view cannot tell what it lacks, so it reads once it is connected; the editor asked the room and lacks nothing.
  expect(viewer.read).toHaveBeenCalledOnce();
  await until(() => expect([editor.names(), viewer.names()]).toEqual([["Owner"], ["Writer"]]));
  expect(editor.read.mock.results.every(({ value }) => value === false)).toBe(true);
  expect(viewer.pane.peers()[0].color).toBe(personColor(writer.identity.userId));

  const states = () => [...f.collab.documents.get(id).awareness.getStates().values()];
  expect(states().some((state) => "cursor" in state)).toBe(false);
  const point = { block: refOf(doc), offset: 2 };
  editor.pane.select({ from: point, to: point }, true);
  await f.advance(200);
  await until(() => expect(states().find(({ user }) => user.name === "Writer").cursor).toBeDefined());
  const { cursor } = states().find(({ user }) => user.name === "Writer");
  const room = f.collab.documents.get(id);
  const at = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.head), room);
  expect([at.type.toString(), at.index]).toEqual(["Hello", 2]);
  // Only the person who edits has a caret, and it goes with the keyboard's focus.
  viewer.pane.select({ from: point, to: point }, true);
  editor.pane.select({ from: point, to: point }, false);
  await f.advance(200);
  await until(() => expect(states().some((state) => "cursor" in state)).toBe(false));

  editor.read.mockClear();
  viewer.read.mockClear();
  const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "From elsewhere" }] }] };
  ok(await f.owner.post(`/api/pages/${id}/content`, { content }));
  await until(() => expect(viewer.read).toHaveBeenCalled());
  await until(() => expect(editor.read.mock.results.some(({ value }) => value === true)).toBe(true));
  expect(doc.getXmlFragment("default").toString(), "a frame of the room is never applied").not.toContain("elsewhere");

  editor.pane.close();
  await until(() => expect(viewer.names()).toEqual([]));
  await until(() => expect(f.connections(id)).toBe(1));
});

it("keeps a connection and the names through heartbeats, and comes back with a renewed token without dropping them", async () => {
  const f = await fixture();
  const id = await f.page();
  const [writer, reader] = [await f.iPad(f.member.cookie, "Writer"), await f.iPad(f.instance.cookie, "Owner")];
  const [a, b] = [writer.open(id), reader.open(id)];
  await writer.joined(id);
  await reader.joined(id);
  await until(() => expect([a.names(), b.names()]).toEqual([["Owner"], ["Writer"]]));
  for (let beat = 0; beat < 5; beat++) {
    const sent = [writer, reader].map(({ sockets }) => sockets[0].received.length);
    await f.advance(HEARTBEAT);
    await until(() => expect([writer, reader].every(({ sockets }, index) => sockets[0].received.length > sent[index])).toBe(true));
  }
  expect([a.names(), b.names()]).toEqual([["Owner"], ["Writer"]]);
  expect(writer.sockets).toHaveLength(1);

  // The access token runs out: the server ends the connection, and the next one brings a new token.
  const names = vi.fn(() => a.names());
  a.pane.subscribe(names);
  const token = [...writer.tokens.values()][0].accessToken;
  f.sqlite.prepare("UPDATE mobile_device_sessions SET access_expires_at = 0 WHERE user_id = ?").run(writer.identity.userId);
  f.collab.mobileAccess.revalidate(false);
  await until(() => expect(writer.sockets[0].closed).toEqual({ code: 4000, reason: "access_token_expired" }));
  await writer.joined(id, 2);
  await until(() => expect(b.names()).toEqual(["Writer"]));
  expect(a.names()).toEqual(["Owner"]);
  expect(names).not.toHaveBeenCalled();
  expect([...writer.tokens.values()][0].accessToken).not.toBe(token);
});

it("is refused without a valid token and with a cookie, and does not try again blindly", async () => {
  const f = await fixture();
  const id = await f.page();
  const { transport } = wsTransport(f.ca);
  const url = `${f.instance.issuer.replace("https", "wss")}/collab?device=1`;
  const refusal = (token) =>
    new Promise((resolve) => {
      let reason;
      const socket = transport(url, {
        open: () => socket.send(authFrame(id, token)),
        message: (bytes) => (reason = readFrame(id, bytes)),
        closed: (event) => resolve({ reason, event }),
      });
    });
  const rest = `${f.generation()}.${"0".repeat(32)}`;
  const denied = { reason: { type: "denied", reason: "bad_token" }, event: { code: 4403, reason: "bad_token" } };
  expect(await refusal("")).toEqual(denied);
  expect(await refusal(`nm_at_${"A".repeat(43)}.${rest}`)).toEqual(denied);

  const guest = await f.iPad(f.member.cookie, "Writer", { cookie: "nibloft_session=anything" });
  const { read } = guest.open(id);
  await until(() => expect(guest.sockets[0]?.closed).toEqual({ code: 4401, reason: "mixed_credentials" }));
  await f.advance(10 * 60_000);
  expect(guest.sockets).toHaveLength(1);
  expect(read).not.toHaveBeenCalled();
  expect(f.connections(id)).toBe(0);
});

it("comes back after each way the server or the network ends a connection", async () => {
  const f = await fixture();
  const id = await f.page();
  const writer = await f.iPad(f.member.cookie, "Writer");
  const { read } = writer.open(id);
  const again = async (count, wait) => {
    await until(() => expect(writer.live()).toHaveLength(0));
    await f.advance(wait);
    await writer.joined(id, count);
    // A connection that lasted starts the back-off afresh.
    await f.advance(31_000);
  };
  await writer.joined(id);
  await f.advance(31_000);

  // Lost without a close frame: after the back-off.
  writer.sockets[0].drop();
  await until(() => expect(writer.live()).toHaveLength(0));
  await f.advance(900);
  expect(writer.sockets).toHaveLength(1);
  await again(2, 200);

  // The room was reset, or the page moved: the page and the catalog are read again too.
  read.mockClear();
  f.collab.discardDocumentRoom(id);
  await until(() => expect(writer.sockets[1].closed).toEqual({ code: 4000, reason: "revalidate" }));
  expect(read).toHaveBeenCalled();
  expect(writer.refresh).toHaveBeenCalledOnce();
  await again(3, 1_100);

  // A restore: the iPad joins with the new generation once its catalog has it.
  const before = f.generation();
  writer.state.generation = before;
  f.sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
  startMobileGeneration(f.sqlite, join(f.instance.dataDir, "nibloft.db"));
  f.collab.mobileAccess.revalidate();
  await until(() => expect(writer.sockets[2].closed).toEqual({ code: 4000, reason: "mobile_generation_changed" }));
  await until(() => expect(writer.refresh).toHaveBeenCalledTimes(2));
  await f.advance(1_100);
  await until(() => expect(writer.sockets[3]?.closed).toEqual({ code: 4403, reason: "mobile_generation_changed" }));
  writer.state.generation = undefined;
  await again(5, 2_100);
});

it("waits a minute when it signed in to the room too often", async () => {
  const f = await fixture();
  const id = await f.page();
  const writer = await f.iPad(f.member.cookie, "Writer");
  // The server lets a session in 24 times a minute: another copy of the app used that up.
  const { transport } = wsTransport(f.ca);
  const { accessToken } = [...writer.tokens.values()][0];
  for (let count = 0; count < 24; count++) {
    await new Promise((resolve) => {
      const socket = transport(`${f.instance.issuer.replace("https", "wss")}/collab?device=1`, {
        open: () => socket.send(authFrame(id, `${accessToken}.${f.generation()}.${count.toString(16).padStart(32, "0")}`)),
        message: () => {
          socket.close();
          resolve();
        },
        closed: resolve,
      });
    });
  }
  writer.open(id);
  await until(() => expect(writer.sockets[0]?.closed).toEqual({ code: 4403, reason: "retry_in_60" }));
  await f.advance(59_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(writer.sockets).toHaveLength(1);
  await f.advance(1_500);
  await writer.joined(id, 2);
});

it("leaves a page that is taken away, and the account's rooms end with its sign-out", async () => {
  const f = await fixture();
  const id = await f.page();
  const [writer, reader] = [await f.iPad(f.member.cookie, "Writer"), await f.iPad(f.instance.cookie, "Owner")];
  const [a, b] = [writer.open(id), reader.open(id)];
  await writer.joined(id);
  await reader.joined(id);
  await until(() => expect([a.names(), b.names()]).toEqual([["Owner"], ["Writer"]]));

  ok(await f.owner.delete(`/api/workspaces/${f.workspaceId}/members/${writer.identity.userId}`));
  f.collab.mobileAccess.revalidate();
  await until(() => expect(writer.sockets[0].closed).toEqual({ code: 4000, reason: "document_unavailable" }));
  await until(() => expect(b.names()).toEqual([]));
  expect(writer.refresh).toHaveBeenCalled();
  // The iPad learns of it, and leaves for good; the names it saw are gone at once.
  writer.state.readable = false;
  a.room.changed();
  await until(() => expect(a.names()).toEqual([]));
  await f.advance(5 * 60_000);
  expect(writer.sockets).toHaveLength(1);

  await reader.client.signOut(reader.identity);
  await until(() => expect(f.connections(id)).toBe(0));
  await f.advance(5 * 60_000);
  expect(reader.sockets).toHaveLength(1);
});

it("leaves in the background and comes back with the app, and forgets the names of a lost connection", async () => {
  const f = await fixture();
  const id = await f.page();
  const [writer, reader] = [await f.iPad(f.member.cookie, "Writer"), await f.iPad(f.instance.cookie, "Owner")];
  const [a, b] = [writer.open(id), reader.open(id)];
  await writer.joined(id);
  await reader.joined(id);
  await until(() => expect([a.names(), b.names()]).toEqual([["Owner"], ["Writer"]]));

  writer.state.online = false;
  a.room.changed();
  expect(a.names()).toEqual([]);
  await until(() => expect(b.names()).toEqual([]));
  await f.advance(5 * 60_000);
  expect(writer.sockets).toHaveLength(1);
  writer.state.online = true;
  a.room.wake();
  await writer.joined(id, 2);
  await until(() => expect([a.names(), b.names()]).toEqual([["Owner"], ["Writer"]]));

  // Offline: the names go after a few seconds, unless a new connection brings them again.
  const refused = vi.spyOn(f.collab.mobileAccess, "open").mockImplementation((socket) => void socket.close(4429, "server_busy"));
  writer.live()[0].drop();
  await until(() => expect(writer.live()).toHaveLength(0));
  expect(a.names()).toEqual(["Owner"]);
  await f.advance(PEERS_GRACE);
  expect(a.names()).toEqual([]);
  await until(() => expect(refused).toHaveBeenCalled());
});
