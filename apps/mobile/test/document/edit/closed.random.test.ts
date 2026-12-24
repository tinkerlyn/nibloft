import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { author, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * A walk over closed pages (the README, "A body stored under unsent rows"): the person types, splits and joins offline,
 * the page closes, a browser types, joins and deletes, newer bodies are stored under the unsent rows (`download`, as the
 * queue's write), alone or beside a send, with lost requests, lost replies and kills. At the end every own token (`q1x`)
 * is on the page or in the recovery text once, unless the browser deleted it or the person undid it; no token of the
 * browser (`w1x`) is in the recovery text; no row is left. `NIBLOFT_CLOSED_SEED_FROM` and `NIBLOFT_CLOSED_SEEDS` choose
 * the seeds (6 from 1 by default), both modes run, or the one `NIBLOFT_CLOSED_STRICT` names (`1` strict, `0` plain), `NIBLOFT_CLOSED_SHOW=1` prints
 * each seed's steps. Written in review of the change that added the body write's rebuild.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});
const FROM = Number(process.env.NIBLOFT_CLOSED_SEED_FROM ?? 1);
const SEEDS = Number(process.env.NIBLOFT_CLOSED_SEEDS ?? 6);
const MODES = process.env.NIBLOFT_CLOSED_STRICT === undefined ? [false, true] : [process.env.NIBLOFT_CLOSED_STRICT === "1"];
const SHOW = process.env.NIBLOFT_CLOSED_SHOW === "1";

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const li = (value: string) => node("listItem", {}, p(value));
const ul = (...items: ContentNode[]) => node("bulletList", {}, ...items);
function seedPage(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}
/** Every text block, lists included, depth first. */
function blocks(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (n: Y.XmlElement | Y.XmlFragment) => {
    const children = n.toArray();
    if (n instanceof Y.XmlElement && (!children.length || children.some((c) => c instanceof Y.XmlText)))
      out.push(children.map((c) => (c instanceof Y.XmlText ? c.toString() : "")).join(""));
    else for (const c of children) if (c instanceof Y.XmlElement) visit(c);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return out;
}

function random(seed: number) {
  let state = seed * 2654435761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Offsets where no token is cut. */
const seams = (text: string) => [...text].flatMap((char, i) => (char === " " ? [i] : [])).concat(0, text.length);
const tokens = (text: string | undefined, letter: string) => (text ?? "").match(new RegExp(`${letter}\\d+x`, "g")) ?? [];

describe("closed pages", () => {
  for (const STRICT of MODES)
    it(`seeds ${FROM} to ${FROM + SEEDS - 1}${STRICT ? " (strict)" : ""}`, async () => {
      const failures: string[] = [];
      let stored = 0;
      let behind = 0;
      let own = 0;
      for (let n = FROM; n < FROM + SEEDS; n++) {
        const next = random(n);
        const pick = (count: number) => Math.floor(next() * count);
        const events: string[] = [];
        const w = await world(cleanup, undefined, { strict: STRICT });
        seedPage(w, [p("w101x w102x"), p("w103x w104x"), ul(li("w105x w106x"), li("w107x w108x")), p("w109x")]);
        const web = author(2);
        cleanup.push(async () => web.destroy());
        let d: Launch = await w.launch();
        await d.download();
        let online = false;
        const connect = (launch: Launch) => {
          launch.setOnline(() => online);
          launch.sendContext.online = () => online;
        };
        connect(d);
        let count = 0;
        const typed = new Set<string>();
        const excused = new Set<string>();
        const browser = () => {
          web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
          const before = Y.encodeStateVector(web.doc);
          const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
          const texts: Y.XmlText[] = [];
          const visit = (node: Y.XmlFragment | Y.XmlElement) => {
            for (const child of node.toArray()) {
              if (child instanceof Y.XmlText) texts.push(child);
              else if (child instanceof Y.XmlElement) visit(child);
            }
          };
          visit(fragment);
          const op = pick(4);
          web.doc.transact(() => {
            if (op === 0 && texts.length) {
              const text = texts[pick(texts.length)]!;
              events.push(`web types in "${text.toString()}"`);
              text.insert(text.length, ` w${++count}x`);
            } else if (op === 1 && texts.length > 1) {
              const at = 1 + pick(texts.length - 1);
              const block = texts[at]!.parent as Y.XmlElement;
              events.push(`web joins "${texts[at]}" into "${texts[at - 1]}"`);
              texts[at - 1]!.insert(texts[at - 1]!.length, ` ${texts[at]!.toString()}`);
              const holder = block.parent as Y.XmlElement | Y.XmlFragment;
              holder.delete(holder.toArray().indexOf(block), 1);
            } else if (op === 2 && fragment.length > 1) {
              const at = pick(fragment.length);
              const gone = JSON.stringify(fragment.get(at).toString());
              events.push(`web deletes ${gone}`);
              for (const token of tokens(gone, "q")) excused.add(token);
              fragment.delete(at, 1);
            } else if (texts.length) {
              const text = texts[pick(texts.length)]!;
              const gone = text.toString();
              events.push(`web clears "${gone}"`);
              for (const token of tokens(gone, "q")) excused.add(token);
              if (text.length) text.delete(0, text.length);
            }
          });
          w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
        };
        const edits = async (a: TestPane) => {
          for (let i = 1 + pick(3); i > 0; i--) {
            const view = a.view?.blocks ?? [];
            if (!view.length) return;
            const texts = a.text();
            const at = pick(view.length);
            const offsets = seams(texts[at]!);
            const offset = offsets[pick(offsets.length)]!;
            const op = pick(8);
            let done = "";
            try {
              if (op < 4) {
                const token = `q${++count}x`;
                done = a.insert(at, offset, ` ${token}`).status;
                events.push(`types ${token} at ${offset} of "${texts[at]}": ${done}`);
                if (done === "applied") typed.add(token);
              } else if (op < 6) {
                done = a.edit({ type: "split", at: { block: view[at]!.ref, offset } }).status;
                events.push(`Enter at ${offset} of "${texts[at]}": ${done}`);
              } else if (op === 6 && at > 0) {
                done = a.edit({ type: "joinBackward", at: { block: view[at]!.ref, offset: 0 } }).status;
                events.push(`Backspace before "${texts[at]}": ${done}`);
              } else {
                const were = tokens(a.text().join("\n"), "q");
                done = a.undo().status;
                const are = new Set(tokens(a.text().join("\n"), "q"));
                for (const token of were) if (!are.has(token)) excused.add(token);
                events.push(`undo: ${done}`);
              }
            } catch (error) {
              events.push(`edit failed: ${(error as Error).message}`);
            }
            if (pick(2)) await d.settle();
          }
          await d.settle();
        };
        for (let step = 0; step < 6; step++) {
          const a = d.open();
          await d.settle();
          if (next() < 0.3) {
            online = true;
            await w.time.advance(30_000);
            await d.settle();
            online = false;
          }
          await edits(a);
          a.close();
          await d.settle();
          for (let i = pick(3); i > 0; i--) {
            const fault = pick(4);
            let failed = false;
            w.fault.send = (() => {
              if (failed || fault > 1) return undefined;
              failed = true;
              return fault === 0 ? new ConnectionError("offline", { delivery: "unsent" }) : "lose";
            }) as never;
            const before = (await d.rows()).length;
            const kind = pick(4);
            if (kind !== 1) browser();
            online = kind !== 0;
            if (kind !== 1) {
              stored++;
              if (before) behind++;
            }
            events.push(`${["stores a body", "sends", "sends beside a body", "stores a body, then sends"][kind]}, fault ${fault}, ${before} rows`);
            if (kind === 0) await d.download();
            else if (kind === 1) await d.send();
            else if (kind === 2) {
              const sending = d.send();
              for (let turns = pick(12); turns > 0; turns--) await new Promise<void>((resolve) => setImmediate(resolve));
              await Promise.all([sending, d.download()]);
            } else {
              await d.download();
              await d.send();
            }
            online = false;
            await d.settle();
          }
          w.fault.send = undefined as never;
          if (next() < 0.35) {
            events.push("kill");
            d.kill();
            d = await w.launch();
            connect(d);
          }
        }
        online = true;
        await d.download();
        for (let i = 0; i < 5; i++) {
          await d.send();
          await w.time.advance(60_000);
          await d.settle();
        }
        const page = blocks(w.server.doc("p")).join("\n");
        const recovered = await d.recovered();
        const rows = (await d.rows()).length;
        const wrong: string[] = [];
        own += typed.size;
        const inPage = tokens(page, "q");
        const inText = tokens(recovered, "q");
        for (const token of typed) {
          const shown = inPage.filter((one) => one === token).length;
          const kept = inText.filter((one) => one === token).length;
          if (shown > 1) wrong.push(`page-twice ${token}`);
          if (kept > 1) wrong.push(`recovery-twice ${token}`);
          if (shown && kept) wrong.push(`both ${token}`);
          if (!shown && !kept && !excused.has(token)) wrong.push(`lost ${token}`);
        }
        for (const token of tokens(recovered, "w")) wrong.push(`foreign ${token}`);
        if (rows) wrong.push(`${rows} rows left`);
        if (wrong.length) failures.push(`seed ${n}: ${wrong.join(", ")}`);
        if (SHOW) console.log(`seed ${n}\n${events.join("\n")}\npage ${JSON.stringify(page)}\nrecovered ${JSON.stringify(recovered)}\n${wrong.join(", ")}`);
        for (const release of cleanup.splice(0).reverse()) await release();
      }
      console.log(`WALK bodies stored ${stored}, behind unsent rows ${behind}, own tokens ${own}\n${failures.map((f) => `FAILS ${f}`).join("\n")}`);
      expect(failures).toEqual([]);
    }, 600_000);
});
