import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { mobileDocumentSnapshotSchema, mobileDocumentUpdatesResultSchema, t } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { CONTENT_FIELD, contentSearchText, encodeContent } from "../src/collab.js";
import { SNAPSHOT_INTERVAL } from "../src/history.js";
import { withLocale } from "../src/i18n.js";
import { HttpError } from "../src/http.js";
import { applyDocumentUpdates, prepareUpdates } from "../src/mobile/documents/store.js";
import * as documentWire from "../src/mobile/documents/wire.js";
import { assertUpdateEncoding } from "../src/mobile/documents/wire.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import fixtures from "../../../packages/document-model/test/fixtures/strict-updates.json";

/**
 * Strict updates (src/mobile/documents/README.md, "Strict updates"): a device that sends `strict: true` has a batch
 * refused, with nothing committed, when it would delete content or leave its own content deleted on arrival without
 * naming it in the batch's delete sets.
 */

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

type Reason = "arrives_deleted" | "deletes_unnamed";
type Row = { id: string; update: string };
type Range = { client: number; clock: number; len: number };

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function hides(response: LightMyRequestResponse, id: string, reason: Reason) {
  expect(response.statusCode, response.body).toBe(409);
  // The test accounts read French (helpers.ts): the message is the user's own language.
  const message = withLocale("fr", () => t("error.documentUpdateHidesContent"));
  expect(response.json()).toEqual({ error: "document_update_hides_content", message, id, reason });
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const unbase64 = (text: string) => Buffer.from(text, "base64url");
const body = (doc: Y.Doc) => doc.getXmlFragment(CONTENT_FIELD);
const encode = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc));
const row = (bytes: Uint8Array, id = uuidv7()): Row => ({ id, update: b64(bytes) });

function docFrom(update?: Uint8Array | null, options: { gc?: boolean; clientID?: number } = {}) {
  const doc = new Y.Doc({ gc: options.gc ?? true });
  if (options.clientID !== undefined) doc.clientID = options.clientID;
  docs.push(doc);
  if (update) Y.applyUpdate(doc, update);
  return doc;
}

function append(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  body(doc).insert(body(doc).length, [p]);
}

/** The text node of a top-level paragraph. */
const textOf = (doc: Y.Doc, index: number) => (body(doc).get(index) as Y.XmlElement).get(0) as Y.XmlText;

/** The text of every block that holds text, depth first: what a reader sees, one entry per paragraph. */
function paragraphs(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (node: Y.XmlFragment | Y.XmlElement) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (children.length === 0 || children.some((child) => child instanceof Y.XmlText)))
      out.push(
        children.map((child) => (child instanceof Y.XmlText ? (child.toDelta() as { insert: string }[]).map(({ insert }) => insert).join("") : "")).join(""),
      );
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(body(doc));
  return out;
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

/** The device's join of the second top-level paragraph into the first, as the iPad's model writes it. */
const join = (doc: Y.Doc) =>
  edit(doc, () => {
    const first = textOf(doc, 0);
    first.insert(first.length, textOf(doc, 1).toString());
    body(doc).delete(1, 1);
  });

/**
 * A zero-struct update whose delete set lists `ranges`: how a device names content it has seen. Yjs's v1 encoding: no
 * structs, then per client its ID and its ranges as clock and length, all unsigned varints.
 */
function naming(ranges: Range[]) {
  const bytes: number[] = [];
  const varuint = (value: number) => {
    while (value > 0x7f) {
      bytes.push(0x80 | (value & 0x7f));
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  };
  const byClient = new Map<number, Range[]>();
  for (const range of ranges) byClient.set(range.client, [...(byClient.get(range.client) ?? []), range]);
  varuint(0);
  varuint(byClient.size);
  for (const [client, list] of byClient) {
    varuint(client);
    varuint(list.length);
    for (const { clock, len } of list.sort((a, b) => a.clock - b.clock)) {
      varuint(clock);
      varuint(len);
    }
  }
  return Uint8Array.from(bytes);
}

/** The sequence items of a type, its own item included, and of everything in it: what naming a whole node takes. */
function subtree(type: Y.AbstractType<any>, own = true): Range[] {
  const ranges: Range[] = own && type._item ? [{ client: type._item.id.client, clock: type._item.id.clock, len: 1 }] : [];
  for (let item = type._start; item; item = item.right) {
    if (item.content instanceof Y.ContentType) ranges.push(...subtree(item.content.type));
    else ranges.push({ client: item.id.client, clock: item.id.clock, len: item.length });
  }
  return ranges;
}

/** Characters of `client` in a text node, from its item chain (deleted ones included where the document keeps them). */
function charactersOf(text: Y.XmlText, client: number): Range[] {
  const ranges: Range[] = [];
  for (let item = text._start; item; item = item.right)
    if (item.id.client === client && item.content instanceof Y.ContentString) ranges.push({ client, clock: item.id.clock, len: item.length });
  return ranges;
}

function send(updates: Row[], strict?: boolean, headers = access, id = page) {
  return anon.post(`${DOCS}/updates`, { id, incarnation, ...(strict === undefined ? {} : { strict }), updates }, headers);
}

function get(id = page, query: Record<string, string> = {}, headers = access) {
  return anon.request("GET", `${DOCS}/snapshot?${new URLSearchParams({ id, ...(query.stateVector ? { incarnation } : {}), ...query })}`, undefined, headers);
}

async function snapshot(id = page, query: Record<string, string> = {}, headers = access) {
  return mobileDocumentSnapshotSchema.parse(ok(await get(id, query, headers)));
}

/** The device reads the difference from its state, as it does after a refusal. */
async function read(device: Y.Doc, headers = access) {
  const delta = await snapshot(page, { stateVector: b64(Y.encodeStateVector(device)) }, headers);
  Y.applyUpdate(device, unbase64(delta.update));
}

function scalar<T>(sql: string, ...args: unknown[]) {
  return app.db.$client
    .prepare(sql)
    .pluck()
    .get(...args) as T;
}

const persisted = (id = page) => scalar<Buffer | null>("SELECT content_state FROM pages WHERE id = ?", id);
const stored = (id = page) => paragraphs(docFrom(persisted(id)));
const receipts = () => scalar<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id LIKE 'document:%'");
const history = (id = page) => scalar<number>("SELECT count(*) FROM page_snapshots WHERE page_id = ?", id);
const latestAuthors = () =>
  JSON.parse(scalar<string>("SELECT authors FROM page_snapshots WHERE page_id = ? ORDER BY created_at DESC LIMIT 1", page)) as string[];

function seedBody(doc: Y.Doc, id = page) {
  const { state, json } = encodeContent(doc);
  const text = contentSearchText(app.db, json);
  app.db.$client.prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?").run(state, JSON.stringify(json), text, id);
  return state;
}

/** Two paragraphs written by client 1, the start of most cases here. */
function prose() {
  const doc = docFrom(null, { clientID: 1 });
  append(doc, "Alpha line");
  append(doc, "Beta line");
  return doc;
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
  // Let the rooms the browsers leave unload, and save their history version, while the database is open.
  await vi.waitFor(() => expect(app.collab.documents.size).toBe(0));
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

async function webEditor(id = page, clientID?: number) {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  class SessionWebSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie: owner.cookie } });
    }
  }
  const address = app.server.address() as { port: number };
  const doc = docFrom(null, { clientID });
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

const room = () => app.collab.documents.get(page)!;

/** Applies the browser's edit to the room through a real browser connection and waits until the room holds it. */
async function browserSaves(seed: Uint8Array, browser: Uint8Array) {
  seedBody(docFrom(seed));
  const { doc } = await webEditor();
  Y.applyUpdate(doc, browser);
  const expected = docFrom(seed);
  Y.applyUpdate(expected, browser);
  await vi.waitFor(() => expect(encode(room())).toEqual(encode(expected)));
  return doc;
}

type Base = "collected stored body" | "uncollected stored body" | "live room";
const BASES: Base[] = ["collected stored body", "uncollected stored body", "live room"];

/** The server state after the browser's edit: a stored body the browser's save wrote, with or without collection, or a room. */
async function serverAfter(base: Base, seed: Uint8Array, browser: Uint8Array) {
  if (base === "live room") return browserSaves(seed, browser);
  const doc = docFrom(seed, { gc: base === "collected stored body" });
  Y.applyUpdate(doc, browser);
  seedBody(doc);
  // The uncollected body still carries what the browser deleted; the collected one only placeholders.
  const { structs, ds } = Y.decodeUpdate(persisted()!);
  const kept = structs.some((s) => s instanceof Y.Item && Y.isDeleted(ds, s.id) && !(s.content instanceof Y.ContentDeleted));
  expect(kept).toBe(base === "uncollected stored body" && ds.clients.size > 0);
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------

describe("the web's real binding meeting the iPad's edits (fixtures from apps/web/test/strictDocumentUpdateFixtures.test.ts)", () => {
  type Fixture = { seed: string; browser: string; device: string[]; repair?: string[]; names?: string; namesText?: string; namesNodes?: string };
  type Outcome = {
    /** What the iPad's edit alone gets: refused for a reason, or taken with this text. */
    device: Reason | string[];
    /** The edit followed by the iPad's repair after its read: refused, or taken with this text. */
    repaired?: Reason | string[];
    /** The edit, the repair and a row naming the iPad's own deleted units: taken with this text; text or nodes alone are refused. */
    named?: string[];
    /** The device row each of those two refusals names (text only, nodes only): the first row whose own units stay unnamed. */
    namedRefusals?: [number, number];
  };
  const outcomes: Record<keyof typeof fixtures, Outcome> = {
    joinedAway: { device: "arrives_deleted", repaired: ["Alpha lineBeta line ipad"] },
    joinOverTyping: { device: "deletes_unnamed", repaired: ["Alpha lineBeta line browser"] },
    joinedInto: { device: ["Alpha ipad lineBeta line"] },
    enterMiddle: { device: ["Alpha ipad", " line", "Beta line"] },
    enterStart: { device: ["", "Alpha ipad line", "Beta line"] },
    wordRewritten: { device: ["the dog sat on the mat ipad", "Beta line"] },
    paragraphReplaced: { device: ["something else ipad", "Beta line"] },
    listEnter: { device: ["o ipad", "ne", "two"] },
    concurrentTyping: { device: ["Alpha ipad line web", "Beta line"] },
    concurrentDeletes: { device: ["ne", "Beta line"] },
    attributes: { device: ["Alpha line"] },
    blockType: { device: ["Alpha line", "Alpha line", "Beta line"] },
    boldInJoined: { device: ["Alpha lineBeta line"] },
    boldJoinedAway: { device: ["Alpha lineBeta line"] },
    hardBreakJoinedAway: { device: "arrives_deleted", repaired: "arrives_deleted", named: ["Alpha lineBeta line"] },
    // Naming the nodes only leaves the typed "three" in the second row unnamed.
    listItemDeletedList: { device: "arrives_deleted", repaired: "arrives_deleted", named: ["Intro"], namedRefusals: [0, 1] },
    mergedTextNode: { device: "arrives_deleted", repaired: ["webipadZW"] },
  };
  const cases = Object.keys(outcomes).flatMap((name) => BASES.map((base) => [name as keyof typeof fixtures, base] as const));

  it.each(cases)("%s on a %s", async (name, base) => {
    const fixture: Fixture = fixtures[name];
    const expected = outcomes[name];
    const bytes = (text: string) => Buffer.from(text, "base64");
    const browserDoc = await serverAfter(base, bytes(fixture.seed), bytes(fixture.browser));
    const device = fixture.device.map((text) => row(bytes(text)));
    const repair = (fixture.repair ?? []).map((text) => row(bytes(text)));
    const before = persisted();
    const first = await send(device, true);
    let taken = false;
    if (typeof expected.device === "string") {
      hides(first, device[0]!.id, expected.device);
      expect(persisted()).toEqual(before);
    } else {
      ok(first);
      expect(stored()).toEqual(expected.device);
      taken = true;
    }
    if (expected.repaired) {
      const response = await send([...device, ...repair], true);
      if (typeof expected.repaired === "string") hides(response, device[0]!.id, expected.repaired);
      else {
        ok(response);
        expect(stored()).toEqual(expected.repaired);
        taken = true;
      }
    }
    if (expected.named) {
      // A named node does not cover what is in it, nor do named characters cover their node.
      const [textOnly, nodesOnly] = expected.namedRefusals ?? [0, 0];
      hides(await send([...device, ...repair, row(bytes(fixture.namesText!))], true), device[textOnly]!.id, "arrives_deleted");
      hides(await send([...device, ...repair, row(bytes(fixture.namesNodes!))], true), device[nodesOnly]!.id, "arrives_deleted");
      ok(await send([...device, ...repair, row(bytes(fixture.names!))], true));
      expect(stored()).toEqual(expected.named);
      taken = true;
    }
    expect(taken).toBe(true);
    if (browserDoc) await vi.waitFor(() => expect(paragraphs(browserDoc)).toEqual(stored()));
  });

  it("takes a refused batch without strict mode, under the same IDs, as before: the text is lost", async () => {
    for (const name of ["joinedAway", "joinOverTyping"] as const) {
      const fixture = fixtures[name];
      const target = await owner.createPage(space, name);
      const seed = docFrom(Buffer.from(fixture.seed, "base64"));
      Y.applyUpdate(seed, Buffer.from(fixture.browser, "base64"));
      seedBody(seed, target);
      const device = fixture.device.map((text) => row(Buffer.from(text, "base64")));
      expect((await send(device, true, access, target)).statusCode).toBe(409);
      ok(await send(device, undefined, access, target));
      expect(stored(target)).toEqual(["Alpha lineBeta line"]);
    }
  });
});

describe("arrives deleted", () => {
  /** The iPad types at the end of the second paragraph; the browser joins it into the first. */
  function typedIntoJoined() {
    const seed = prose();
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    const browser = docFrom(encode(seed), { clientID: 3 });
    const joined = join(browser);
    return { seed, device, typing, joined };
  }

  it.each(BASES)("is found when the browser's join is in a %s, and taken once the typing is named", async (base) => {
    const { seed, device, typing, joined } = typedIntoJoined();
    const browserDoc = await serverAfter(base, encode(seed), joined);
    const typed = row(typing);
    hides(await send([typed], true), typed.id, "arrives_deleted");
    // Naming part of it is not enough; naming all of it, in a later update of the batch, is.
    const [chars] = charactersOf(textOf(device, 1), 900);
    hides(await send([typed, row(naming([{ ...chars!, len: 3 }]))], true), typed.id, "arrives_deleted");
    ok(await send([typed, row(naming([chars!]))], true));
    expect(stored()).toEqual(["Alpha lineBeta line"]);
    if (browserDoc) await vi.waitFor(() => expect(paragraphs(browserDoc)).toEqual(["Alpha lineBeta line"]));
  });

  it("refuses a name for content the server lacks as missing dependencies, so the edit comes before its names", async () => {
    const { seed, device, typing, joined } = typedIntoJoined();
    await serverAfter("collected stored body", encode(seed), joined);
    const [chars] = charactersOf(textOf(device, 1), 900);
    const names = row(naming([chars!]));
    const typed = row(typing);
    const response = await send([names, typed], true);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toBe("document_dependencies_missing");
  });

  it("is found when the update's own delete set takes the node it types into, in the same transaction", async () => {
    const seed = prose();
    seedBody(seed);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    const paragraph = body(device).get(1) as Y.XmlElement;
    const existing = subtree(paragraph).filter(({ client }) => client === 1);
    const typed = charactersOf(textOf(device, 1), 900);
    // One update: the typing integrates under a live paragraph, then its own delete set deletes the paragraph and its
    // earlier content. The typing is deleted in the transaction it arrives in, not collected on arrival.
    const crafted = row(Y.mergeUpdates([typing, naming(existing)]));
    hides(await send([crafted], true), crafted.id, "arrives_deleted");
    const namedToo = row(Y.mergeUpdates([typing, naming([...existing, ...typed])]));
    ok(await send([namedToo], true));
    expect(stored()).toEqual(["Alpha line"]);
  });
});

describe("deletes unnamed", () => {
  it("is found for a join over the browser's unseen typing in the room, and taken with a repair that names it", async () => {
    const seed = prose();
    seedBody(seed);
    const { doc: browserDoc } = await webEditor(page, 3);
    const device = docFrom(unbase64((await snapshot()).update), { gc: false, clientID: 900 });
    const joined = row(join(device));
    textOf(browserDoc, 1).insert(9, " browser");
    await vi.waitFor(() => expect(paragraphs(room())).toEqual(["Alpha line", "Beta line browser"]));
    hides(await send([joined], true), joined.id, "deletes_unnamed");
    await read(device);
    const repair = row(rescue(device));
    ok(await send([joined, repair], true));
    expect(stored()).toEqual(["Alpha lineBeta line browser"]);
    await vi.waitFor(() => expect(paragraphs(browserDoc)).toEqual(["Alpha lineBeta line browser"]));
  });

  it("names nothing when the delete set names the node only: what is in it is content too", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    textOf(browser, 1).insert(9, " browser");
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const paragraph = body(device).get(1) as Y.XmlElement;
    const node = row(naming([{ client: paragraph._item!.id.client, clock: paragraph._item!.id.clock, len: 1 }]));
    hides(await send([node], true), node.id, "deletes_unnamed");
    // Deleting the device's own view of it whole, which is what it saw, still leaves the browser's typing unnamed.
    const seen = row(naming(subtree(paragraph)));
    hides(await send([seen], true), seen.id, "deletes_unnamed");
  });

  it("does not count attributes or marks it deletes with a node", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    const paragraph = body(browser).get(1) as Y.XmlElement;
    browser.transact(() => {
      paragraph.setAttribute("editedBy", "web");
      paragraph.setAttribute("textAlign", "center");
      textOf(browser, 1).format(0, 4, { bold: true });
    });
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    ok(await send([row(join(device))], true));
    expect(stored()).toEqual(["Alpha lineBeta line"]);
  });
});

/** The device's repair: copies the other clients' characters its join took (deleted here, kept by `gc: false`) to the end of the first paragraph and names them. */
function rescue(device: Y.Doc, done = new Set<string>()) {
  const joined = (body(device)._start!.right!.content as Y.ContentType).type as Y.XmlElement;
  // The paragraph is deleted, so get() skips its text node; the linked list still holds it.
  const source = (joined._start!.content as Y.ContentType).type as Y.XmlText;
  const target = textOf(device, 0);
  return edit(device, () =>
    device.transact((transaction) => {
      for (let item = source._start; item; item = item.right) {
        const { client, clock } = item.id;
        if (client === 1 || client === device.clientID || !(item.content instanceof Y.ContentString)) continue;
        // Yjs merges a client's adjacent deleted characters into one item, so what was rescued is kept per character.
        const characters = item.content.getContent();
        const fresh = characters.map((_, offset) => offset).filter((offset) => !done.has(`${client}:${clock + offset}`));
        if (fresh.length === 0) continue;
        for (const offset of fresh) done.add(`${client}:${clock + offset}`);
        target.insert(target.length, fresh.map((offset) => characters[offset]).join(""));
        const list = transaction.deleteSet.clients.get(client) ?? [];
        for (const offset of fresh) list.push({ clock: clock + offset, len: 1 } as never);
        transaction.deleteSet.clients.set(client, list);
      }
    }),
  );
}

describe("the refusal and the batch", () => {
  /** Three paragraphs; the server holds the browser's typing in the third and has collected the second, deleted. */
  function threeParagraphs() {
    const seed = prose();
    append(seed, "Gamma line");
    const browser = docFrom(encode(seed), { clientID: 3 });
    textOf(browser, 2).insert(10, " browser");
    body(browser).delete(1, 1);
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    return { device };
  }

  it("names the first update in input order with unnamed content, and deletes_unnamed when one update does both", async () => {
    const { device } = threeParagraphs();
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    const deleting = edit(device, () => body(device).delete(2, 1));
    const [typed, deleted] = [row(typing), row(deleting)];
    hides(await send([typed, deleted], true), typed.id, "arrives_deleted");
    hides(await send([deleted, typed], true), deleted.id, "deletes_unnamed");
    const both = row(Y.mergeUpdates([typing, deleting]));
    hides(await send([both], true), both.id, "deletes_unnamed");
    expect(receipts()).toBe(0);
  });

  it("counts a name in any fresh update of the batch, an earlier one too; the server cannot tell whether the device looked", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    textOf(browser, 1).insert(9, " browser");
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const joined = row(join(device));
    // A device that names the browser's characters without having read them drops them: naming is its statement.
    const names = row(naming(charactersOf(textOf(browser, 1), 3)));
    ok(await send([names, joined], true));
    expect(stored()).toEqual(["Alpha lineBeta line"]);
  });
});

describe("what strict mode does not catch", () => {
  it("takes a join the browser made too: both copies of the text show, since nothing unnamed is deleted", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    join(browser);
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    ok(await send([row(join(device))], true));
    expect(stored()).toEqual(["Alpha lineBeta lineBeta line"]);
  });
});

describe("crafted and unusual updates", () => {
  /** Unsigned varints, as Yjs's v1 encoding writes clients, clocks and lengths. */
  function varuints(...values: number[]) {
    const bytes: number[] = [];
    for (let value of values) {
      while (value > 0x7f) {
        bytes.push(0x80 | (value & 0x7f));
        value = Math.floor(value / 128);
      }
      bytes.push(value);
    }
    return bytes;
  }

  it("judges an update that lists a client twice by the group Yjs integrates, as plain mode takes it", async () => {
    seedBody(prose());
    const second = await owner.createPage(space, "Second");
    seedBody(prose(), second);
    const device = docFrom(encode(prose()), { gc: false, clientID: 900 });
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    // A first group for the same client at clock 100, one string "zz": Yjs keeps only the last group per client
    // (readClientsStructRefs), decodeUpdate returns both.
    const dropped = [...varuints(1, 900, 100), 0x84, ...varuints(900, 4), ...varuints(2), 0x7a, 0x7a];
    const crafted = Uint8Array.from([...varuints(2), ...dropped, ...typing.subarray(1)]);
    expect(Y.decodeUpdate(crafted).structs).toHaveLength(2);
    const plain = mobileDocumentUpdatesResultSchema.parse(ok(await send([row(crafted)])));
    const strict = mobileDocumentUpdatesResultSchema.parse(ok(await send([row(crafted)], true, access, second)));
    expect(strict.outcomes[0]!.revision).toBe(plain.outcomes[0]!.revision);
    expect(stored(second)).toEqual(["Alpha line", "Beta line ipad"]);
  });

  it("judges only the group Yjs integrates when a dropped group lists clocks the store holds", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    join(browser);
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    // The last group: an attribute, an empty Yjs type, set on the paragraph the server collected. It lands as a GC struct
    // and is a map entry by its bit 6 (no origin).
    const attribute = edit(device, () => (body(device).get(1) as Y.XmlElement).setAttribute("data", new Y.Array() as never));
    // A first group for the same client at clock 0: one character with an origin, which Yjs drops.
    const dropped = [...varuints(1, 900, 0), 0x84, ...varuints(1, 3), ...varuints(1), 0x7a];
    const crafted = Uint8Array.from([...varuints(2), ...dropped, ...attribute.subarray(1)]);
    expect(Y.decodeUpdate(crafted).structs).toHaveLength(2);
    ok(await send([row(crafted)]));
    const second = await owner.createPage(space, "Second");
    seedBody(browser, second);
    ok(await send([row(crafted)], true, access, second));
  });

  it("is not content when the device's attribute value loses to a concurrent one, a map entry it reads from the stored item", async () => {
    const seed = prose();
    (body(seed).get(0) as Y.XmlElement).setAttribute("data", "old");
    // The browser's value wins: concurrent values with the same origin keep the one by the higher client.
    const browser = docFrom(encode(seed), { clientID: 950 });
    (body(browser).get(0) as Y.XmlElement).setAttribute("data", new Y.Array() as never);
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    // Its origin is the earlier value, so its key comes from there, not from its bytes; it is deleted on arrival.
    ok(await send([row(edit(device, () => (body(device).get(0) as Y.XmlElement).setAttribute("data", new Y.Array() as never)))], true));
    const after = docFrom(persisted());
    expect((body(after).get(0) as Y.XmlElement).getAttribute("data")).toBeInstanceOf(Y.Array);
    expect(((body(after).get(0) as Y.XmlElement).getAttribute("data") as unknown as Y.Array<unknown>)._item!.id.client).toBe(950);
  });

  it("reads a map entry from the stored item, not from bit 6 of an item with an origin, which Yjs ignores", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    join(browser);
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const vector = Y.encodeStateVector(device);
    textOf(device, 1).insert(9, " ipad");
    class MapEntryBit extends Y.UpdateEncoderV1 {
      override writeInfo(info: number) {
        super.writeInfo((info & 0b1_1111) === 4 ? info | 0b10_0000 : info);
      }
    }
    const crafted = Y.encodeStateAsUpdateV2(device, vector, new MapEntryBit());
    const honest = Y.encodeStateAsUpdate(device, vector);
    expect(Buffer.from(crafted)).not.toEqual(Buffer.from(honest));
    // Yjs applies both as the same typing.
    const [a, b] = [docFrom(encode(seed)), docFrom(encode(seed))];
    Y.applyUpdate(a, crafted);
    Y.applyUpdate(b, honest);
    expect(encode(a)).toEqual(encode(b));
    const [honestRow, craftedRow] = [row(honest), row(crafted)];
    hides(await send([honestRow], true), honestRow.id, "arrives_deleted");
    hides(await send([craftedRow], true), craftedRow.id, "arrives_deleted");
    expect(receipts()).toBe(0);
  });

  it("does not count what an update repeats from the server's state as arriving, even after its paragraph was joined away", async () => {
    const seed = prose();
    seedBody(seed);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    ok(await send([row(typing)], true));
    // The browser joins the paragraph away afterwards; the device's typing goes with it, outside this route.
    const browser = docFrom(persisted(), { clientID: 3 });
    join(browser);
    seedBody(browser);
    // A journal that merges rows sends the taken bytes again under a new ID, with new typing elsewhere.
    const more = edit(device, () => textOf(device, 0).insert(0, "> "));
    ok(await send([row(Y.mergeUpdates([typing, more]))], true));
    expect(stored()).toEqual(["> Alpha lineBeta line ipad"]);
  });

  describe("an attribute whose value is a Yjs type (no editor writes one)", () => {
    function withAttribute(value: Y.AbstractType<any>) {
      const seed = prose();
      const browser = docFrom(encode(seed), { clientID: 3 });
      (body(browser).get(1) as Y.XmlElement).setAttribute("data", value as never);
      seedBody(browser);
      return docFrom(encode(seed), { gc: false, clientID: 900 });
    }

    it("is not content itself when a deleted node takes it", async () => {
      const device = withAttribute(new Y.Array());
      ok(await send([row(join(device))], true));
      expect(stored()).toEqual(["Alpha lineBeta line"]);
    });

    it("counts the characters, embeds and nodes in the value's own sequence", async () => {
      const device = withAttribute(new Y.XmlText("note"));
      const joined = row(join(device));
      hides(await send([joined], true), joined.id, "deletes_unnamed");
    });

    it("is not content when the device sets it on a node the server collected, but its sequence is", async () => {
      const seed = prose();
      const browser = docFrom(encode(seed), { clientID: 3 });
      join(browser);
      seedBody(browser);
      const device = docFrom(encode(seed), { gc: false, clientID: 900 });
      const paragraph = body(device).get(1) as Y.XmlElement;
      ok(await send([row(edit(device, () => paragraph.setAttribute("data", new Y.Array() as never)))], true));
      const text = row(edit(device, () => paragraph.setAttribute("note", new Y.XmlText("note") as never)));
      hides(await send([text], true), text.id, "arrives_deleted");
    });
  });

  describe("a failure of the check itself", () => {
    it.each(["watch", "arrived", "refusal", "an observer"] as const)(
      "refuses the update as invalid_document_update, with nothing committed, when %s throws",
      async (step) => {
        seedBody(prose());
        const real = documentWire.watchHiddenContent;
        const spy = vi.spyOn(documentWire, "watchHiddenContent").mockImplementation((doc) => {
          const hidden = real(doc);
          const fail = () => {
            throw new Error(`injected failure in ${step}`);
          };
          return {
            watch(...args: Parameters<typeof hidden.watch>) {
              if (step === "watch") fail();
              if (step === "an observer") doc.once("beforeObserverCalls", fail);
              const watch = hidden.watch(...args);
              return { stop: watch.stop, arrived: () => (step === "arrived" ? fail() : watch.arrived()) };
            },
            refusal: () => (step === "refusal" ? fail() : hidden.refusal()),
          };
        });
        try {
          const before = persisted();
          const device = docFrom(encode(prose()), { gc: false, clientID: 900 });
          const typed = row(edit(device, () => textOf(device, 0).insert(5, " ipad")));
          const response = await send([typed], true);
          expect(response.statusCode, response.body).toBe(400);
          expect(response.json().error).toBe("invalid_document_update");
          expect(persisted()).toEqual(before);
          expect(receipts()).toBe(0);
          expect(spy).toHaveBeenCalled();
          // Without the field the check does not run.
          ok(await send([typed]));
        } finally {
          spy.mockRestore();
        }
      },
    );

    it("keeps a failure inside Yjs's transaction for refusal() instead of throwing into Yjs", () => {
      let observer: ((transaction: Y.Transaction) => void) | undefined;
      const fake = { on: (_event: string, listener: typeof observer) => (observer = listener) } as unknown as Y.Doc;
      const hidden = documentWire.watchHiddenContent(fake);
      hidden.watch(uuidv7(), { structs: [], ds: Y.createDeleteSet() }, []);
      const broken = {
        local: false,
        get deleteSet(): never {
          throw new Error("unreadable");
        },
      } as unknown as Y.Transaction;
      expect(() => observer!(broken)).not.toThrow();
      expect(() => hidden.refusal()).toThrow();
    });
  });

  it("never answers with a server error where plain mode takes the update or refuses it, over mutated updates", () => {
    const { id: sessionId, user_id: userId } = app.db.$client.prepare("SELECT id, user_id FROM mobile_device_sessions").get() as Record<string, string>;
    const actor = { userId, sessionId, incarnation };
    class Rollback extends Error {}
    /** Stages the rows as the route does, in a transaction that always rolls back, and answers the route's status. */
    function stage(pageId: string, rows: Row[], strict: boolean) {
      try {
        app.db.transaction(
          (tx) => {
            applyDocumentUpdates(
              tx,
              app.collab,
              pageId,
              actor,
              prepareUpdates(pageId, { id: pageId, incarnation, updates: rows }),
              Date.now(),
              () => {},
              strict,
            );
            throw new Rollback();
          },
          { behavior: "immediate" },
        );
      } catch (error) {
        if (error instanceof Rollback) return "200";
        if (error instanceof HttpError) return `${error.statusCode} ${error.code}`;
        return `500 ${(error as Error).message}`;
      }
      return "no rollback";
    }
    // Two server states: the base, and the base after the browser typed into the second paragraph and joined it away.
    const seed = prose();
    seedBody(seed);
    const browser = docFrom(encode(seed), { clientID: 3 });
    textOf(browser, 1).insert(9, " web");
    join(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const sources = [
      edit(device, () => textOf(device, 1).insert(9, " ipad")),
      edit(device, () => textOf(device, 0).insert(5, "!")),
      edit(device, () => textOf(device, 0).format(0, 5, { bold: true })),
      edit(device, () => (body(device).get(0) as Y.XmlElement).setAttribute("textAlign", "center")),
      edit(device, () => (body(device).get(1) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak")])),
      join(device),
      Buffer.from(fixtures.listItemDeletedList.device[0]!, "base64"),
      Buffer.from(fixtures.mergedTextNode.repair![0]!, "base64"),
    ];
    let random = 0x2545f491;
    const next = (bound: number) => {
      random ^= random << 13;
      random ^= random >>> 17;
      random ^= random << 5;
      return (random >>> 0) % bound;
    };
    /** Re-encodes an update with bit 6 toggled on some items, which Yjs ignores where an item has an origin. */
    function toggled(bytes: Uint8Array) {
      const scratch = docFrom(encode(seed), { gc: false });
      Y.applyUpdate(scratch, bytes);
      if (scratch.store.pendingStructs || scratch.store.pendingDs) return bytes;
      class Toggle extends Y.UpdateEncoderV1 {
        override writeInfo(info: number) {
          super.writeInfo((info & 0b1_1111) !== 0 && (info & 0b1_1111) !== 10 && next(2) ? info ^ 0b10_0000 : info);
        }
      }
      return Y.encodeStateAsUpdateV2(scratch, Y.encodeStateVector(seed), new Toggle());
    }
    /** Adds names for random ranges of the seed's client, held by the server, and now and then of the device's. */
    function named(bytes: Uint8Array) {
      const held = Y.getState(seed.store, 1);
      const ranges = Array.from({ length: 1 + next(3) }, () => {
        const len = 1 + next(4);
        return next(4) ? { client: 1, clock: next(held - len), len } : { client: 900, clock: next(6), len };
      });
      return Y.mergeUpdates([bytes, naming(ranges)]);
    }
    /** Prepends a group for the device's client that Yjs drops, at a random clock, holding a short string. */
    function doubled(bytes: Uint8Array) {
      const text = "xyz".slice(0, 1 + next(3));
      const group = [...varuints(1, 900, next(40)), 0x84, ...varuints(900, 4), ...varuints(text.length), ...Buffer.from(text)];
      const [clients, ...rest] = bytes;
      return clients === undefined || clients > 0x7f ? bytes : Uint8Array.from([clients + 1, ...group, ...rest]);
    }
    function mutate(bytes: Uint8Array) {
      const kind = next(4);
      if (kind === 1) return toggled(bytes);
      if (kind === 2) return named(bytes);
      if (kind === 3) return doubled(bytes);
      const out = [...bytes];
      for (let edits = 1 + next(3); edits > 0; edits--) {
        const at = next(out.length + 1);
        const kind = next(5);
        if (kind === 0 && out.length) out[at % out.length] = next(256);
        else if (kind === 1 && out.length) out[at % out.length]! ^= 1 << next(8);
        else if (kind === 2) out.splice(at, 0, next(256));
        else if (kind === 3 && out.length) out.splice(at % out.length, 1);
        else out.splice(at, 0, ...out.slice(next(out.length + 1), next(out.length + 1)));
      }
      return Uint8Array.from(out);
    }
    const tally = new Map<string, number>();
    let checked = 0;
    for (const [state, doc] of [
      ["base", seed],
      ["joined", browser],
    ] as const) {
      seedBody(doc);
      for (let i = 0; i < 1500; i++) {
        const source = sources[next(sources.length)]!;
        const rows = [row(i % 10 === 0 ? source : mutate(source))];
        docs.splice(1_000).forEach((doc) => doc.destroy());
        const plain = stage(page, rows, false);
        const strict = stage(page, rows, true);
        const key = `${state}: plain ${plain.split(" ")[0]} / strict ${strict.split(" ").slice(0, 2).join(" ")}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
        checked++;
        expect(plain, `plain mode, ${state}, row ${rows[0]!.update}`).not.toMatch(/^500|no rollback/);
        expect(strict, `strict mode, ${state}, row ${rows[0]!.update}`).not.toMatch(/^500|no rollback/);
        // Strict mode checks after decoding, applying and dependencies, before the projection's checks. The check never
        // failed on an update Yjs takes here; a failure would be a 400, never a 500 (tests above).
        if (plain === "200") expect(["200", "409 document_update_hides_content"]).toContain(strict);
        else if (strict !== plain) expect(strict).toBe("409 document_update_hides_content");
      }
    }
    console.log(`STRICT-FUZZ checked=${checked} ${JSON.stringify(Object.fromEntries([...tally].sort()))}`);
  }, 120_000);
});

describe("nothing is committed on a refusal", () => {
  it("leaves the body, projection, search, history and its authors, receipts, journal, head, effects, room and peers as they were", async () => {
    const recipient = await inviteUser(app, owner, { name: "Reader", email: "reader@example.test", password: "reader-password" });
    const recipientId = await recipient.id();
    const ownerId = await owner.id();
    ok(await owner.put(`/api/pages/${page}/shares`, { userId: recipientId, role: "editor" }));
    const target = await owner.createPage(space, "Referenced");
    const seed = prose();
    seedBody(seed);
    // The recipient's iPad, so that its account is told apart from the browser's in the history.
    const device = bearer((await signInDevice(anon, recipient)).access_token);
    const { doc: browserDoc } = await webEditor(page, 3);
    const deviceDoc = docFrom(unbase64((await snapshot(page, {}, device)).update), { gc: false, clientID: 900 });
    const effects = row(
      edit(deviceDoc, () => {
        const paragraph = new Y.XmlElement("paragraph");
        const mention = new Y.XmlElement("userMention");
        mention.setAttribute("userId", ownerId);
        mention.setAttribute("name", "Owner");
        mention.setAttribute("id", "owner-mention");
        mention.setAttribute("by", recipientId);
        const link = new Y.XmlElement("pageLink");
        link.setAttribute("pageId", target);
        link.setAttribute("title", "Referenced");
        const date = new Y.XmlElement("dateMention");
        date.setAttribute("id", "reminder");
        date.setAttribute("date", "2099-12-01");
        date.setAttribute("remindAt", "2099-12-01T10:00:00Z");
        date.setAttribute("remindUser", recipientId);
        paragraph.insert(0, [new Y.XmlText("Capybara notes "), mention, link, date]);
        body(deviceDoc).insert(0, [paragraph]);
      }),
    );
    const joined = edit(deviceDoc, () => {
      const first = textOf(deviceDoc, 1);
      first.insert(first.length, textOf(deviceDoc, 2).toString());
      body(deviceDoc).delete(2, 1);
    });
    textOf(browserDoc, 1).insert(9, " browser");
    await vi.waitFor(() => expect(paragraphs(room())).toEqual(["Alpha line", "Beta line browser"]));
    await app.collab.debouncer.executeNow(`onStoreDocument-${page}`);

    const state = () => ({
      body: persisted(),
      json: scalar<string>("SELECT content_json FROM pages WHERE id = ?", page),
      text: scalar<string>("SELECT content_text FROM pages WHERE id = ?", page),
      updatedBy: scalar<string>("SELECT updated_by FROM pages WHERE id = ?", page),
      updatedAt: scalar<number>("SELECT updated_at FROM pages WHERE id = ?", page),
      versions: app.db.$client.prepare("SELECT id, authors, created_at FROM page_snapshots WHERE page_id = ? ORDER BY created_at").all(page),
      receipts: receipts(),
      journal: scalar<number>("SELECT count(*) FROM sync_changes"),
      head: scalar<string | undefined>("SELECT CAST(seq AS TEXT) FROM mobile_document_heads WHERE page_id = ?", page),
      effects: scalar<number>("SELECT count(*) FROM mobile_command_effects"),
      mentions: scalar<number>("SELECT count(*) FROM page_mentions"),
      reminders: scalar<number>("SELECT count(*) FROM reminders"),
      room: encode(room()),
      browser: encode(browserDoc),
    });
    const before = state();
    const revision = (await snapshot()).revision;
    let peerUpdates = 0;
    browserDoc.on("update", () => peerUpdates++);
    const refusedJoin = row(joined);
    hides(await send([effects, refusedJoin], true, device), refusedJoin.id, "deletes_unnamed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(state()).toEqual(before);
    expect(peerUpdates).toBe(0);
    expect((await snapshot()).revision).toBe(revision);
    expect(ok(await owner.get("/api/search?q=Capybara")).results).toEqual([]);
    expect(ok(await owner.get(`/api/pages/${target}/backlinks`)).pages).toEqual([]);
    expect(app.collab.debouncer.isDebounced(`onStoreDocument-${page}`)).toBe(false);

    // The browser's next version credits the browser only: the refused batch left no author behind.
    app.db.$client.prepare("UPDATE page_snapshots SET created_at = created_at - ? WHERE page_id = ?").run(SNAPSHOT_INTERVAL + 10_000, page);
    textOf(browserDoc, 0).insert(0, "! ");
    await vi.waitFor(() => expect(app.collab.debouncer.isDebounced(`onStoreDocument-${page}`)).toBe(true));
    await app.collab.debouncer.executeNow(`onStoreDocument-${page}`);
    expect(history()).toBe(before.versions.length + 1);
    expect(latestAuthors()).toEqual([ownerId]);
  });
});

describe("replays and mixed requests", () => {
  it("answers taken updates with their saved receipts, strict or not, and keeps them through a refused mix", async () => {
    const seed = prose();
    seedBody(seed);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const typed = row(edit(device, () => textOf(device, 0).insert(5, " one")));
    const first = mobileDocumentUpdatesResultSchema.parse(ok(await send([typed], true)));
    expect(ok(await send([typed], true))).toEqual(first);
    expect(ok(await send([typed]))).toEqual(first);
    expect(ok(await send([typed], false))).toEqual(first);

    // The browser types into the second paragraph; the device joins it without having seen that.
    const browser = docFrom(persisted(), { clientID: 3 });
    textOf(browser, 1).insert(9, " browser");
    seedBody(browser);
    const bodyBefore = persisted();
    const joined = row(join(device));
    hides(await send([typed, joined], true), joined.id, "deletes_unnamed");
    expect(persisted()).toEqual(bodyBefore);
    expect(receipts()).toBe(1);
    expect(ok(await send([typed], true))).toEqual(first);

    await read(device);
    const repair = row(rescue(device));
    const mixed = mobileDocumentUpdatesResultSchema.parse(ok(await send([typed, joined, repair], true)));
    expect(mixed.outcomes[0]).toEqual(first.outcomes[0]);
    expect(mixed.outcomes[1]!.revision).not.toBe(first.outcomes[0]!.revision);
    expect(receipts()).toBe(3);
    expect(stored()).toEqual(["Alpha one lineBeta line browser"]);
  });
});

describe("limits, charges and the request", () => {
  it("charges a refused batch like any batch with fresh IDs, against the session's write budget", async () => {
    const large = docFrom(null, { clientID: 1 });
    append(large, "x".repeat(2 * 1024 * 1024));
    append(large, "Beta line");
    const browser = docFrom(encode(large), { clientID: 3 });
    textOf(browser, 1).insert(9, " browser");
    seedBody(browser);
    const device = docFrom(encode(large), { gc: false, clientID: 900 });
    const joined = row(join(device));
    // Each batch costs five units of 512 KiB on a 2 MiB Document: six fit in the session's 32 a minute.
    for (let i = 0; i < 6; i++) hides(await send([joined], true), joined.id, "deletes_unnamed");
    const limited = await send([joined], true);
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.json().error).toBe("too_many_requests");
    expect(receipts()).toBe(0);
  });

  it("lets a device refused every round on a small Document make 15 rounds of send and read a minute, then 429", async () => {
    const seed = prose();
    const browser = docFrom(encode(seed), { clientID: 3 });
    textOf(browser, 1).insert(9, " browser");
    seedBody(browser);
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const joined = row(join(device));
    // One unit a batch: the session's 30 requests a minute bind before its 32 units.
    for (let round = 0; round < 15; round++) {
      hides(await send([joined], true), joined.id, "deletes_unnamed");
      expect((await snapshot()).id).toBe(page);
    }
    const limited = await send([joined], true);
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.json().error).toBe("too_many_requests");
    expect(receipts()).toBe(0);
  });

  it("validates the field and keeps the batch limits", async () => {
    const device = docFrom(null, { clientID: 900 });
    const typed = row(edit(device, () => append(device, "One")));
    for (const strict of ["yes", 1, null]) {
      const response = await anon.post(`${DOCS}/updates`, { id: page, incarnation, strict, updates: [typed] }, access);
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error).toBe("invalid_input");
    }
    const tooMany = await send(
      Array.from({ length: 17 }, () => row(Buffer.of(0, 0))),
      true,
    );
    expect(tooMany.json().error).toBe("invalid_input");
    const sixteen = Array.from({ length: 16 }, (_, i) => row(edit(device, () => append(device, `Item ${i}`))));
    const result = mobileDocumentUpdatesResultSchema.parse(ok(await send([typed, ...sixteen.slice(0, 15)], true)));
    expect(result.outcomes).toHaveLength(16);
  });

  it("fits a batch at the size limits, with the field, in the route's JSON cap", async () => {
    const device = docFrom(null, { clientID: 900 });
    // Sixteen updates just under 16 KiB each: 256 KiB combined, the batch limit.
    const updates = Array.from({ length: 16 }, (_, i) => edit(device, () => append(device, `${i}`.padEnd(16_384 - 48, "x"))));
    const total = updates.reduce((sum, bytes) => sum + bytes.length, 0);
    expect(total).toBeLessThanOrEqual(256 * 1024);
    expect(total).toBeGreaterThan(256 * 1024 - 1024);
    const rows = updates.map((bytes) => row(bytes));
    expect(Buffer.byteLength(JSON.stringify({ id: page, incarnation, strict: true, updates: rows }))).toBeGreaterThan(349_000);
    expect(mobileDocumentUpdatesResultSchema.parse(ok(await send(rows, true))).outcomes).toHaveLength(16);
  });

  it("gives the same reply and stored body with the field absent, false or true for a batch it accepts", async () => {
    const targets = [page, await owner.createPage(space, "Second"), await owner.createPage(space, "Third")];
    const device = docFrom(null, { clientID: 900 });
    const bytes = [edit(device, () => append(device, "One")), edit(device, () => append(device, "Two")), edit(device, () => textOf(device, 0).insert(3, "!"))];
    const replies = [];
    for (const [index, strict] of ([undefined, false, true] as const).entries()) {
      const rows = bytes.map((update) => row(update));
      const reply = mobileDocumentUpdatesResultSchema.parse(ok(await send(rows, strict, access, targets[index])));
      expect(reply.outcomes.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
      replies.push({ incarnation: reply.incarnation, outcomes: reply.outcomes.map(({ outcome, revision }) => ({ outcome, revision })) });
    }
    expect(replies[1]).toEqual(replies[0]);
    expect(replies[2]).toEqual(replies[0]);
    const columns = (id: string) =>
      app.db.$client.prepare("SELECT content_state, content_json, content_text, updated_by FROM pages WHERE id = ?").get(id) as Record<string, unknown>;
    expect(columns(targets[1]!)).toEqual(columns(targets[0]!));
    expect(columns(targets[2]!)).toEqual(columns(targets[0]!));
    expect(targets.map((id) => history(id))).toEqual([1, 1, 1]);
    expect(encode(docFrom(persisted(targets[0])))).toEqual(encode(device));
  });
});

describe("liveness against a browser typing into the paragraph the device joins (real room)", () => {
  async function setup() {
    seedBody(prose());
    const { doc: browserDoc } = await webEditor(page, 3);
    const device = docFrom(unbase64((await snapshot()).update), { gc: false, clientID: 900 });
    return { browserDoc, device, rows: [row(join(device))] };
  }

  it("is refused while each round meets typing the device has not read, and taken at the first round without", async () => {
    const { browserDoc, device, rows } = await setup();
    const done = new Set<string>();
    let requests = 1; // the device's first read, in setup()
    let refusals = 0;
    for (let round = 0; round < 10; round++) {
      if (round < 4) {
        const text = textOf(browserDoc, 1);
        text.insert(text.length, `${round}`);
        await vi.waitFor(() => expect(paragraphs(room())[1]).toContain(`${round}`));
      }
      requests++;
      const response = await send(rows, true);
      if (response.statusCode === 200) break;
      hides(response, rows[0]!.id, "deletes_unnamed");
      refusals++;
      requests++;
      await read(device);
      rows.push(row(rescue(device, done)));
    }
    // Each refused round is a send and a read: two of the session's 30 requests a minute.
    expect({ refusals, requests }).toEqual({ refusals: 4, requests: 10 });
    expect(stored()).toEqual(["Alpha lineBeta line0123"]);
    await vi.waitFor(() => expect(paragraphs(browserDoc)).toEqual(["Alpha lineBeta line0123"]));
  });

  it.each([
    [40, 400, 0],
    [40, 400, 30],
    [100, 1000, 60],
    [4, 120, 0],
  ])("ends while the browser types every %i ms for %i ms, with %i ms between the device's read and its send", async (every, duration, latency) => {
    const { browserDoc, device, rows } = await setup();
    const [joined] = rows;
    const done = new Set<string>();
    const rescues: Uint8Array[] = [];
    let typed = 0;
    // The browser types at the end of the last paragraph, where its caret is once the join reaches it.
    const timer = setInterval(() => {
      const last = body(browserDoc).length - 1;
      const text = textOf(browserDoc, last);
      text.insert(text.length, String.fromCharCode(97 + (typed++ % 26)));
    }, every);
    const stop = setTimeout(() => clearInterval(timer), duration);
    const started = performance.now();
    let requests = 1; // the device's first read, in setup()
    let refusals = 0;
    let fellBack = false;
    try {
      // The device sends once typing it has not read is in the room.
      await vi.waitFor(() => expect(paragraphs(room()).join("").length).toBeGreaterThan("Alpha lineBeta line".length));
      for (;;) {
        requests++;
        // After 12 refused rounds the device falls back to a plain send (README, "What a device must guarantee"),
        // within the session's 30 requests a minute.
        fellBack = refusals === 12;
        const response = await send(rows, fellBack ? undefined : true);
        if (response.statusCode === 200) break;
        hides(response, joined!.id, "deletes_unnamed");
        refusals++;
        requests++;
        await read(device);
        // A device keeps one repair row: its rescues so far, merged, under a fresh ID (none was taken).
        rescues.push(rescue(device, done));
        rows.splice(1, rows.length, row(Y.mergeUpdates(rescues)));
        await new Promise((resolve) => setTimeout(resolve, latency));
      }
    } finally {
      clearInterval(timer);
      clearTimeout(stop);
    }
    const elapsed = performance.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shown = stored().join("");
    const kept = shown.length - "Alpha lineBeta line".length;
    console.log(
      `STRICT-LIVENESS every=${every}ms for=${duration}ms latency=${latency}ms typed=${typed} refusals=${refusals} requests=${requests} fellBack=${fellBack} elapsed=${elapsed.toFixed(0)}ms kept=${kept} lostInFlight=${typed - kept}`,
    );
    expect(refusals).toBeGreaterThan(0);
    expect(requests).toBeLessThan(30);
    expect(shown.startsWith("Alpha lineBeta line")).toBe(true);
    // Every character the device read and repaired is shown: what can go is only typing still on its way to the room
    // when the join was taken (README, "What strict mode does not catch").
    expect(kept).toBeGreaterThanOrEqual(done.size);
  });
});

describe("what the check relies on in Yjs 13.6.33", () => {
  it("keeps the map-entry bit in an item's info byte when the update leaves the key out, and these content types", () => {
    const doc = docFrom(null, { clientID: 1 });
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText("ab");
    doc.transact(() => {
      body(doc).insert(0, [paragraph]);
      paragraph.insert(0, [text]);
      paragraph.setAttribute("editedBy", "first");
    });
    const decode = (update: Uint8Array) => {
      const infos: number[] = [];
      const { structs } = assertUpdateEncoding(update, infos);
      return structs.map((struct, index) => ({ struct, kind: infos[index]! & 0b1_1111, mapEntry: (infos[index]! & 0b10_0000) !== 0 }));
    };
    const [overwrite] = decode(edit(doc, () => paragraph.setAttribute("editedBy", "second")));
    expect(overwrite!.mapEntry).toBe(true);
    expect((overwrite!.struct as Y.Item).origin).not.toBeNull();
    expect((overwrite!.struct as Y.Item).parentSub).toBeNull();
    expect(overwrite!.kind).toBe(8); // ContentAny
    const typed = decode(edit(doc, () => text.insert(2, "c")));
    expect(typed.map(({ kind, mapEntry }) => [kind, mapEntry])).toEqual([[4, false]]); // ContentString
    expect(decode(edit(doc, () => text.insertEmbed(3, { embed: 1 }))).map(({ kind }) => kind)).toEqual([5]); // ContentEmbed
    expect(decode(edit(doc, () => text.format(0, 2, { bold: true }))).map(({ kind }) => kind)).toEqual([6, 6]); // ContentFormat
    expect(decode(edit(doc, () => body(doc).insert(1, [new Y.XmlElement("paragraph")]))).map(({ kind }) => kind)).toEqual([7]); // ContentType
    expect(new Y.ContentString("x").getRef()).toBe(4);
    expect(new Y.ContentEmbed({}).getRef()).toBe(5);
    expect(new Y.ContentFormat("bold", true).getRef()).toBe(6);
    expect(new Y.ContentType(new Y.XmlText()).getRef()).toBe(7);
  });

  it("lists deleted items, still whole, in the transaction's delete set before collecting them", () => {
    const server = docFrom(encode(prose()));
    const seen: string[] = [];
    server.on("beforeObserverCalls", (transaction: Y.Transaction) => {
      for (const [client, items] of transaction.deleteSet.clients)
        for (const { clock, len } of items)
          for (const struct of server.store.clients.get(client)!)
            if (struct.id.clock >= clock && struct.id.clock < clock + len && struct instanceof Y.Item && struct.content instanceof Y.ContentString)
              seen.push(struct.content.str);
    });
    const deviceDoc = docFrom(encode(server), { clientID: 900 });
    Y.applyUpdate(server, join(deviceDoc));
    expect(seen).toEqual(["Beta line"]);
    // Collected afterwards: the deleted text is gone from the store.
    expect(server.store.clients.get(1)!.some((s) => s instanceof Y.Item && s.content instanceof Y.ContentString && s.content.str === "Beta line")).toBe(false);
  });

  it("integrates typing under a collected paragraph as a GC struct that enters no delete set; under one deleted in the same transaction, as a deleted item that does", () => {
    const seed = prose();
    const device = docFrom(encode(seed), { gc: false, clientID: 900 });
    const typing = edit(device, () => textOf(device, 1).insert(9, " ipad"));
    const server = docFrom(encode(seed));
    Y.applyUpdate(server, join(docFrom(encode(seed), { clientID: 3 })));
    const deleteSets: number[][] = [];
    server.on("beforeObserverCalls", (transaction: Y.Transaction) => deleteSets.push([...transaction.deleteSet.clients.keys()]));
    Y.applyUpdate(server, typing);
    expect(deleteSets).toEqual([[]]);
    expect(server.store.clients.get(900)!.every((struct) => struct instanceof Y.GC)).toBe(true);

    const other = docFrom(encode(seed));
    const paragraph = body(device).get(1) as Y.XmlElement;
    const sameTransaction: { client: number; deleted: boolean; gc: boolean }[] = [];
    other.on("beforeObserverCalls", (transaction: Y.Transaction) => {
      const items = transaction.deleteSet.clients.get(900) ?? [];
      for (const { clock } of items) {
        const struct = other.store.clients.get(900)!.find((s) => s.id.clock === clock)!;
        sameTransaction.push({ client: 900, deleted: struct.deleted, gc: struct instanceof Y.GC });
      }
    });
    Y.applyUpdate(other, Y.mergeUpdates([typing, naming(subtree(paragraph).filter(({ client }) => client === 1))]));
    expect(sameTransaction).toEqual([{ client: 900, deleted: true, gc: false }]);
  });

  it("collects deleted content when it loads a state, so an uncollected stored body is staged collected", () => {
    const uncollected = docFrom(encode(prose()), { gc: false });
    Y.applyUpdate(uncollected, join(docFrom(encode(uncollected), { clientID: 3 })));
    const state = encode(uncollected);
    const kept = (doc: Y.Doc) => doc.store.clients.get(1)!.some((s) => s instanceof Y.Item && s.deleted && s.content instanceof Y.ContentString);
    expect(kept(uncollected)).toBe(true);
    expect(kept(docFrom(state))).toBe(false);
  });

  it("runs its formatting cleanup in later local transactions that delete only marks", () => {
    const seed = docFrom(null, { clientID: 1 });
    append(seed, "hello world");
    const left = docFrom(encode(seed), { clientID: 2 });
    const right = docFrom(encode(seed), { clientID: 3 });
    // Both make the same text bold: the merged text carries each mark twice, and the cleanup deletes the extra ones.
    textOf(left, 0).format(0, 11, { bold: true });
    textOf(right, 0).format(0, 11, { bold: true });
    const transactions: { local: boolean; refs: number[] }[] = [];
    right.on("beforeObserverCalls", (transaction: Y.Transaction) => {
      const refs: number[] = [];
      for (const [client, items] of transaction.deleteSet.clients)
        for (const { clock, len } of items)
          for (const struct of right.store.clients.get(client)!)
            if (struct.id.clock >= clock && struct.id.clock < clock + len && struct instanceof Y.Item) refs.push(struct.content.getRef());
      transactions.push({ local: transaction.local, refs });
    });
    Y.applyUpdate(right, encode(left));
    const cleanup = transactions.filter(({ local }) => local);
    expect(cleanup.length).toBeGreaterThan(0);
    expect(cleanup.flatMap(({ refs }) => refs).length).toBeGreaterThan(0);
    expect(new Set(cleanup.flatMap(({ refs }) => refs))).toEqual(new Set([6]));
    expect(transactions[0]).toMatchObject({ local: false });
  });
});
