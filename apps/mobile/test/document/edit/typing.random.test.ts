import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { rerunnable } from "./helpers";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

/**
 * A random walk of the iPad's own editing in one unsent row or several (the README, "Finding typing in typed text"), through
 * the session, the sender and the fake server with strict updates: typing in random order gathered at one place, mixed
 * with undo, redo, paste (of new text and of text copied from the page), replacement, deletion, Enter and join, some of it
 * sent before; then the browser removes or joins away paragraphs, before the send, as it lands and before the resend,
 * with lost replies, kills and relaunches. The browser never reads the iPad's typing.
 *
 * Every character typed is unique, and so is every character someone else wrote, so where each ends is certain:
 * - none stands on the page and in the recovery text more often than the iPad showed it, except in the seeds in `TWICE`;
 * - the recovery text holds only what the person typed or pasted, and nothing of someone else's;
 * - what the iPad showed ends on the page or in the recovery text, unless the server held it once and the browser took it
 *   away. The seeds in `KNOWN` lose typing for a reason the README records ("Not yet supported", and for 104029 "Shown and
 *   recovered").
 *
 * Unique characters cannot show one letter taken for an equal one: strict.test.ts and send.strict.typing.test.ts do.
 *
 * NIBLOFT_TYPING_SEED runs one seed, NIBLOFT_TYPING_SEED_FROM and NIBLOFT_TYPING_SEEDS a range (default 20 from 1, and the
 * seeds in `KNOWN`, `TWICE` and `CURED`); NIBLOFT_TYPING_SHOW=1 prints each seed's steps and outcome.
 */

/** Seeds that lose typing, and why. In 1-90, 1001-1165 and 2001-2100 there is no other. */
const KNOWN = new Map([
  ...[1161, 2019].map((seed) => [seed, "moved by a join in the same unsent row"] as const),
  [104029, "beside typing that a line put back shows again"],
]);
/**
 * Seeds in which typing is on the page and in the recovery text: typed into a line before it was joined, it comes back
 * with that line, and the naming plan finds it in the join's deleted copy (the README, "Shown and recovered"). In the same
 * ranges there is no other.
 */
const TWICE = new Set([48, 2046, 2081, 104029]);
/** Seeds that lost typing while the moves of a page's stored rows were found by comparing their text. */
const CURED = [1043, 2055];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

function random(seed: number) {
  let a = Math.imul(seed, 0x9e3779b1);
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** The characters someone else wrote; the iPad types others. */
const OTHERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];
const typedIn = (text: string) => [...text].filter((character) => !OTHERS.includes(character));
/** An offset that splits no surrogate pair. */
const fit = (text: string, at: number) => (at > 0 && at < text.length && text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff ? at + 1 : at);
const count = (text: string) => {
  const times = new Map<string, number>();
  for (const character of text) if (character !== "\n") times.set(character, (times.get(character) ?? 0) + 1);
  return times;
};
const manager = (d: Launch) =>
  (d.sessions as unknown as { sessions: Map<string, { context?: { undoManager: Y.UndoManager } }> }).sessions.get("p")?.context?.undoManager;

async function walk(seed: number) {
  const r = random(seed);
  const ids = random(seed + 1_000_003);
  const w = await world(cleanup, undefined, { strict: true, clientIds: () => 1 + ids(2 ** 31 - 2) });
  let used = 0;
  const other = (n: number) => OTHERS.slice(used, (used += n)).join("");
  const peer = new Y.Doc();
  peer.clientID = 3;
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    [4, 6, 6, 4].map((n) => content.paragraph(null, other(n))),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  await d.download();
  const a: TestPane = d.open();
  await d.settle();
  // An undo step ends where the walk says, not by the clock.
  manager(d)!.captureTimeout = Number.MAX_SAFE_INTEGER;

  const log: string[] = [];
  let made = 0;
  const token = (size: number) => Array.from({ length: size }, () => String.fromCodePoint(r(8) === 0 ? 0x20000 + made++ : 0x4e00 + made++)).join("");
  /** Someone else's characters the person pasted: those are theirs to recover. */
  const pasted = new Set<string>();
  let place = { index: 1 + r(2), at: 0 };
  const step = () => {
    const lines = a.text();
    const index = r(4) ? Math.min(place.index, lines.length - 1) : r(lines.length);
    const text = lines[index]!;
    const at = fit(text, r(4) ? Math.min(place.at || text.length, text.length) : r(text.length + 1));
    const point = (offset: number, line = index) => ({ block: a.view!.blocks[line]!.ref, offset });
    if (r(2)) manager(d)?.stopCapturing();
    const act = r(24);
    const did = ({ status }: { status: string }, what: string) => log.push(`${what}${status === "applied" ? "" : ` (${status})`}`);
    if (act < 13) {
      const value = token(1 + r(3));
      did(a.insert(index, at, value), `type ${index}@${at} ${value}`);
      place = { index, at: r(3) ? at : at + value.length };
    } else if (act < 15 && text.length) {
      const from = fit(text, Math.min(at, text.length - 1));
      const to = fit(text, Math.min(from + 1 + r(3), text.length));
      if (from < to) did(a.remove(index, from, to), `delete ${index}@${from}-${to} ${text.slice(from, to)}`);
    } else if (act < 16 && text.length) {
      const from = fit(text, r(text.length));
      const to = fit(text, Math.min(from + 1 + r(3), text.length));
      const value = token(1 + r(2));
      if (from < to) did(a.edit({ type: "replace", range: { from: point(from), to: point(to) }, text: value }), `replace ${index}@${from}-${to} by ${value}`);
    } else if (act < 18) did(a.undo(), "undo");
    else if (act < 19) did(a.redo(), "redo");
    else if (act < 20) {
      const full = lines.filter(Boolean);
      const source = full[r(full.length)]!;
      const from = fit(source, r(source.length));
      const value = r(2) ? token(1 + r(3)) : source.slice(from, fit(source, Math.min(source.length, from + 1 + r(3))));
      if (!value) return;
      for (const character of value) if (OTHERS.includes(character)) pasted.add(character);
      did(a.edit({ type: "paste", range: { from: point(at), to: point(at) }, text: value }), `paste ${index}@${at} ${value}`);
    } else if (act < 22) did(a.edit({ type: "split", at: point(at) }), `enter ${index}@${at}`);
    else if (act < 23 && index > 0) did(a.edit({ type: "joinBackward", at: point(0) }), `join ${index}`);
  };
  if (r(2)) {
    for (let k = 0, m = 1 + r(3); k < m; k++) step();
    await d.settle();
    await d.send();
    await d.settle();
    log.push("-- sent");
  }
  d.setOnline(() => false);
  for (let k = 0, m = 3 + r(8); k < m; k++) {
    step();
    if (r(5) === 0) await d.settle();
  }
  await d.settle();
  const shown = a.text();
  const typed = (await d.edits()).map((edit) => edit.typed);

  const serverLines = () => paragraphs(w.server.doc("p"));
  /** Every character the server ever held: the browser may have taken it away knowingly. */
  const held = new Set(serverLines().join("\n"));
  const browserActs = () => {
    for (const character of serverLines().join("\n")) held.add(character);
    const web = author(4_000_000_000);
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
    const before = Y.encodeStateVector(web.doc);
    const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
    const kind = r(5);
    web.doc.transact(() => {
      if (fragment.length < 2) return;
      // Mostly the paragraph that holds most of the iPad's typing.
      const most = [...shown].sort((x, y) => typedIn(y).length - typedIn(x).length)[0]!;
      const here = paragraphs(web.doc).findIndex((line) => [...line].some((character) => OTHERS.includes(character) && most.includes(character)));
      const index = r(5) && here > 0 ? here : 1 + r(fragment.length - 1);
      if (kind === 0) {
        const into = (fragment.get(index - 1) as Y.XmlElement).get(0) as Y.XmlText;
        const from = (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
        if (into && from) into.insert(into.length, from.toString());
        fragment.delete(index, 1);
      } else fragment.delete(index, Math.min(1 + r(2), fragment.length - index));
    });
    const update = Y.encodeStateAsUpdate(web.doc, before);
    if (update.length > 2) w.server.web("p", update);
    web.destroy();
  };

  const when = r(3);
  if (when) browserActs();
  let sends = 0;
  let next = d;
  const kill = r(6) === 0 ? 1 + r(2) : 0;
  w.fault.send = () => {
    sends++;
    if (sends === 1 && !when) browserActs();
    if (sends === 2 && r(3) === 0) {
      browserActs();
      log.push("-- browser again before the resend");
    }
    if (sends === kill) {
      log.push(`-- killed at send ${sends}`);
      next.kill();
      return refuse(500, "internal");
    }
    return r(6) === 0 ? "lose" : undefined;
  };
  if (r(4) === 0) {
    d.kill();
    next = await w.launch();
    if (r(2)) {
      next.open();
      await next.settle();
    }
    log.push("-- relaunch");
  }
  d.setOnline(() => true);
  for (let k = 0; k < 6; k++) {
    await next.settle().catch(() => undefined);
    await next.send().catch(() => undefined);
    if (!next.alive()) {
      next = await w.launch();
      if (r(2)) next.open();
    }
    await w.time.advance(30_000);
    await next.settle();
  }

  const recovered = (await next.recovered()) ?? "";
  const [was, page, kept] = [count(shown.join("\n")), count(serverLines().join("\n")), count(recovered)];
  const steps = { log, shown, typed, server: serverLines(), recovered: recovered.split("\n"), fallbacks: next.strictCounts().fallbacks };
  return {
    steps,
    lost: [...was]
      .filter(([character, times]) => !OTHERS.includes(character) && (page.get(character) ?? 0) + (kept.get(character) ?? 0) < times && !held.has(character))
      .map(([character]) => character),
    broken: {
      twice: [...kept]
        .filter(([character, times]) => !OTHERS.includes(character) && times + (page.get(character) ?? 0) > (was.get(character) ?? 0))
        .map(([character]) => character),
      someoneElses: [...kept.keys()].filter((character) => OTHERS.includes(character) && !pasted.has(character)),
      halves: [...kept.keys()].filter((character) => character === "\uFFFD"),
      unsent: (await next.rows()).length,
    },
  };
}

const { NIBLOFT_TYPING_SEED: ONE, NIBLOFT_TYPING_SEED_FROM: FROM, NIBLOFT_TYPING_SEEDS: COUNT } = process.env;
const range = Array.from({ length: Number(COUNT ?? 20) }, (_, i) => Number(FROM ?? 1) + i);
const SEEDS = ONE ? [Number(ONE)] : FROM || COUNT ? range : [...new Set([...range, ...KNOWN.keys(), ...TWICE, ...CURED])];

for (const seed of SEEDS) {
  const reason = KNOWN.get(seed);
  const twice = TWICE.has(seed);
  const faults = [reason && `loses typing ${reason}`, twice && "recovers typing that a line put back shows"].filter(Boolean).join(" and ");
  it(
    `seed ${seed}: ${faults ? `FAULT: ${faults}, and nothing else` : "each typed character ends once, and only typing is recovered"}`,
    () =>
      rerunnable(seed, `NIBLOFT_TYPING_SEED=${seed} pnpm --filter @nibloft/mobile exec vitest run test/document/edit/typing.random.test.ts`, async () => {
        const { steps, lost, broken } = await walk(seed);
        if (process.env.NIBLOFT_TYPING_SHOW) console.log(`typing walk ${JSON.stringify({ seed, lost, ...broken, ...steps })}`);
        expect(broken, JSON.stringify(steps)).toEqual({ twice: twice ? expect.any(Array) : [], someoneElses: [], halves: [], unsent: 0 });
        if (twice) expect(broken.twice, `seed ${seed} recovers nothing the page shows now: take it out of TWICE and the README`).not.toEqual([]);
        if (reason) expect(lost, `seed ${seed} loses nothing now: take it out of KNOWN and the README`).not.toEqual([]);
        else expect(lost, JSON.stringify(steps)).toEqual([]);
      }),
    60_000,
  );
}
