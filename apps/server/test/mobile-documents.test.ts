import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import {
  MOBILE_COMMAND_RETENTION_MS,
  MOBILE_DOCUMENT_UPDATE_LIMIT,
  mobileDocumentChangesSchema,
  MOBILE_DOCUMENT_SNAPSHOTS_BYTES,
  MOBILE_DOCUMENT_SNAPSHOTS_MAX,
  MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE,
  mobileDocumentSnapshotSchema,
  mobileDocumentSnapshotsSchema,
  mobileDocumentUpdatesResultSchema,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/index.js";
import { createUser } from "../src/users.js";
import { CONTENT_FIELD, contentSearchText, encodeContent, setProsemirrorJSON } from "../src/collab.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions, pages, workspaces, workspaceMembers } from "../src/db/schema.js";
import { SNAPSHOT_INTERVAL } from "../src/history.js";
import * as documentWire from "../src/mobile/documents/wire.js";
import { revokeDevices } from "../src/mobile/sessions/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";
import fixtures from "../../../packages/document-model/test/fixtures/web-updates.json";

const DOCS = "/api/mobile/v1/documents";
const providers: HocuspocusProvider[] = [];
const docs: Y.Doc[] = [];
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let access: ReturnType<typeof bearer>;
let space: string;
let page: string;
let incarnation: string;

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function refused(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error, message: expect.any(String) });
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const unbase64 = (text: string) => Buffer.from(text, "base64url");
const body = (doc: Y.Doc) => doc.getXmlFragment(CONTENT_FIELD);
const encode = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc));

function docFrom(update?: string | Uint8Array) {
  const doc = new Y.Doc();
  docs.push(doc);
  if (update) Y.applyUpdate(doc, typeof update === "string" ? unbase64(update) : update);
  return doc;
}

function append(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  body(doc).insert(body(doc).length, [p]);
}

function edit(doc: Y.Doc, change: () => void) {
  const updates: Uint8Array[] = [];
  const listener = (update: Uint8Array) => updates.push(update);
  doc.on("update", listener);
  try {
    doc.transact(change);
    return Y.mergeUpdates(updates);
  } finally {
    doc.off("update", listener);
  }
}

function update(bytes: Uint8Array, id = uuidv7()) {
  return { id, update: b64(bytes) };
}

function get(id = page, query: Record<string, string> = {}, headers = access) {
  return anon.request("GET", `${DOCS}/snapshot?${new URLSearchParams({ id, ...(query.stateVector ? { incarnation } : {}), ...query })}`, undefined, headers);
}

async function snapshot(id = page, query: Record<string, string> = {}, headers = access) {
  return mobileDocumentSnapshotSchema.parse(ok(await get(id, query, headers)));
}

function send(updates: ReturnType<typeof update>[], id = page, generation = incarnation, headers = access) {
  return anon.post(`${DOCS}/updates`, { id, incarnation: generation, updates }, headers);
}

function bulk(documents: { id: string; stateVector?: string }[], headers = access, generation = incarnation) {
  return anon.post(`${DOCS}/snapshots`, { incarnation: generation, documents }, headers);
}

async function changes(sequence = "0", id = page, headers = access) {
  return mobileDocumentChangesSchema.parse(ok(await anon.post(`${DOCS}/changes`, { incarnation, documents: [{ id, sequence }] }, headers)));
}

function scalar<T>(sql: string, ...args: unknown[]) {
  return app.db.$client
    .prepare(sql)
    .pluck()
    .get(...args) as T;
}

function persisted(id = page) {
  return scalar<Buffer | null>("SELECT content_state FROM pages WHERE id = ?", id);
}

const receipts = () => scalar<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id LIKE 'document:%'");
const history = (id = page) => scalar<number>("SELECT count(*) FROM page_snapshots WHERE page_id = ?", id);
const documentChanges = (id = page) => scalar<string | undefined>("SELECT CAST(seq AS TEXT) FROM mobile_document_heads WHERE page_id = ?", id);

function seedBody(doc: Y.Doc, id = page) {
  const { state, json } = encodeContent(doc);
  const text = contentSearchText(app.db, json);
  app.db.$client.prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?").run(state, JSON.stringify(json), text, id);
  return state;
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  access = bearer((await signInDevice(anon, owner)).access_token);
  space = await owner.personalWorkspace();
  page = await owner.createPage(space, "Device notes");
  incarnation = scalar("SELECT incarnation FROM sync_instance WHERE id = 1");
});

afterEach(async () => {
  for (const provider of providers.splice(0)) {
    provider.destroy();
    provider.configuration.websocketProvider.destroy();
  }
  for (const doc of docs.splice(0)) doc.destroy();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

async function webEditor(id = page) {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  class SessionWebSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie: owner.cookie } });
    }
  }
  const address = app.server.address() as { port: number };
  const doc = docFrom();
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${address.port}/collab`, WebSocketPolyfill: SessionWebSocket });
  const provider = new HocuspocusProvider({ websocketProvider, name: id, document: doc, token: "session" });
  providers.push(provider);
  const synced = new Promise<void>((resolve, reject) => {
    provider.on("synced", () => resolve());
    provider.on("authenticationFailed", () => reject(new Error("Browser authentication failed")));
  });
  provider.attach();
  await synced;
  return { doc, provider };
}

it("converges with an open browser, persists a delete-only change and flushes the room once", async () => {
  ok(await owner.put(`/api/pages/${page}/content`, { markdown: "Original text" }));
  app.collab.configuration.debounce = 60_000;
  app.collab.configuration.maxDebounce = 60_000;
  const onStored = vi.spyOn(app.collab.storeHooks, "onStored");
  const { doc: browserDoc } = await webEditor();
  const initial = await snapshot();
  const deviceDoc = docFrom(initial.update);
  const distinct = edit(deviceDoc, () => append(deviceDoc, "Device edit"));
  append(browserDoc, "Browser edit");
  await vi.waitFor(() => expect(body(app.collab.documents.get(page)!).toString()).toContain("Browser edit"));
  expect(body(docFrom((await snapshot()).update)).toString()).toContain("Browser edit");

  const saved = send([update(distinct)]);
  await saved.then(ok);
  await vi.waitFor(() => expect(encode(browserDoc)).toEqual(persisted()));
  const delta = await snapshot(page, { stateVector: b64(Y.encodeStateVector(deviceDoc)) });
  Y.applyUpdate(deviceDoc, unbase64(delta.update));
  expect(encode(deviceDoc)).toEqual(encode(browserDoc));

  const before = await snapshot();
  const deletion = edit(deviceDoc, () => body(deviceDoc).delete(0, 1));
  expect(Y.decodeUpdate(deletion).structs).toHaveLength(0);
  ok(await send([update(deletion)]));
  await vi.waitFor(() => expect(encode(browserDoc)).toEqual(encode(deviceDoc)));
  const after = await snapshot(page, { stateVector: before.stateVector });
  expect(after.stateVector).toBe(before.stateVector);
  expect(after.revision).not.toBe(before.revision);
  expect(encode(browserDoc)).toEqual(persisted());
  expect(body(browserDoc).toString()).not.toContain("Original text");
  const changesAfterDelete = documentChanges();
  const pendingSave = `onStoreDocument-${page}`;
  expect(app.collab.debouncer.isDebounced(pendingSave)).toBe(true);
  await app.collab.debouncer.executeNow(pendingSave);
  expect(onStored).not.toHaveBeenCalled();
  expect(documentChanges()).toBe(changesAfterDelete);
  expect((await changes(before.sequence)).changed).toEqual([{ id: page, sequence: after.sequence }]);
  ok(await send([update(edit(deviceDoc, () => append(deviceDoc, "Device only")))]));
  expect(app.collab.debouncer.isDebounced(pendingSave)).toBe(false);
}, 10_000);

it("returns original outcomes for lost and concurrent replies and binds an ID to its bytes and page", async () => {
  const client = docFrom();
  const a = update(edit(client, () => append(client, "One")));
  const b = update(edit(client, () => append(client, "Two")));
  const replies = await Promise.all([send([a, b]), send([a, b])]);
  const first = mobileDocumentUpdatesResultSchema.parse(ok(replies[0]!));
  expect(ok(replies[1]!)).toEqual(first);
  expect(first.outcomes.map(({ id }) => id)).toEqual([a.id, b.id]);
  expect(receipts()).toBe(2);
  expect(history()).toBe(1);
  const effects = documentChanges();
  const other = await owner.createPage(space, "Other Document");
  refused(await send([a], other), 409, "document_update_id_reused");
  refused(await send([{ ...a, update: b.update }]), 409, "document_update_id_reused");
  expect(mobileDocumentUpdatesResultSchema.parse(ok(await send([b]))).outcomes).toEqual([first.outcomes[1]]);
  expect(documentChanges()).toBe(effects);
  expect(encode(client)).toEqual(persisted());
});

it("rolls back the entire batch for malformed, trailing, nonprojectable and causally incomplete updates", async () => {
  const live = await app.collab.openDirectConnection(page);
  const client = docFrom();
  const a = update(edit(client, () => append(client, "First")));
  const depends = update(edit(client, () => append(client, "Second")));
  const wrongRoot = docFrom();
  wrongRoot.getMap(CONTENT_FIELD).set("value", "this is a map");
  const deep = docFrom();
  let parent = body(deep);
  for (let i = 0; i < 258; i++) {
    const node = new Y.XmlElement("blockquote");
    parent.insert(0, [node]);
    parent = node;
  }
  const embed = docFrom();
  const text = new Y.XmlText();
  const paragraph = new Y.XmlElement("paragraph");
  body(embed).insert(0, [paragraph]);
  paragraph.insert(0, [text]);
  text.insertEmbed(0, { source: "unsupported Y.Text embed" });
  const cases: [ReturnType<typeof update>[], number, string][] = [
    [[a, update(new Uint8Array([0, 1]))], 400, "invalid_document_update"],
    [[a, update(Buffer.concat([unbase64(a.update), Buffer.of(0)]))], 400, "invalid_document_update"],
    [[a, update(encode(wrongRoot))], 400, "invalid_document_update"],
    [[a, update(encode(deep))], 400, "invalid_document_update"],
    [[a, update(encode(embed))], 400, "invalid_document_update"],
    [[depends, a], 409, "document_dependencies_missing"],
    [[a, { ...depends, id: a.id }], 409, "document_update_id_reused"],
  ];
  for (const [updates, status, error] of cases) {
    refused(await send(updates), status, error);
    expect(persisted()).toBeNull();
    expect(receipts()).toBe(0);
    expect(history()).toBe(0);
    expect(body(live.document!).length).toBe(0);
  }
  ok(await send([a, depends]));
  expect(persisted()).toEqual(encode(client));
  await live.disconnect();
});

it("bounds updates, batches, state vectors, full snapshots and per-session work", async () => {
  const oversized = update(Buffer.alloc(MOBILE_DOCUMENT_UPDATE_LIMIT + 1));
  refused(await send([]), 400, "invalid_input");
  refused(await send(Array.from({ length: 17 }, () => update(Buffer.of(0, 0)))), 400, "invalid_input");
  refused(await send([oversized]), 413, "payload_too_large");
  const medium = update(Buffer.alloc(Math.floor((256 * 1024) / 3) + 1));
  refused(await send(Array.from({ length: 3 }, () => ({ ...medium, id: uuidv7() }))), 413, "payload_too_large");
  refused(await send([oversized, oversized, oversized]), 413, "payload_too_large");
  refused(await get(page, { stateVector: "AAAB" }), 400, "invalid_input");
  refused(await get(page, { stateVector: "AB" }), 400, "invalid_input");
  refused(await anon.request("GET", `${DOCS}/snapshot?id=${page}&stateVector=AA`, undefined, access), 400, "invalid_input");
  refused(await get(page, { stateVector: b64(Buffer.alloc(4100)) }), 413, "payload_too_large");
  const large = docFrom();
  append(large, "x".repeat(4 * 1024 * 1024));
  app.db.$client.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(encode(large), page);
  refused(await get(), 413, "document_too_large");
  expect((await snapshot(page, { stateVector: b64(Y.encodeStateVector(large)) })).update).toBe("AAA");
  let reply: LightMyRequestResponse | undefined;
  for (let i = 0; i < 30; i++) {
    reply = await get();
    if (reply.statusCode === 429) break;
  }
  refused(reply!, 429, "too_many_requests");
  expect(Number(reply!.headers["retry-after"])).toBeGreaterThan(0);
  refused(await send([update(Buffer.of(0, 0))]), 429, "too_many_requests");
  // Checking for changes and reading in bulk have counts of their own.
  await changes();
  ok(await bulk([{ id: page, stateVector: b64(Y.encodeStateVector(large)) }]));
  const second = bearer((await signInDevice(anon, owner)).access_token);
  expect((await get(page, { stateVector: "AAAB" }, second)).statusCode).toBe(400);
  expect(receipts()).toBe(0);
});

it("answers for every page of a bulk read as the single read does, and hides a page that can't be read like one that doesn't exist", async () => {
  const reader = await inviteUser(app, owner, { name: "Reader", email: "reader@example.test", password: "reader-password" });
  const readerAccess = bearer((await signInDevice(anon, reader)).access_token);
  const text = docFrom();
  append(text, "Shared text");
  seedBody(text);
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: await reader.id(), role: "viewer" }));
  const empty = await reader.createPage(await reader.personalWorkspace(), "Empty");
  const secret = await owner.createPage(space, "Secret");
  const hidden = docFrom();
  append(hidden, "Not for the reader");
  seedBody(hidden, secret);
  const board = randomUUID();
  app.db.insert(pages).values({ id: board, workspaceId: await reader.personalWorkspace(), pageType: "whiteboard", title: "Board" }).run();
  const missing = randomUUID();

  const ids = [secret, page, missing, board, empty];
  const reply = await bulk(ids.map((id) => ({ id })), readerAccess);
  const { documents, later } = mobileDocumentSnapshotsSchema.parse(ok(reply));
  expect(later).toEqual([]);
  expect(documents.map(({ id }) => id)).toEqual(ids);
  for (const [index, id] of ids.entries()) {
    const single = await get(id, {}, readerAccess);
    const { incarnation: _, ...answer } = single.json();
    const { error, message } = answer;
    expect(documents[index], id).toEqual(single.statusCode === 200 ? answer : { id, error, message, status: single.statusCode });
  }
  expect({ ...documents[0], id: missing }).toEqual(documents[2]);
  expect(documents[2]).toMatchObject({ status: 404 });
  expect(reply.body).not.toContain(b64(encode(hidden)));

  // A share that ends counts at once.
  ok(await owner.delete(`/api/pages/${page}/shares/${await reader.id()}`));
  const ended = mobileDocumentSnapshotsSchema.parse(ok(await bulk([{ id: page }], readerAccess)));
  expect({ ...ended.documents[0], id: missing }).toEqual(documents[2]);

  // The state vector makes it a catch-up, as with a single read.
  const caughtUp = mobileDocumentSnapshotsSchema.parse(ok(await bulk([{ id: page, stateVector: b64(Y.encodeStateVector(text)) }])));
  expect(caughtUp.documents).toMatchObject([{ id: page, update: "AAA" }]);
});

it("ends a bulk read when the device is signed out in the middle of it", async () => {
  const text = docFrom();
  append(text, "Read before");
  seedBody(text);
  const second = await owner.createPage(space, "Second");
  const userId = await owner.id();
  const { collab } = app;
  const read = collab.documentRoomState.bind(collab);
  // Right after the first page was read, before the second.
  const spy = vi.spyOn(collab, "documentRoomState").mockImplementationOnce((id) => {
    queueMicrotask(() => revokeDevices(app.db, null, { userId }, "user_revoked"));
    return read(id);
  });
  const reply = await bulk([{ id: page }, { id: second }]);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(reply.statusCode).toBe(401);
  expect(reply.body).not.toContain(b64(encode(text)));
});

it("bounds a bulk read by its pages and bytes, and returns what is left for later", async () => {
  refused(await bulk([]), 400, "invalid_input");
  refused(await bulk([{ id: page }, { id: page }]), 400, "invalid_input");
  refused(await bulk(Array.from({ length: MOBILE_DOCUMENT_SNAPSHOTS_MAX + 1 }, () => ({ id: randomUUID() }))), 400, "invalid_input");
  refused(await bulk([{ id: page }], access, "0".repeat(32)), 409, "mobile_generation_changed");
  const ids = [page, await owner.createPage(space, "Second"), await owner.createPage(space, "Third"), await owner.createPage(space, "Large")];
  const store = (id: string, length: number) => {
    const doc = docFrom();
    append(doc, "x".repeat(length));
    app.db.$client.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(encode(doc), id);
  };
  for (const id of ids.slice(0, 3)) store(id, MOBILE_DOCUMENT_SNAPSHOTS_BYTES * 0.45);
  store(ids[3]!, MOBILE_DOCUMENT_SNAPSHOTS_BYTES);
  const first = mobileDocumentSnapshotsSchema.parse(ok(await bulk(ids.map((id) => ({ id })))));
  expect(first.documents.map(({ id }) => id)).toEqual(ids.slice(0, 2));
  expect(first.later).toEqual(ids.slice(2));
  const second = mobileDocumentSnapshotsSchema.parse(ok(await bulk(first.later.map((id) => ({ id })))));
  expect(second.later).toEqual([]);
  // One page alone fills an answer: the single route has it.
  expect(second.documents).toMatchObject([{ id: ids[2], sequence: expect.any(String) }, { id: ids[3], status: 413, error: "document_batch_too_large" }]);
  ok(await get(ids[3]));
});

it("refuses a device that ignores the pace of bulk reads, without holding up what a person does", async () => {
  const statuses: number[] = [];
  let last: LightMyRequestResponse | undefined;
  for (let i = 0; i < 20; i++) statuses.push((last = await bulk([{ id: page }])).statusCode);
  expect(statuses.filter((status) => status === 200)).toHaveLength(MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE);
  refused(last!, 429, "too_many_requests");
  expect(Number(last!.headers["retry-after"])).toBeGreaterThan(0);
  await snapshot();
  await changes();
  const typed = docFrom();
  append(typed, "Typed meanwhile");
  ok(await send([update(encode(typed))]));
  for (let i = 0; i < 40; i++) last = await anon.post(`${DOCS}/changes`, { incarnation, documents: [{ id: page, sequence: "0" }] }, access);
  refused(last!, 429, "too_many_requests");
  // Refused requests still count in the 300 that one sign-in has for everything.
  for (let i = 0; i < 300; i++) last = await bulk([{ id: page }]);
  expect(last!.statusCode).toBe(429);
  expect((await get()).statusCode).toBe(429);
});

it("allows a new ID for an already durable update without another store", async () => {
  app.db.$client.exec(`
    CREATE TEMP TABLE document_body_writes (page_id TEXT);
    CREATE TEMP TRIGGER count_body_writes AFTER UPDATE OF content_state ON pages
    BEGIN INSERT INTO document_body_writes VALUES (NEW.id); END;
  `);
  const doc = docFrom();
  append(doc, "Already stored");
  const first = update(encode(doc));
  const second = update(encode(doc));
  ok(await send([first]));
  const events = documentChanges();
  ok(await send([second]));
  expect(receipts()).toBe(2);
  expect(history()).toBe(1);
  expect(documentChanges()).toBe(events);
  expect(scalar("SELECT count(*) FROM document_body_writes WHERE page_id = ?", page)).toBe(1);
});

it.each(["unknownBlock", "unknownInline", "unknownMark", "unknownAttribute"] as const)(
  "retains the document model's %s fixture byte for byte",
  async (fixture) => {
    const original = Buffer.from(fixtures[fixture], "base64");
    const device = docFrom(original);
    ok(await send([update(original)]));
    expect(unbase64((await snapshot()).update)).toEqual(original);
    const later = edit(device, () => append(device, "Native sibling"));
    ok(await send([update(later)]));
    expect(persisted()).toEqual(encode(device));
    const unknownClientIds = new Set(Y.decodeUpdate(original).structs.map((struct) => struct.id.client));
    const matched = Y.decodeUpdate(persisted()!).structs.filter((struct) => unknownClientIds.has(struct.id.client));
    const signature = (items: typeof matched) => items.map(({ id, length }) => [id, length]);
    expect(signature(matched)).toEqual(signature(Y.decodeUpdate(original).structs));
  },
);

it("updates browser search, projection, history, backlinks, reminders, stamps and button revisions", async () => {
  const recipient = await inviteUser(app, owner, { name: "Reader", email: "reader@example.test", password: "reader-password" });
  const recipientId = await recipient.id();
  const ownerId = await owner.id();
  const target = await owner.createPage(space, "Referenced");
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: recipientId, role: "viewer" }));
  const push = vi.spyOn(app.notifier, "push").mockResolvedValue(undefined);
  const before = await snapshot();
  const client = docFrom(before.update);
  const button = () => anon.request("GET", `/api/mobile/v1/actions/revisions?kind=block&pageId=${page}&blockId=press`, undefined, access);
  const change = update(
    edit(client, () =>
      setProsemirrorJSON(client, {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Capybara notes" },
              { type: "pageLink", attrs: { pageId: target, title: "Referenced" } },
              { type: "userMention", attrs: { userId: recipientId, name: "Reader", id: "reader-mention", by: ownerId } },
              { type: "dateMention", attrs: { id: "reminder", date: "2099-12-01", remindAt: "2099-12-01T10:00:00Z", remindUser: ownerId } },
            ],
          },
          { type: "buttonBlock", attrs: { id: "press", config: { label: "Press", steps: [{ type: "open", url: "/page/nothing" }] } } },
        ],
      }),
    ),
  );
  ok(await send([change]));
  expect(ok(await owner.get("/api/search?q=Capybara")).results).toEqual(expect.arrayContaining([expect.objectContaining({ id: page })]));
  const projected = ok(await owner.get(`/api/pages/${page}/content`)).content;
  expect(projected.content[0].content[0]).toEqual({ type: "text", text: "Capybara notes" });
  const versions = ok(await owner.get(`/api/pages/${page}/history`)).versions;
  expect(versions).toHaveLength(1);
  expect(ok(await owner.get(`/api/pages/${page}/history/${versions[0].id}`)).content).toEqual(projected);
  expect(ok(await owner.get(`/api/pages/${target}/backlinks`)).pages).toEqual(expect.arrayContaining([expect.objectContaining({ id: page })]));
  expect(scalar("SELECT updated_by FROM pages WHERE id = ?", page)).toBe(ownerId);
  expect(scalar("SELECT updated_at FROM pages WHERE id = ?", page)).toBeGreaterThan(Date.now() - 10_000);
  expect(scalar("SELECT count(*) FROM reminders WHERE page_id = ?", page)).toBe(1);
  const firstButton = ok(await button()).revision;
  expect(firstButton).toEqual(expect.any(String));

  // An unrelated S06 command wakes the same outbox worker that starts on boot and polls in the background.
  const wake = ok(
    await anon.post(
      "/api/mobile/v1/commands",
      {
        incarnation,
        commands: [
          {
            id: uuidv7(),
            type: "page.create",
            base: {},
            dependsOn: [],
            payload: { id: randomUUID(), workspaceId: space, parentId: null, title: "Wake delivery", pageType: "document", linkInParent: false },
          },
        ],
      },
      access,
    ),
  );
  expect(wake.outcomes[0]?.outcome).toBe("applied");
  await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  expect(scalar("SELECT count(*) FROM page_mentions WHERE page_id = ?", page)).toBe(1);

  const changedLabel = update(
    edit(client, () => {
      const node = body(client).get(1) as Y.XmlElement<{ config: object }>;
      node.setAttribute("config", { label: "Updated", steps: [{ type: "open", url: "/page/nothing" }] });
    }),
  );
  ok(await send([changedLabel]));
  expect(ok(await button()).revision).not.toBe(firstButton);
  ok(await send([change]));
  expect(history()).toBe(1);
  expect(push).toHaveBeenCalledTimes(1);
  expect((await changes(before.sequence)).changed).toEqual([{ id: page, sequence: (await snapshot()).sequence }]);
});

it("merges an offline edit with a browser history restore in the same generation", async () => {
  ok(await owner.put(`/api/pages/${page}/content`, { markdown: "Old version" }));
  ok(await owner.put(`/api/pages/${page}/content`, { markdown: "Current before restore" }));
  const old = ok(await owner.get(`/api/pages/${page}/history`)).versions[0].id;
  const device = docFrom((await snapshot()).update);
  const pending = update(edit(device, () => append(device, "Offline insert")));
  ok(await owner.post(`/api/pages/${page}/history/${old}/restore`));
  const expected = docFrom(persisted()!);
  Y.applyUpdate(expected, unbase64(pending.update));
  ok(await send([pending]));
  expect(persisted()).toEqual(encode(expected));
  expect(body(expected).toString()).toContain("Offline insert");
  expect(body(expected).toString()).toContain("Old version");
});

it("keeps the first version of a stored body before a device changes it", async () => {
  const doc = docFrom();
  append(doc, "Existing version");
  seedBody(doc);
  expect(history()).toBe(0);
  ok(await send([update(edit(doc, () => body(doc).delete(0, 1)))]));
  const versions = ok(await owner.get(`/api/pages/${page}/history`)).versions;
  expect(versions).toHaveLength(1);
  expect(ok(await owner.get(`/api/pages/${page}/history/${versions[0].id}`)).content.content[0].content[0].text).toBe("Existing version");
});

it("matches browser access for owners, administrators, members, direct and group guests, viewers, commenters and editors", async () => {
  const members: [string, Client, boolean, boolean][] = [];
  const shared = randomUUID();
  app.db.insert(workspaces).values({ id: shared, name: "Shared", kind: "shared" }).run();
  const subject = await inviteUser(app, owner, { name: "Space owner", email: "space@example.test", password: "example-password" });
  app.db
    .insert(workspaceMembers)
    .values({ workspaceId: shared, userId: await subject.id(), role: "owner" })
    .run();
  const id = await subject.createPage(shared, "Shared content");
  members.push(["owner", subject, true, true], ["administrator", owner, false, false]);
  for (const [index, label] of ["member", "direct guest", "group guest", "viewer", "commenter", "editor"].entries()) {
    const input = { name: label, email: `role${index}@example.test`, password: "example-password" };
    const guest = label.endsWith("guest");
    const client = guest ? new Client(app) : await inviteUser(app, owner, input);
    if (guest) {
      await createUser(app.db, { ...input, role: "guest", locale: "en" });
      ok(await client.post("/api/auth/login", input));
    }
    const userId = await client.id();
    const editable = !["viewer", "commenter"].includes(label);
    if (label === "group guest") {
      const groupId = randomUUID();
      app.db.insert(groups).values({ id: groupId, name: "Collaborators" }).run();
      app.db.insert(groupMembers).values({ groupId, userId }).run();
      app.db.insert(pageGroupPermissions).values({ pageId: id, groupId, role: "editor" }).run();
    } else if (label === "member") {
      app.db.insert(workspaceMembers).values({ workspaceId: shared, userId, role: "editor" }).run();
    } else {
      app.db
        .insert(pagePermissions)
        .values({ pageId: id, userId, role: label === "viewer" || label === "commenter" ? label : "editor" })
        .run();
    }
    members.push([label, client, true, editable]);
  }
  for (const [label, client, readable, editable] of members) {
    const headers = bearer((await signInDevice(anon, client)).access_token);
    expect((await client.get(`/api/pages/${id}/content`)).statusCode, label).toBe(readable ? 200 : 404);
    expect((await get(id, {}, headers)).statusCode, label).toBe(readable ? 200 : 404);
    expect((await client.post(`/api/pages/${id}/content`, { markdown: label })).statusCode, label).toBe(editable ? 200 : 404);
    const doc = docFrom();
    append(doc, `device: ${label}`);
    const before = persisted(id);
    const write = await send([update(encode(doc))], id, incarnation, headers);
    expect(write.statusCode, `${label}: ${write.body}`).toBe(editable ? 200 : 404);
    if (!editable) expect(persisted(id), label).toEqual(before);
  }
  const browser = members[0]![1];
  const revoked = bearer((await signInDevice(anon, browser)).access_token);
  const ownSession = ok(await anon.request("GET", PATH + "/current", undefined, revoked));
  expect((await browser.delete(`${PATH}/${ownSession.session.id}`)).statusCode).toBe(204);
  ok(await browser.get(`/api/pages/${id}/content`));
  refused(await get(id, {}, revoked), 401, "session_revoked");
  refused(await send([update(Buffer.of(0, 0))], id, incarnation, revoked), 401, "session_revoked");
  refused(await anon.post(`${DOCS}/changes`, { incarnation, documents: [{ id, sequence: "0" }] }, revoked), 401, "session_revoked");
}, 20_000);

it("enforces lifecycle, Document type and restore generation before an update or replay", async () => {
  const client = docFrom();
  append(client, "Device body");
  const pending = update(encode(client));
  ok(await owner.patch(`/api/pages/${page}`, { locked: true }));
  refused(await send([pending]), 423, "locked");
  ok(await get());
  ok(await owner.patch(`/api/pages/${page}`, { locked: false }));
  refused(await send([pending], page, "0".repeat(32)), 409, "mobile_generation_changed");
  refused(await get(page, { incarnation: "0".repeat(32) }), 409, "mobile_generation_changed");
  const parent = await owner.createPage(space, "Trashed ancestor");
  const child = await owner.createPage(space, "Child", parent);
  app.db.$client.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), parent);
  refused(await get(child), 404, "not_found");
  refused(await send([pending], child), 404, "not_found");
  expect((await changes("0", child)).unavailable).toEqual([child]);
  const database = randomUUID();
  const row = randomUUID();
  const file = randomUUID();
  app.db
    .insert(pages)
    .values([
      { id: database, workspaceId: space, kind: "database", title: "Data" },
      { id: row, workspaceId: space, kind: "row", parentId: database, title: "Row" },
      { id: file, workspaceId: space, kind: "page", pageType: "file", title: "File" },
    ])
    .run();
  for (const id of [database, file]) {
    refused(await get(id), 409, "unsupported_page_type");
    refused(await send([pending], id), 409, "unsupported_page_type");
  }
  expect(receipts()).toBe(0);
  expect(persisted()).toBeNull();
  // A database lock leaves its row bodies editable. The row's own lock still applies.
  app.db.$client.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(database);
  ok(await send([pending], row));
  expect(persisted(row)).toEqual(encode(client));
  expect((await changes("0", row)).changed).toEqual([{ id: row, sequence: (await snapshot(row)).sequence }]);
  app.db.$client.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(row);
  refused(await send([pending], row), 423, "locked");
  expect(receipts()).toBe(1);
});

it.each(["grant", "session"] as const)("rechecks the %s after waiting for a loading browser room", async (revocation) => {
  const member = await inviteUser(app, owner, { name: "Editor", email: "editor@example.test", password: "editor-password" });
  const userId = await member.id();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId, role: "editor" }));
  const headers = bearer((await signInDevice(anon, member)).access_token);
  const { session } = ok(await anon.request("GET", PATH + "/current", undefined, headers));
  const live = await app.collab.openDirectConnection(page, { userId });
  const map = app.collab.loadingDocuments;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const loading = new Promise<NonNullable<typeof live.document>>((resolve) => {
    release = () => resolve(live.document!);
  });
  const read = map.get.bind(map);
  const observe = vi.spyOn(map, "get").mockImplementation((id) => {
    if (id === page) entered();
    return read(id);
  });
  map.set(page, loading);
  const local = docFrom();
  append(local, "Must not land");
  const request = send([update(encode(local))], page, incarnation, headers);
  try {
    await waiting;
    if (revocation === "grant") ok(await owner.delete(`/api/pages/${page}/shares/${userId}`));
    else expect((await member.delete(`${PATH}/${session.id}`)).statusCode).toBe(204);
  } finally {
    map.delete(page);
    release();
    observe.mockRestore();
  }
  refused(await request, revocation === "grant" ? 404 : 401, revocation === "grant" ? "not_found" : "session_revoked");
  expect(receipts()).toBe(0);
  expect(persisted()).toBeNull();
  expect(body(live.document!).length).toBe(0);
  await live.disconnect();
});

it("expires old IDs, checks future skew and leaves the update retryable with a current ID", async () => {
  const doc = docFrom();
  append(doc, "Queued edit");
  const now = Date.now();
  refused(await send([update(encode(doc), uuidv7(now - MOBILE_COMMAND_RETENTION_MS - 1000))]), 409, "document_update_expired");
  refused(await send([update(encode(doc), uuidv7(now + 6 * 60_000))]), 409, "document_clock_skew");
  expect(receipts()).toBe(0);
  ok(await send([update(encode(doc), uuidv7(now))]));
  expect(persisted()).toEqual(encode(doc));
});

it.each([5, 23, 99])("converges through repeatable random interleavings of web, device, retry and reload (seed %s)", async (seed) => {
  let bits = seed;
  const next = () => {
    bits = (Math.imul(bits, 1_664_525) + 1_013_904_223) >>> 0;
    return bits >>> 16;
  };
  const expected = docFrom();
  const ownerId = await owner.id();
  let web = await app.collab.openDirectConnection(page, { userId: ownerId });
  const pending: ReturnType<typeof update>[] = [];
  for (let step = 0; step < 24; step++) {
    switch (next() % 4) {
      case 0:
        await web.transact((doc) =>
          Y.applyUpdate(
            doc,
            edit(expected, () => append(expected, `Web ${step}`)),
          ),
        );
        break;
      case 1: {
        const replica = docFrom(encode(expected));
        const latest = update(
          edit(replica, () => {
            if (body(replica).length && next() % 2) body(replica).delete(next() % body(replica).length, 1);
            else append(replica, `Device ${step}`);
          }),
        );
        ok(await send([latest]));
        Y.applyUpdate(expected, unbase64(latest.update));
        pending.push(latest);
        break;
      }
      case 2:
        if (pending.length) ok(await send([pending[next() % pending.length]!]));
        break;
      case 3:
        await web.disconnect();
        web = await app.collab.openDirectConnection(page, { userId: ownerId });
        break;
    }
    expect(encode(web.document!)).toEqual(encode(expected));
  }
  await web.disconnect();
  expect(unbase64((await snapshot()).update)).toEqual(encode(expected));
  expect(receipts()).toBe(pending.length);
});

it("survives an abrupt process exit with a loaded room and rotates after a file rollback", async ({ onTestFinished }) => {
  const file = join(app.config.dataDir, "durable.sqlite");
  const backup = join(app.config.dataDir, "before.sqlite");
  await app.db.$client.backup(file);
  const seeded = openDb(file);
  await seeded.$client.backup(backup);
  seeded.$client.close();

  const env = {
    DATA_DIR: app.config.dataDir,
    APP_URL: app.config.appUrl,
    APP_SECRET: app.config.appSecret,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  };
  const doc = docFrom();
  append(doc, "Acknowledged before crash");
  const payload = { id: page, incarnation, updates: [update(encode(doc))] };
  const process = fork(fileURLToPath(new URL("./mobile-documents-crash-worker.ts", import.meta.url)), {
    execArgv: ["--import", "tsx"],
  });
  const exited = once(process, "exit");
  onTestFinished(async () => {
    if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    await exited;
  });
  const reply = once(process, "message");
  try {
    process.send({ file, env, authorization: access.authorization, payload });
    expect(await exited).toEqual([0, null]);
    const [{ status, body }] = await reply;
    expect(status, body).toBe(200);
    const reopened = await buildApp({ db: openDb(file), config: app.config });
    try {
      const room = await reopened.collab.openDirectConnection(page);
      expect(encode(room.document!)).toEqual(encode(doc));
      const snap = ok(await new Client(reopened).request("GET", `${DOCS}/snapshot?id=${page}`, undefined, access));
      expect(snap.incarnation).toBe(incarnation);
      const replay = await new Client(reopened).post(`${DOCS}/updates`, payload, access);
      expect(ok(replay)).toEqual(JSON.parse(body));
      await room.disconnect();
    } finally {
      await reopened.close();
      reopened.db.$client.close();
    }

    // Keep the sidecar from the acknowledged write and replace SQLite with the earlier copy.
    copyFileSync(backup, file);
    const rolledBack = await buildApp({ db: openDb(file), config: app.config });
    try {
      const restored = new Client(rolledBack);
      refused(await restored.post(`${DOCS}/updates`, payload, access), 409, "mobile_generation_changed");
      refused(await restored.post(`${DOCS}/changes`, { incarnation, documents: [{ id: page, sequence: "0" }] }, access), 409, "mobile_generation_changed");
      expect(ok(await restored.request("GET", `${DOCS}/snapshot?id=${page}`, undefined, access)).incarnation).not.toBe(incarnation);
    } finally {
      await rolledBack.close();
      rolledBack.db.$client.close();
    }
  } finally {
    if (process.exitCode === null) process.kill();
  }
}, 90_000);

it("keeps the open room, history and receipt untouched if the final commit fails", async () => {
  const room = await app.collab.openDirectConnection(page);
  const local = docFrom();
  append(local, "Staged body");
  const pending = update(encode(local));
  const before = documentChanges();
  const publish = vi.spyOn(app.collab, "publishStoredDocument");
  app.db.$client.exec(`
    CREATE TEMP TABLE parent (id TEXT PRIMARY KEY);
    CREATE TEMP TABLE invalid_snapshot (id TEXT REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fail_history_commit AFTER INSERT ON page_snapshots
    BEGIN INSERT INTO invalid_snapshot VALUES (NEW.id); END;
  `);
  refused(await send([pending]), 500, "internal");
  expect(publish).not.toHaveBeenCalled();
  expect(persisted()).toBeNull();
  expect(receipts()).toBe(0);
  expect(history()).toBe(0);
  expect(documentChanges()).toBe(before);
  expect(body(room.document!).length).toBe(0);
  app.db.$client.exec("DROP TRIGGER fail_history_commit");
  ok(await send([pending]));
  expect(encode(room.document!)).toEqual(encode(local));
  expect(persisted()).toEqual(encode(local));
  await room.disconnect();
});

it("keeps automation and webhook triggers on the same row operations as the browser", async () => {
  const database = ok(await owner.post("/api/databases", { workspaceId: space, parentId: null, title: "Work" })).database.id;
  const row = ok(await owner.post(`/api/databases/${database}/rows`, { title: "Existing row" })).row.id;
  const trigger = vi.spyOn(app.automations, "rowChanged");
  const made = ok(
    await owner.post(`/api/databases/${database}/automations`, {
      name: "Run for new rows",
      enabled: true,
      trigger: { type: "row_added" },
      steps: [{ type: "webhook", url: "https://example.test/row-added", body: "{}" }],
    }),
  );
  ok(await owner.put(`/api/pages/${row}/content`, { markdown: "Browser edit" }));
  const replica = docFrom((await snapshot(row)).update);
  const pending = update(edit(replica, () => append(replica, "Device edit")));
  ok(await send([pending], row));
  ok(await send([pending], row));
  await app.automations.idle();
  expect(trigger).not.toHaveBeenCalled();
  expect(scalar("SELECT count(*) FROM automation_runs WHERE automation_id = ?", made.automation.id)).toBe(0);
  expect(scalar("SELECT count(*) FROM mobile_command_effects")).toBe(0);
});

it("uses the same history interval for 25 web saves and device batches and retains room authors", async () => {
  const other = await owner.createPage(space, "Web history");
  const ownerId = await owner.id();
  const baseline = docFrom();
  append(baseline, "Original");
  const device = docFrom(seedBody(baseline));
  seedBody(baseline, other);
  const mobileRoom = await app.collab.openDirectConnection(page, { userId: ownerId });
  const browser = await app.collab.openDirectConnection(other, { userId: ownerId });
  for (let i = 0; i < 25; i++) {
    ok(await send([update(edit(device, () => append(device, `Edit ${i}`)))]));
    await browser.transact((doc) => append(doc, `Edit ${i}`));
    await app.collab.debouncer.executeNow(`onStoreDocument-${other}`);
  }
  expect(history()).toBe(1);
  expect(history(other)).toBe(history());
  const editor = await inviteUser(app, owner, { name: "Second author", email: "author@example.test", password: "example-password" });
  const editorId = await editor.id();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: editorId, role: "editor" }));
  const second = bearer((await signInDevice(anon, editor)).access_token);
  app.db.$client.prepare("UPDATE page_snapshots SET created_at = ? WHERE page_id IN (?, ?)").run(Date.now() - SNAPSHOT_INTERVAL - 10_000, page, other);
  ok(await send([update(edit(device, () => append(device, "After the interval")))], page, incarnation, second));
  await browser.transact((doc) => append(doc, "After the interval"));
  await app.collab.debouncer.executeNow(`onStoreDocument-${other}`);
  expect(history()).toBe(2);
  expect(history(other)).toBe(history());
  const authors = scalar<string>("SELECT authors FROM page_snapshots WHERE page_id = ? ORDER BY created_at DESC LIMIT 1", page);
  expect(JSON.parse(authors).sort()).toEqual([ownerId, editorId].sort());
  await mobileRoom.disconnect();
  await browser.disconnect();
});

it("projects once for a 16-update batch and sends only the integrated delta to the room", async () => {
  const baseline = docFrom();
  baseline.transact(() => {
    for (let i = 0; i < 1500; i++) append(baseline, `${i} `.padEnd(200, "lorem ipsum "));
  });
  const device = docFrom(seedBody(baseline));
  const live = await app.collab.openDirectConnection(page);
  const projection = vi.spyOn(documentWire, "projectUpdate");
  const publish = vi.spyOn(app.collab, "publishStoredDocument");
  try {
    for (const count of [1, 16]) {
      projection.mockClear();
      publish.mockClear();
      const batch = Array.from({ length: count }, (_, i) => update(edit(device, () => append(device, `Batch ${count} item ${i}`))));
      ok(await send(batch));
      expect(projection).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]![1]?.byteLength).toBeLessThan(1024);
      expect(encode(live.document!)).toEqual(encode(device));
      expect(persisted()).toEqual(encode(device));
    }
  } finally {
    projection.mockRestore();
    publish.mockRestore();
    await live.disconnect();
  }
});

it("charges large Documents more per session and lets a receipt replay bypass the write cost", async () => {
  const large = docFrom();
  append(large, "x".repeat(2 * 1024 * 1024));
  const device = docFrom(seedBody(large));
  let saved: ReturnType<typeof update> | undefined;
  for (let i = 0; i < 6; i++) {
    saved = update(edit(device, () => append(device, `Edit ${i}`)));
    ok(await send([saved]));
  }
  const next = update(edit(device, () => append(device, "Throttled")));
  const limited = await send([next]);
  refused(limited, 429, "too_many_requests");
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  expect(receipts()).toBe(6);
  expect(body(docFrom(persisted()!)).toString()).not.toContain("Throttled");
  ok(await send([saved!]));
  const second = bearer((await signInDevice(anon, owner)).access_token);
  ok(await send([next], page, incarnation, second));
  expect(encode(device)).toEqual(persisted());
});

it("discards a room after post-commit publish fails and refuses its stale store", async () => {
  const old = await app.collab.openDirectConnection(page);
  const local = docFrom();
  append(local, "Acknowledged device text");
  const pending = update(encode(local));
  const publish = vi.spyOn(app.collab, "publishStoredDocument").mockImplementationOnce(() => {
    throw new Error("Publish failed before applying the delta");
  });
  refused(await send([pending]), 500, "internal");
  expect(app.collab.documents.has(page)).toBe(false);
  expect(persisted()).toEqual(encode(local));
  expect(receipts()).toBe(1);
  publish.mockRestore();
  ok(await send([pending]));
  const next = await app.collab.openDirectConnection(page);
  expect(encode(next.document!)).toEqual(encode(local));

  await next.transact((doc) => append(doc, "Browser after reconnect"));
  const pendingSave = `onStoreDocument-${page}`;
  expect(app.collab.debouncer.isDebounced(pendingSave)).toBe(true);
  await old.transact((doc) => append(doc, "Stale edit"));
  await old.disconnect();
  expect(app.collab.debouncer.isDebounced(pendingSave)).toBe(true);
  expect(persisted()).toEqual(encode(local));
  await next.disconnect();
  expect(body(docFrom(persisted()!)).toString()).toContain("Acknowledged device text");
  expect(body(docFrom(persisted()!)).toString()).toContain("Browser after reconnect");
});

it("reports web and peer body changes through Document heads without consuming catalog journal entries", async () => {
  const reader = await inviteUser(app, owner, { name: "Cached reader", email: "cache@example.test", password: "example-password" });
  const readerId = await reader.id();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: readerId, role: "viewer" }));
  const readerAccess = bearer((await signInDevice(anon, reader)).access_token);
  const cached = await snapshot(page, {}, readerAccess);
  const catalogClock = () => scalar<string>("SELECT seq FROM mobile_catalog_clock");
  const catalog = catalogClock();
  const browser = await app.collab.openDirectConnection(page, { userId: await owner.id() });
  for (let i = 0; i < 3; i++) {
    await browser.transact((doc) => append(doc, `Browser save ${i}`));
    await app.collab.debouncer.executeNow(`onStoreDocument-${page}`);
  }
  expect(catalogClock()).toBe(catalog);
  const afterWeb = await changes(cached.sequence, page, readerAccess);
  expect(afterWeb.changed).toEqual([{ id: page, sequence: documentChanges() }]);
  const peer = docFrom((await snapshot()).update);
  ok(await send([update(edit(peer, () => append(peer, "Another device")))]));
  const afterPeer = await changes(afterWeb.changed[0]!.sequence, page, readerAccess);
  expect(afterPeer.changed).toEqual([{ id: page, sequence: documentChanges() }]);
  expect(afterPeer.changed[0]!.sequence).not.toBe(afterWeb.changed[0]!.sequence);
  expect(catalogClock()).toBe(catalog);
  expect(scalar("SELECT count(*) FROM mobile_document_heads WHERE page_id = ?", page)).toBe(1);
  await browser.disconnect();
  ok(await owner.delete(`/api/pages/${page}/shares/${readerId}`));
  const hidden = await changes(cached.sequence, page, readerAccess);
  expect(hidden).toEqual({ incarnation, changed: [], unavailable: [page] });
});

it("reconnects the browser after discarding its room and saves in-flight and later edits", async () => {
  app.collab.configuration.debounce = 100;
  app.collab.configuration.maxDebounce = 400;
  const { doc: browser, provider } = await webEditor();
  const original = app.collab.documents.get(page)!;
  const closes = vi.fn();
  provider.on("close", closes);
  const other = await owner.createPage(space, "Another browser room");
  const { provider: otherProvider } = await webEditor(other);
  const otherRoom = app.collab.documents.get(other)!;
  const otherCloses = vi.fn();
  otherProvider.on("close", otherCloses);

  const local = docFrom((await snapshot()).update);
  const pending = update(edit(local, () => append(local, "Committed device edit")));
  const publish = vi.spyOn(app.collab, "publishStoredDocument").mockImplementationOnce(() => {
    append(browser, "In-flight browser edit");
    throw new Error("Publish failed before applying the device delta");
  });
  try {
    refused(await send([pending]), 500, "internal");
  } finally {
    publish.mockRestore();
  }

  await vi.waitFor(
    () => {
      const room = app.collab.documents.get(page);
      expect(room).toBeDefined();
      expect(room).not.toBe(original);
      expect(closes).toHaveBeenCalledWith(expect.objectContaining({ event: expect.objectContaining({ code: 4000 }) }));
      expect(provider.synced).toBe(true);
      expect(provider.isAuthenticated).toBe(true);
      expect(body(browser).toString()).toContain("Committed device edit");
      expect(body(room!).toString()).toContain("In-flight browser edit");
    },
    { timeout: 8000, interval: 50 },
  );

  append(browser, "Browser edit after reconnect");
  await vi.waitFor(
    () => {
      const text = scalar<string>("SELECT content_text FROM pages WHERE id = ?", page);
      for (const edit of ["Committed device edit", "In-flight browser edit", "Browser edit after reconnect"]) {
        expect(text).toContain(edit);
      }
      expect(persisted()).toEqual(encode(browser));
    },
    { timeout: 5000, interval: 50 },
  );
  expect(app.collab.documents.get(other)).toBe(otherRoom);
  expect(otherCloses).not.toHaveBeenCalled();
}, 20_000);

it("evicts the failed room even when its pending-save cleanup throws", async () => {
  const room = await app.collab.openDirectConnection(page);
  await room.transact((doc) => append(doc, "Queued browser edit"));
  const local = docFrom((await snapshot()).update);
  const pending = update(edit(local, () => append(local, "Committed device edit")));
  const publish = vi.spyOn(app.collab, "publishStoredDocument").mockImplementationOnce(() => {
    throw new Error("Publish failed");
  });
  const flush = vi.spyOn(app.collab.debouncer, "executeNow").mockImplementationOnce(() => {
    throw new Error("Could not start the queued store");
  });
  try {
    refused(await send([pending]), 500, "internal");
    expect(flush).toHaveBeenCalledWith(`onStoreDocument-${page}`);
    expect(app.collab.documents.has(page)).toBe(false);
  } finally {
    flush.mockRestore();
    publish.mockRestore();
  }
  await app.collab.debouncer.executeNow(`onStoreDocument-${page}`);
  const reopened = await app.collab.openDirectConnection(page);
  expect(encode(reopened.document!)).toEqual(encode(local));
  ok(await send([pending]));
  await room.disconnect();
  await reopened.disconnect();
});

const latestAuthors = () =>
  JSON.parse(scalar<string>("SELECT authors FROM page_snapshots WHERE page_id = ? ORDER BY created_at DESC LIMIT 1", page)) as string[];
const ageVersions = () =>
  app.db.$client.prepare("UPDATE page_snapshots SET created_at = created_at - ? WHERE page_id = ?").run(SNAPSHOT_INTERVAL + 10_000, page);

it("credits both device editors in the history version of a Document without an open room", async () => {
  const doc = docFrom();
  append(doc, "Existing body");
  seedBody(doc);
  const ownerId = await owner.id();
  ok(await send([update(edit(doc, () => append(doc, "First device editor")))]));
  expect(history()).toBe(1);
  expect(latestAuthors()).toEqual([]);
  const editor = await inviteUser(app, owner, { name: "Second author", email: "author@example.test", password: "example-password" });
  const editorId = await editor.id();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: editorId, role: "editor" }));
  const second = bearer((await signInDevice(anon, editor)).access_token);
  ageVersions();
  ok(await send([update(edit(doc, () => append(doc, "Second device editor")))], page, incarnation, second));
  expect(app.collab.documents.has(page)).toBe(false);
  expect(history()).toBe(2);
  expect(latestAuthors().sort()).toEqual([ownerId, editorId].sort());
});

it("attributes a closed-room device edit on the next browser load and clears the authors for the next version", async () => {
  const doc = docFrom();
  append(doc, "Existing body");
  seedBody(doc);
  const ownerId = await owner.id();
  ok(await send([update(edit(doc, () => append(doc, "Device before browser")))]));
  expect(history()).toBe(1);
  const editor = await inviteUser(app, owner, { name: "Browser author", email: "author@example.test", password: "example-password" });
  const editorId = await editor.id();
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: editorId, role: "editor" }));
  ageVersions();
  const browser = await app.collab.openDirectConnection(page, { userId: editorId });
  try {
    expect(history()).toBe(2);
    expect(latestAuthors()).toEqual([ownerId]);
    ageVersions();
    await browser.transact((room) => append(room, "Browser next version"));
    await app.collab.debouncer.executeNow(`onStoreDocument-${page}`);
    expect(history()).toBe(3);
    expect(latestAuthors()).toEqual([editorId]);
  } finally {
    await browser.disconnect();
  }
});

it("caps an account's writes across device sessions while allowing a different account to edit", async () => {
  const second = bearer((await signInDevice(anon, owner)).access_token);
  const third = bearer((await signInDevice(anon, owner)).access_token);
  const doc = docFrom();
  for (const [headers, count] of [
    [access, 30],
    [second, 30],
    [third, 4],
  ] as const) {
    for (let i = 0; i < count; i++) ok(await send([update(edit(doc, () => append(doc, "One unit")))], page, incarnation, headers));
  }
  const pending = update(edit(doc, () => append(doc, "Account limit")));
  const response = await send([pending], page, incarnation, third);
  refused(response, 429, "too_many_requests");
  expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  expect(receipts()).toBe(64);
  expect(body(docFrom(persisted()!)).toString()).not.toContain("Account limit");

  const editor = await inviteUser(app, owner, { name: "Other account", email: "other@example.test", password: "example-password" });
  ok(await owner.put(`/api/pages/${page}/shares`, { userId: await editor.id(), role: "editor" }));
  const other = bearer((await signInDevice(anon, editor)).access_token);
  ok(await send([pending], page, incarnation, other));
  expect(persisted()).toEqual(encode(doc));
}, 20_000);

it("charges for a live Document larger than the stored body", async () => {
  const stored = docFrom();
  append(stored, "x".repeat(6 * 1024 * 1024));
  seedBody(stored);
  for (let i = 0; i < 2; i++) ok(await send([update(edit(stored, () => append(stored, "13 units")))]));
  app.collab.configuration.debounce = 60_000;
  app.collab.configuration.maxDebounce = 60_000;
  const livePage = await owner.createPage(space, "Unsaved browser body");
  const browser = await app.collab.openDirectConnection(livePage);
  try {
    await browser.transact((room) => append(room, "x".repeat(3 * 1024 * 1024)));
    expect(persisted(livePage)).toBeNull();
    const device = docFrom(encode(browser.document!));
    const pending = update(edit(device, () => append(device, "7 more units")));
    const response = await send([pending], livePage);
    refused(response, 429, "too_many_requests");
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    expect(receipts()).toBe(2);
    expect(persisted(livePage)).toBeNull();
    expect(body(browser.document!).length).toBe(1);
  } finally {
    await browser.disconnect();
  }
}, 30_000);

it("rechecks a revoked session inside the Document changes transaction", async () => {
  const sessionId = ok(await anon.request("GET", `${PATH}/current`, undefined, access)).session.id;
  const ownerId = await owner.id();
  const doc = docFrom();
  append(doc, "A new body head");
  ok(await send([update(encode(doc))]));
  expect((await changes()).changed).toEqual([{ id: page, sequence: documentChanges() }]);
  const start = app.db.transaction.bind(app.db);
  const transaction = vi.spyOn(app.db, "transaction").mockImplementationOnce((...args) => {
    expect(revokeDevices(app.db, null, { userId: ownerId, sessionId }, "user_revoked")).toBe(1);
    return start(...args);
  });
  try {
    const response = await anon.post(`${DOCS}/changes`, { incarnation, documents: [{ id: page, sequence: "0" }] }, access);
    expect(transaction).toHaveBeenCalledOnce();
    refused(response, 401, "session_revoked");
  } finally {
    transaction.mockRestore();
  }
});
