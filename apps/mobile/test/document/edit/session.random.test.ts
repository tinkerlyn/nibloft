import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { normalizeBlock } from "../../../src/document/edit/adapter";
import { CARD_REFRESH_MS } from "../../../src/document/edit/controller";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { UPDATE_REFUSALS, type StrictCounts } from "../../../src/document/edit/send";
import { blockText, type Block } from "../../../src/document/input/protocol";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { finishSearchPurges } from "../../../src/search/indexing";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { canonicalState, rerunnable } from "./helpers";
import { scanReplica } from "./replica-scan";
import { describeRecords } from "./record-check";
import { foundRecords, freshFlattening, world, type Device, type Launch, type TestPane, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * Editing sessions on three iPads, each with its own replica, and a browser that saves straight to the server, all on
 * one page. The iPads type, press Enter, paste (also batches over a journal row, and batches refused midway), delete,
 * undo and redo, and type in two panes in one turn; the browser writes text, blocks the iPad does not know, marks it
 * does not know and attributes, and deletes. On the way: kills (also between a keystroke's display and its commit),
 * lost replies, every refusal of the update route once, failed and throttled probes and snapshots, an account budget
 * used up by others, going offline, second panes, panes closed and opened again, downloads of a newer body, restores
 * to a new generation that each iPad learns of on its own, access that ends and comes back, the trash, and signing in
 * again. A third of the seeds hold the page through the real download queue, which downloads bodies itself; a quarter
 * start from a page whose state vector is over 4 KiB, so every snapshot is a full one.
 *
 * After every step each open pane shows a fresh flattening of its session's model, no token is on the server or in a
 * model twice, and an iPad whose access ended holds none of the page's text outside its recovery text. At the end
 * every iPad holds what the server holds, and each token typed and journaled is on the server exactly once, unless it
 * became recovery text, a restore took it off or a writer deleted it. Two limits of the model are allowed and counted
 * (`rewritten`, `carriedAway`; the README, "The session as built").
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** What the runs generated, over every seed, so the last test can show that each case occurred. */
const events: Record<string, number> = {};
/**
 * Over every seed: tokens typed, those on the server at the end, those delivered (on the server at the end, or until a
 * restore took them off), those a writer deleted, and the model's two limits.
 */
const delivery = { typed: 0, onServer: 0, reached: 0, deleted: 0, hiddenByRewrite: 0, marksCarriedAway: 0 };
const count = (event: string) => {
  events[event] = (events[event] ?? 0) + 1;
};

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { next, below, chance: (p: number) => next() < p, pick: <T>(items: readonly T[]) => items[below(items.length)]! };
}

/**
 * Tokens are seven characters, `t`, a writer letter, four digits and a kind letter, so that no token is a part of
 * another and a scan of replica bytes finds each one alone.
 */
const TOKEN = /t[a-z]\d{4}[a-z]/g;
const tokensOf = (text: string) => new Set(text.match(TOKEN) ?? []);
const occurrences = (text: string, token: string) => text.split(token).length - 1;
const NAMES = ["a", "b", "c"];
/** A new restore generation for each restore, as the server makes: never one an iPad may still hold. */
const restoreGeneration = (index: number) => index.toString(16).padStart(32, "c");

type Pane = TestPane;
type IPad = {
  name: string;
  device: Device;
  launch?: Launch;
  panes: Pane[];
  /** The catalog this iPad holds: the generation and whether it lists the page. */
  generation: string;
  listed: boolean;
  online: boolean;
  /** The step at which an offline spell ends. */
  offlineUntil: number;
  /** The step at which its catalog next refreshes, after a revocation, a grant or a restore. */
  learnAt: number;
  /** Tokens seen in a journal row of this iPad, so committed, and tokens seen in its recovery text. */
  journaled: Set<string>;
  recovered: Set<string>;
  /**
   * Each token this iPad's replica stored, in a row or its body, with the page's head on the server's Document clock
   * when it was first seen there (after a step, so a token stored in the step that sent a write counts as stored after it).
   */
  stored: Map<string, number>;
  /** Each local row this iPad journaled, by bytes, with the page's head on the server's clock when first seen. */
  made: Map<string, { order: number; bytes: Uint8Array }>;
  /** What this iPad's catalog says of the page. */
  place: Place;
};

/** Where the page is: listed, hidden from this account, or in the trash. */
type Place = "listed" | "hidden" | "trash";

/** The steps, by weight. */
const ACTIONS = [
  ["type", 30],
  ["enter or paste", 6],
  ["undo or redo", 3],
  ["delete", 2],
  ["large batch", 0.5],
  ["refused batch", 0.8],
  ["two panes", 0.8],
  ["web", 12],
  ["send", 8],
  ["time", 12],
  ["settle", 4],
  ["kill", 2],
  ["type then kill", 0.5],
  ["fault", 4],
  ["panes", 3],
  ["offline", 1.5],
  ["budget", 0.8],
  ["catalog", 6],
  ["restore", 0.7],
  ["revoke", 1.2],
  ["trash", 0.6],
  ["sign in again", 0.5],
  ["body refresh", 1.6],
] as const;
/**
 * Server losses, with their chance per step, drawn from a stream of their own in the last eighth of the walk: the walk
 * before them stays as it was, so the cases it reaches (see "generated every case") stay reached.
 */
const LOSSES = [
  ["server loss", 0.05],
  ["loss then restore", 0.06],
] as const;
type Action = (typeof ACTIONS)[number][0] | (typeof LOSSES)[number][0];

const isText = (kind: string) => kind !== "card" && kind !== "divider";

async function run(seed: number, steps: number) {
  const rng = random(seed);
  const realQueue = seed % 3 === 0;
  const wideVector = seed % 4 === 2;
  // Client IDs from a stream of their own, so that the steps do not depend on how many documents were built.
  const ids = random(seed + 1_000_003);
  const clientId = () => 1 + ids.below(2 ** 31);
  const losses = random(seed + 2_000_003);
  const w: World = await world(cleanup, undefined, { clientIds: clientId, strict: STRICT });
  const { server, time } = w;
  const log: string[] = [];
  const violations: string[] = [];
  const violate = (message: string) => violations.push(`step ${log.length}: ${message}`);
  let serial = 0;
  const token = (writer: string, kind: string) => `t${writer}${String(++serial).padStart(4, "0")}${kind}`;

  // The browser starts the page.
  const browser = { doc: new Y.Doc(), last: undefined as Uint8Array | undefined };
  /** Every Yjs client the browser wrote with: a reloaded browser gets a new one. */
  const webClients = new Set<number>();
  const resetBrowser = () => {
    browser.doc.destroy();
    browser.doc = new Y.Doc();
    browser.doc.clientID = clientId();
    webClients.add(browser.doc.clientID);
    browser.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "server") browser.last = update;
    });
  };
  resetBrowser();
  const webTokens = { exact: new Set<string>(), present: new Set<string>() };
  /** Every update the browser saved, with the page's head on the server's Document clock after it. */
  const webSaves: { order: number; update: Uint8Array }[] = [];
  /** The head after each of the browser's Backspace joins (`JOINS`), among `webSaves`. */
  const webJoins = new Set<number>();
  /** The server's state before each recent browser save, for a server that loses the saves after it. */
  let beforeSaves: { order: number; generation: string; update: Uint8Array }[] = [];
  const save = () => {
    if (browser.last) {
      beforeSaves = [...beforeSaves.slice(-7), { order: Number(server.sequence("p")), generation: server.generation, update: server.snapshot("p").update }];
      server.web("p", browser.last);
      webSaves.push({ order: Number(server.sequence("p")), update: browser.last });
    }
    browser.last = undefined;
  };
  {
    const first = token("w", "x");
    const fragment = browser.doc.getXmlFragment(DOCUMENT_FIELD);
    const element = new Y.XmlElement("paragraph");
    element.insert(0, [new Y.XmlText(`${first} start`)]);
    fragment.push([element]);
    save();
    webTokens.exact.add(first);
    if (wideVector) {
      // 1,200 authors, one character each, in a paragraph of their own: the state vector lists every one of them.
      const wide = new Y.XmlElement("paragraph");
      wide.insert(0, [new Y.XmlText("")]);
      fragment.push([wide]);
      save();
      for (let client = 0; client < 1_200; client++) {
        const peer = new Y.Doc();
        peer.clientID = 10_000_000 + client;
        webClients.add(peer.clientID);
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(browser.doc), "server");
        const text = (peer.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText;
        text.insert(0, "y");
        Y.applyUpdate(browser.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(browser.doc)), "server");
        peer.destroy();
      }
      const whole = Y.encodeStateAsUpdate(browser.doc);
      server.web("p", whole);
      webSaves.push({ order: Number(server.sequence("p")), update: whole });
      count("state vector over 4 KiB");
    }
  }

  const ipads: IPad[] = NAMES.map((name, index) => ({
    name,
    device: index === 0 ? w : w.device(),
    panes: [],
    generation: server.generation,
    listed: true,
    online: true,
    offlineUntil: 0,
    learnAt: Infinity,
    journaled: new Set(),
    recovered: new Set(),
    stored: new Map(),
    made: new Map(),
    place: "listed" as Place,
  }));
  /** Tokens an iPad typed into its model, with the iPad that typed them. */
  const typed = new Map<string, IPad>();
  /** Tokens that a restore took off the server: they may come back once, from rows the iPads still held. */
  const droppedByRestore = new Set<string>();
  /**
   * Tokens of browser saves the server lost within a generation (`serverLoss`): an iPad that held them sends them back
   * as lost state, once, unless a restore comes first.
   */
  const lostByServer = new Set<string>();
  /**
   * Tokens in the half of a paragraph that Enter or a pasted line break moved to a new paragraph, or in a paragraph the
   * browser joined to the one before. Yjs moves text by deleting it and inserting a copy, so two iPads that split the
   * same paragraph concurrently both copy that half: such a token can end up there twice. Each must still be there at
   * least once.
   */
  const moved = new Set<string>();
  /**
   * Tokens an iPad sent into a paragraph the browser had joined away, before it stored a read with the join, found when
   * access ended (`sentIntoJoined`): the accepted loss of the edit README's "What remains".
   */
  const arrivedDeleted = new Set<string>();
  /** The Yjs item of each token found in a journal row, and the item of the text node it was typed into. */
  const items = new Map<string, Y.ID>();
  const parents = new Map<string, Y.ID>();
  /** Tokens a writer deleted on purpose, an iPad's delete, undo or redo or the browser's delete, and none brought back. */
  const deleted = new Set<string>();
  /** Tokens an iPad deleted on purpose, and the last step at which the browser deleted each token it deleted. */
  const ipadDeleted = new Set<string>();
  const webDeletedAt = new Map<string, number>();
  /**
   * The latest restore: its step, the backup's state vector, the browser's clients before it, and the tokens it brought
   * back (deleted on the server before, present in the backup). After it no iPad may bring back browser text or
   * deletions from before it: the browser's clients stay within the backup's vector, and those tokens are deleted
   * again only by a deletion an iPad made, a deletion after the restore, or a rewrite (`rewritten`).
   */
  let restored: { step: number; vector: Map<number, number>; webClients: Set<number>; revived: Set<string> } | undefined;
  let currentStep = 0;
  /** Sends always fail, until the iPad learns of the restore that follows (`loss then restore`). */
  const failingSends = () => refuse(500, "internal");
  /** For each web mark or attribute, the Yjs items that carry it: the text the mark covers, or the paragraph. */
  const carriers = new Map<string, { client: number; clock: number; length: number }[]>();
  /**
   * Web marks and attributes already gone with every item that carried them when a restore ran. A backup from before
   * the mark brings those items back without it, so the final server cannot show that they went.
   */
  const carriedBeforeRestore = new Set<string>();
  /** Tokens already hidden by a rewrite when a restore ran: a backup from before the rewrite can drop the item too. */
  const rewrittenBeforeRestore = new Set<string>();
  const backups: Uint8Array[] = [server.snapshot("p").update];
  let restores = 0;
  let signIns = 0;
  /** Where the page is on the server, and the step at which it is listed again. */
  let access: Place = "listed";
  let listedAt = 0;

  const session = (ipad: IPad) => ipad.launch?.sessions.session("p");
  const state = (ipad: IPad) => session(ipad)?.state;
  const editable = (ipad: IPad) => {
    const current = state(ipad);
    return !!ipad.launch?.alive() && current?.status === "open" && current.readOnly === null;
  };
  const live = (ipad: IPad) => ipad.launch!.documents.get("p")!();

  /** What each launch's sender did with strict sends. */
  const strictCounts: (() => StrictCounts)[] = [];
  async function launch(ipad: IPad) {
    ipad.launch = await ipad.device.launch({ online: () => ipad.online, realQueue });
    strictCounts.push(ipad.launch.strictCounts);
    ipad.panes = [];
    open(ipad);
    await ipad.launch.settle();
  }
  function open(ipad: IPad) {
    ipad.panes.push(ipad.launch!.open("p"));
  }
  /**
   * Downloads the server's body if this iPad's catalog matches the server's and lists the page. With the real queue,
   * the queue decides: it downloads a held page's missing body and leaves the refresh of a held one to the session.
   */
  async function download(ipad: IPad) {
    if (!ipad.launch?.alive() || ipad.generation !== server.generation || ipad.place !== "listed" || access !== "listed") return false;
    if (realQueue) {
      ipad.launch.queue!.wake();
      await ipad.launch.settle();
      count("download by the queue");
      return true;
    }
    await ipad.launch.download("p");
    count("download");
    return true;
  }
  /** Each iPad's catalog refreshes within 15 steps, as the app's catalog sync would; until then it may act on the old one. */
  function catalogChanged(step: number) {
    for (const ipad of ipads) ipad.learnAt = Math.min(ipad.learnAt, step + 1 + rng.below(15));
  }
  /** The catalog refresh: the iPad learns the server's generation and whether it may read the page. */
  /** The catalog refreshes each launch had asked for when its catalog last changed. */
  const refreshesSeen = new WeakMap<Launch, number>();
  async function learn(ipad: IPad) {
    const l = ipad.launch;
    if (!l?.alive()) return;
    const update: Parameters<Launch["publish"]>[0] = {};
    if (ipad.generation !== server.generation) {
      ipad.generation = server.generation;
      update.generation = server.generation;
      if (ipad.device.fault.send === failingSends) ipad.device.fault.send = undefined;
      count("restore learned");
    }
    if (ipad.place !== access) {
      const from = ipad.place;
      ipad.place = access;
      update.frames = access === "listed" ? [page("p")] : [];
      update.trash = access === "trash" ? ["p"] : [];
      count(access === "hidden" ? "access ended" : access === "trash" ? "trash learned" : from === "trash" ? "back from the trash" : "access granted again");
    }
    // The sender or the session asked for a fresh catalog: after `409 unsupported_page_type` the server's page type
    // changed, so the catalog it sends is a new one. The refusal is injected here without that change, so the catalog
    // the iPad fetches next stands for it.
    const asked = l.refreshes();
    if (asked !== (refreshesSeen.get(l) ?? 0)) {
      refreshesSeen.set(l, asked);
      count("catalog refreshed on request");
      await l.publish(update);
      await l.settle();
      if (ipad.place === "hidden") await revoked(ipad);
      return;
    }
    if (!Object.keys(update).length) return;
    await l.publish(update);
    await l.settle();
    if (ipad.place === "hidden") await revoked(ipad);
  }
  /** After access ended, the replica holds no text of the page outside its recovery text. */
  async function revoked(ipad: IPad) {
    const l = ipad.launch!;
    await l.settle();
    await note(ipad);
    await finishSearchPurges(l.replica);
    const recoveredText = (await l.recovered("p")) ?? "";
    const recovered = tokensOf(recoveredText);
    for (const name of recovered) {
      if (occurrences(recoveredText, name) > 1) violate(`${ipad.name}: ${name} is in the recovery text ${occurrences(recoveredText, name)} times`);
    }
    const known = new Set([...typed.keys(), ...webTokens.exact, ...webTokens.present, ...tokensOf(server.text("p"))]);
    const needles = [...known].filter((name) => !recovered.has(name));
    const hits = await scanReplica(l.replica, needles);
    if (hits.length) violate(`${ipad.name}: after access ended the replica holds page text in ${hits.join(", ")}`);
    const rows = await l.allRows("p");
    if (rows.length) violate(`${ipad.name}: after access ended the replica holds ${rows.length} rows`);
    // Every token it journaled and the server never acknowledged is in its recovery text.
    for (const name of ipad.journaled) {
      if (!recovered.has(name) && !occurrences(server.text("p"), name) && !droppedByRestore.has(name) && !deleted.has(name) && !rewritten(name)) {
        if (sentIntoJoined(name)) {
          count("sent into a paragraph the browser had joined away");
          arrivedDeleted.add(name);
          continue;
        }
        violate(`${ipad.name}: ${name} was journaled, is not on the server and not in the recovery text`);
      }
    }
  }
  /** Records the tokens in this iPad's journal rows, the Yjs item that holds each, and the tokens in its recovery text. */
  async function note(ipad: IPad) {
    const l = ipad.launch;
    if (!l?.alive()) return;
    const rows = await l.replica.read<{ typed: string; bytes: Uint8Array }>(
      "SELECT e.typed, u.bytes FROM document_edits e JOIN document_updates u USING (operation_id) WHERE e.page_id = 'p'",
    );
    for (const { typed: text, bytes } of rows) {
      for (const name of tokensOf(text ?? "")) ipad.journaled.add(name);
      for (const struct of Y.decodeUpdate(bytes).structs) {
        const content = struct instanceof Y.Item && struct.content instanceof Y.ContentString ? struct.content.str : "";
        for (const name of tokensOf(content)) {
          if (items.has(name)) continue;
          items.set(name, struct.id);
          // Decoded, an item names its parent by the parent's item ID.
          const parent = (struct as Y.Item).parent as unknown;
          if (parent instanceof Y.ID) parents.set(name, parent);
        }
      }
    }
    for (const name of tokensOf((await l.recovered("p")) ?? "")) ipad.recovered.add(name);
    const stored = await l.replica.read<{ bytes: Uint8Array }>(
      "SELECT bytes FROM document_updates WHERE page_id = 'p' UNION ALL SELECT body AS bytes FROM download_pages WHERE page_id = 'p' AND body IS NOT NULL",
    );
    for (const { bytes } of stored)
      for (const name of tokensOf(Buffer.from(bytes).toString("latin1"))) if (!ipad.stored.has(name)) ipad.stored.set(name, Number(server.sequence("p")));
    for (const { bytes } of await l.replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = 'p' AND origin = 'local'")) {
      const key = Buffer.from(bytes).toString("base64");
      if (!ipad.made.has(key)) ipad.made.set(key, { order: Number(server.sequence("p")), bytes });
    }
  }
  /** The delete set of each update the server applied, decoded once. */
  const deletions = new WeakMap<Uint8Array, ReturnType<typeof Y.decodeUpdate>["ds"]>();
  const deletesOf = (update: Uint8Array) => {
    let ds = deletions.get(update);
    if (!ds) deletions.set(update, (ds = Y.decodeUpdate(update).ds));
    return ds;
  };
  /** Every update the server applied, from the browser and the iPads, with the time. */
  const applied = (): { order: number; update: Uint8Array; ipad?: IPad }[] => [
    ...webSaves,
    ...ipads.flatMap((ipad) => ipad.device.sent.map(({ order, update }) => ({ order, update, ipad }))),
  ];
  /**
   * The parent item of each item the server received. Decoded, an item names its parent by the parent's item ID, or
   * only its neighbours when it has them, which share its parent.
   */
  function parentsOf(updates: readonly { update: Uint8Array }[]) {
    type Known = { clock: number; length: number; parent?: Y.ID; sibling?: Y.ID };
    const byClient = new Map<number, Known[]>();
    for (const { update } of updates) {
      for (const struct of Y.decodeUpdate(update).structs) {
        if (!(struct instanceof Y.Item)) continue;
        const parent = struct.parent as unknown;
        const list = byClient.get(struct.id.client) ?? [];
        list.push({
          clock: struct.id.clock,
          length: struct.length,
          parent: parent instanceof Y.ID ? parent : undefined,
          sibling: struct.origin ?? struct.rightOrigin ?? undefined,
        });
        byClient.set(struct.id.client, list);
      }
    }
    const find = (id: Y.ID) => byClient.get(id.client)?.find(({ clock, length }) => clock <= id.clock && id.clock < clock + length);
    return (id: Y.ID) => {
      let known = find(id);
      for (let hops = 0; known && !known.parent && known.sibling && hops < 100_000; hops++) known = find(known.sibling);
      return known?.parent;
    };
  }
  /**
   * The server holds the token's item, deleted: it was typed into a text node or paragraph that an iPad deleted or
   * replaced before that iPad had the token, and Yjs keeps text typed inside a deleted node deleted. The model replaces
   * a paragraph's text nodes, for example when concurrent typing left it with two (the model's limit; the README, "Not
   * yet supported"), and undoing Enter deletes the paragraph it made, as deleting a paragraph does on the web; the
   * session journals and sends what the model releases. Allowed only when the first update that deleted the token or a
   * node it sits in came from an iPad whose replica had not stored the token yet when it journaled that deletion: one
   * that had would have kept the token. The journaling is placed by the checks after each step, so within one step the
   * test cannot tell the order. Or it was so when a restore ran (`rewrittenBeforeRestore`).
   */
  function rewritten(name: string) {
    if (rewrittenBeforeRestore.has(name)) return true;
    let id = items.get(name);
    if (!id) {
      for (const { update } of applied()) {
        for (const struct of Y.decodeUpdate(update).structs) {
          if (struct instanceof Y.Item && struct.content instanceof Y.ContentString && struct.content.str.includes(name)) id ??= struct.id;
        }
      }
    }
    if (!id) return false;
    const structs =
      (server.doc("p").store as unknown as { clients: Map<number, { id: Y.ID; length: number; deleted: boolean }[]> }).clients.get(id.client) ?? [];
    const struct = structs.find((candidate) => candidate.id.clock <= id.clock && id.clock < candidate.id.clock + candidate.length);
    if (!struct?.deleted) return false;
    const updates = applied();
    const parentOf = parentsOf(updates);
    const chain: Y.ID[] = [id];
    for (let parent = parents.get(name) ?? parentOf(id); parent && chain.length < 64; parent = parentOf(parent)) chain.push(parent);
    const first = updates.filter(({ update }) => chain.some((node) => Y.isDeleted(deletesOf(update), node))).sort((a, b) => a.order - b.order)[0];
    const deleter = first?.ipad;
    if (!first || !deleter) return false;
    // When that iPad journaled the deletion: its earliest row seen with it, or the send if no check saw such a row.
    const deletes = (bytes: Uint8Array) => chain.some((node) => Y.isDeleted(deletesOf(bytes), node));
    const made = Math.min(first.order, ...[...deleter.made.values()].filter(({ bytes }) => deletes(bytes)).map(({ order }) => order));
    return !((deleter.stored.get(name) ?? Infinity) < made);
  }
  /**
   * The server holds the token's item deleted because the browser's Backspace joined its paragraph away (`webJoins`)
   * before the token reached the server, and the iPad that sent it had not stored a read with the join before (a pull,
   * a body, the read before a send for moves): typing into text the server holds leaves without a read, so there was
   * nothing to follow, and it was deleted on arrival. Once acknowledged it is held text, which never follows a copy (the
   * edit README, "Edits that move text"), and the acknowledgment made it the server's, not the iPad's to keep: "Typing
   * sent into a node the server had deleted" under "What remains". A token whose iPad stored such a read first counts as
   * lost.
   */
  function sentIntoJoined(name: string) {
    const id = items.get(name);
    if (!id) return false;
    const updates = applied();
    const parentOf = parentsOf(updates);
    const chain: Y.ID[] = [id];
    for (let parent = parents.get(name) ?? parentOf(id); parent && chain.length < 64; parent = parentOf(parent)) chain.push(parent);
    const first = updates.filter(({ update }) => chain.some((node) => Y.isDeleted(deletesOf(update), node))).sort((a, b) => a.order - b.order)[0];
    const holds = (update: Uint8Array) =>
      Y.decodeUpdate(update).structs.some(
        (struct) => struct.id.client === id.client && struct.id.clock <= id.clock && id.clock < struct.id.clock + struct.length,
      );
    const arrived = updates.filter(({ update }) => holds(update)).sort((a, b) => a.order - b.order)[0];
    if (!first || first.ipad || !webJoins.has(first.order) || !arrived?.ipad || arrived.order <= first.order) return false;
    // A read the iPad stored, with the join (a head at least the join's), before the send (a head below the send's).
    return !arrived.ipad.device.reads.some(({ kind, pageId, order }) => kind !== "sender" && pageId === "p" && order >= first.order && order < arrived.order);
  }
  /**
   * Every item that carried this web mark or attribute is deleted on the server: an iPad whose document did not have it
   * yet moved that text or paragraph, and the model moves by deleting and inserting a copy, so the mark or attribute
   * stays on what was deleted. The text itself survives in the copy and is checked by its own tokens. Or they were
   * when a restore ran (`carriedBeforeRestore`).
   */
  function carriedAway(name: string) {
    if (carriedBeforeRestore.has(name)) return true;
    const ranges = carriers.get(name);
    if (!ranges?.length) return false;
    const clients = (server.doc("p").store as unknown as { clients: Map<number, { id: Y.ID; length: number; deleted: boolean }[]> }).clients;
    return ranges.every(({ client, clock, length }) =>
      (clients.get(client) ?? [])
        .filter((struct) => struct.id.clock < clock + length && clock < struct.id.clock + struct.length)
        .every((struct) => struct.deleted),
    );
  }

  function textBlocks(pane: Pane) {
    return (pane.view?.blocks ?? []).flatMap((block, index) => (isText(block.kind) ? [{ index, text: blockText(block) }] : []));
  }
  /** An offset in a text block where a token can go without cutting another: the start, the end or before a space. */
  function boundary(text: string) {
    const offsets = [0, text.length];
    for (let offset = 0; offset < text.length; offset++) if (text[offset] === " ") offsets.push(offset);
    return rng.pick(offsets);
  }

  async function type(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const blocks = textBlocks(pane);
    if (!blocks.length) return;
    const { index, text } = rng.pick(blocks);
    const offset = boundary(text);
    const name = token(ipad.name, "x");
    const value = offset === 0 ? `${name} ` : ` ${name}`;
    const ack = pane.insert(index, offset, value);
    if (ack.status === "applied") {
      typed.set(name, ipad);
      count("type");
    } else count("typing refused");
  }
  async function enter(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const blocks = textBlocks(pane);
    if (!blocks.length) return;
    const { index, text } = rng.pick(blocks);
    const ref = pane.view!.blocks[index]!.ref;
    const at = { block: ref, offset: boundary(text) };
    // The model keeps the longer half in place and moves the other one.
    const tail = tokensOf(text.length - at.offset > at.offset ? text.slice(0, at.offset) : text.slice(at.offset));
    if (rng.chance(0.5)) {
      if (pane.edit({ type: "split", at }).status === "applied") {
        for (const name of tail) moved.add(name);
        count("enter");
      }
      return;
    }
    const first = token(ipad.name, "p");
    const second = token(ipad.name, "q");
    if (pane.edit({ type: "paste", range: { from: at, to: at }, text: ` ${first}\n${second} ` }).status === "applied") {
      for (const name of tail) moved.add(name);
      typed.set(first, ipad);
      typed.set(second, ipad);
      count("paste");
    }
  }

  /** Tokens in the iPad's model now. */
  const modelTokens = (ipad: IPad) => (editable(ipad) ? tokensOf(live(ipad).getXmlFragment(DOCUMENT_FIELD).toString()) : new Set<string>());
  /**
   * Runs an edit that may remove tokens on purpose, and records those it removed from the model. A token it brought back
   * (undo and redo write deleted text again, as new items) is deleted no longer: from here on it can be lost.
   */
  function removing(ipad: IPad, run: () => boolean, event: string) {
    const before = modelTokens(ipad);
    if (!run()) return;
    const after = modelTokens(ipad);
    for (const name of before) {
      if (after.has(name)) continue;
      deleted.add(name);
      ipadDeleted.add(name);
    }
    for (const name of after) {
      if (before.has(name) || !deleted.has(name)) continue;
      deleted.delete(name);
      ipadDeleted.delete(name);
      const copy = shownItem(live(ipad), name);
      if (copy) items.set(name, copy.id);
      if (copy?.parent) parents.set(name, copy.parent);
      else parents.delete(name);
      count("brought back");
    }
    count(event);
  }
  /** The item that shows a token in a document, and the item it sits in. */
  function shownItem(doc: Y.Doc, name: string): { id: Y.ID; parent?: Y.ID } | undefined {
    for (const structs of doc.store.clients.values()) {
      for (const struct of structs) {
        if (!(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentString) || !struct.content.str.includes(name)) continue;
        return { id: struct.id, parent: (struct.parent as Y.AbstractType<unknown>)._item?.id };
      }
    }
    return undefined;
  }
  function undoOrRedo(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const redo = rng.chance(0.3);
    let undone = false;
    removing(ipad, () => (undone = (redo ? pane.redo() : pane.undo()).status === "applied"), redo ? "redo" : "undo");
    // Straight after an undo the redo step is there: take it back now and then, before anything else is typed.
    if (!redo && undone && rng.chance(0.5)) removing(ipad, () => pane.redo().status === "applied", "redo");
  }
  function remove(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const candidates = textBlocks(pane).flatMap(({ index, text }) =>
      [...text.matchAll(TOKEN)].map((match) => ({
        index,
        from: match.index,
        to: match.index + match[0].length + (text[match.index + match[0].length] === " " ? 1 : 0),
      })),
    );
    if (!candidates.length) return;
    const { index, from, to } = rng.pick(candidates);
    removing(ipad, () => pane.remove(index, from, to).status === "applied", "delete");
  }
  /** Two inserts in one block in one batch, each of 22,000 three-byte characters: more than one journal row holds. */
  function largeBatch(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const blocks = textBlocks(pane);
    if (!blocks.length) return;
    const { index, text } = rng.pick(blocks);
    const ref = pane.view!.blocks[index]!.ref;
    const first = ` ${token(ipad.name, "l")} ${"字".repeat(22_000)}`;
    const second = ` ${token(ipad.name, "m")} ${"字".repeat(22_000)}`;
    const acks = pane.batch([
      { type: "insert", at: { block: ref, offset: text.length }, text: first },
      { type: "insert", at: { block: ref, offset: text.length + first.length }, text: second },
    ]);
    for (const [member, value] of [first, second].entries()) if (acks[member]?.status === "applied") typed.set(tokensOf(value).values().next().value!, ipad);
    if (acks.every(({ status }) => status === "applied")) count("large batch");
  }
  /** A batch whose second member addresses an offset the block does not have: the first applies, the second is refused. */
  function refusedBatch(ipad: IPad) {
    if (!ipad.panes.length) return;
    const pane = rng.pick(ipad.panes);
    const blocks = textBlocks(pane);
    if (!blocks.length) return;
    const { index, text } = rng.pick(blocks);
    const ref = pane.view!.blocks[index]!.ref;
    const first = token(ipad.name, "r");
    const second = token(ipad.name, "s");
    const acks = pane.batch([
      { type: "insert", at: { block: ref, offset: text.length }, text: ` ${first}` },
      { type: "insert", at: { block: ref, offset: text.length + 500 }, text: ` ${second}` },
    ]);
    if (acks[0]?.status === "applied") typed.set(first, ipad);
    if (acks[1]?.status === "applied") typed.set(second, ipad);
    if (acks[0]?.status === "applied" && acks[1]?.status === "refused") count("batch refused midway");
  }
  /** Each of two panes types in the same turn. */
  async function twoPanes(ipad: IPad) {
    if (ipad.panes.length < 2) return open(ipad);
    const before = typed.size;
    for (const pane of ipad.panes.slice(0, 2)) {
      const blocks = textBlocks(pane);
      if (!blocks.length) return;
      const { index, text } = rng.pick(blocks);
      const name = token(ipad.name, "x");
      const offset = text.length;
      if (pane.insert(index, offset, ` ${name}`).status === "applied") typed.set(name, ipad);
    }
    if (typed.size === before + 2) count("two panes in one turn");
  }

  function web() {
    Y.applyUpdate(browser.doc, server.snapshot("p").update, "server");
    browser.last = undefined;
    const fragment = browser.doc.getXmlFragment(DOCUMENT_FIELD);
    const paragraphs = fragment.toArray().filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
    const texts = paragraphs.flatMap((element) => element.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText));
    // A paragraph with a mark or attribute the iPad does not know becomes opaque, shown as a card, so these are rarer.
    const picked = rng.pick(["text", "text", "text", "paragraph", "paragraph", "unknown", "mark", "attribute", "delete"] as const);
    if ((picked === "mark" || picked === "attribute") && rng.chance(0.5)) return;
    // Once every paragraph carries a mark the iPad does not know, the iPads have nothing to type in: the browser adds one.
    const unmarked = texts.some((text) =>
      (text.toDelta() as { attributes?: Record<string, unknown> }[]).every((op) => !Object.keys(op.attributes ?? {}).some((key) => key.startsWith("tm"))),
    );
    const kind = unmarked ? picked : "paragraph";
    // With NIBLOFT_SESSION_JOINS=1, every third new paragraph is a Backspace at the start of one instead, as
    // y-prosemirror writes it: its text, with its marks, goes to the end of the paragraph before, and it is deleted. No
    // draw of its own: the walk up to it stays as it was. Off by default: without strict updates, seeds 339 and 346 of
    // 301-360 lose a journaled token with it on, as on `main` (the edit README, "What remains", a join that reaches the
    // iPad only in a body).
    const children = fragment.toArray();
    const joined =
      JOINS && kind === "paragraph" && serial % 3 === 0
        ? paragraphs.find((element, index) => index > 0 && children.indexOf(element) === children.indexOf(paragraphs[index - 1]!) + 1)
        : undefined;
    if (joined) {
      const before = children[children.indexOf(joined) - 1] as Y.XmlElement;
      const target = before.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText) ?? new Y.XmlText();
      const ops = joined
        .toArray()
        .flatMap((text) => (text instanceof Y.XmlText ? (text.toDelta() as { insert?: unknown; attributes?: Record<string, unknown> }[]) : []))
        .filter((op): op is { insert: string; attributes?: Record<string, unknown> } => typeof op.insert === "string");
      browser.doc.transact(() => {
        if (ops.length && !target.parent) before.insert(before.length, [target]);
        for (const op of ops) {
          target.insert(target.length, op.insert, op.attributes ?? {});
          for (const match of op.insert.matchAll(TOKEN)) moved.add(match[0]);
        }
        fragment.delete(children.indexOf(joined), 1);
      });
      save();
      webJoins.add(Number(server.sequence("p")));
      count("web join");
      return;
    }
    if (kind === "delete") {
      // The browser deletes a token and the space after it.
      const found = texts.flatMap((text) => {
        const plain = (text.toDelta() as { insert?: unknown }[]).map((op) => (typeof op.insert === "string" ? op.insert : "")).join("");
        return [...plain.matchAll(TOKEN)].map((match) => ({
          text,
          at: match.index,
          name: match[0],
          length: match[0].length + (plain[match.index + match[0].length] === " " ? 1 : 0),
        }));
      });
      if (!found.length) return;
      const { text, at, name, length } = rng.pick(found);
      text.delete(at, length);
      deleted.add(name);
      webDeletedAt.set(name, currentStep);
    } else if (kind === "text" && texts.length) {
      const text = rng.pick(texts);
      const plain = (text.toDelta() as { insert?: unknown }[]).map((op) => (typeof op.insert === "string" ? op.insert : "")).join("");
      const offset = boundary(plain);
      const name = token("w", "x");
      text.insert(offset, offset === 0 ? `${name} ` : ` ${name}`);
      webTokens.exact.add(name);
    } else if (kind === "unknown") {
      // A block this iPad does not know: it shows it as a card and must keep it.
      const element = new Y.XmlElement("mysteryWidget");
      const name = token("u", "x");
      element.setAttribute("token", name);
      fragment.insert(rng.below(fragment.length + 1), [element]);
      webTokens.exact.add(name);
    } else if (kind === "mark" && texts.length) {
      // A mark it does not know, named by its token so that a later mark does not replace it, over a whole
      // paragraph. Enter inside it later copies the mark to both halves.
      const text = rng.pick(texts);
      if (!text.length) return;
      const name = token("m", "x");
      text.format(0, text.length, { [name]: { level: 1 } });
      webTokens.present.add(name);
      const covered: { client: number; clock: number; length: number }[] = [];
      for (let item = text._start; item; item = item.right) if (!item.deleted && item.countable) covered.push({ ...item.id, length: item.length });
      carriers.set(name, covered);
    } else if (kind === "attribute" && paragraphs.length) {
      // An attribute it does not know; Enter may copy a paragraph's attributes to the new one.
      const name = token("d", "x");
      const paragraph = rng.pick(paragraphs);
      paragraph.setAttribute(`data-${name}`, name);
      webTokens.present.add(name);
      if (paragraph._item) carriers.set(name, [{ ...paragraph._item.id, length: 1 }]);
    } else {
      const element = new Y.XmlElement("paragraph");
      const name = token("w", "x");
      element.insert(0, [new Y.XmlText(name)]);
      fragment.insert(rng.below(fragment.length + 1), [element]);
      webTokens.exact.add(name);
    }
    if (!browser.last) return;
    save();
    count(`web ${kind}`);
  }

  const refusals = Object.keys(UPDATE_REFUSALS);
  function fault(ipad: IPad) {
    const fault = ipad.device.fault;
    const kind = rng.pick(["send", "send", "send", "snapshot", "changes"] as const);
    if (kind === "send") {
      const choice = rng.chance(0.4) ? "lose" : rng.pick(refusals);
      fault.send = (pageId, updates) => {
        // The server refuses an ID as reused only when a receipt binds it to other bytes, and checks the clock only for
        // IDs it holds no receipt for. A request whose every row it already took under that ID, as after a lost reply,
        // is a replay it can answer neither way: it goes through, and the refusal waits for the next request. A request
        // with one fresh row can get either answer, for that row.
        if (
          (choice === "409 document_update_id_reused" || choice === "409 document_clock_skew") &&
          updates.every(({ id }) => server.receipt(pageId, id) !== undefined)
        )
          return undefined;
        fault.send = undefined;
        count(`send ${choice}`);
        if (choice === "lose") return "lose";
        const [status, code] = choice.split(" ");
        return refuse(Number(status), code!, 3_000);
      };
    } else if (kind === "snapshot") {
      const choice = rng.pick(["lose", "500", "429"] as const);
      fault.snapshot = () => {
        fault.snapshot = undefined;
        count(`snapshot ${choice}`);
        if (choice === "lose") return "lose";
        return choice === "500" ? refuse(500, "internal") : refuse(429, "rate_limited", 15_000);
      };
    } else {
      const choice = rng.pick(["500", "429"] as const);
      fault.changes = () => {
        fault.changes = undefined;
        count(`changes ${choice}`);
        return choice === "500" ? refuse(500, "internal") : refuse(429, "rate_limited", 15_000);
      };
    }
  }

  /**
   * The display blocks, normalised, as JSON with sorted keys: a patch that refreshes a card's preview adds the key last,
   * and Swift reads the blocks by key. A card's preview refreshes one second after a change inside it (the controller's
   * debounce), so between steps it is left out; the end compares it too.
   */
  const shownBlocks = (blocks: readonly Block[], previews: boolean) =>
    JSON.stringify(
      blocks.map((block) => {
        const normal = normalizeBlock(block);
        return previews || normal.kind !== "card" ? normal : { ...normal, preview: undefined };
      }),
      (_, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : value,
    );

  /**
   * The server loses its latest browser saves, those after every iPad write, within its generation, as a server that
   * stopped before saving browser typing does; the browser reloads. Returns whether there was such a save.
   */
  function serverLoss(source = rng, latest = false) {
    const ipadLast = Math.max(0, ...ipads.flatMap((ipad) => ipad.device.sent.map(({ order }) => order)));
    const now = Number(server.sequence("p"));
    const candidates = beforeSaves.filter(({ order, generation }) => generation === server.generation && order >= ipadLast && order < now);
    if (!candidates.length) return false;
    const { order, update } = latest ? candidates.at(-1)! : source.pick(candidates);
    const before = server.text("p");
    server.restore("p", update);
    const after = server.text("p");
    for (const name of tokensOf(before)) if (!occurrences(after, name)) lostByServer.add(name);
    for (let index = webSaves.length - 1; index >= 0; index--) if (webSaves[index]!.order > order) webSaves.splice(index, 1);
    beforeSaves = beforeSaves.filter((save) => save.order < order);
    resetBrowser();
    count("server loss");
    return true;
  }
  /** A restore from one of the backups, or from `backup`, to a new generation; the browser reloads. */
  function restoreServer(step: number, source = rng, backup = source.pick(backups)) {
    const before = server.text("p");
    for (const name of webTokens.present) if (!occurrences(before, name) && carriedAway(name)) carriedBeforeRestore.add(name);
    for (const name of [...typed.keys(), ...webTokens.exact]) if (!occurrences(before, name) && rewritten(name)) rewrittenBeforeRestore.add(name);
    server.restoreGeneration(restoreGeneration(++restores), new Map([["p", backup]]));
    const after = server.text("p");
    for (const name of tokensOf(before)) if (!occurrences(after, name)) droppedByRestore.add(name);
    const revived = [...typed.keys(), ...webTokens.exact].filter((name) => !occurrences(before, name) && occurrences(after, name));
    restored = { step, vector: Y.decodeStateVector(Y.encodeStateVectorFromUpdate(backup)), webClients: new Set(webClients), revived: new Set(revived) };
    beforeSaves = [];
    catalogChanged(step);
    resetBrowser();
    count("restore");
  }

  async function check(previews = false) {
    await time.quiet();
    const serverText = server.text("p");
    if (restored) {
      // No iPad brings back what the server held before the latest restore and the backup lacks.
      const vector = Y.decodeStateVector(Y.encodeStateVector(server.doc("p")));
      for (const client of restored.webClients) {
        if ((vector.get(client) ?? 0) > (restored.vector.get(client) ?? 0)) {
          violate(
            `the server holds browser text from before the restore again: client ${client} at ${vector.get(client)}, the backup at ${restored.vector.get(client) ?? 0}`,
          );
        }
      }
      for (const name of restored.revived) {
        if (occurrences(serverText, name) || ipadDeleted.has(name) || (webDeletedAt.get(name) ?? -1) > restored.step || rewritten(name)) continue;
        violate(`${name}, which the restore brought back, is deleted again by a deletion from before the restore`);
      }
    }
    for (const name of tokensOf(serverText)) {
      if (webTokens.present.has(name) || moved.has(name)) continue;
      if (occurrences(serverText, name) > 1) violate(`${name} is on the server ${occurrences(serverText, name)} times`);
    }
    for (const ipad of ipads) {
      if (!ipad.launch?.alive()) continue;
      await ipad.launch.checkRecords().catch((error: Error) => violate(`${ipad.name}: ${error.message}`));
      await note(ipad);
      const current = state(ipad);
      if (current?.status !== "open") continue;
      const doc = live(ipad);
      const text = doc.getXmlFragment(DOCUMENT_FIELD).toString();
      for (const name of tokensOf(text)) {
        if (!webTokens.present.has(name) && !moved.has(name) && occurrences(text, name) > 1)
          violate(`${ipad.name}: ${name} is in the model ${occurrences(text, name)} times`);
      }
      const fresh = shownBlocks(freshFlattening(doc), previews);
      for (const [index, pane] of ipad.panes.entries()) {
        const shown = pane.view && shownBlocks(pane.view.blocks, previews);
        if (shown !== fresh) {
          violate(`${ipad.name}: pane ${index} does not show a fresh flattening of the model`);
          if (process.env.NIBLOFT_SESSION_EVENTS) console.log(JSON.stringify({ shown, fresh, model: text }, null, 1));
        }
      }
    }
  }

  for (const ipad of ipads) {
    await launch(ipad);
    await download(ipad);
    await ipad.launch!.settle();
  }

  for (let step = 0; step < steps; step++) {
    currentStep = step;
    if (access !== "listed" && step >= listedAt) {
      count(access === "trash" ? "out of the trash" : "grant");
      access = "listed";
      server.access.delete("p");
      catalogChanged(step);
    }
    for (const other of ipads) {
      if (step < other.learnAt) continue;
      other.learnAt = Infinity;
      await learn(other);
      if (state(other)?.status === "waiting") await download(other);
    }
    for (const other of ipads) {
      if (other.online || step < other.offlineUntil) continue;
      other.online = true;
      other.launch?.sessions.resume();
      other.launch?.drafts.sender.resume();
      count("online");
    }
    const ipad = rng.pick(ipads);
    const l = ipad.launch;
    let roll = rng.next() * ACTIONS.reduce((total, [, weight]) => total + weight, 0);
    let chosen: Action = ACTIONS[0][0];
    for (const [name, weight] of ACTIONS) {
      chosen = name;
      if ((roll -= weight) < 0) break;
    }
    let lossRoll = step >= Math.floor((steps * 7) / 8) ? losses.next() : 1;
    for (const [name, chance] of LOSSES) {
      if ((lossRoll -= chance) >= 0) continue;
      chosen = name;
      break;
    }
    let action = "";
    if (!l?.alive()) {
      if (rng.chance(0.6)) {
        action = "relaunch";
        await launch(ipad);
        count("relaunch");
      }
    } else {
      action = chosen;
      switch (chosen) {
        case "type":
          if (editable(ipad) || rng.chance(0.2)) await type(ipad);
          break;
        case "enter or paste":
          if (editable(ipad)) await enter(ipad);
          break;
        case "undo or redo":
          if (editable(ipad)) undoOrRedo(ipad);
          break;
        case "delete":
          if (editable(ipad)) remove(ipad);
          break;
        case "large batch":
          if (editable(ipad)) largeBatch(ipad);
          break;
        case "refused batch":
          if (editable(ipad)) refusedBatch(ipad);
          break;
        case "two panes":
          if (editable(ipad)) await twoPanes(ipad);
          break;
        case "web":
          web();
          break;
        case "send":
          await l.send();
          break;
        case "time":
          await time.advance(rng.pick([500, 2_000, 5_000, 10_000, 15_000]));
          break;
        case "settle":
          await l.settle();
          break;
        case "kill":
          l.kill();
          count("kill");
          break;
        case "type then kill":
          // Shown, never committed: the kill comes before the journal's write.
          if (editable(ipad)) {
            await type(ipad);
            l.kill();
            count("kill between display and commit");
          }
          break;
        case "fault":
          fault(ipad);
          break;
        case "panes":
          if (ipad.panes.length < 2 && rng.chance(0.5)) {
            action = "second pane";
            open(ipad);
            count("second pane");
          } else if (ipad.panes.length) {
            action = "close pane";
            ipad.panes.splice(rng.below(ipad.panes.length), 1)[0]!.close();
            count("close pane");
          } else {
            action = "open pane";
            open(ipad);
          }
          break;
        case "offline":
          if (ipad.online) {
            ipad.online = false;
            ipad.offlineUntil = step + 1 + rng.below(15);
            count("offline");
          }
          break;
        case "budget":
          // Downloads and other pages used up the account's 30 requests of the minute.
          for (let i = 0; i < 30; i++) l.drafts.requests.take();
          count("budget used up");
          break;
        case "catalog":
          await learn(ipad);
          if (state(ipad)?.status === "waiting" || rng.chance(0.5)) await download(ipad);
          break;
        case "restore":
          restoreServer(step);
          break;
        case "server loss":
          serverLoss(losses);
          break;
        case "loss then restore": {
          // A backup is taken; the browser deletes a token and adds a paragraph, which this iPad pulls while its sends
          // fail; the server loses the paragraph, and the iPad journals it as lost state, with the deletion in its
          // delete set; then the server is restored from the backup before the iPad can send it.
          if (!editable(ipad) || access !== "listed" || ipad.generation !== server.generation) break;
          const backup = server.snapshot("p").update;
          const fragment = browser.doc.getXmlFragment(DOCUMENT_FIELD);
          Y.applyUpdate(browser.doc, server.snapshot("p").update, "server");
          browser.last = undefined;
          const found: { text: Y.XmlText; at: number; name: string }[] = [];
          for (const node of fragment.toArray()) {
            if (!(node instanceof Y.XmlElement) || node.nodeName !== "paragraph") continue;
            for (const child of node.toArray()) {
              if (!(child instanceof Y.XmlText)) continue;
              const plain = (child.toDelta() as { insert?: unknown }[]).map((op) => (typeof op.insert === "string" ? op.insert : "")).join("");
              for (const match of plain.matchAll(TOKEN)) found.push({ text: child, at: match.index, name: match[0] });
            }
          }
          if (found.length) {
            const { text, at, name: gone } = losses.pick(found);
            text.delete(at, gone.length);
            deleted.add(gone);
            webDeletedAt.set(gone, step);
            save();
          }
          const element = new Y.XmlElement("paragraph");
          const name = token("w", "x");
          element.insert(0, [new Y.XmlText(name)]);
          fragment.insert(losses.below(fragment.length + 1), [element]);
          webTokens.exact.add(name);
          save();
          ipad.device.fault.send = failingSends;
          await time.advance(PROBE_INTERVAL);
          await l.settle();
          if (!serverLoss(losses, true)) {
            if (ipad.device.fault.send === failingSends) ipad.device.fault.send = undefined;
            break;
          }
          await time.advance(PROBE_INTERVAL);
          await l.settle();
          if (l.alive() && (await l.rows("p")).some(({ server: lost }) => lost)) count("lost-state row before a restore");
          restoreServer(step, losses, backup);
          count("loss then restore");
          break;
        }
        case "revoke":
        case "trash":
          if (access === "listed") {
            access = chosen === "trash" ? "trash" : "hidden";
            listedAt = step + 5 + rng.below(25);
            server.access.set("p", "hidden");
            count(chosen);
            catalogChanged(step);
          }
          break;
        case "sign in again":
          // A new device session: the catalog session changes, and the server keys receipts to the new one.
          await l.publish({ session: `session-${++signIns}` });
          await l.settle();
          count("sign in again");
          break;
        case "body refresh":
          await download(ipad);
          break;
      }
    }
    if (step % 10 === 0) backups.push(server.snapshot("p").update);
    log.push(`${step} ${ipad.name} ${action} ${JSON.stringify(state(ipad) ?? null)}`);
    // NIBLOFT_SESSION_TRACE=1 prints each step with the time, then per iPad its panes, online, listed and generation.
    if (process.env.NIBLOFT_SESSION_TRACE) {
      const ipadsNow = ipads.map((other) => `${other.name}:${other.panes.length}:${other.online}:${other.place}:${other.generation[0]}`);
      console.log(log.at(-1), time.now(), ipadsNow.join(" "), access, server.generation[0]);
    }
    await check();
    if (violations.length) break;
  }

  // Healing: every iPad lives, is online, holds the server's catalog and has its blocks cleared.
  access = "listed";
  server.access.delete("p");
  for (const ipad of ipads) {
    ipad.device.fault.send = ipad.device.fault.snapshot = ipad.device.fault.changes = undefined;
    ipad.online = true;
    if (!ipad.launch?.alive()) await launch(ipad);
    ipad.launch!.sessions.resume();
    await learn(ipad);
    if (!ipad.panes.length) open(ipad);
  }
  const settledAll = async () => {
    for (const ipad of ipads) {
      const l = ipad.launch!;
      if (state(ipad)?.status === "waiting") await download(ipad);
      const head = await l.head("p");
      if (head?.blocked) {
        await l.drafts.sender.retry("p");
        count("retry");
      }
      if (state(ipad)?.status === "open" && (state(ipad) as { readOnly: string | null }).readOnly === "failed") session(ipad)!.retry();
      await l.send();
      await l.settle();
    }
    await time.advance(10_000);
  };
  const converged = async (explain = false) => {
    const target = canonicalState(server.doc("p"));
    for (const ipad of ipads) {
      const l = ipad.launch!;
      const why = !editable(ipad)
        ? `not editable: ${JSON.stringify(state(ipad))}`
        : (await l.rows("p")).length || (await l.edits("p")).length
          ? `unsent rows: ${JSON.stringify((await l.rows("p")).map((row) => [row.typed, row.dispatched]))}, head ${JSON.stringify(await l.head("p"))}`
          : Buffer.compare(Buffer.from(canonicalState(live(ipad))), Buffer.from(target))
            ? `model differs: ${live(ipad).getXmlFragment(DOCUMENT_FIELD).toString()} / server ${server.text("p")}`
            : undefined;
      if (why) {
        if (explain) {
          const sender = l.drafts.sender as unknown as { pages: Map<string, unknown>; waitUntil: number; running?: unknown; timer?: unknown; spent: unknown };
          violate(
            `${ipad.name} did not converge: ${why}; sender ${JSON.stringify({ page: sender.pages.get("p"), waitUntil: sender.waitUntil, running: !!sender.running, timer: sender.timer, now: time.now(), spent: sender.spent }, (_, v) => (v instanceof Set ? [...v] : v))}; log ${JSON.stringify(ipad.device.log.slice(-6))}`,
          );
        }
        return false;
      }
    }
    return true;
  };
  let rounds = 0;
  while (!(await converged()) && rounds++ < 40) await settledAll();
  await converged(true);
  await time.advance(CARD_REFRESH_MS);
  await check(true);
  const states = ipads.map((ipad) => `${ipad.name} ${JSON.stringify(state(ipad))}`);
  return {
    server,
    ipads,
    typed,
    droppedByRestore,
    lostByServer,
    moved,
    arrivedDeleted,
    deleted,
    webTokens,
    violations,
    log,
    rounds,
    states,
    converged: await converged(),
    rewritten,
    carriedAway,
    sentIntoJoined,
    strict: strictCounts.map((counts) => counts()).reduce(addCounts),
  };
}

/** Two senders' strict counts added up. */
function addCounts(a: StrictCounts, b: StrictCounts): StrictCounts {
  const fallbacks = { ...a.fallbacks };
  for (const [reason, count] of Object.entries(b.fallbacks)) fallbacks[reason as keyof typeof fallbacks] += count;
  const sum = (key: Exclude<keyof StrictCounts, "fallbacks">) => a[key] + b[key];
  return {
    strict: sum("strict"),
    refusals: sum("refusals"),
    rounds: sum("rounds"),
    named: sum("named"),
    recovered: sum("recovered"),
    discovery: sum("discovery"),
    fallbacks,
  };
}

// NIBLOFT_SESSION_SEED_FROM and NIBLOFT_SESSION_SEEDS run NIBLOFT_SESSION_SEEDS seeds (default 6) from
// NIBLOFT_SESSION_SEED_FROM (default 1); NIBLOFT_SESSION_BASE=7200 is the older spelling of NIBLOFT_SESSION_SEED_FROM=7201.
// NIBLOFT_SESSION_SEED=7 runs one seed, and a failing seed names that command. NIBLOFT_SESSION_EVENTS=1 prints what each
// seed reached and the count of each case; NIBLOFT_SESSION_DEBUG=1 prints every token's fate and the steps.
const FIRST_SEED = Number(process.env.NIBLOFT_SESSION_SEED_FROM ?? Number(process.env.NIBLOFT_SESSION_BASE ?? 0) + 1);
const SEEDS = process.env.NIBLOFT_SESSION_SEED
  ? [Number(process.env.NIBLOFT_SESSION_SEED)]
  : Array.from({ length: Number(process.env.NIBLOFT_SESSION_SEEDS ?? 6) }, (_, i) => FIRST_SEED + i);
// "Generated every case" asserts the list of cases over the default seeds, 1 to 6, taken together: another range can
// miss a rare case by chance, which is no fault, so it prints what it missed instead. The share of typing that reached
// the server is asserted on every range of six seeds or more: it measures the sender, not the generator.
const DEFAULT_SEEDS = SEEDS.length === 6 && SEEDS.every((seed, i) => seed === i + 1);
const STEPS = Number(process.env.NIBLOFT_SESSION_STEPS ?? 160);
// NIBLOFT_SESSION_JOINS=1 adds the browser's Backspace at the start of a paragraph (see `web`).
const JOINS = process.env.NIBLOFT_SESSION_JOINS === "1";
// NIBLOFT_SESSION_STRICT=1: the server advertises strict updates and checks strict batches; each seed prints what the
// senders did with them, fallbacks by reason included.
const STRICT = process.env.NIBLOFT_SESSION_STRICT === "1";

it.each(SEEDS)(
  "seed %i: sessions on three iPads and a browser converge, each journaled token reaches the server once",
  (seed) =>
    rerunnable(seed, `NIBLOFT_SESSION_SEED=${seed} pnpm --filter @nibloft/mobile exec vitest run test/document/edit/session.random.test.ts`, () =>
      sessionSeed(seed),
    ),
  Number(process.env.NIBLOFT_SESSION_TIMEOUT ?? 300_000),
);

async function sessionSeed(seed: number) {
  const {
    server,
    ipads,
    typed,
    droppedByRestore,
    lostByServer,
    moved,
    arrivedDeleted,
    deleted,
    webTokens,
    violations,
    log,
    states,
    converged,
    rewritten,
    carriedAway,
    sentIntoJoined,
    strict,
  } = await run(seed, STEPS);
  if (STRICT) console.log(`seed ${seed} strict: ${JSON.stringify(strict)}`);
  else expect(strict.strict).toBe(0);
  const detail = `${log.slice(-25).join("\n")}\n${states.join("\n")}`;
  expect(violations, detail).toEqual([]);
  expect(converged, detail).toBe(true);
  const text = server.text("p");
  for (const ipad of ipads) {
    const l = ipad.launch!;
    expect(await l.head("p").then((head) => head?.blocked ?? null), detail).toBeNull();
    // The display and the stored rows both equal the model.
    const stored = await l.stored("p");
    expect(Buffer.from(canonicalState(stored)).equals(Buffer.from(canonicalState(server.doc("p")))), `${ipad.name} stored\n${detail}`).toBe(true);
    stored.destroy();
  }
  let onServer = 0;
  let reached = 0;
  let removed = 0;
  let hiddenByRewrite = 0;
  for (const [name, ipad] of typed) {
    const times = occurrences(text, name);
    if (!moved.has(name)) expect(times, `${name}\n${detail}`).toBeLessThanOrEqual(1);
    if (times) onServer++;
    // Delivered: on the server now, or until a restore took it off.
    if (times || droppedByRestore.has(name)) reached++;
    if (times) continue;
    if (deleted.has(name)) {
      removed++;
      continue;
    }
    // A token typed into a model and journaled is on the server, unless access ended before it was sent (it is then
    // in the recovery text), a restore took it off the server, a writer deleted it, or the server holds it inside a
    // text node another editor replaced before that editor's document had the token (`rewritten`), or the browser joined
    // its paragraph away before the iPad that sent it stored a read with the join (`sentIntoJoined`).
    if (ipad.journaled.has(name) && !ipad.recovered.has(name) && !droppedByRestore.has(name)) {
      if (rewritten(name)) {
        hiddenByRewrite++;
        continue;
      }
      if (arrivedDeleted.has(name) || sentIntoJoined(name)) continue;
      expect.fail(`${name} lost\n${detail}`);
    }
  }
  for (const name of webTokens.exact) {
    if (droppedByRestore.has(name) || (deleted.has(name) && !occurrences(text, name))) continue;
    // Lost by the server: back once if an iPad held it and sent it as lost state.
    if (lostByServer.has(name) && !occurrences(text, name)) continue;
    if (!occurrences(text, name) && rewritten(name)) {
      hiddenByRewrite++;
      continue;
    }
    if (moved.has(name)) expect(occurrences(text, name), `${name}\n${detail}`).toBeGreaterThanOrEqual(1);
    else expect(occurrences(text, name), `${name}\n${detail}`).toBe(1);
  }
  let carried = 0;
  for (const name of webTokens.present) {
    if (droppedByRestore.has(name) || lostByServer.has(name) || occurrences(text, name)) continue;
    // Gone only with the text or paragraph that carried it (`carriedAway`).
    if (carriedAway(name)) carried++;
    else expect.fail(`${name} lost\n${detail}`);
  }
  // No bytes were applied under two IDs in one session and generation, where the server keys its receipts, but once
  // for each iPad that sent them: this server keys the receipts of all three under one session, where the real one
  // has a device session each, and two iPads that showed the same browser typing each send it again when the server
  // loses it before either has.
  const copies = new Map<string, number>();
  for (const { session, generation, update } of server.accepted) {
    const key = `${session}:${generation}:${update}`;
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }
  for (const [key, count] of copies) {
    if (count === 1) continue;
    const update = key.slice(key.lastIndexOf(":") + 1);
    const senders = ipads.filter((ipad) => ipad.device.sent.some((sent) => Buffer.from(sent.update).toString("base64url") === update));
    expect(count, `${key}\n${detail}`).toBeLessThanOrEqual(senders.length);
  }
  if (process.env.NIBLOFT_SESSION_EVENTS)
    console.log(
      `seed ${seed}: typed ${typed.size}, on the server at the end ${onServer}, delivered ${reached}, deleted ${removed}, hidden by a rewrite ${hiddenByRewrite}, marks carried away ${carried}`,
    );
  if (process.env.NIBLOFT_SESSION_DEBUG)
    console.log(
      [...typed]
        .map(([name, ipad]) => `${name} ${ipad.name} j=${ipad.journaled.has(name)} r=${ipad.recovered.has(name)} d=${droppedByRestore.has(name)}`)
        .join("\n"),
      "\n",
      text,
      "\n",
      log.join("\n"),
    );
  // A seed with long revocations can send little: most of its typing becomes recovery text, or is deleted before it is
  // sent (seeds 50146 and 50204 deliver nothing, rightly). Each journaled token neither recovered nor deleted is checked
  // above; over all seeds most of the typing must arrive (see "generated every case").
  delivery.typed += typed.size;
  delivery.onServer += onServer;
  delivery.reached += reached;
  delivery.deleted += removed;
  delivery.hiddenByRewrite += hiddenByRewrite;
  delivery.marksCarriedAway += carried;
}

it.runIf(SEEDS.length >= 6)("generated every case the session must handle, and most typing reached the server", () => {
  const required = [
    "type",
    "enter",
    "paste",
    "web text",
    "web unknown",
    "web mark",
    "web attribute",
    ...(JOINS ? ["web join"] : []),
    "kill",
    "relaunch",
    "send lose",
    "second pane",
    "close pane",
    "offline",
    "download",
    "restore",
    "restore learned",
    "access ended",
    "access granted again",
    "snapshot lose",
    "changes 429",
    "undo",
    "redo",
    "brought back",
    "delete",
    "web delete",
    "batch refused midway",
    "two panes in one turn",
    "kill between display and commit",
    "budget used up",
    "trash",
    "trash learned",
    "back from the trash",
    "sign in again",
    "download by the queue",
    "state vector over 4 KiB",
    "server loss",
    "loss then restore",
    "lost-state row before a restore",
  ];
  // Always printed: tokens on the server at the end, and delivered (on the server, or until a restore took them off).
  console.log(
    `Session random run: ${SEEDS.length} seeds × ${STEPS} steps; typed ${delivery.typed}, on the server at the end ${delivery.onServer} (${((100 * delivery.onServer) / delivery.typed).toFixed(1)} %), delivered ${delivery.reached} (${((100 * delivery.reached) / delivery.typed).toFixed(1)} %), deleted ${delivery.deleted}, hidden by a rewrite ${delivery.hiddenByRewrite}, marks carried away ${delivery.marksCarriedAway}`,
  );
  console.log(describeRecords(foundRecords));
  if (process.env.NIBLOFT_SESSION_EVENTS) console.log(JSON.stringify({ ...events, delivery }, null, 1));
  const missed = required.filter((event) => !events[event]);
  if (DEFAULT_SEEDS) expect(missed, JSON.stringify(events)).toEqual([]);
  else if (missed.length) console.log(`seeds ${SEEDS.join(", ")} did not reach: ${missed.join(", ")}`);
  expect(delivery.reached / delivery.typed, JSON.stringify(delivery)).toBeGreaterThan(0.6);
});
