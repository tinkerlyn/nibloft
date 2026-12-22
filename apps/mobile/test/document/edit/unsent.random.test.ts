import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type World } from "./session-fixture";

/**
 * A random walk of the browser's Enter, Backspace join and paragraph removal against the iPad's committed, unsent typing
 * (the README, "Edits that move text"), through the session, the sender and the fake server with strict updates: typing
 * before and after the browser's Enter, sent before the iPad reads it or not, then the browser removing or joining
 * away the paragraphs, before the iPad's send or as it lands, with lost replies and relaunches. The browser never reads
 * the iPad's typing.
 *
 * It asserts the bar only: every token the iPad typed ends once, on the page or in the recovery text, unless the
 * browser's own removal or join took it from the server, which held it then (delete wins, the README's "Held text");
 * and none shows twice. Where the iPad's typing ends (which paragraph, beside which word) is not checked: the browser's
 * Enter leaves it where Yjs puts it, as two browsers do (the README, "Known differences from the web").
 *
 * NIBLOFT_UNSENT_SEED runs one seed, NIBLOFT_UNSENT_SEED_FROM and NIBLOFT_UNSENT_SEEDS a range (default 40 from 1);
 * NIBLOFT_UNSENT_SHOW=1 prints each seed's steps and outcome.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const p = (value: string) => content.paragraph(null, value);

function seedPage(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser on the page that starts from the server's copy, saves each change through the server and reads nothing after. */
function browser(w: World, clientID: number) {
  const web = author(clientID);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const save = (change: (fragment: Y.XmlFragment) => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => change(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  return {
    /** Deletes the paragraph at `index`, as Backspace over all of it and its break does. */
    remove: (index: number) => save((fragment) => fragment.delete(index, 1)),
    /** Backspace at the start of the paragraph at `index`: its text is written again at the end of the one before. */
    join: (index: number) =>
      save((fragment) => {
        const into = (fragment.get(index - 1) as Y.XmlElement).get(0) as Y.XmlText;
        into.insert(into.length, ((fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText).toString());
        fragment.delete(index, 1);
      }),
    /** y-tiptap's Enter at `offset` in the paragraph at `index`: the tail is deleted and written into a new paragraph. */
    enter: (index: number, offset: number) =>
      save((fragment) => {
        const kept = (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
        const tail = kept.toString().slice(offset);
        kept.delete(offset, kept.length - offset);
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText(tail)]);
        fragment.insert(index + 1, [paragraph]);
      }),
  };
}

function random(seed: number) {
  let a = seed * 0x9e3779b1;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const ACTS = ["none", "remove", "join", "remove both", "remove first"] as const;

async function walk(seed: number) {
  const r = random(seed);
  const w = await world(cleanup, undefined, { strict: true });
  seedPage(w, [p("Alpha"), p("Gamma first second"), p("Omega")]);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  const web = browser(w, r(2) ? 7 : 4_000_000_000);
  const serverText = () => paragraphs(w.server.doc("p")).join("\n");
  const tokens: string[] = [];
  let n = 0;
  /** Types a token into the paragraph at `into`, never inside another token; sometimes with a letter corrected. */
  const type = (into: number) => {
    const value = a.text()[into]!;
    const token = String.fromCodePoint(0x4e00 + n) + String.fromCodePoint(0x5e00 + n++);
    const places = [...Array(value.length + 1).keys()].filter((i) => !(value.charCodeAt(i - 1) >= 0x4e00 && value.charCodeAt(i - 1) < 0x5e00));
    const at = r(3) ? places[places.length - 1]! : places[r(places.length)]!;
    const wrong = r(4) === 0;
    if (a.insert(into, at, wrong ? token[0] + "z" + token[1] : token).status !== "applied") return;
    if (wrong) a.remove(into, at + 1, at + 2);
    tokens.push(token);
  };
  await w.time.advance(PROBE_INTERVAL - 1500);
  await d.settle();
  for (let k = 0, m = 1 + r(3); k < m; k++) type(1);
  web.enter(1, 1 + r(16));
  // The typing leaves before the iPad reads the Enter.
  const early = r(5) === 0;
  if (early) await d.send();
  for (let k = 0; k < 20 && a.text().length < 4; k++) {
    await w.time.advance(100);
    await d.settle();
  }
  for (let k = 0, m = r(3); k < m; k++) type(1 + r(2));
  await d.settle();
  const relaunch = r(3) === 0;
  const act = ACTS[r(5)]!;
  const when = r(2) ? "before the send" : "as the send lands";
  // Tokens the server held that the browser's own change took away: deleted knowingly.
  const deleted = new Set<string>();
  let done = false;
  const change = () => {
    if (done) return;
    done = true;
    const before = serverText();
    if (act.startsWith("remove") && act !== "remove first") web.remove(2);
    if (act === "join") web.join(2);
    if (act === "remove both" || act === "remove first") web.remove(1);
    const after = serverText();
    for (const token of tokens) if (before.includes(token) && !after.includes(token)) deleted.add(token);
  };
  if (relaunch) d.kill();
  if (when === "before the send") change();
  w.fault.send = () => {
    change();
    return r(6) === 0 ? "lose" : undefined;
  };
  const next = relaunch ? await w.launch() : d;
  if (relaunch && r(2)) {
    next.open();
    await next.settle();
  }
  for (let k = 0; k < 8; k++) {
    await w.time.advance(PROBE_INTERVAL * 3);
    await next.settle();
    await next.send();
    await next.settle();
  }
  const recovered = (await next.recovered()) ?? "";
  const server = serverText();
  const ends = tokens.map((token) => ({ token, page: server.split(token).length - 1, recovered: recovered.split(token).length - 1, deleted: deleted.has(token) }));
  const steps = { seed, act, when, relaunch, early, tokens, server: paragraphs(w.server.doc("p")), recovered, fallbacks: next.strictCounts().fallbacks };
  if (process.env.NIBLOFT_UNSENT_SHOW) console.log(`unsent walk ${JSON.stringify({ ...steps, ends })}`);
  for (const end of ends) {
    const shown = end.page + end.recovered;
    expect(shown, `${end.token} shown more than once: ${JSON.stringify(steps)}`).toBeLessThanOrEqual(1);
    if (!end.deleted) expect(shown, `${end.token} lost: ${JSON.stringify(steps)}`).toBe(1);
  }
}

/**
 * Seeds that lose typing, found by this walk and not decided yet (the README, "Not yet supported"): the iPad typed into
 * one place out of order (a token typed before or inside one typed earlier in the same row), so the hidden run is not
 * found in its row's typed text, the naming plan leaves it unaccounted, and the batch goes plain into the paragraph the
 * browser removed. No Enter is needed; `main` loses them the same way.
 */
const KNOWN: Record<number, string> = {
  31: "typing out of order at one place is not found in its row's typed text, and the fallback loses it",
  111: "typing out of order at one place is not found in its row's typed text, and the fallback loses it",
  137: "typing out of order at one place is not found in its row's typed text, and the fallback loses it",
};

const FROM = Number(process.env.NIBLOFT_UNSENT_SEED_FROM ?? 1);
const SEEDS = process.env.NIBLOFT_UNSENT_SEED
  ? [Number(process.env.NIBLOFT_UNSENT_SEED)]
  : Array.from({ length: Number(process.env.NIBLOFT_UNSENT_SEEDS ?? 40) }, (_, i) => FROM + i);

for (const seed of SEEDS) {
  const known = KNOWN[seed];
  if (known) it.fails(`seed ${seed}, pinned: ${known}`, () => walk(seed), 60_000);
  else it(`seed ${seed}: the iPad's unsent typing ends once, on the page or in the recovery text, or the browser deleted it knowingly`, () => walk(seed), 60_000);
}
