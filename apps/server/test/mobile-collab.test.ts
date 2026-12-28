import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { IncomingMessage, MessageType } from "@hocuspocus/server";
import { MOBILE_CLIENT_ID, mobileDocumentSnapshotSchema, type PageRole } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import * as encoding from "lib0/encoding";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { createSession } from "../src/auth/sessions.js";
import { hashToken } from "../src/auth/tokens.js";
import { CONTENT_FIELD, contentSearchText, encodeContent } from "../src/collab.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions, teamMembers, teams, workspaceOwnership } from "../src/db/schema.js";
import { createMobileCollabAccess, DEVICE_COLLAB_LIMITS } from "../src/mobile/collab-access.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { s256 } from "../src/oauth.js";
import { patchPolicy, readPolicy, workspaceScope } from "../src/policy.js";
import { createUser } from "../src/users.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, ORIGIN, PATH, REDIRECT, signInDevice, VERIFIER, type TokenPair } from "./mobile-session-helpers.js";

const DOCS = "/api/mobile/v1/documents";
const DEVICE_PATH = "/collab?device=1";
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let space: string;
let page: string;
let incarnation: string;
let url: string;
let initial: TokenPair;
const cleanup: Array<() => void> = [];

const scalar = <T>(query: string, ...args: string[]) =>
  app.db.$client
    .prepare(query)
    .pluck()
    .get(...args) as T;
const history = () => scalar<number>("SELECT count(*) FROM page_snapshots WHERE page_id = ?", page);
const persisted = () => app.db.$client.prepare("SELECT content_state, updated_at, updated_by FROM pages WHERE id = ?").get(page);
const body = (doc: Y.Doc) => doc.getXmlFragment(CONTENT_FIELD);
const encode = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc));
const text = (doc: Y.Doc) => body(doc).toString();

function append(doc: Y.Doc, value: string) {
  const block = new Y.XmlElement("paragraph");
  block.insert(0, [new Y.XmlText(value)]);
  body(doc).insert(body(doc).length, [block]);
}

function updateId() {
  const time = Date.now().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomBytes(2).toString("hex").slice(1)}-8000-${randomBytes(6).toString("hex")}`;
}

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function setGrant(userId: string, role: PageRole, pageId = page) {
  app.db.insert(pagePermissions).values({ pageId, userId, role }).run();
}

async function newGuest(pageId: string) {
  const guest = new Client(app);
  const user = await createUser(app.db, { name: "Guest", email: `${randomUUID()}@example.test`, password: "example-password", role: "guest", locale: "en" });
  guest.cookie = `nibloft_session=${createSession(app.db, user.id).token}`;
  setGrant(user.id, "viewer", pageId);
  return guest;
}

function newMember() {
  return inviteUser(app, owner, { name: "Member", email: `${randomUUID()}@example.test`, password: "example-password" });
}

function grantGroup(userId: string, pageId = page, role: PageRole = "viewer") {
  const groupId = randomUUID();
  app.db.insert(groups).values({ id: groupId, name: "Live readers" }).run();
  app.db.insert(groupMembers).values({ groupId, userId }).run();
  app.db.insert(pageGroupPermissions).values({ pageId, groupId, role }).run();
  return groupId;
}

async function readSnapshot(accessToken = initial.access_token) {
  return mobileDocumentSnapshotSchema.parse(ok(await anon.request("GET", `${DOCS}/snapshot?id=${page}`, undefined, bearer(accessToken))));
}

function connect(
  options: {
    access?: string;
    generation?: string;
    browser?: Client;
    browserPath?: boolean;
    origin?: string;
    authorization?: string;
    path?: string;
    nonce?: string;
    id?: string;
    doc?: Y.Doc;
    presence?: boolean;
    sessionAwareness?: boolean;
  } = {},
) {
  const { access, browser, browserPath, id = page, generation = incarnation, nonce = randomBytes(16).toString("hex"), doc = new Y.Doc() } = options;
  // Implement the public wire formula independently of the server.
  if (access) doc.clientID = 2 ** 32 + createHash("sha256").update(`${access}:${nonce}`).digest().readUIntBE(0, 6);
  let sendFrame: (bytes: Uint8Array) => void;
  let isOpen: () => boolean;
  let closed: { code: number; reason: string } | undefined;
  class Socket extends WebSocket {
    constructor(address: string, protocols?: string | string[]) {
      super(address, protocols, {
        headers: {
          ...(browser ? { cookie: browser.cookie } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.authorization ? { authorization: options.authorization } : {}),
        },
      });
      sendFrame = (bytes) => this.send(bytes);
      isOpen = () => this.readyState === WebSocket.OPEN;
      this.on("error", () => {});
      this.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
    }
  }
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: url + (options.path ?? (access && !browserPath ? DEVICE_PATH : "/collab")),
    WebSocketPolyfill: Socket,
    delay: 60_000,
  });
  let result: string | undefined;
  let scope: string | undefined;
  const syncStatus: number[] = [];
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: id,
    document: doc,
    token: access ? `${access}.${generation}.${nonce}` : "session",
    ...(options.presence === false ? { awareness: null } : {}),
    sessionAwareness: options.sessionAwareness,
    onAuthenticated: (event) => (scope = event.scope),
    onSynced: ({ state }) => {
      if (state) result ??= "synced";
    },
    onAuthenticationFailed: ({ reason }) => (result ??= reason),
    onMessage: ({ message }) => {
      message.readVarString();
      const type = message.readVarUint();
      if (type === MessageType.SyncStatus) syncStatus.push(message.readVarUint());
    },
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    provider.destroy();
    websocketProvider.destroy();
    doc.destroy();
  };
  cleanup.push(stop);
  provider.attach();
  return {
    doc,
    provider,
    syncStatus,
    scope: () => scope,
    outcome: async () => {
      await vi.waitFor(() => expect(result ?? closed?.reason).toBeDefined(), { timeout: 1500 });
      return result ?? closed?.reason;
    },
    close: async (timeout = 1500) => {
      await vi.waitFor(() => expect(closed).toBeDefined(), { timeout });
      return closed;
    },
    send: (bytes: Uint8Array) => sendFrame(bytes),
    isOpen: () => isOpen(),
    stop,
  };
}

function device(access = initial.access_token, options: Parameters<typeof connect>[0] = {}) {
  return connect({ access, ...options });
}

function awarenessFrame(address: string, clientId: number, value: unknown, clock = 5000) {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 1);
  encoding.writeVarUint(update, clientId);
  encoding.writeVarUint(update, clock);
  encoding.writeVarString(update, JSON.stringify(value));
  const frame = encoding.createEncoder();
  encoding.writeVarString(frame, address);
  encoding.writeVarUint(frame, MessageType.Awareness);
  encoding.writeVarUint8Array(frame, encoding.toUint8Array(update));
  return encoding.toUint8Array(frame);
}

function frame(address: string, type: number, write?: (bytes: encoding.Encoder) => void) {
  const bytes = encoding.createEncoder();
  encoding.writeVarString(bytes, address);
  encoding.writeVarUint(bytes, type);
  write?.(bytes);
  return encoding.toUint8Array(bytes);
}

function auth(address: string, token: string) {
  return frame(address, MessageType.Auth, (bytes) => {
    encoding.writeVarUint(bytes, 0);
    encoding.writeVarString(bytes, token);
  });
}

function sync(address: string, step: number, bytes: Uint8Array) {
  return frame(address, MessageType.Sync, (message) => {
    encoding.writeVarUint(message, step);
    encoding.writeVarUint8Array(message, bytes);
  });
}

function token(access = initial.access_token, nonce = randomBytes(16).toString("hex")) {
  return `${access}.${incarnation}.${nonce}`;
}

function roomFrames() {
  const received: { type: number; step?: number }[] = [];
  app.collab.configuration.extensions.push({
    async beforeHandleMessage({ context, update }) {
      if (!context.device) return;
      const message = new IncomingMessage(update);
      message.readVarString();
      const type = message.readVarUint();
      received.push({ type, step: type === MessageType.Sync || type === MessageType.SyncReply ? message.readVarUint() : undefined });
    },
  });
  return received;
}

async function rawDevice(path = DEVICE_PATH, address?: string) {
  const ws = new WebSocket(url + path, { headers: address ? { "x-forwarded-for": address } : undefined });
  const frames: Buffer[] = [];
  let closed: { code: number; reason: string } | undefined;
  ws.on("message", (bytes: Buffer) => frames.push(bytes));
  ws.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
  ws.on("error", () => {});
  cleanup.push(() => ws.terminate());
  await Promise.race([once(ws, "open"), once(ws, "close")]);
  return {
    ws,
    frames,
    closeEvent: () => closed,
    async closed() {
      await vi.waitFor(() => expect(closed).toBeDefined(), { timeout: 1500 });
      return closed;
    },
  };
}

function fakeSocket() {
  return { close: vi.fn(), send: vi.fn(), once: vi.fn(), terminate: vi.fn(), readyState: 1 };
}

function authOutcome(bytes: Buffer) {
  const message = new IncomingMessage(bytes);
  message.readVarString();
  expect(message.readVarUint()).toBe(MessageType.Auth);
  expect(message.readVarUint()).toBe(2);
  expect(message.readVarString()).toBe("readonly");
}

async function admitRaw(client: Awaited<ReturnType<typeof rawDevice>>, access = initial.access_token) {
  client.ws.send(auth(page, token(access)));
  await vi.waitFor(() => expect(client.frames.length).toBeGreaterThan(0), { timeout: 3000 });
  authOutcome(client.frames[0]);
}

async function capacityCredentials() {
  const template = app.db.select().from(deviceSessions).get()!;
  const credentials: string[] = [];
  const accounts = Math.ceil((DEVICE_COLLAB_LIMITS.server + 1) / DEVICE_COLLAB_LIMITS.account);
  for (let i = 0; i < accounts; i++) {
    const user = await createUser(app.db, {
      name: "Reader",
      email: `${randomUUID()}@example.test`,
      password: "example-password",
      role: "member",
      locale: "en",
    });
    setGrant(user.id, "viewer");
    for (let j = 0; j < DEVICE_COLLAB_LIMITS.account / DEVICE_COLLAB_LIMITS.session; j++) {
      const access = `nm_at_${randomBytes(32).toString("base64url")}`;
      app.db
        .insert(deviceSessions)
        .values({ ...template, id: randomUUID(), userId: user.id, accessHash: hashToken(access) })
        .run();
      credentials.push(access);
    }
  }
  return credentials;
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  initial = await signInDevice(anon, owner);
  space = await owner.personalWorkspace();
  page = await owner.createPage(space, "Live Document");
  incarnation = scalar("SELECT incarnation FROM sync_instance WHERE id = 1");
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  url = address.replace("http:", "ws:");
});

afterEach(async () => {
  for (const stop of cleanup.splice(0)) stop();
  await app.close();
  await vi.waitFor(() => expect(app.collab.documents.size).toBe(0));
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("matches browser admission for roles, groups, guests, row-only shares, locks, trash and typed pages", { timeout: 15_000 }, async () => {
  const database = ok(await owner.post("/api/databases", { workspaceId: space, title: "Rows" })).database.id;
  const row = ok(await owner.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
  const trashed = await owner.createPage(space, "Trashed");
  expect((await owner.delete(`/api/pages/${trashed}`)).statusCode).toBe(200);
  ok(await owner.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const typed = ok(await owner.post("/api/pages", { workspaceId: space, title: "Notebook", pageType: "notebook" })).page.id;
  const member = await newMember();
  const memberId = await member.id();
  const memberToken = (await signInDevice(anon, member)).access_token;
  const guest = await newGuest(page);
  const guestToken = (await signInDevice(anon, guest)).access_token;
  const rowGuest = await newGuest(row);
  const rowToken = (await signInDevice(anon, rowGuest)).access_token;

  async function parity(label: string, browser: Client, access: string, allowed: boolean, id = page) {
    const web = connect({ browser, id });
    const native = device(access, { id });
    expect(await web.outcome(), label).toEqual(allowed ? "synced" : expect.not.stringMatching(/^synced$/));
    expect(await native.outcome(), label).toEqual(allowed ? "synced" : expect.stringMatching(/^(document_unavailable|session_revoked)$/));
    if (allowed) expect(native.scope(), label).toBe("readonly");
    web.stop();
    native.stop();
  }

  await parity("workspace owner", owner, initial.access_token, true);
  await parity("no access", member, memberToken, false);
  for (const role of ["viewer", "commenter", "editor"] as const) {
    ok(await owner.put(`/api/pages/${page}/shares`, { userId: memberId, role }));
    await parity(role, member, memberToken, true);
  }
  expect((await owner.delete(`/api/pages/${page}/shares/${memberId}`)).statusCode).toBe(200);
  grantGroup(memberId);
  await parity("group member", member, memberToken, true);
  await parity("page guest", guest, guestToken, true);
  // The owner of the space can switch guests off (policy.ts) and on again: the phone and the browser agree both times.
  const owners = workspaceScope(app.db, space);
  patchPolicy(app.db, owners, readPolicy(app.db, owners).revision, { features: { guests: false }, reason: "test" });
  await parity("page guest where guests are off", guest, guestToken, false);
  patchPolicy(app.db, owners, readPolicy(app.db, owners).revision, { features: { guests: null }, reason: "test" });
  await parity("page guest where guests are on again", guest, guestToken, true);
  await parity("row-only guest", rowGuest, rowToken, true, row);
  await parity("row-only guest on database", rowGuest, rowToken, false, database);
  await parity("owner on trashed page", owner, initial.access_token, false, trashed);
  await parity("owner on typed page", owner, initial.access_token, false, typed);
  app.db.$client.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(page);
  await parity("owner on locked Document", owner, initial.access_token, true);
  const guestLive = device(guestToken);
  expect(await guestLive.outcome()).toBe("synced");
  ok(await owner.put("/api/admin/settings", { allowGuests: false }));
  expect(await guestLive.close()).toEqual({ code: 4000, reason: "session_revoked" });
  await parity("guest disabled", guest, guestToken, false);
});

it("closes a live guest room when its owner's guest policy PATCH takes effect", async () => {
  const guest = await newGuest(page);
  const pair = await signInDevice(anon, guest);
  const reader = device(pair.access_token);
  const member = device();
  expect(await reader.outcome()).toBe("synced");
  expect(await member.outcome()).toBe("synced");

  const accountId = await owner.id();
  const key = ok(await owner.post("/api/admin/machine-keys", {
    name: "Policy",
    scope: { kind: "instance" },
    actions: ["policy:write"],
  }));
  const patch = (body: object, version: number) => anon.request("PATCH", `/api/machine/v1/accounts/${accountId}/policy`, body, {
    ...bearer(key.secret), "if-match": `"${version}"`,
  });
  ok(await patch({ limits: { historyDays: 30 } }, 0));
  expect(reader.isOpen()).toBe(true);

  ok(await patch({ features: { guests: false } }, 1));
  expect(await reader.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(member.isOpen()).toBe(true);

  ok(await patch({ features: { guests: null } }, 2));
  expect(await device(pair.access_token).outcome()).toBe("synced");
});

it("closes revoked team document rooms and keeps the same user's independent rooms online", async () => {
  const browser = await newMember();
  const userId = await browser.id();
  const personal = await browser.createPage(await browser.personalWorkspace(), "Independent document");
  const otherSpace = ok(await owner.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const shared = await owner.createPage(otherSpace, "Independent shared document");
  setGrant(userId, "viewer", shared);
  app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(page, shared);
  app.db.insert(teams).values({ id: "team", name: "Example team" }).run();
  app.db.insert(teamMembers).values({ teamId: "team", userId, role: "member" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: space, teamId: "team" }).run();
  grantGroup(userId, page, "editor");
  const { access_token } = await signInDevice(anon, browser);
  const webTeam = connect({ browser });
  const nativeTeam = device(access_token);
  const webPersonal = connect({ browser, id: personal });
  const nativePersonal = device(access_token, { id: personal });
  const webShared = connect({ browser, id: shared });
  const otherReader = connect({ browser: owner });
  for (const room of [webTeam, nativeTeam, webPersonal, nativePersonal, webShared, otherReader]) expect(await room.outcome()).toBe("synced");
  expect(webShared.scope()).toBe("read-write");

  const key = ok(await owner.post("/api/admin/machine-keys", {
    name: "Team admin", scope: { kind: "team", id: "team" }, actions: ["members:write"],
  }));
  let admitWrite!: () => void;
  let resumeWrite!: () => void;
  const admitted = new Promise<void>((resolve) => (admitWrite = resolve));
  const paused = new Promise<void>((resolve) => (resumeWrite = resolve));
  const open = app.collab.openDirectConnection.bind(app.collab);
  const delayed = vi.spyOn(app.collab, "openDirectConnection").mockImplementationOnce(async (...args) => {
    const connection = await open(...args);
    admitWrite();
    await paused;
    return connection;
  });
  const pendingWrite = browser.put(`/api/pages/${page}/content`, { markdown: "Pending edit" });
  try {
    await admitted;
    const removed = await anon.request("DELETE", `/api/machine/v1/teams/team/members/${userId}`, undefined, bearer(key.secret));
    expect(removed.statusCode).toBe(204);
  } finally {
    resumeWrite();
    delayed.mockRestore();
  }
  expect((await pendingWrite).statusCode).toBe(404);
  expect(await webTeam.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await nativeTeam.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(await webShared.close()).toEqual({ code: 4000, reason: "revalidate" });
  const reopened = connect({ browser, id: shared });
  expect(await reopened.outcome()).toBe("synced");
  expect(reopened.scope()).toBe("readonly");
  for (const room of [webPersonal, nativePersonal, otherReader]) expect(room.isOpen()).toBe(true);
  expect(await device(access_token).outcome()).toBe("document_unavailable");
  expect(await connect({ browser }).outcome()).toBe("permission-denied");

  const draft = new Y.Doc();
  append(draft, "Offline edit");
  const updates = [{ id: updateId(), update: encode(draft).toString("base64url") }];
  draft.destroy();
  const send = (id: string) => anon.post(`${DOCS}/updates`, { id, incarnation, updates }, bearer(access_token));
  const refused = await send(page);
  expect(refused.statusCode).toBe(404);
  expect(refused.body).toBe((await send("missing")).body);
  expect(ok(await owner.get(`/api/pages/${page}/content`)).markdown).not.toMatch(/Pending edit|Offline edit/);
});

it("refuses stale generations, unknown and ended credentials, mixed credentials and foreign origins", async () => {
  expect(await device(initial.access_token, { generation: "0".repeat(32) }).outcome()).toBe("mobile_generation_changed");
  expect(await device("invalid").outcome()).toBe("bad_token");
  expect(await device(initial.access_token, { browser: owner }).close()).toEqual({ code: 4401, reason: "mixed_credentials" });
  expect(await device(initial.access_token, { authorization: "Basic eDp5" }).close()).toEqual({ code: 4401, reason: "mixed_credentials" });
  expect(await device(initial.access_token, { path: "/collab?ignored=1&device=%31&device=0" }).outcome()).toBe("synced");
  expect(await device(initial.access_token, { browser: owner, browserPath: true }).outcome()).toBe("mixed_credentials");
  expect(await device(initial.access_token, { origin: "https://other.example.test" }).close()).toEqual({ code: 4401, reason: "unauthorized" });
  expect(await connect({ browser: owner }).outcome()).toBe("synced");
  app.db.$client.prepare("UPDATE mobile_device_sessions SET access_expires_at = ?").run(Date.now() - 10);
  expect(await device().outcome()).toBe("access_token_expired");
  ok(await anon.post("/api/oauth/revoke", { token: initial.refresh_token }));
  expect(await device().outcome()).toBe("session_revoked");
  const marked = await signInDevice(anon, owner);
  app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ?, revoke_reason = 'user_revoked' WHERE revoked_at IS NULL").run(Date.now());
  expect(await device(marked.access_token).outcome()).toBe("session_revoked");
  expect(await connect({ browser: owner }).outcome()).toBe("synced");
});

it("starts from the S07 body and streams browser edits and peer device receipts", async () => {
  ok(await owner.put(`/api/pages/${page}/content`, { markdown: "Stored version" }));
  const snapshot = await readSnapshot();
  const clean = new Y.Doc();
  Y.applyUpdate(clean, Buffer.from(snapshot.update, "base64url"));
  ok(await owner.put(`/api/pages/${page}/content`, { markdown: "Updated since the snapshot" }));
  const newer = await readSnapshot();
  const native = device(initial.access_token, { doc: clean, sessionAwareness: true });
  const web = connect({ browser: owner });
  expect(await native.outcome()).toBe("synced");
  expect(await web.outcome()).toBe("synced");
  expect(newer.revision).not.toBe(snapshot.revision);
  expect(encode(clean)).toEqual(Buffer.from(newer.update, "base64url"));

  append(web.doc, "Live browser edit");
  await vi.waitFor(() => expect(text(clean)).toContain("Live browser edit"));

  const peer = await signInDevice(anon, owner);
  const edit = new Y.Doc();
  cleanup.push(() => edit.destroy());
  Y.applyUpdate(edit, encode(clean));
  const vector = Y.encodeStateVector(edit);
  append(edit, "Committed iPad edit");
  ok(
    await anon.post(
      `${DOCS}/updates`,
      {
        id: page,
        incarnation,
        updates: [{ id: updateId(), update: Buffer.from(Y.encodeStateAsUpdate(edit, vector)).toString("base64url") }],
      },
      bearer(peer.access_token),
    ),
  );

  await vi.waitFor(() => expect(encode(clean)).toEqual(encode(edit)));
  await vi.waitFor(() => expect(encode(web.doc)).toEqual(encode(edit)));
  expect((await readSnapshot()).sequence).not.toBe(snapshot.sequence);
});

it("refuses device writes in both SyncStep2 and Update without dirtying the room or changing history", async () => {
  const frames = roomFrames();
  const baseline = new Y.Doc();
  cleanup.push(() => baseline.destroy());
  append(baseline, "Stored version");
  const { state, json } = encodeContent(baseline);
  const bodyText = contentSearchText(app.db, json);
  app.db.$client
    .prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?")
    .run(state, JSON.stringify(json), bodyText, page);
  const before = persisted();
  const local = new Y.Doc();
  append(local, "Unsent local edit at join");
  const native = device(initial.access_token, { doc: local });
  expect(await native.outcome()).toBe("synced");
  const queries = () => frames.filter(({ type }) => type === MessageType.QueryAwareness);
  native.send(frame(page, MessageType.QueryAwareness));
  await vi.waitFor(() => expect(queries()).toHaveLength(1));
  expect(encode(app.collab.documents.get(page)!)).toEqual(state);
  expect(history()).toBe(0);
  append(native.doc, "Unsent device edit");
  native.send(sync(page, 1, encode(native.doc)));
  native.send(frame(page, MessageType.QueryAwareness));
  await vi.waitFor(() => expect(queries()).toHaveLength(2));
  expect(native.syncStatus).toEqual([]);
  expect(app.collab.debouncer.isDebounced(`onStoreDocument-${page}`)).toBe(false);
  expect(persisted()).toEqual(before);
  expect(history()).toBe(0);

  const web = connect({ browser: owner });
  expect(await web.outcome()).toBe("synced");
  expect(encode(web.doc)).toEqual(state);
  expect(history()).toBe(1);
  append(native.doc, "Live device edit");
  native.send(frame(page, MessageType.QueryAwareness));
  await vi.waitFor(() => expect(queries()).toHaveLength(3));
  expect(frames.filter(({ step }) => step !== undefined)).toEqual([{ type: MessageType.Sync, step: 0 }]);
  expect(encode(web.doc)).toEqual(state);
  expect(encode(app.collab.documents.get(page)!)).toEqual(state);
  expect(persisted()).toEqual(before);
  expect(history()).toBe(1);
});

it.each([
  ["access_expires_at", "access_token_expired"],
  ["expires_at", "session_expired"],
  ["absolute_expires_at", "session_expired"],
])("closes a quiet device at %s and refuses reconnect", async (column, reason) => {
  app.db.$client.prepare(`UPDATE mobile_device_sessions SET ${column} = ?`).run(Date.now() + 700);
  const native = device(initial.access_token, { presence: false });
  expect(await native.outcome()).toBe("synced");
  expect(await native.close()).toEqual({ code: 4000, reason });
  expect(await device().outcome()).toBe(reason);
});

it("closes rotated and revoked sessions promptly and admits the refreshed token", async () => {
  const native = device();
  expect(await native.outcome()).toBe("synced");
  const rotated = ok(
    await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: initial.refresh_token,
      refresh_request_id: randomBytes(32).toString("base64url"),
    }),
  ) as TokenPair;
  expect(await native.close()).toEqual({ code: 4000, reason: "session_ended" });
  expect(await device().outcome()).toBe("bad_token");

  const fresh = device(rotated.access_token);
  expect(await fresh.outcome()).toBe("synced");
  const info = ok(await anon.request("GET", PATH + "/current", undefined, bearer(rotated.access_token)));
  expect((await anon.request("DELETE", PATH + "/" + info.session.id, undefined, bearer(rotated.access_token))).statusCode).toBe(204);
  expect(await fresh.close()).toEqual({ code: 4000, reason: "session_revoked" });
  expect(await device(rotated.access_token).outcome()).toBe("session_revoked");
});

it.each(["disable", "delete"])("closes a socket when actions %s its account", async (action) => {
  const member = await newMember();
  const id = await member.id();
  setGrant(id, "viewer");
  const access = (await signInDevice(anon, member)).access_token;
  const native = device(access);
  expect(await native.outcome()).toBe("synced");
  const res =
    action === "disable"
      ? await owner.patch(`/api/admin/users/${id}`, { disabled: true })
      : await member.request("DELETE", "/api/auth/me", { password: "example-password" });
  expect(res.statusCode, res.body).toBeLessThan(300);
  expect(await native.close()).toMatchObject({ code: 4000 });
  expect(await device(access).outcome()).toMatch(/^(session_revoked|bad_token)$/);
});

it("revalidates share and group removal, grants below viewer, moves and ancestor trash", async () => {
  const member = await newMember();
  const id = await member.id();
  const access = (await signInDevice(anon, member)).access_token;
  setGrant(id, "editor");
  let native = device(access);
  expect(await native.outcome()).toBe("synced");

  // A downgrade to the lowest grant still reads the room.
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: id, role: "viewer" }));
  expect(await device(access).outcome()).toBe("synced");
  expect(native.isOpen()).toBe(true);
  expect((await owner.delete(`/api/pages/${page}/shares/${id}`)).statusCode).toBe(200);
  expect(await native.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(await device(access).outcome()).toBe("document_unavailable");

  const groupId = grantGroup(id);
  native = device(access);
  expect(await native.outcome()).toBe("synced");
  expect((await owner.delete(`/api/admin/groups/${groupId}/members/${id}`)).statusCode).toBe(200);
  expect(await native.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(await device(access).outcome()).toBe("document_unavailable");

  const parent = await owner.createPage(space, "Inherited grant");
  setGrant(id, "viewer", parent);
  const child = await owner.createPage(space, "Child", parent);
  native = device(access, { id: child });
  expect(await native.outcome()).toBe("synced");
  const privateParent = await owner.createPage(space, "Private parent");
  ok(await owner.post(`/api/pages/${child}/move`, { parentId: privateParent }));
  expect(await native.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await device(access, { id: child }).outcome()).toBe("document_unavailable");
  ok(await owner.post(`/api/pages/${child}/move`, { parentId: parent }));
  native = device(access, { id: child });
  expect(await native.outcome()).toBe("synced");
  expect((await owner.delete(`/api/pages/${parent}`)).statusCode).toBe(200);
  expect(await native.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await device(access, { id: child }).outcome()).toBe("document_unavailable");
  ok(await owner.post(`/api/pages/${parent}/restore`));
  expect(await device(access, { id: child }).outcome()).toBe("synced");
});

it.each(["out-of-band grant loss", "trash during load"])("ends an admission on %s before the room sends awareness", async (change) => {
  const member = await newMember();
  const id = await member.id();
  const access = (await signInDevice(anon, member)).access_token;
  setGrant(id, "viewer");
  const web = connect({ browser: owner });
  expect(await web.outcome()).toBe("synced");
  web.provider.setAwarenessField("user", { name: "Browser" });
  const room = app.collab.documents.get(page)!;
  await vi.waitFor(() => expect(room.awareness.getStates().get(web.doc.clientID)?.user.name).toBe("Browser"));

  let finishLoading!: (document: typeof room) => void;
  const loading = new Promise<typeof room>((resolve) => (finishLoading = resolve));
  app.collab.loadingDocuments.set(page, loading);
  const native = device(access);
  let sawBrowser = false;
  native.provider.awareness!.on("change", () => {
    sawBrowser ||= native.provider.awareness!.getStates().has(web.doc.clientID);
  });
  try {
    await vi.waitFor(() => expect(native.scope()).toBe("readonly"));
    if (change === "out-of-band grant loss") {
      app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(page, id);
    } else {
      ok(await owner.delete(`/api/pages/${page}`));
      expect(await native.close()).toEqual({ code: 4000, reason: "revalidate" });
    }
  } finally {
    app.collab.loadingDocuments.delete(page);
    finishLoading(room);
  }
  if (change === "out-of-band grant loss") expect(await native.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(sawBrowser).toBe(false);
  // The trash also resets the browser sockets carrying the page (collab.closePages); a grant lost out of band doesn't.
  if (change === "out-of-band grant loss") expect(web.isOpen()).toBe(true);
  else await vi.waitFor(() => expect(web.isOpen()).toBe(false));
});

it("closes a device transport when the browser lock route resets the room", async () => {
  const native = device();
  expect(await native.outcome()).toBe("synced");
  ok(await owner.patch(`/api/pages/${page}`, { locked: true }));
  expect(await native.close()).toEqual({ code: 4000, reason: "revalidate" });
  const reopened = device();
  expect(await reopened.outcome()).toBe("synced");
  expect(reopened.scope()).toBe("readonly");
});

it("closes on generation rotation and a Document type change without waiting for client traffic", { timeout: 10_000 }, async () => {
  const typed = await owner.createPage(space, "Will become typed");
  const changing = device(initial.access_token, { id: typed, presence: false });
  const rotating = device(initial.access_token, { presence: false });
  expect(await changing.outcome()).toBe("synced");
  expect(await rotating.outcome()).toBe("synced");
  // The shipped routes preserve page type. Simulate an out-of-band replacement.
  app.db.$client.exec("DROP TRIGGER page_type_immutable");
  app.db.$client.prepare("UPDATE pages SET page_type = 'notebook' WHERE id = ?").run(typed);
  // Type loss wins while the old incarnation is current.
  app.collab.mobileAccess.revalidate();
  expect(await changing.close(6500)).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(await device(initial.access_token, { id: typed }).outcome()).toBe("document_unavailable");

  const replacement = randomBytes(16).toString("hex");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(replacement);
  expect(await rotating.close(6500)).toEqual({ code: 4000, reason: "mobile_generation_changed" });
  expect(await device().outcome()).toBe("mobile_generation_changed");
  expect(await device(initial.access_token, { generation: replacement }).outcome()).toBe("synced");
});

it("relays both directions of awareness and drops wrong IDs, oversized and excessive updates", async () => {
  const web = connect({ browser: owner });
  const native = device();
  expect(await web.outcome()).toBe("synced");
  expect(await native.outcome()).toBe("synced");
  const { clientID } = native.doc;
  const nativeState = () => web.provider.awareness!.getStates().get(clientID);
  const webState = () => native.provider.awareness!.getStates().get(web.doc.clientID);
  const room = app.collab.documents.get(page)!;
  const deviceStates: unknown[] = [];
  room.awareness.on("change", () => deviceStates.push(room.awareness.getStates().get(clientID)));
  web.provider.setAwarenessField("user", { name: "Browser", color: "#283745" });
  native.provider.setAwarenessField("user", { name: "iPad", color: "#2f5984" });
  await vi.waitFor(() => expect(nativeState()?.user.name).toBe("iPad"));
  await vi.waitFor(() => expect(webState()?.user.name).toBe("Browser"));

  const fake = web.doc.clientID + 1;
  native.send(awarenessFrame(page, fake, { user: { name: "Spoofed" } }));
  native.send(awarenessFrame(page, web.doc.clientID, null));
  native.send(awarenessFrame(page, clientID, { padding: "x".repeat(4096) }));
  for (let i = 0; i < 50; i++) native.send(awarenessFrame(page, clientID, { tick: i }, 5001 + i));

  await vi.waitFor(() => expect(nativeState()?.tick).toBeGreaterThan(0));
  expect(nativeState()?.tick).toBeLessThan(20);
  expect(room.awareness.getStates().has(fake)).toBe(false);
  expect(room.awareness.getStates().get(web.doc.clientID)?.user.name).toBe("Browser");
  expect(deviceStates).not.toContainEqual(expect.objectContaining({ padding: expect.any(String) }));
  expect(web.isOpen()).toBe(true);
  expect(native.isOpen()).toBe(true);
  native.stop();
  await vi.waitFor(() => expect(nativeState()).toBeUndefined());
});

it("rejects duplicate presence identities and multiplexing and releases session and account capacity", { timeout: 15_000 }, async () => {
  const pages = [page];
  for (let i = 1; i < 13; i++) pages.push(await owner.createPage(space, `Document ${i}`));

  const nonce = randomBytes(16).toString("hex");
  const first = device(initial.access_token, { nonce });
  expect(await first.outcome()).toBe("synced");
  expect(await device(initial.access_token, { nonce }).outcome()).toBe("awareness_id_in_use");
  const extra = new HocuspocusProvider({
    websocketProvider: first.provider.configuration.websocketProvider,
    name: pages[1],
    token: `${initial.access_token}.${incarnation}.${nonce}`,
  });
  cleanup.push(() => {
    extra.destroy();
    extra.document.destroy();
  });
  extra.attach();
  await extra.sendToken();
  // Observe the next accepted frame on the first room after the second room's attempt.
  first.provider.setAwarenessField("user", { name: "One room" });
  await vi.waitFor(() => expect(app.collab.documents.get(page)?.awareness.getStates().get(first.doc.clientID)?.user.name).toBe("One room"));
  expect(app.collab.documents.has(pages[1])).toBe(false);
  extra.destroy();

  const access = [initial];
  for (let i = 0; i < 3; i++) access.push(await signInDevice(anon, owner));
  const active = [first];
  for (let i = 1; i < 12; i++) {
    const native = device(access[Math.floor(i / 4)].access_token, { id: pages[i] });
    expect(await native.outcome()).toBe("synced");
    active.push(native);
    if (i === 3) expect(await device(initial.access_token, { id: pages[4] }).outcome()).toBe("room_limit");
  }
  expect(await device(access[3].access_token, { id: pages[12] }).outcome()).toBe("room_limit");
  active[0].stop();
  await active[0].close();
  expect(await device(initial.access_token, { id: pages[12] }).outcome()).toBe("synced");
});

it("rate limits authenticated room admissions and preserves the browser idle timeout", { timeout: 15_000 }, async () => {
  const denied = "0".repeat(32);
  for (let i = 0; i < 24; i++) {
    const native = device(initial.access_token, { generation: denied });
    expect(await native.outcome()).toBe("mobile_generation_changed");
    native.stop();
  }
  expect(await device().outcome()).toBe("retry_in_60");
  const separate = await signInDevice(anon, owner);
  app.collab.configuration.timeout = 100;
  const web = connect({ browser: owner, presence: false });
  const native = device(separate.access_token, { presence: false });
  expect(await web.outcome()).toBe("synced");
  expect(await native.outcome()).toBe("synced");
  expect(await native.close()).toEqual(await web.close());
});

it("bounds admission attempts across device sessions by account and before authentication by IP", async () => {
  const access = createMobileCollabAccess(app.db);
  const socket = fakeSocket();
  const peers = [initial, await signInDevice(anon, owner), await signInDevice(anon, owner)];
  function admit(pair: TokenPair) {
    const connection = access.open(socket, "192.0.2.1")!;
    const admitted = connection.receives(auth(page, token(pair.access_token)));
    connection.release();
    return admitted;
  }
  for (const pair of peers) for (let i = 0; i < 20; i++) expect(admit(pair)).toBe(true);
  expect(admit(peers[2])).toBe(false);
  expect(socket.close).toHaveBeenLastCalledWith(4403, "retry_in_60");

  for (let i = 0; i < 120; i++) {
    const pending = access.open(socket, "192.0.2.2");
    expect(pending).toBeDefined();
    pending?.release();
  }
  expect(access.open(socket, "192.0.2.2")).toBeUndefined();
  expect(socket.close).toHaveBeenLastCalledWith(4429, "retry_in_60");
  const other = access.open(socket, "192.0.2.3");
  expect(other).toBeDefined();
  other?.release();
});

it("closes denied sockets and never queues pre-authentication traffic in Hocuspocus", async () => {
  const forwarded: number[] = [];
  const original = app.collab.handleConnection.bind(app.collab);
  const spy = vi.spyOn(app.collab, "handleConnection").mockImplementation((...args) => {
    const connection = original(...args);
    const handle = connection.handleMessage;
    connection.handleMessage = (bytes) => {
      forwarded.push(bytes.byteLength);
      handle(bytes);
    };
    return connection;
  });
  try {
    const denied = await rawDevice();
    for (let i = 0; i < 40; i++) denied.ws.send(sync(page, 1, new Uint8Array(100)));
    denied.ws.send(auth(page, "invalid"));
    for (let i = 0; i < 40; i++) denied.ws.send(sync(page, 2, new Uint8Array(100)));
    expect(await denied.closed()).toEqual({ code: 4403, reason: "bad_token" });
    const refusal = new IncomingMessage(denied.frames[0]);
    expect([refusal.readVarString(), refusal.readVarUint(), refusal.readVarUint(), refusal.readVarString()]).toEqual([page, MessageType.Auth, 1, "bad_token"]);
    expect(forwarded).toEqual([]);

    const oversized = await rawDevice();
    oversized.ws.send(Buffer.alloc(513));
    expect(await oversized.closed()).toEqual({ code: 4401, reason: "bad_token" });
    const address = await rawDevice();
    address.ws.send(auth("x".repeat(161), token()));
    expect(await address.closed()).toEqual({ code: 4401, reason: "bad_token" });
    const nonce = await rawDevice();
    nonce.ws.send(auth(page, token(initial.access_token, "x".repeat(32))));
    expect(await nonce.closed()).toEqual({ code: 4403, reason: "bad_token" });

    const fragmented = await rawDevice();
    fragmented.ws.send(Buffer.alloc(3000), { fin: false });
    fragmented.ws.send(Buffer.alloc(1097), { fin: true });
    expect(await fragmented.closed()).toMatchObject({ code: 1009 });
    expect(forwarded).toEqual([]);

    const allowed = await rawDevice();
    const authentication = auth(page, token());
    allowed.ws.send(authentication);
    await vi.waitFor(() => expect(allowed.frames.length).toBeGreaterThan(0));
    expect(forwarded).toEqual([authentication.byteLength]);
    expect(forwarded.reduce((total, size) => total + size, 0)).toBeLessThan(512);
  } finally {
    spy.mockRestore();
  }
});

it("refuses a load error with the default reason and closes the transport", async () => {
  const load = vi.spyOn(app.collab, "loadDocument").mockRejectedValueOnce(new Error("load unavailable"));
  try {
    const native = await rawDevice();
    native.ws.send(auth(page, token()));
    expect(await native.closed()).toEqual({ code: 4403, reason: "permission-denied" });
    const last = new IncomingMessage(native.frames.at(-1)!);
    last.readVarString();
    expect([last.readVarUint(), last.readVarUint(), last.readVarString()]).toEqual([MessageType.Auth, 1, "permission-denied"]);
  } finally {
    load.mockRestore();
  }
});

it("keeps presence and extra frames out until the room is ready and bounds sync and awareness queries", async () => {
  const frames = roomFrames();
  const native = device();
  expect(await native.outcome()).toBe("synced");
  native.send(auth(page, token()));
  native.send(frame(page, MessageType.Stateless, (bytes) => encoding.writeVarString(bytes, "ignored")));
  native.send(frame(page, MessageType.BroadcastStateless, (bytes) => encoding.writeVarString(bytes, "ignored")));
  for (let i = 0; i < 40; i++) {
    native.send(sync(page, 0, Uint8Array.of(0)));
    native.send(sync(page, 1, Uint8Array.of(0, 0)));
    native.send(sync(page, 2, Uint8Array.of(0, 0)));
    native.send(frame(page, MessageType.QueryAwareness));
  }
  native.provider.setAwarenessField("user", { name: "barrier" });
  const room = app.collab.documents.get(page)!;
  await vi.waitFor(() => expect(room.awareness.getStates().get(native.doc.clientID)?.user.name).toBe("barrier"));
  expect(frames.filter(({ type }) => type !== MessageType.Awareness)).toEqual([
    { type: MessageType.Sync, step: 0 },
    ...Array.from({ length: 4 }, () => ({ type: MessageType.QueryAwareness, step: undefined })),
  ]);
  expect(native.isOpen()).toBe(true);
});

it("rejects initial sync after twelve admissions within the session's minute", async () => {
  for (let i = 0; i < 12; i++) {
    const native = device();
    expect(await native.outcome()).toBe("synced");
    native.stop();
    await native.close();
  }
  expect(await device().close()).toEqual({ code: 4429, reason: "retry_in_60" });
});

it("drops malformed presence without exposing payload or ending the socket", async () => {
  const native = device();
  expect(await native.outcome()).toBe("synced");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const room = app.collab.documents.get(page)!;
  const states: unknown[] = [];
  room.awareness.on("change", () => states.push(room.awareness.getStates().get(native.doc.clientID)));
  const entry = (bytes: encoding.Encoder, clock: number, json: string) => {
    encoding.writeVarUint(bytes, native.doc.clientID);
    encoding.writeVarUint(bytes, clock);
    encoding.writeVarString(bytes, json);
  };
  function malformed(count: number, write: (bytes: encoding.Encoder) => void, trailing = false) {
    return frame(page, MessageType.Awareness, (outer) => {
      const inner = encoding.createEncoder();
      encoding.writeVarUint(inner, count);
      write(inner);
      encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
      if (trailing) encoding.writeVarUint(outer, 0);
    });
  }
  try {
    native.send(malformed(1, (e) => entry(e, 8000, '{"private": synthetic JSON error')));
    native.send(
      malformed(2, (e) => {
        entry(e, 8001, '{"unexpected":1}');
        entry(e, 8002, '{"unexpected":2}');
      }),
    );
    native.send(malformed(2, (e) => entry(e, 8001, '{"unexpected":6}')));
    native.send(malformed(1, (e) => entry(e, 2 ** 53, '{"unexpected":3}')));
    native.send(
      malformed(1, (e) => {
        entry(e, 8003, '{"unexpected":4}');
        encoding.writeVarUint(e, 0);
      }),
    );
    native.send(malformed(1, (e) => entry(e, 8004, '{"unexpected":5}'), true));
    native.provider.setAwarenessField("user", { name: "accepted" });
    await vi.waitFor(() => expect(room.awareness.getStates().get(native.doc.clientID)?.user?.name).toBe("accepted"));
    expect(states).not.toContainEqual(expect.objectContaining({ unexpected: expect.anything() }));
    expect(native.isOpen()).toBe(true);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

it("discards awareness received before the room is connected", async () => {
  const direct = await app.collab.openDirectConnection(page);
  const room = app.collab.documents.get(page)!;
  let load!: (value: typeof room) => void;
  app.collab.loadingDocuments.set(page, new Promise<typeof room>((resolve) => (load = resolve)));
  const native = device();
  try {
    await vi.waitFor(() => expect(native.scope()).toBe("readonly"));
    native.send(awarenessFrame(page, native.doc.clientID, { early: true }, 6500));
    // The following sync is already parked, and this one arrives before the load is allowed to finish.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    app.collab.loadingDocuments.delete(page);
    load(room);
    await direct.disconnect();
  }
  expect(await native.outcome()).toBe("synced");
  native.provider.setAwarenessField("user", { name: "ready" });
  await vi.waitFor(() => expect(room.awareness.getStates().get(native.doc.clientID)?.user.name).toBe("ready"));
  expect(room.awareness.getStates().get(native.doc.clientID)).not.toHaveProperty("early");
});

it("caps the pending pool independently and releases its places on promotion or disconnect", () => {
  const access = createMobileCollabAccess(app.db);
  const socket = fakeSocket();
  const clients = Array.from({ length: DEVICE_COLLAB_LIMITS.pending }, (_, i) => access.open(socket, `192.0.2.${i}`)!);
  expect(clients.every(Boolean)).toBe(true);
  expect(access.open(socket, "198.51.100.1")).toBeUndefined();
  expect(socket.close).toHaveBeenLastCalledWith(4429, "pending_limit");
  expect(clients[0].receives(auth(page, token()))).toBe(true);
  const promoted = access.open(socket, "198.51.100.1");
  expect(promoted).toBeDefined();
  clients[1].release();
  const disconnected = access.open(socket, "198.51.100.2");
  expect(disconnected).toBeDefined();
  for (const client of [...clients, promoted, disconnected]) client?.release();
});

it("releases the awareness reservation so the same identity can reconnect", async () => {
  const nonce = randomBytes(16).toString("hex");
  const first = device(initial.access_token, { nonce });
  expect(await first.outcome()).toBe("synced");
  first.stop();
  await first.close();
  await vi.waitFor(() => expect(app.collab.documents.has(page)).toBe(false));
  expect(await device(initial.access_token, { nonce }).outcome()).toBe("synced");
});

it("leaves a passive room's history untouched on unload and closes its socket when discarded", async () => {
  const stored = new Y.Doc();
  append(stored, "Stored Document");
  const { state, json } = encodeContent(stored);
  const bodyText = contentSearchText(app.db, json);
  stored.destroy();
  app.db.$client
    .prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?")
    .run(state, JSON.stringify(json), bodyText, page);
  expect(history()).toBe(0);
  const passive = device();
  expect(await passive.outcome()).toBe("synced");
  passive.stop();
  await passive.close();
  await vi.waitFor(() => expect(app.collab.documents.has(page)).toBe(false));
  expect(history()).toBe(0);

  const again = device();
  expect(await again.outcome()).toBe("synced");
  app.collab.discardDocumentRoom(page);
  expect(await again.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await device().outcome()).toBe("synced");
});

it.each(["user_id", "id"])("rejects a credential that is rebound to a different %s", async (column) => {
  const member = await newMember();
  const other = await member.id();
  setGrant(other, "viewer");
  const native = device();
  expect(await native.outcome()).toBe("synced");
  app.db.$client.pragma("foreign_keys = OFF");
  try {
    app.db.$client.prepare(`UPDATE mobile_device_sessions SET ${column} = ?`).run(column === "id" ? randomUUID() : other);
  } finally {
    app.db.$client.pragma("foreign_keys = ON");
  }
  app.collab.mobileAccess.revalidate(false);
  expect(await native.close()).toEqual({ code: 4000, reason: "session_ended" });
});

it.each(["inbound", "outbound"])("checks an expired deadline on %s traffic before the timer can fire", (direction) => {
  const access = createMobileCollabAccess(app.db);
  const socket = fakeSocket();
  const now = Date.now();
  app.db.$client.prepare("UPDATE mobile_device_sessions SET access_expires_at = ?").run(now + 6000);
  const device = access.open(socket, "192.0.2.1")!;
  expect(device.receives(auth(page, token()))).toBe(true);
  device.connected();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6001);
  try {
    if (direction === "outbound") device.transport.send(frame(page, MessageType.QueryAwareness));
    else expect(device.receives(frame(page, MessageType.QueryAwareness))).toBe(false);
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(4000, "access_token_expired");
    expect(socket.send).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    device.release();
  }
});

it("does no revalidation for refused OAuth requests and coalesces real session changes", { timeout: 15_000 }, async () => {
  const native = device();
  expect(await native.outcome()).toBe("synced");
  const check = vi.spyOn(app.collab.mobileAccess, "revalidate");
  try {
    for (let i = 0; i < 75; i++) {
      const badGrant = await anon.post("/api/oauth/token", { grant_type: "refresh_token", refresh_token: "invalid" });
      expect([400, 429]).toContain(badGrant.statusCode);
      const badRevoke = await anon.post("/api/oauth/revoke", { token: "nm_rt_" + "x".repeat(43) });
      expect([200, 429]).toContain(badRevoke.statusCode);
    }
    expect(check).not.toHaveBeenCalled();
    const rotated = ok(
      await anon.post(
        "/api/oauth/token",
        {
          grant_type: "refresh_token",
          client_id: MOBILE_CLIENT_ID,
          refresh_token: initial.refresh_token,
          refresh_request_id: randomBytes(32).toString("base64url"),
        },
        { "x-forwarded-for": "192.0.2.23" },
      ),
    ) as TokenPair;
    expect(await native.close()).toEqual({ code: 4000, reason: "session_ended" });
    expect(check).toHaveBeenCalledTimes(1);

    const live = device(rotated.access_token);
    expect(await live.outcome()).toBe("synced");
    check.mockClear();
    app.collab.mobileAccess.deviceSessionsChanged(["first"]);
    app.collab.mobileAccess.deviceSessionsChanged(["second", "first"]);
    await Promise.resolve();
    expect(check).toHaveBeenCalledExactlyOnceWith(false, new Set(["first", "second"]));

    check.mockClear();
    const replay = await anon.post(
      "/api/oauth/token",
      {
        grant_type: "refresh_token",
        client_id: MOBILE_CLIENT_ID,
        refresh_token: initial.refresh_token,
        refresh_request_id: randomBytes(32).toString("base64url"),
      },
      { "x-forwarded-for": "192.0.2.23" },
    );
    expect(replay.statusCode).toBe(400);
    expect(replay.json().error_reason).toBe("refresh_reused");
    expect(await live.close()).toEqual({ code: 4000, reason: "session_revoked" });
    expect(check).toHaveBeenCalledTimes(1);
  } finally {
    check.mockRestore();
  }
});

it("ends device rooms on browser sign-out everywhere and operator revocation", async () => {
  const second = await signInDevice(anon, owner);
  const a = device();
  const b = device(second.access_token);
  expect(await a.outcome()).toBe("synced");
  expect(await b.outcome()).toBe("synced");
  ok(await owner.post("/api/admin/settings/revoke-device-sessions"));
  expect(await a.close()).toEqual({ code: 4000, reason: "session_revoked" });
  expect(await b.close()).toEqual({ code: 4000, reason: "session_revoked" });
  const third = await signInDevice(anon, owner);
  const c = device(third.access_token);
  expect(await c.outcome()).toBe("synced");
  ok(await owner.post("/api/auth/logout-everywhere"));
  expect(await c.close()).toEqual({ code: 4000, reason: "session_revoked" });
});

it("keeps a device room open on profile edits and browser-only logout", async () => {
  const web = connect({ browser: owner });
  const native = device();
  expect(await web.outcome()).toBe("synced");
  expect(await native.outcome()).toBe("synced");
  const check = vi.spyOn(app.collab.mobileAccess, "revalidate");
  try {
    ok(await owner.patch("/api/auth/me", { name: "New name" }));
    ok(await owner.post("/api/auth/logout"));
    expect(await web.close()).toMatchObject({ code: 4000 });
    expect(check).not.toHaveBeenCalled();
    expect(native.isOpen()).toBe(true);
  } finally {
    check.mockRestore();
  }
});

it("reschedules or closes a device when SSO policy shortens its session", async () => {
  const settings = { issuer: "https://idp.example.test", label: "Company SSO", clientId: "nibloft", clientSecret: "test-secret", sessionHours: 6 };
  ok(await owner.put("/api/admin/sso", settings));
  const ownerId = await owner.id();
  const browser = new Client(app);
  browser.cookie = `nibloft_session=${createSession(app.db, ownerId, 6 * 3600_000, settings.issuer).token}`;
  const pair = await signInDevice(anon, browser);
  const native = device(pair.access_token);
  expect(await native.outcome()).toBe("synced");
  app.db.$client.prepare("UPDATE mobile_device_sessions SET sso_authenticated_at = ? WHERE sso_issuer IS NOT NULL").run(Date.now() - 2 * 3600_000);
  ok(await owner.put("/api/admin/sso", { ...settings, deviceSessionHours: 1 }));
  expect(await native.close()).toEqual({ code: 4000, reason: "session_expired" });
  const local = device();
  expect(await local.outcome()).toBe("synced");
  const other = await signInDevice(anon, browser);
  const removing = device(other.access_token);
  expect(await removing.outcome()).toBe("synced");
  ok(await owner.delete("/api/admin/sso"));
  expect(await removing.close()).toEqual({ code: 4000, reason: "session_expired" });
  expect(local.isOpen()).toBe(true);
});

it("closes both kinds of socket immediately when a device deletes its account", async () => {
  const member = await newMember();
  const account = ok(await member.get("/api/auth/me")).user;
  setGrant(account.id, "viewer");
  const pair = await signInDevice(anon, member);
  const web = connect({ browser: member });
  const native = device(pair.access_token);
  expect(await web.outcome()).toBe("synced");
  expect(await native.outcome()).toBe("synced");

  const step = "/api/mobile/v1/account/step-up";
  const headers = bearer(pair.access_token);
  const begin = ok(
    await anon.post(
      step + "/start",
      {
        state: "delete-test",
        redirectUri: REDIRECT,
        codeChallenge: s256(VERIFIER),
        codeChallengeMethod: "S256",
        actionClass: "account-deletion",
      },
      headers,
    ),
  );
  const flow = new URL(begin.authorizationUrl).searchParams.get("flow");
  const cookies = new Map<string, string>();
  const postFromBrowser = async (target: string, payload: object) => {
    const cookie = Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; ");
    const response = await app.inject({ method: "POST", url: target, payload, headers: { origin: ORIGIN, cookie } });
    for (const { name, value } of response.cookies) if (value) cookies.set(name, value);
    return ok(response);
  };
  await postFromBrowser(step + "/browser", { flow, action: "sign-in" });
  await postFromBrowser("/api/auth/login", { email: account.email, password: "example-password" });
  const approved = await postFromBrowser(step + "/browser", { flow, action: "approve" });
  const code = new URL(approved.redirectUrl).searchParams.get("code");
  ok(await anon.post(step + "/exchange", { code, codeVerifier: VERIFIER, redirectUri: REDIRECT }, headers));

  ok(await anon.request("DELETE", "/api/mobile/v1/account", undefined, headers));
  expect(await native.close()).toEqual({ code: 4000, reason: "session_revoked" });
  expect(await web.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await device(pair.access_token).outcome()).toBe("session_revoked");
});

it("uses the absolute authentication timeout and lets a quiet admitted client keep alive", async () => {
  app.collab.configuration.timeout = 140;
  app.collab.configuration.authenticationTimeout = 100;
  const unauthenticated = await rawDevice();
  for (let i = 0; i < 5; i++) unauthenticated.ws.send(frame(page, MessageType.QueryAwareness));
  expect(await unauthenticated.closed()).toEqual({ code: 4408, reason: "Connection Timeout" });

  const live = device(initial.access_token, { presence: false });
  expect(await live.outcome()).toBe("synced");
  const heartbeat = setInterval(() => live.send(frame(page, MessageType.QueryAwareness)), 65);
  try {
    await new Promise((resolve) => setTimeout(resolve, 245));
    expect(live.isOpen()).toBe(true);
  } finally {
    clearInterval(heartbeat);
  }
  expect(await live.close()).toEqual({ code: 4408, reason: "Connection Timeout" });
});

it("still admits a device after 1,000 silent upgrades from three addresses", { timeout: 20_000 }, async () => {
  const clients: Awaited<ReturnType<typeof rawDevice>>[] = [];
  for (let i = 0; i < 1000; i += 40) {
    clients.push(...(await Promise.all(Array.from({ length: Math.min(40, 1000 - i) }, (_, j) => rawDevice(DEVICE_PATH, `198.51.100.${((i + j) % 3) + 1}`)))));
  }
  await vi.waitFor(() => expect(clients.filter(({ ws }) => ws.readyState === WebSocket.OPEN)).toHaveLength(24));
  const healthy = await rawDevice(DEVICE_PATH, "192.0.2.77");
  await admitRaw(healthy);
  expect(clients.filter(({ ws }) => ws.readyState === WebSocket.OPEN)).toHaveLength(24);
  const closed = clients.map(({ closeEvent }) => closeEvent()).filter((event) => event !== undefined);
  expect(closed).toHaveLength(976);
  expect(closed.every(({ code, reason }) => code === 4429 && ["pending_limit", "retry_in_60"].includes(reason))).toBe(true);
});

it("counts IPv6 pending connections by /64 and groups IPv4-mapped addresses with IPv4", () => {
  const access = createMobileCollabAccess(app.db);
  const socket = fakeSocket();
  const v6 = Array.from({ length: 8 }, (_, i) => access.open(socket, `2001:db8:0:1::${i + 1}`));
  expect(v6.every(Boolean)).toBe(true);
  expect(access.open(socket, "2001:0db8:0000:0001:abcd::1")).toBeUndefined();
  expect(socket.close).toHaveBeenLastCalledWith(4429, "pending_limit");
  const otherPrefix = access.open(socket, "2001:db8:0:2::1");
  expect(otherPrefix).toBeDefined();

  const v4 = Array.from({ length: 8 }, () => access.open(socket, "192.0.2.1"));
  expect(v4.every(Boolean)).toBe(true);
  expect(access.open(socket, "::ffff:c000:201")).toBeUndefined();
  expect(socket.close).toHaveBeenLastCalledWith(4429, "pending_limit");
  for (const client of [...v6, otherPrefix, ...v4]) client?.release();
});

it("releases a refusal and a pre-authentication end before the peer answers", () => {
  const access = createMobileCollabAccess(app.db);
  const socket = fakeSocket();
  const address = "192.0.2.1";
  const pending = Array.from({ length: 8 }, () => access.open(socket, address)!);
  expect(pending.every(Boolean)).toBe(true);
  expect(access.open(socket, address)).toBeUndefined();

  expect(pending[0].receives(auth(page, "invalid"))).toBe(false);
  expect(socket.close).toHaveBeenLastCalledWith(4403, "bad_token");
  const replacement = access.open(socket, address);
  expect(replacement).toBeDefined();
  pending[1].end("revalidate");
  const another = access.open(socket, address);
  expect(another).toBeDefined();

  pending[0].release();
  pending[1].release();
  // A late close event must not free either replacement's slot.
  expect(access.open(socket, address)).toBeUndefined();
  for (const client of [...pending.slice(2), replacement, another]) client?.release();
});

it("terminates a refused peer that never completes its close handshake", async () => {
  const address = new URL(url);
  const peer = createConnection({ port: Number(address.port), host: address.hostname });
  peer.on("error", () => {});
  cleanup.push(() => peer.destroy());

  const chunks: Buffer[] = [];
  peer.on("data", (chunk: Buffer) => chunks.push(chunk));
  let closed = false;
  peer.on("close", () => (closed = true));
  await once(peer, "connect");
  peer.write(
    `GET ${DEVICE_PATH} HTTP/1.1\r\nHost: ${address.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await vi.waitFor(() => expect(Buffer.concat(chunks).toString()).toContain("101 Switching Protocols"));

  const frame = Buffer.from(auth(page, "invalid"));
  const mask = randomBytes(4);
  const header = Buffer.from([0x82, 0x80 | frame.length]);
  const masked = frame.map((byte, i) => byte ^ mask[i % 4]);
  peer.write(Buffer.concat([header, mask, masked]));
  // The TCP peer reads the close, but never sends a WebSocket close frame.
  await vi.waitFor(() => expect(Buffer.concat(chunks).toString()).toContain("bad_token"));
  await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1500 });
});

it("uses a ten-second pending deadline even when pre-authentication traffic arrives", () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const access = createMobileCollabAccess(app.db);
    const socket = fakeSocket();
    const pending = access.open(socket, "192.0.2.1", undefined, 60_000)!;
    for (let i = 0; i < 9; i++) {
      vi.advanceTimersByTime(1000);
      expect(pending.receives(frame(page, MessageType.QueryAwareness))).toBe(false);
    }
    vi.advanceTimersByTime(999);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(4408, "Connection Timeout");
    expect(socket.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    pending.release();
  } finally {
    vi.useRealTimers();
  }
});

it("recovers all pending and admitted places after 1,000 mixed open and close cycles", { timeout: 60_000 }, async () => {
  const credentials = await capacityCredentials();
  const access = app.collab.mobileAccess;
  const socket = fakeSocket();

  function freePlaces(prefix: number) {
    const pending = [];
    for (let i = 0; i <= DEVICE_COLLAB_LIMITS.pending; i++) {
      const connection = access.open(socket, `192.0.${prefix}.${i}`);
      if (connection) pending.push(connection);
    }
    for (const connection of pending) connection.release();

    const silent = access.open(socket, `192.0.${prefix}.200`)!;
    expect(silent).toBeDefined();
    const admitted = [];
    const clients = [];
    for (let i = 0; i <= DEVICE_COLLAB_LIMITS.server; i++) {
      const connection = access.open(socket, `203.0.${prefix + 10 + Math.floor(i / 256)}.${i % 256}`)!;
      clients.push(connection);
      if (connection.receives(auth(page, token(credentials[Math.floor(i / 4)])))) admitted.push(connection);
    }
    expect(socket.close).toHaveBeenLastCalledWith(4429, "server_busy");
    for (const connection of clients) connection.release();
    silent.release();
    return { pending: pending.length, admitted: admitted.length };
  }

  expect(freePlaces(2)).toEqual({ pending: 64, admitted: 256 });
  for (let i = 0; i < 1000; i += 40) {
    await Promise.all(
      Array.from({ length: 40 }, async (_, j) => {
        const index = i + j;
        const client = await rawDevice(DEVICE_PATH, `198.18.${Math.floor(index / 256)}.${index % 256}`);
        switch (index % 5) {
          case 0:
            client.ws.close();
            await client.closed();
            break;
          case 1:
            client.ws.send(auth(page, "invalid"));
            expect(await client.closed()).toEqual({ code: 4403, reason: "bad_token" });
            break;
          case 2:
            await admitRaw(client, credentials[Math.floor(index / 5) % credentials.length]);
            client.ws.send(frame(page, MessageType.CLOSE));
            expect(await client.closed()).toEqual({ code: 1000, reason: "provider_initiated" });
            break;
          case 3:
            await admitRaw(client, credentials[Math.floor(index / 5) % credentials.length]);
            client.ws.terminate();
            await client.closed();
            break;
          case 4:
            client.ws.send(Buffer.alloc(4097));
            expect(await client.closed()).toMatchObject({ code: 1009 });
            break;
        }
      }),
    );
  }
  // Client close events can beat the server's cleanup by one event-loop turn.
  await vi.waitFor(() => expect(app.collab.documents.size).toBe(0));
  expect(freePlaces(3)).toEqual({ pending: 64, admitted: 256 });
});

it.each(["allowed first", "removed first"])("keeps viewer grants separate within one revalidation pass (%s)", async (order) => {
  const members = [await newMember(), await newMember()];
  const viewers = await Promise.all(members.map(async (member) => ({ id: await member.id(), member })));
  for (const viewer of viewers) setGrant(viewer.id, "viewer");
  const sessions = [await signInDevice(anon, members[0]), await signInDevice(anon, members[1])];
  const open = async (index: number) => {
    const client = device(sessions[index].access_token);
    expect(await client.outcome()).toBe("synced");
    return client;
  };
  const clients = order === "allowed first" ? [await open(0), await open(1)] : [await open(1), await open(0)].reverse();
  app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(page, viewers[1].id);
  app.collab.mobileAccess.revalidate();
  expect(await clients[1].close()).toEqual({ code: 4000, reason: "document_unavailable" });
  expect(clients[0].isOpen()).toBe(true);
});

it.each(["valid first", "revoked first"])("rechecks credentials separately for two sessions of one account (%s)", async (order) => {
  const second = await signInDevice(anon, owner);
  const open = async (access: string) => {
    const client = device(access);
    expect(await client.outcome()).toBe("synced");
    return client;
  };
  const clients =
    order === "valid first"
      ? [await open(initial.access_token), await open(second.access_token)]
      : [await open(second.access_token), await open(initial.access_token)].reverse();
  app.db.$client
    .prepare("UPDATE mobile_device_sessions SET revoked_at = ?, revoke_reason = 'user_revoked' WHERE access_hash = ?")
    .run(Date.now(), hashToken(second.access_token));
  app.collab.mobileAccess.revalidate(false);
  expect(await clients[1].close()).toEqual({ code: 4000, reason: "session_revoked" });
  expect(clients[0].isOpen()).toBe(true);
});

it("closes admitted sockets for messages over 4,608 bytes, including fragments", async () => {
  const normal = await rawDevice();
  await admitRaw(normal);
  normal.ws.send(Buffer.alloc(4609));
  expect(await normal.closed()).toMatchObject({ code: 1009 });

  const fragmented = await rawDevice();
  await admitRaw(fragmented);
  fragmented.ws.send(Buffer.alloc(4096), { fin: false });
  fragmented.ws.send(Buffer.alloc(513), { fin: true });
  expect(await fragmented.closed()).toMatchObject({ code: 1009 });
});

it("drops a state vector over 4 KiB without spending the initial sync", async () => {
  const vectorSizes: number[] = [];
  app.collab.configuration.extensions.push({
    async beforeSync({ context, payload }) {
      if (context.device) vectorSizes.push(payload.byteLength);
    },
  });
  const receiver = await rawDevice();
  await admitRaw(receiver);
  const oversized = sync(page, 0, new Uint8Array(4097));
  expect(oversized.byteLength).toBeLessThan(4608);
  receiver.ws.send(oversized);
  receiver.ws.send(sync(page, 0, Uint8Array.of(0)));
  await vi.waitFor(() => expect(vectorSizes).toEqual([1]));
  expect(receiver.ws.readyState).toBe(WebSocket.OPEN);
});

it("rechecks admission when a room finishes loading without sending initial awareness", async () => {
  const member = await newMember();
  const id = await member.id();
  setGrant(id, "viewer");
  const pair = await signInDevice(anon, member);
  const direct = await app.collab.openDirectConnection(page);
  const room = app.collab.documents.get(page)!;
  expect(room.awareness.getStates().size).toBe(0);
  let load!: (value: typeof room) => void;
  app.collab.loadingDocuments.set(page, new Promise<typeof room>((resolve) => (load = resolve)));
  const native = device(pair.access_token, { presence: false });
  try {
    await vi.waitFor(() => expect(native.scope()).toBe("readonly"));
    app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(page, id);
  } finally {
    app.collab.loadingDocuments.delete(page);
    load(room);
  }
  try {
    expect(await native.close()).toEqual({ code: 4000, reason: "document_unavailable" });
  } finally {
    await direct.disconnect();
  }
});

it("refuses an auth frame with trailing bytes after the provider version", async () => {
  const raw = await rawDevice();
  raw.ws.send(
    frame(page, MessageType.Auth, (encoder) => {
      encoding.writeVarUint(encoder, 0);
      encoding.writeVarString(encoder, token());
      encoding.writeVarString(encoder, "4.9.0");
      encoding.writeVarUint(encoder, 7);
    }),
  );
  expect(await raw.closed()).toEqual({ code: 4403, reason: "bad_token" });
  const message = new IncomingMessage(raw.frames[0]);
  expect([message.readVarString(), message.readVarUint(), message.readVarUint(), message.readVarString()]).toEqual([page, MessageType.Auth, 1, "bad_token"]);
});

it("closes the transport normally on a provider CLOSE frame", async () => {
  const raw = await rawDevice();
  await admitRaw(raw);
  raw.ws.send(frame(page, MessageType.CLOSE));
  expect(await raw.closed()).toEqual({ code: 1000, reason: "provider_initiated" });
});

it("uses the thirty-second permission timer for out-of-band grant loss", async () => {
  const member = await newMember();
  const id = await member.id();
  setGrant(id, "viewer");
  const pair = await signInDevice(anon, member);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const access = createMobileCollabAccess(app.db);
  const stop = access.monitor();
  const socket = fakeSocket();
  const reader = access.open(socket, "192.0.2.1")!;
  try {
    expect(reader.receives(auth(page, token(pair.access_token)))).toBe(true);
    reader.connected();
    app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(page, id);
    vi.advanceTimersByTime(29_999);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(4000, "document_unavailable");
  } finally {
    reader.release();
    stop();
    vi.useRealTimers();
  }
});

it("closes every room if a revalidation query fails", async () => {
  const other = await owner.createPage(space, "Another Document");
  const first = device();
  const second = device(initial.access_token, { id: other });
  expect(await first.outcome()).toBe("synced");
  expect(await second.outcome()).toBe("synced");

  const definition = scalar<string>("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'effective_page_permissions'");
  app.db.$client.exec("DROP VIEW effective_page_permissions");
  try {
    app.collab.mobileAccess.revalidate();
  } finally {
    app.db.$client.exec(definition);
  }
  expect(await first.close()).toEqual({ code: 4000, reason: "revalidate" });
  expect(await second.close()).toEqual({ code: 4000, reason: "revalidate" });
});
