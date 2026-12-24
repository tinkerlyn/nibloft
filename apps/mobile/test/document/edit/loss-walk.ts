import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { judge, type LossLine } from "./loss-judge";
import { paragraphs, world, type Launch, type TestPane } from "./session-fixture";

/**
 * A random walk of what the server loses against the iPad's unsent edits, to run beside another version of the sources.
 * One iPad and one browser on one page whose words are all different. The iPad types, deletes, undoes, redoes, presses
 * Enter and Backspace, cuts and pastes, closes and opens the page and is killed, offline or while its sends fail; the
 * browser writes and deletes. Then the server loses what it stored after some point, in one of several ways (the page
 * goes through the trash, a restore from a backup, signing in again, the server alone, or nothing), and the iPad sends
 * until it has nothing left to send.
 *
 * Two kinds. `loss.random.test.ts`: one loss, with the page open or closed, and the page open while the iPad sends.
 * `loss-closed.random.test.ts`: up to three losses more while the page is open and its requests fail, and the last one
 * with the page closed, which stays closed until nothing is left to send; then it opens offline, and reads. Only that
 * one leaves stored rows nothing can place, sends after signing in with the editor closed, and loses again what a row
 * waiting for its reply builds on (the README, "The loss walks").
 *
 * Every word the person saw last must end on the server or in the recovery text, typing never in both, and no word more
 * often than they saw it (`judge` in loss-judge.ts); nothing stays unsent or blocked, and the iPad shows the server's
 * page. None of the default seeds ends in a fault the README records; other ranges have seeds that do.
 *
 * With NIBLOFT_LOSS_UNHEARD=1 the server takes what the iPad sends before the loss and every reply is lost, with a read
 * and the page opened again after many of them, and now and then after the loss too. It draws from numbers of its own, so
 * without it every seed stays as it was, and is for comparing two versions.
 *
 * NIBLOFT_LOSS_SEED runs one seed, NIBLOFT_LOSS_SEED_FROM and NIBLOFT_LOSS_SEEDS a range, each with plain and with strict
 * sends; NIBLOFT_LOSS_STRICT=0 or 1 runs one of them; NIBLOFT_LOSS_SHOW=1 prints each seed.
 *
 * Beside another version: with NIBLOFT_LOSS_OUT=<file> nothing is asserted, and every seed adds a JSON line to the file.
 * Run the same range in a checkout of each version, one kind of sends to a file, then list the seeds that got worse with
 * `node test/document/edit/loss-compare.mjs <change> <main>`. A seed takes the same steps with every version whose
 * session answers the same edits the same way.
 */

const env = process.env;

/** A stream of random numbers that a seed decides. */
export function random(seed: number) {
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
const WORD = /[swi]\d{3}/g;

async function run(cleanup: (() => Promise<unknown>)[], seed: number, strict: boolean, closed: boolean): Promise<LossLine> {
  const rng = random(seed);
  const ids = random(seed + 7_000_003);
  const unheard = env.NIBLOFT_LOSS_UNHEARD === "1" ? random(seed + 15_000_017) : undefined;
  const w = await world(cleanup, undefined, { clientIds: () => 1 + ids.below(2 ** 31), strict });
  const { server, time } = w;
  const steps: string[] = [];
  let serial = 0;
  const word = (writer: string) => `${writer}${String(++serial).padStart(3, "0")}`;

  const peer = new Y.Doc();
  peer.clientID = 1 + ids.below(2 ** 31);
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    Array.from({ length: 2 + rng.below(3) }, () => content.paragraph(null, Array.from({ length: 1 + rng.below(3) }, () => word("s")).join(" "))),
  );
  server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();

  let web = new Y.Doc();
  const freshWeb = () => {
    web.destroy();
    web = new Y.Doc();
    web.clientID = 1 + ids.below(2 ** 31);
    Y.applyUpdate(web, server.snapshot("p").update);
  };
  freshWeb();
  const webDeleted = new Set<string>();
  const states: Uint8Array[] = [server.snapshot("p").update];
  const textNode = (doc: Y.Doc, index: number) => {
    const node = doc.getXmlFragment(DOCUMENT_FIELD).get(index);
    const child = node instanceof Y.XmlElement ? node.toArray().find((value) => value instanceof Y.XmlText) : undefined;
    return child as Y.XmlText | undefined;
  };
  const plain = (text: Y.XmlText) => (text.toDelta() as { insert?: unknown }[]).map((op) => (typeof op.insert === "string" ? op.insert : "\ufffc")).join("");
  function browse(kinds: readonly string[]) {
    states.push(server.snapshot("p").update);
    if (rng.chance(0.2)) freshWeb();
    else Y.applyUpdate(web, server.snapshot("p").update);
    const before = Y.encodeStateVector(web);
    const fragment = web.getXmlFragment(DOCUMENT_FIELD);
    const kind = rng.pick(kinds);
    const index = rng.below(Math.max(1, fragment.length));
    const text = textNode(web, index);
    let done = kind;
    web.transact(() => {
      if (kind === "paragraph" || !text) {
        const element = new Y.XmlElement("paragraph");
        const name = word("w");
        element.insert(0, [new Y.XmlText(name)]);
        fragment.insert(rng.below(fragment.length + 1), [element]);
        done = `paragraph ${name}`;
      } else if (kind === "word") {
        const value = plain(text);
        const spots = [0, value.length, ...[...value.matchAll(/ /g)].map((match) => match.index)];
        const at = rng.pick(spots);
        const name = word("w");
        text.insert(at, at === 0 ? `${name} ` : ` ${name}`);
        done = `word ${name} at ${index}:${at}`;
      } else if (kind === "delete word") {
        const found = [...plain(text).matchAll(WORD)];
        if (!found.length) return;
        const match = rng.pick(found);
        text.delete(match.index, match[0].length);
        webDeleted.add(match[0]);
        done = `delete ${match[0]}`;
      } else if (kind === "delete paragraph" && fragment.length > 1) {
        for (const match of plain(text).matchAll(WORD)) webDeleted.add(match[0]);
        fragment.delete(index, 1);
        done = `delete paragraph ${index}`;
      }
    });
    server.web("p", Y.encodeStateAsUpdate(web, before));
    steps.push(`browser ${done}`);
  }

  let d: Launch = await w.launch();
  let online = true;
  d.setOnline(() => online);
  await d.download();
  let pane: TestPane | undefined;
  const open = async () => {
    pane = d.open();
    await d.settle();
  };
  await open();
  const pull = async () => {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  const session = () => d.sessions.session("p");
  const editable = () => {
    const state = session()?.state;
    return !!pane && state?.status === "open" && state.readOnly === null;
  };
  const readOnly = () => {
    const state = session()?.state;
    return state?.status === "open" ? state.readOnly : (state?.status ?? "closed");
  };
  const failing = () => refuse(500, "internal");
  // Every edit is an undo step of its own: the undo manager's window is real time.
  const step = () => {
    const context = (session() as unknown as { context?: { current: { manager: { captureTimeout: number } } } }).context;
    if (context) context.current.manager.captureTimeout = 0;
  };

  const editKinds = [
    ...["type", "type", "type", "type", "type inside", "delete word", "delete tail", "enter", "join", "cut and paste", "backspace"],
    ...["undo", "undo", "redo", "delete and undo", "delete and undo"],
  ];
  async function edit() {
    if (!editable()) {
      steps.push(`not editable ${JSON.stringify(session()?.state ?? null)}`);
      return;
    }
    step();
    const kind = rng.pick(editKinds);
    const shown = pane!.text();
    const index = rng.below(shown.length);
    const value = shown[index]!;
    const words = [...value.matchAll(WORD)];
    let status = "none";
    let detail = "";
    if (kind === "type") {
      const name = word("i");
      status = pane!.type(value ? ` ${name}` : name, index).status;
      detail = `${name} at ${index}`;
    } else if (kind === "type inside" && words.length) {
      const name = word("i");
      const match = rng.pick(words);
      status = pane!.insert(index, match.index, `${name} `).status;
      detail = `${name} before ${match[0]}`;
    } else if (kind === "delete word" && words.length) {
      const match = rng.pick(words);
      status = pane!.remove(index, match.index, match.index + match[0].length).status;
      detail = match[0];
    } else if (kind === "backspace" && value.length) {
      status = pane!.remove(index, value.length - 1, value.length).status;
      detail = `${index}`;
    } else if (kind === "delete tail" && words.length) {
      const match = rng.pick(words);
      status = pane!.remove(index, match.index, value.length).status;
      detail = `from ${match[0]}`;
    } else if (kind === "enter" && words.length) {
      const match = rng.pick(words);
      status = pane!.edit({ type: "split", at: { block: pane!.view!.blocks[index]!.ref, offset: match.index } }).status;
      detail = `before ${match[0]}`;
    } else if (kind === "join" && index > 0) {
      status = pane!.edit({ type: "joinBackward", at: { block: pane!.view!.blocks[index]!.ref, offset: 0 } }).status;
      detail = `${index}`;
    } else if (kind === "cut and paste" && words.length) {
      const match = rng.pick(words);
      status = pane!.remove(index, match.index, value.length).status;
      if (status === "applied") {
        await d.settle();
        step();
        const to = rng.below(pane!.text().length);
        const block = pane!.view!.blocks[to]!;
        const point = { block: block.ref, offset: pane!.text()[to]!.length };
        status += ` ${pane!.edit({ type: "paste", range: { from: point, to: point }, text: ` ${value.slice(match.index)}` }).status}`;
        detail = `from ${match[0]} to ${to}`;
      }
    } else if (kind === "delete and undo" && words.length) {
      const match = rng.pick(words);
      status = pane!.remove(index, match.index, rng.chance(0.5) ? value.length : match.index + match[0].length).status;
      detail = `at ${match[0]}`;
      if (status === "applied") {
        await d.settle();
        step();
        status += ` ${pane!.undo().status}`;
      }
    } else if (kind === "undo") status = pane!.undo().status;
    else if (kind === "redo") status = pane!.redo().status;
    if (status !== "none") steps.push(`${kind} ${detail} ${status}`);
    await d.settle();
  }

  // Phase 1: the page as both know it, then browser edits the server will lose.
  for (let i = rng.below(3); i > 0; i--) {
    if (rng.chance(0.6)) browse(["word", "paragraph"]);
    else await edit();
    if (rng.chance(0.7)) {
      await d.send();
      await pull();
    }
  }
  await d.send();
  await pull();
  const lossFrom = server.snapshot("p").update;
  for (let i = 1 + rng.below(3); i > 0; i--) {
    browse(["word", "word", "paragraph"]);
    // Text of the iPad's own the server took and may lose again.
    if (rng.chance(0.15)) {
      await edit();
      await d.send();
    }
  }
  await pull();

  // Phase 2: the iPad's unsent edits, offline or while its sends fail.
  const drawn = rng.pick(["offline", "offline", "offline", "failing", "lost reply"]);
  const mode = unheard ? "lost reply" : drawn;
  if (mode === "offline") online = false;
  else w.fault.send = () => (mode === "failing" ? refuse(500, "internal") : "lose");
  steps.push(`-- ${mode}`);
  /** The rows leave and the reply is lost; the page reads what a browser wrote since, and is opened again. */
  const sendUnheard = async () => {
    w.fault.send = () => "lose";
    d.drafts.sender.resume();
    await d.send();
    if (unheard!.chance(0.7)) browse(["word"]);
    if (unheard!.chance(0.7)) await pull();
    const how = unheard!.pick(["left open", "closed", "killed"]);
    if (how === "closed") pane?.close();
    else if (how === "killed") {
      d.kill();
      d = await w.launch();
      d.setOnline(() => online);
    }
    await d.settle();
    if (how !== "left open") await open();
    steps.push(`send, reply lost, ${how}`);
  };
  for (let i = 3 + rng.below(10); i > 0; i--) {
    if (unheard?.chance(0.35)) await sendUnheard();
    const roll = rng.next();
    if (roll < 0.74) await edit();
    else if (roll < 0.82) {
      pane?.close();
      await d.settle();
      await open();
      steps.push("reopen");
    } else if (roll < 0.86) {
      d.kill();
      d = await w.launch();
      d.setOnline(() => online);
      await open();
      steps.push("relaunch");
    } else if (roll < 0.94) {
      if (mode !== "offline") {
        d.drafts.sender.resume();
        await d.send();
        steps.push("send");
      } else steps.push("quiet");
    } else {
      browse(strict ? ["word", "delete paragraph", "delete word"] : ["word", "delete word"]);
      if (mode !== "offline" && rng.chance(0.5)) await pull();
    }
  }
  if (strict && rng.chance(0.5)) for (let i = 1 + rng.below(2); i > 0; i--) browse(["delete paragraph"]);
  await d.settle();
  if (!pane || session()?.state.status !== "open") await open();
  let shown = pane?.text() ?? [];

  // Phase 3: a first send that may start a strict round, then the loss.
  const loss = rng.pick(
    closed
      ? ["trash", "trash", "restore 409", "restore catalog", "sign in and trash", "sign in", "sign in", "server only", "none"]
      : ["trash", "trash", "trash", "restore 409", "restore catalog", "sign in and trash", "server only", "none"],
  );
  if (loss !== "none" && rng.chance(strict ? 0.5 : 0.2)) {
    // One request reaches the server and what follows fails: a strict round journals its rows and cannot send them.
    let answered = 0;
    w.fault.send = () => (++answered > 1 ? refuse(500, "internal") : strict ? undefined : refuse(500, "internal"));
    online = true;
    d.drafts.sender.resume();
    await d.send();
    steps.push("one request first");
  }
  const close = async () => {
    pane?.close();
    pane = undefined;
    await d.settle();
    steps.push("closed");
  };
  if (closed) {
    // Losses while the page is open and its requests fail or lose their reply, with typing in between: the session
    // journals what was lost, a later loss takes what an earlier row builds on, and a body replaced while the server
    // cannot be asked leaves stored rows on text no copy holds.
    const outages: string[] = [];
    for (let i = rng.below(4); i > 0; i--) {
      w.fault.changes = w.fault.snapshot = undefined;
      w.fault.send = rng.chance(0.5) ? failing : () => "lose";
      online = true;
      const from = rng.chance(0.6) ? server.snapshot("p").update : rng.chance(0.5) ? lossFrom : rng.pick(states);
      if (rng.chance(0.7)) {
        browse(["paragraph", "paragraph", "word"]);
        if (rng.chance(0.7)) await d.download();
        await pull();
      }
      if (rng.chance(0.7)) {
        browse(["word"]);
        await pull();
      }
      if (rng.chance(0.4)) await edit();
      if (rng.chance(0.4)) {
        d.drafts.sender.resume();
        await d.send();
      }
      const blind = rng.chance(0.5);
      if (blind) w.fault.changes = w.fault.snapshot = failing;
      server.restore("p", from);
      server.receipts.clear();
      if (rng.chance(blind ? 0.8 : 0.4)) await d.download();
      await pull();
      if (rng.chance(0.5)) {
        d.drafts.sender.resume();
        await d.send();
      }
      outages.push(blind ? "blind" : "seen");
    }
    if (outages.length) steps.push(`lost while open: ${outages.join(", ")}`);
    shown = pane?.text() ?? [];
    await close();
    w.fault.changes = w.fault.snapshot = undefined;
  } else if (rng.chance(0.5)) await close();
  steps.push(`-- loss: ${loss}`);
  // What the server had taken: typing among it was acknowledged, or will be.
  const held = paragraphs(server.doc("p"));
  const back = rng.chance(0.8) ? lossFrom : rng.pick(states);
  const trash = async () => {
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    server.restore("p", back);
    server.receipts.clear();
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
  };
  if (loss === "trash") await trash();
  else if (loss === "sign in and trash") {
    if (rng.chance(0.5)) await d.publish({ session: "session-2" });
    await trash();
    if (rng.chance(0.5)) await d.publish({ session: "session-3" });
  } else if (loss === "sign in") {
    await d.publish({ session: "session-2" });
  } else if (loss === "server only") {
    server.restore("p", back);
    server.receipts.clear();
  } else if (loss === "restore 409" || loss === "restore catalog") {
    server.restore("p", back);
    server.restoreGeneration("restored");
    w.fault.send = undefined;
    online = true;
    if (loss === "restore 409") {
      d.drafts.sender.resume();
      await d.send();
    }
    await d.publish({ generation: "restored" });
    await d.download();
  }
  await d.settle();
  const floor = paragraphs(server.doc("p"));

  // Phase 4: online until nothing is left to send.
  online = true;
  if (unheard && !closed && unheard.chance(0.4)) await sendUnheard();
  w.fault.send = undefined;
  d.drafts.sender.resume();
  const requests = w.log.filter(({ kind }) => kind === "send").length;
  let passes = 0;
  for (; passes < 14; passes++) {
    await d.send();
    await time.advance(PROBE_INTERVAL);
    await d.settle();
    if (passes >= 3 && !(await d.rows()).length) break;
  }
  const sent = () => w.log.filter(({ kind }) => kind === "send").length - requests;
  // The end with the editor closed, then the page opened offline, then after one read.
  const whileClosed = closed ? { server: paragraphs(server.doc("p")).join("|"), recovered: (await d.recovered()) ?? "", requests: sent() } : undefined;
  if (closed) {
    online = false;
    w.fault.changes = w.fault.snapshot = failing;
    await open();
    w.fault.changes = w.fault.snapshot = undefined;
    online = true;
    d.drafts.sender.resume();
    await pull();
  }
  if (!pane) await open();
  for (let i = 0; i < 4; i++) {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
  }
  return {
    seed,
    steps,
    mode,
    loss,
    shown: shown.join("|"),
    webDeleted: [...webDeleted],
    held: held.join("|"),
    floor: floor.join("|"),
    server: paragraphs(server.doc("p")).join("|"),
    final: pane!.text().join("|"),
    recovered: (await d.recovered()) ?? "",
    left: (await d.rows()).map(({ typed }) => typed),
    blocked: (await d.head())?.blocked ?? null,
    requests: sent(),
    readOnly: readOnly(),
    ...(whileClosed && { whileClosed }),
  };
}

const TIMEOUT = 60_000;
const show = (line: LossLine) => env.NIBLOFT_LOSS_SHOW === "1" && console.log(JSON.stringify(line, null, 1));

/** Adds the walk's tests: `seeds` seeds from 1 unless the environment names others. The caller runs `cleanup` after each. */
export function lossWalk(cleanup: (() => Promise<unknown>)[], options: { closed: boolean; seeds: number }) {
  const one = env.NIBLOFT_LOSS_SEED ? Number(env.NIBLOFT_LOSS_SEED) : undefined;
  const from = one ?? Number(env.NIBLOFT_LOSS_SEED_FROM ?? 1);
  const total = one === undefined ? Number(env.NIBLOFT_LOSS_SEEDS ?? options.seeds) : 1;
  const seeds = Array.from({ length: total }, (_, i) => from + i);
  for (const kind of ["plain", "strict"] as const) {
    if (env.NIBLOFT_LOSS_STRICT === (kind === "plain" ? "1" : "0")) continue;
    const walk = (seed: number) => run(cleanup, seed, kind === "strict", options.closed);
    describe(`with ${kind} sends`, () => {
      if (env.NIBLOFT_LOSS_OUT) {
        it.each(seeds)(
          "records seed %i",
          async (seed) => {
            const line = await walk(seed).catch((error: Error) => ({ seed, error: String(error.stack ?? error).slice(0, 600) }));
            appendFileSync(env.NIBLOFT_LOSS_OUT!, `${JSON.stringify(line)}\n`);
          },
          TIMEOUT,
        );
        return;
      }
      const check = async (seed: number) => {
        const line = await walk(seed);
        show(line);
        const label = `NIBLOFT_LOSS_STRICT=${kind === "strict" ? 1 : 0} NIBLOFT_LOSS_SEED=${seed}`;
        const { readOnly, ...faults } = judge(line);
        expect(faults, label).toEqual({ lostTyping: [], lostText: [], both: [], twice: [], left: [], blocked: [], differs: [] });
        // With the page closed before a loss, a move can wait for text only the server had: the page may stay read-only.
        if (!options.closed) expect(readOnly, label).toEqual([]);
      };
      it.each(seeds)("seed %i", check, TIMEOUT);
    });
  }
}
