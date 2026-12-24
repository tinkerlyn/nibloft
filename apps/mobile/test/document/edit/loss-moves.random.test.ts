import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import type { MovesLine } from "./loss-judge";
import { random } from "./loss-walk";
import { author, paragraphs, world, type TestPane } from "./session-fixture";

/**
 * A random walk in which the browser moves words, into paragraphs the server then loses, once to three times. A move is
 * a deletion and an insertion, saved as one update or as two in either order; when only one of them survives a loss, the
 * iPad must not send that half on (the README, "Set-aside rows"). The other two loss walks (loss-walk.ts) never move
 * text in the browser and reach none of this. After a loss the browser goes on in a new tab, and the tabs from before
 * it stay offline until the end.
 *
 * Whenever the iPad alone has been at work for a while (`check`): no word the server showed is gone unless the person
 * deleted it, none shows twice, and a page that takes edits shows the server's words. At the end every tab sends all it
 * has, and the page takes edits again. Three things are counted for the comparison and not asserted: a page read-only
 * until then, and two faults under "Not yet supported" in the README, a word the person deleted that the server shows
 * again and typing that is on the page and in the recovery text.
 *
 * It takes the variables of the other two (loss-walk.ts). Each seed decides itself whether it sends strictly;
 * NIBLOFT_LOSS_STRICT=0 or 1 sends all of them one way. With NIBLOFT_LOSS_READS=1 the browser deletes paragraphs too,
 * often one with typing the iPad has not sent, and before a check the page often opens again with sends that work while
 * its reads fail or a reply is still on its way. That adds to the steps of a seed and draws from numbers of its own, so
 * without it every seed stays as it was. It is for comparing two versions (`loss-compare.mjs`): many of its seeds fail,
 * since a word also counts as lost whose move went into a paragraph the browser deleted.
 *
 * With NIBLOFT_LOSS_WAITS=1, alone or with the other, a change now and then reaches the server before the paragraph it was
 * made in: a word typed there, or one moved there, whose deletion is there at once. It waits on the server, which refuses
 * every send of the iPad's until then, and on a page that reads it. The paragraph comes a few steps later, after the loss,
 * or at the end. This too has numbers of its own and is for comparing.
 *
 * With NIBLOFT_LOSS_JOINS=1, alone or with the others, the person now and then joins a line to the one before, and a
 * browser joins lines too, often the same ones. Numbers of its own again, and for comparing: a line both joined can show
 * twice on a page that waits (the README, "What it leaves").
 *
 * With NIBLOFT_LOSS_UNHEARD=1, alone or with the others, the reply to many sends is lost, also while the iPad is alone: the
 * server takes the rows, and the iPad sends them again later. A browser then writes, the page reads that, and now and then it
 * is closed or the app killed and opened again. Numbers of its own, and for comparing.
 */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const env = process.env;
const WORD = /[swi]\d{3}/g;
const words = (lines: readonly string[]): string[] => lines.join("|").match(WORD) ?? [];
const failing = () => refuse(500, "internal");
/** A paragraph's text without the tags its formatting shows as. */
const plain = (line: string) => line.replace(/<[^>]*>/g, "");

async function run(seed: number): Promise<MovesLine> {
  const rng = random(seed);
  const ids = random(seed + 7_000_003);
  const id = () => 1 + ids.below(2 ** 31);
  const drawn = rng.chance(0.5);
  const strict = env.NIBLOFT_LOSS_STRICT ? env.NIBLOFT_LOSS_STRICT === "1" : drawn;
  const w = await world(cleanup, undefined, { clientIds: id, strict });
  const { server, time } = w;
  const reads = env.NIBLOFT_LOSS_READS === "1" ? random(seed + 9_000_011) : undefined;
  const waits = env.NIBLOFT_LOSS_WAITS === "1" ? random(seed + 11_000_027) : undefined;
  const joins = env.NIBLOFT_LOSS_JOINS === "1" ? random(seed + 13_000_027) : undefined;
  const unheard = env.NIBLOFT_LOSS_UNHEARD === "1" ? random(seed + 15_000_017) : undefined;
  // Every request the server took, and the rows it took under a new ID that changed nothing.
  let requests = 0;
  let idle = 0;
  const handle = server.handle.bind(server);
  server.handle = (...args) => {
    const [before, fresh] = [Y.snapshot(server.doc("p")), server.accepted.length];
    handle(...args);
    requests++;
    if (server.accepted.length > fresh && Y.equalSnapshots(before, Y.snapshot(server.doc("p")))) idle += server.accepted.length - fresh;
  };
  let serial = 0;
  const word = (writer: string) => `${writer}${String(++serial).padStart(3, "0")}`;
  const peer = new Y.Doc();
  peer.clientID = id();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    Array.from({ length: 2 + rng.below(2) }, () => content.paragraph(null, `${word("s")} ${word("s")}`)),
  );
  server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();

  const steps: string[] = [];
  const checks: string[] = [];
  const found = { lost: new Set<string>(), twice: new Set<string>(), back: new Set<string>(), hidden: new Set<string>() };
  const typed = new Set<string>();
  /** Words the person deleted, each with what the iPad had read of every writer by then. */
  const deleted = new Map<string, Map<number, number>>();
  /** Words in the paragraphs the browser deleted. */
  const removed = new Set<string>();
  /** The words beside the typing whose send failed last (`leaveTyping`). */
  let beside: string[] = [];
  /** Words the browser moved, each at most once, with where in its writing the copy starts. */
  const moved = new Map<string, Y.ID | undefined>();
  /** The browser made a copy of the word that the person had not seen when they deleted it. */
  const copied = (value: string) => {
    const copy = moved.get(value);
    return !!copy && (deleted.get(value)?.get(copy.client) ?? 0) <= copy.clock;
  };
  /** The paragraphs that changes on the server wait for (`tooEarly`). */
  const late: Uint8Array[] = [];
  const states: Uint8Array[] = [server.snapshot("p").update];
  const everything = new Y.Doc();
  cleanup.push(async () => everything.destroy());
  const browser = () => {
    const one = author(id());
    cleanup.push(async () => one.destroy());
    one.receive(server.snapshot("p").update);
    return one;
  };
  let web = browser();
  let d = await w.launch();
  await d.download();
  let pane: TestPane | undefined = d.open();
  await d.settle();
  const text = () => paragraphs(server.doc("p"));
  const pull = async () => {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  const send = async () => {
    d.drafts.sender.resume();
    await d.send();
  };
  const online = (value: boolean) => (w.fault.changes = w.fault.snapshot = value ? undefined : failing);
  /** Why the page takes no edits, or null when it takes them. */
  const readOnly = () => {
    const state = d.sessions.session("p")?.state;
    return state?.status === "open" ? state.readOnly : (state?.status ?? "closed");
  };

  /** One browser change, saved as one update. */
  const change = (edit: (doc: Y.Doc) => void) => {
    const vector = Y.encodeStateVector(web.doc);
    web.doc.transact(() => edit(web.doc));
    server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
  };
  const append = (doc: Y.Doc, index: number, value: string) => {
    const block = doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement;
    if (!block.length) block.insert(0, [new Y.XmlText()]);
    const last = block.get(block.length - 1) as Y.XmlText;
    last.insert(last.length, value);
  };
  const cutWord = (doc: Y.Doc, index: number, at: number, length: number) => {
    let offset = at;
    for (const node of (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).toArray() as Y.XmlText[]) {
      if (offset < node.length) return node.delete(offset, length);
      offset -= node.length;
    }
  };
  /** The browser deletes a paragraph, with what it shows of it: often the one the person typed into. */
  function removeParagraph() {
    web.receive(server.snapshot("p").update);
    const lines = paragraphs(web.doc);
    if (lines.length < 3) return;
    const there = lines.findIndex((line) => words([line]).some((value) => beside.includes(value)));
    const index = there >= 0 && reads!.chance(0.8) ? there : reads!.below(lines.length);
    for (const value of words([lines[index]!])) removed.add(value);
    change((doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(index, 1));
    steps.push(`browser deletes paragraph ${index}: ${plain(lines[index]!)}`);
    states.push(server.snapshot("p").update);
    Y.applyUpdate(everything, Y.encodeStateAsUpdate(web.doc));
  }
  /** The line the person joined last, by its first word: a browser often joins the same one. */
  let joined: string | undefined;
  /** The browser joins a line to another: the one before it, or any. */
  function joinParagraphs() {
    web.receive(server.snapshot("p").update);
    const lines = paragraphs(web.doc);
    if (lines.length < 3) return;
    const there = lines.findIndex((line) => !!joined && line.includes(joined));
    const index = there >= 0 && joins!.chance(0.7) ? there : joins!.below(lines.length);
    const to = index && joins!.chance(0.5) ? index - 1 : joins!.below(lines.length);
    if (to === index) return;
    change((doc) => {
      for (const value of words([lines[index]!])) moved.set(value, Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID)));
      append(doc, to, ` ${plain(lines[index]!)}`);
      doc.getXmlFragment(DOCUMENT_FIELD).delete(index, 1);
    });
    steps.push(`browser joins ${index} to ${to}: ${plain(lines[index]!)}`);
    states.push(server.snapshot("p").update);
    Y.applyUpdate(everything, Y.encodeStateAsUpdate(web.doc));
  }
  /** The person joins a line to the one before it. */
  async function joinLine() {
    if (!pane || readOnly() !== null || pane.text().length < 3) return;
    const index = 1 + joins!.below(pane.text().length - 1);
    const line = pane.text()[index]!;
    const { status } = pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[index]!.ref, offset: 0 } });
    if (status === "applied") joined = words([line])[0];
    steps.push(`join ${index} ${status}`);
    await d.settle();
  }
  /** A change arrives before the paragraph it was made in: a word typed or moved there. */
  function tooEarly() {
    const tab = browser();
    const lines = paragraphs(tab.doc);
    late.push(tab.append(word("w")));
    const vector = Y.encodeStateVector(tab.doc);
    const left = words(lines).filter((value) => !moved.has(value));
    const value = left.length && waits!.chance(0.6) ? waits!.pick(left) : undefined;
    const more = value ?? word("w");
    tab.doc.transact(() => {
      if (value) {
        const index = lines.findIndex((line) => line.includes(value));
        cutWord(tab.doc, index, plain(lines[index]!).indexOf(value), value.length);
        moved.set(value, Y.createID(tab.doc.clientID, Y.getState(tab.doc.store, tab.doc.clientID)));
      }
      append(tab.doc, lines.length, ` ${more}`);
    });
    server.web("p", Y.encodeStateAsUpdate(tab.doc, vector));
    steps.push(`browser ${value ? "moves" : "types"} ${more} into a paragraph the server has not got`);
    states.push(server.snapshot("p").update);
    Y.applyUpdate(everything, Y.encodeStateAsUpdate(tab.doc));
  }
  function arrives() {
    if (!late.length) return;
    for (const update of late.splice(0)) server.web("p", update);
    steps.push("the paragraphs arrive");
    states.push(server.snapshot("p").update);
  }
  function browse(kinds: readonly string[]) {
    web.receive(server.snapshot("p").update);
    const kind = rng.pick(kinds);
    const lines = paragraphs(web.doc);
    if (kind === "paragraph") {
      const value = word("w");
      server.web("p", web.append(value));
      steps.push(`browser paragraph ${value}`);
    } else if (kind === "word" && lines.length) {
      const [value, index] = [word("w"), rng.below(lines.length)];
      change((doc) => append(doc, index, ` ${value}`));
      steps.push(`browser word ${value} at ${index}`);
    } else {
      const left = words(lines).filter((value) => !moved.has(value));
      if (!left.length) return;
      const value = rng.pick(left);
      const index = lines.findIndex((line) => line.includes(value));
      const at = plain(lines[index]!).indexOf(value);
      const to = rng.chance(0.7) ? lines.length - 1 : rng.below(lines.length);
      if (to === index) return;
      moved.set(value, undefined);
      const cut = (doc: Y.Doc) => cutWord(doc, index, at, value.length);
      const bold = rng.chance(0.2);
      const paste = (doc: Y.Doc) => {
        moved.set(value, Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID)));
        append(doc, to, ` ${value}`);
        if (!bold) return;
        const block = doc.getXmlFragment(DOCUMENT_FIELD).get(to) as Y.XmlElement;
        const node = block.get(block.length - 1) as Y.XmlText;
        node.format(node.length - value.length, value.length, { bold: {} });
      };
      const parts = rng.pick(["at once", "cut first", "paste first"]);
      if (parts === "at once") change((doc) => (cut(doc), paste(doc)));
      else for (const part of parts === "cut first" ? [cut, paste] : [paste, cut]) change(part);
      steps.push(`browser moves ${value} from ${index} to ${to}, ${parts}${bold ? ", bold" : ""}`);
    }
    states.push(server.snapshot("p").update);
    Y.applyUpdate(everything, Y.encodeStateAsUpdate(web.doc));
  }
  async function edit() {
    if (!pane || readOnly() !== null || !pane.text().length) return;
    const index = rng.below(pane.text().length);
    if (rng.chance(0.75)) {
      const value = word("i");
      const { status } = pane.type(` ${value}`, index);
      if (status === "applied") typed.add(value);
      steps.push(`type ${value} at ${index} ${status}`);
    } else {
      const matches = [...pane.text()[index]!.matchAll(WORD)];
      if (!matches.length) return;
      const match = rng.pick(matches);
      const { context } = d.sessions.session("p") as unknown as { context: { doc: Y.Doc } };
      const read = Y.decodeStateVector(Y.encodeStateVector(context.doc));
      const { status } = pane.remove(index, match.index, match.index + match[0].length);
      if (status === "applied") deleted.set(match[0], read);
      steps.push(`delete ${match[0]} ${status}`);
    }
    await d.settle();
  }

  /** The person types a word, and its send fails. */
  async function leaveTyping() {
    w.fault.send = failing;
    pane ??= d.open();
    await d.settle();
    if (joins?.chance(0.6)) await joinLine();
    const lines = pane.text();
    if (readOnly() !== null || !lines.length) return;
    const index = reads!.below(lines.length);
    const value = word("i");
    const { status } = pane.type(` ${value}`, index);
    if (status !== "applied") return;
    typed.add(value);
    beside = words([lines[index]!]);
    steps.push(`type ${value} at ${index}, unsent`);
    await d.settle();
  }
  /** The page opens and its sends work, while its reads fail or the reply to one is still on its way. */
  async function sendsFirst() {
    if (reads!.chance(0.4)) await leaveTyping();
    pane?.close();
    pane = undefined;
    await d.settle();
    if (joins?.chance(0.5)) joinParagraphs();
    if (reads!.chance(0.7)) removeParagraph();
    const { wire } = d.sessions.options;
    const { snapshot } = wire;
    const late = reads!.chance(0.5);
    online(late);
    let arrive = () => {};
    if (late) {
      const arrives = new Promise<void>((resolve) => (arrive = resolve));
      wire.snapshot = async (...args) => {
        const reply = await snapshot(...args);
        await arrives;
        return reply;
      };
    }
    w.fault.send = undefined;
    pane = d.open();
    await time.quiet();
    const count = 1 + reads!.below(3);
    for (let i = 0; i < count; i++) await send();
    if (reads!.chance(0.3)) removeParagraph();
    wire.snapshot = snapshot;
    arrive();
    steps.push(`${count} sends, the page's ${late ? "read late" : "reads failing"}`);
  }

  /** The server takes what the iPad sends, whose reply is lost; the page reads what a browser wrote since, and is opened again. */
  async function unheardSends() {
    w.fault.send = () => "lose";
    pane ??= d.open();
    await d.settle();
    if (joins?.chance(0.6)) await joinLine();
    await send();
    const value = word("w");
    web.receive(server.snapshot("p").update);
    const index = unheard!.below(paragraphs(web.doc).length + 1);
    if (joins && unheard!.chance(0.4)) joinParagraphs();
    else if (index < paragraphs(web.doc).length) change((doc) => append(doc, index, ` ${value}`));
    else server.web("p", web.append(value));
    states.push(server.snapshot("p").update);
    Y.applyUpdate(everything, Y.encodeStateAsUpdate(web.doc));
    if (unheard!.chance(0.8)) await pull();
    const how = unheard!.pick(["left open", "closed", "killed"]);
    if (how === "killed") {
      d.kill();
      d = await w.launch();
    } else if (how === "closed") {
      pane.close();
      await d.settle();
    }
    if (how !== "left open") {
      pane = d.open();
      await d.settle();
    }
    steps.push(`the reply is lost, browser ${value} at ${index}, ${how}`);
  }

  /** The iPad alone, online and with the page open, until it has nothing left to do. */
  async function check(label: string) {
    if (reads?.chance(0.6)) await sendsFirst();
    online(true);
    for (let i = unheard ? unheard.below(3) : 0; i > 0; i--) await unheardSends();
    w.fault.send = undefined;
    pane ??= d.open();
    await d.settle();
    // The person taps Retry: three refusals for missing text stop the page's sends.
    if (waits) await d.drafts.sender.retry("p");
    const before = words(text());
    for (let i = 0; i < 7; i++) {
      await send();
      await pull();
    }
    const [now, shown, state] = [words(text()), words(pane.text()), readOnly()];
    for (const value of before) if (!now.includes(value) && !deleted.has(value) && !removed.has(value)) found.lost.add(value);
    now.forEach((value, i) => now.indexOf(value) !== i && found.twice.add(value));
    for (const value of now) if (deleted.has(value) && !copied(value)) found.back.add(value);
    if (state === null) for (const value of now) if (!shown.includes(value)) found.hidden.add(value);
    checks.push(`${label}: ${state ?? "takes edits"}, server ${text().join("|")}, iPad ${pane.text().join("|")}`);
    return state;
  }

  for (let i = 1 + rng.below(2); i > 0; i--) browse(["word", "move", "paragraph"]);
  await pull();
  for (let loss = 1 + rng.below(3); loss > 0; loss--) {
    const from = states.length - 1;
    for (let i = 2 + rng.below(5); i > 0; i--) {
      browse(["paragraph", "word", "move", "move"]);
      const roll = rng.below(10);
      if (roll < 3) await d.download().then(() => d.settle());
      else if (roll < 7) await pull();
      if (rng.chance(0.35)) {
        await edit();
        const drawnReply = rng.pick(["taken", "reply lost", "failed"]);
        const reply = unheard?.chance(0.6) ? "reply lost" : drawnReply;
        w.fault.send = reply === "taken" ? undefined : reply === "failed" ? failing : () => "lose";
        await send();
        steps.push(`send, ${reply}`);
      }
      if (reads?.chance(0.25)) removeParagraph();
      if (joins?.chance(0.3)) joinParagraphs();
      if (joins?.chance(0.2)) await joinLine();
      if (waits?.chance(0.35)) tooEarly();
      if (waits?.chance(0.2)) arrives();
    }
    if (rng.chance(0.6)) await pull();
    if (reads?.chance(0.5)) await leaveTyping();
    const blind = rng.chance(0.75);
    if (blind) online(false);
    server.restore("p", rng.chance(0.7) ? states[Math.max(0, from)]! : rng.pick(states));
    server.receipts.clear();
    web = browser();
    if (waits?.chance(0.3)) arrives();
    if (rng.chance(0.85)) await d.download().then(() => d.settle());
    steps.push(`-- lost, ${blind ? "unseen" : "seen"}`);
    if (rng.chance(0.75)) {
      pane?.close();
      pane = undefined;
      await d.settle();
      steps.push("closed");
      if (rng.chance(0.3)) {
        d.kill();
        d = await w.launch();
        steps.push("relaunch");
      }
    }
    // Now and then the page is open while its sends fail, and the next loss comes before they work.
    if (rng.chance(0.4)) {
      online(true);
      w.fault.send = failing;
      pane ??= d.open();
      await d.settle();
      await pull();
      steps.push("open, sends failing");
    } else await check("after the loss");
  }
  const alone = await check("before the other tabs");
  server.web("p", Y.encodeStateAsUpdate(everything));
  const end = await check("at the end");
  const recovered = (await d.recovered()) ?? "";
  const final = text().join("|");
  return {
    seed,
    strict,
    steps,
    checks,
    server: final,
    recovered,
    requests,
    idle,
    verdict: {
      lost: [...found.lost],
      lostTyping: [...typed].filter((value) => !deleted.has(value) && !removed.has(value) && !final.includes(value) && !recovered.includes(value)),
      twice: [...found.twice],
      both: [...typed].filter((value) => final.includes(value) && recovered.includes(value)),
      back: [...found.back],
      hidden: [...found.hidden],
      left: (await d.rows()).map(({ typed }) => typed),
      readOnly: alone ? [alone] : [],
      stuck: end ? [end] : [],
    },
  };
}

const one = env.NIBLOFT_LOSS_SEED ? Number(env.NIBLOFT_LOSS_SEED) : undefined;
const seeds = Array.from(
  { length: one === undefined ? Number(env.NIBLOFT_LOSS_SEEDS ?? 40) : 1 },
  (_, i) => (one ?? Number(env.NIBLOFT_LOSS_SEED_FROM ?? 1)) + i,
);
it.each(seeds)(
  "seed %i",
  async (seed) => {
    if (env.NIBLOFT_LOSS_OUT) {
      const line = await run(seed).catch((error: Error) => ({ seed, error: String(error.stack ?? error).slice(0, 600) }));
      appendFileSync(env.NIBLOFT_LOSS_OUT, `${JSON.stringify(line)}\n`);
      return;
    }
    const line = await run(seed);
    if (env.NIBLOFT_LOSS_SHOW === "1") console.log(JSON.stringify(line, null, 1));
    // Counted, not asserted (the comment at the top).
    const { readOnly: _readOnly, back: _back, both: _both, ...faults } = line.verdict;
    expect(faults, `NIBLOFT_LOSS_SEED=${seed}`).toEqual({ lost: [], lostTyping: [], twice: [], hidden: [], left: [], stuck: [] });
  },
  60_000,
);
