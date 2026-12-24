import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * A walk over reads whose write meets a catalog change (the edit README, "Storing a read", step 5), written in the
 * second review: an open editor types, splits, joins and undoes while a browser types, joins and deletes; reads arrive;
 * at some of them the catalog changes ahead of the read's own write (signed in again; `NIBLOFT_CATALOG_RESTORE=1` a
 * restore to the server's state of that moment; `NIBLOFT_CATALOG_LOSS=1` a server that loses what the browser did since
 * the last send; `NIBLOFT_CATALOG_NOCHANGE=1` none), and the person types on in the same turn; kills and closed panes in
 * between. Every token typed is on the page or in the recovery text once, no browser's token is in the recovery text,
 * and no row is left. Six seeds in both modes by default; `NIBLOFT_CATALOG_SEED_FROM`, `NIBLOFT_CATALOG_SEEDS`,
 * `NIBLOFT_CATALOG_STRICT` and `NIBLOFT_CATALOG_SHOW` for ranges, one mode and the steps. It runs on `main`'s sources too,
 * where no read goes through the journal's group, for comparisons.
 *
 * `NIBLOFT_CATALOG_DISK=one` or `two`: the catalog stays, and at every step one write of the replica fails, or one or
 * two in a row, from the first to fifth write on; the person taps Retry, or opens a page that ended again. The seed
 * takes the steps it takes with `NIBLOFT_CATALOG_NOCHANGE=1`. A range is not clean, as `failing-disk.random.test.ts`
 * says of its own; three seeds that went wrong before a page's rows waited for a repair run by default.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});
const FROM = Number(process.env.NIBLOFT_CATALOG_SEED_FROM ?? 320);
const SEEDS = Number(process.env.NIBLOFT_CATALOG_SEEDS ?? 6);
const MODES = process.env.NIBLOFT_CATALOG_STRICT === undefined ? [false, true] : [process.env.NIBLOFT_CATALOG_STRICT === "1"];
const SHOW = process.env.NIBLOFT_CATALOG_SHOW === "1";
const RESTORE = process.env.NIBLOFT_CATALOG_RESTORE === "1";
const LOSS = process.env.NIBLOFT_CATALOG_LOSS === "1";
const NOCHANGE = process.env.NIBLOFT_CATALOG_NOCHANGE === "1";
type Disk = "one" | "two";
const DISK = process.env.NIBLOFT_CATALOG_DISK as Disk | undefined;
const RUNS: { name: string; seeds: number[]; disk?: Disk }[] = [
  { name: `seeds ${FROM} to ${FROM + SEEDS - 1}${DISK ? ", the disk failing" : ""}`, seeds: Array.from({ length: SEEDS }, (_, i) => FROM + i), disk: DISK },
];
// Without a choice of seeds: a few more on a failing disk.
if (!process.env.NIBLOFT_CATALOG_SEED_FROM && !process.env.NIBLOFT_CATALOG_SEEDS && !DISK) {
  const seeds = [362, 369, 385];
  RUNS.push({ name: `seeds ${seeds.join(", ")}, the disk failing`, seeds, disk: "two" });
}

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const li = (value: string) => node("listItem", {}, p(value));
const ul = (...items: ContentNode[]) => node("bulletList", {}, ...items);

function seed(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** Every text block, lists included, depth first. */
function blocks(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (one: Y.XmlElement | Y.XmlFragment) => {
    const children = one.toArray();
    if (one instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return out;
}
const count = (value: string, piece: string) => value.split(piece).length - 1;
function random(value: number) {
  let state = value * 2654435761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seams = (text: string) => [...text].flatMap((char, i) => (char === " " ? [i] : [])).concat(0, text.length);
const tokens = (text: string | undefined, letter: string) => (text ?? "").match(new RegExp(`${letter}\\d+x`, "g")) ?? [];

/**
 * Calls `before` and `after` around the session's write of a read, on either variant, whenever either is set: the
 * same on both, so a seed takes the same steps on `main` up to where the pages differ. (Checked for `before` alone, a
 * hook that types after a read fired on this branch only: the seed drew other steps from there, and seed 9 looked
 * like a loss only here when `main` loses the same words once it takes the same steps.)
 */
function hook(d: Launch, on: { before?: () => void; after?: () => void }) {
  const around = (run: () => unknown) => {
    const { before, after } = on;
    on.before = on.after = undefined;
    before?.();
    const done = run();
    after?.();
    return done;
  };
  const journal = d.drafts.journal as unknown as { queueRead?: (...args: unknown[]) => unknown };
  if (journal.queueRead) {
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (...args: unknown[]) => around(() => queueRead(...args));
    return;
  }
  const replica = d.replica as unknown as { write: (...args: unknown[]) => unknown };
  const write = replica.write.bind(replica);
  replica.write = (...args: unknown[]) =>
    (on.before || on.after) && /storeServerState/.test(new Error().stack ?? "") ? around(() => write(...args)) : write(...args);
}

describe.each(RUNS)("reads beside a catalog change: $name", ({ seeds, disk }) => {
  it.each(MODES)(
    "strict: %s",
    async (STRICT) => {
      const failures: string[] = [];
      let hits = 0;
      let own = 0;
      for (const n of seeds) {
        const next = random(n);
        const pick = (many: number) => Math.floor(next() * many);
        const events: string[] = [];
        const ids = random(n + 7_000_003);
        const w = await world(cleanup, undefined, { strict: STRICT, clientIds: () => 1000 + Math.floor(ids() * 4_000_000_000) });
        seed(w, [p("w101x w102x"), p("w103x w104x"), ul(li("w105x w106x"), li("w107x w108x")), p("w109x")]);
        const web = author(2);
        cleanup.push(async () => web.destroy());
        let d: Launch = await w.launch();
        await d.download();
        let online = false;
        let on: { before?: () => void; after?: () => void } = {};
        const chance = random(n + 11_000_003);
        const fault = { skip: 0, left: 0 };
        const unstored = new Set<string>();
        const failing = (launch: Launch) => {
          const replica = launch.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
          const write = replica.write.bind(replica);
          replica.write = (...args: unknown[]) => {
            if (!fault.left || fault.skip-- > 0) return write(...args);
            fault.left--;
            events.push("a write fails");
            return Promise.reject(new Error("disk I/O error"));
          };
          // Typing whose own write failed was never stored, and may be gone.
          const { journal } = launch.drafts;
          const queue = journal.queue.bind(journal);
          journal.queue = (...args) => {
            const done = queue(...args);
            void done.catch(() => tokens(args[0].typed, "q").forEach((token) => unstored.add(token)));
            return done;
          };
        };
        const connect = (launch: Launch) => {
          if (disk) failing(launch);
          launch.setOnline(() => online);
          launch.sendContext.online = () => online && sending;
          on = {};
          hook(launch, on);
        };
        let sending = false;
        connect(d);
        let made = 0;
        let session = 1;
        let restored = 0;
        const typed = new Set<string>();
        const excused = new Set<string>();
        let changing: Promise<unknown> | undefined;
        let safe = w.server.snapshot("p").update;
        const browserStep = () => {
          web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
          const before = Y.encodeStateVector(web.doc);
          const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
          const texts: Y.XmlText[] = [];
          const visit = (one: Y.XmlFragment | Y.XmlElement) => {
            for (const child of one.toArray()) {
              if (child instanceof Y.XmlText) texts.push(child);
              else if (child instanceof Y.XmlElement) visit(child);
            }
          };
          visit(fragment);
          const op = pick(5);
          web.doc.transact(() => {
            if (op <= 1 && texts.length) {
              const text = texts[pick(texts.length)]!;
              events.push(`web types w${made + 1}x in "${text.toString()}"`);
              text.insert(text.length, ` w${++made}x`);
            } else if (op <= 3 && texts.length > 1) {
              const at = 1 + pick(texts.length - 1);
              const block = texts[at]!.parent as Y.XmlElement;
              events.push(`web joins "${texts[at]}" into "${texts[at - 1]}"`);
              texts[at - 1]!.insert(texts[at - 1]!.length, ` ${texts[at]!.toString()}`);
              const holder = block.parent as Y.XmlElement | Y.XmlFragment;
              holder.delete(holder.toArray().indexOf(block), 1);
            } else if (fragment.length > 2 && !LOSS) {
              const at = pick(fragment.length);
              const gone = fragment.get(at).toString();
              events.push(`web deletes ${gone}`);
              for (const token of [...tokens(gone, "q"), ...tokens(gone, "w")]) excused.add(token);
              fragment.delete(at, 1);
            }
          });
          w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
        };
        const type = (a: TestPane) => {
          const view = a.view?.blocks ?? [];
          if (!view.length) return;
          const texts = a.text();
          const at = pick(view.length);
          const offsets = seams(texts[at]!);
          const offset = offsets[pick(offsets.length)]!;
          const token = `q${++made}x`;
          try {
            const status = a.insert(at, offset, ` ${token}`).status;
            events.push(`types ${token} at ${offset} of "${texts[at]}": ${status}`);
            if (status === "applied") typed.add(token);
          } catch (error) {
            events.push(`typing failed: ${(error as Error).message}`);
          }
        };
        const edits = async (a: TestPane) => {
          for (let i = 1 + pick(3); i > 0; i--) {
            const view = a.view?.blocks ?? [];
            if (!view.length) return;
            const op = pick(8);
            const texts = a.text();
            const at = pick(view.length);
            try {
              if (op < 4) type(a);
              else if (op < 5) {
                const offsets = seams(texts[at]!);
                const offset = offsets[pick(offsets.length)]!;
                events.push(`Enter at ${offset} of "${texts[at]}": ${a.edit({ type: "split", at: { block: view[at]!.ref, offset } }).status}`);
              } else if (op < 7 && at > 0)
                events.push(`Backspace before "${texts[at]}": ${a.edit({ type: "joinBackward", at: { block: view[at]!.ref, offset: 0 } }).status}`);
              else {
                const were = tokens(a.text().join("\n"), "q");
                events.push(`undo: ${a.undo().status}`);
                const are = new Set(tokens(a.text().join("\n"), "q"));
                for (const token of were) if (!are.has(token)) excused.add(token);
              }
            } catch (error) {
              events.push(`edit failed: ${(error as Error).message}`);
            }
            if (pick(2)) await d.settle();
          }
          await d.settle();
        };
        let a = d.open();
        await d.settle();
        /** The person taps Retry, or opens the page again when it ended. */
        const mend = async () => {
          const session = d.sessions.session("p");
          if (session?.state.status === "open" && session.state.readOnly === "failed") {
            events.push("Retry");
            session.retry();
            await d.settle();
          }
          if (d.sessions.session("p")?.state.status !== "ended") return;
          events.push("ended, opened again");
          a.close();
          await d.settle();
          a = d.open();
          await d.settle();
        };
        for (let step = 0; step < 7; step++) {
          await edits(a);
          for (let i = 1 + pick(2); i > 0; i--) browserStep();
          const change = next() < 0.6;
          const kind = pick(3);
          if (change)
            on.before = () => {
              hits++;
              if (NOCHANGE || disk) return void events.push("(no change)");
              if (RESTORE && kind === 0) {
                const generation = (++restored).toString(16).padStart(32, "c");
                events.push("restored to the state read, at the read's write");
                w.server.restoreGeneration(generation);
                changing = d.publish({ generation });
              } else {
                events.push("signed in again at the read's write");
                changing = d.publish({ session: `session-${++session}` });
              }
              if (LOSS) {
                events.push("the server loses what the browser did since the last send");
                w.server.restore("p", safe);
                web.doc.destroy();
                const fresh = author(100 + made);
                (web as { doc: Y.Doc }).doc = fresh.doc;
              }
            };
          if (change || next() < 0.3) on.after = () => type(a);
          fault.skip = Math.floor(chance() * 5);
          fault.left = 1 + Math.floor(chance() * 2);
          if (disk === "one") fault.left = 1;
          if (!disk) fault.left = 0;
          online = true;
          sending = false;
          await w.time.advance(30_000);
          await changing;
          changing = undefined;
          await d.settle();
          on.before = on.after = undefined;
          if (RESTORE) await d.download();
          const after = pick(5);
          if (after === 0) {
            events.push("kill");
            d.kill();
            d = await w.launch();
            connect(d);
            a = d.open();
          } else if (after === 1) {
            events.push("close, open");
            a.close();
            await d.settle();
            a = d.open();
          } else if (after === 2) {
            const fail = pick(3);
            events.push(`sends, fault ${fail}`);
            let failed = false;
            w.fault.send = (() => {
              if (failed || !fail) return undefined;
              failed = true;
              return fail === 1 ? new ConnectionError("offline", { delivery: "unsent" }) : "lose";
            }) as never;
            sending = true;
            await d.send();
            await d.settle();
            await d.send();
            w.fault.send = undefined as never;
            safe = w.server.snapshot("p").update;
          }
          online = false;
          fault.left = 0;
          await d.settle();
          if (disk) await mend();
        }
        online = sending = true;
        for (let i = 0; i < 6; i++) {
          if (disk) await mend();
          await d.send();
          await w.time.advance(60_000);
          await d.settle();
        }
        const page = blocks(w.server.doc("p")).join("\n");
        const recovered = (await d.recovered()) ?? "";
        const rows = (await d.rows()).length;
        const wrong: string[] = [];
        own += typed.size;
        for (const token of typed) {
          const shown = count(page, token);
          const kept = count(recovered, token);
          if (shown > 1) wrong.push(`page-twice ${token}`);
          if (kept > 1) wrong.push(`recovery-twice ${token}`);
          if (shown && kept) wrong.push(`both ${token}`);
          if (!shown && !kept && !excused.has(token) && !unstored.has(token)) wrong.push(`lost ${token}`);
        }
        const others = [
          ...Array.from({ length: 9 }, (_, i) => `w${101 + i}x`),
          ...Array.from({ length: made }, (_, i) => `w${i + 1}x`).filter((token) => events.some((e) => e.startsWith(`web types ${token}`))),
        ];
        for (const token of others) {
          if (count(page, token) > 1) wrong.push(`page-twice ${token}`);
          if (!count(page, token) && !excused.has(token) && (!LOSS || token.length === 5)) wrong.push(`lost ${token}`);
        }
        for (const token of tokens(recovered, "w")) wrong.push(`foreign ${token}`);
        if (rows) wrong.push(`${rows} rows left`);
        if (wrong.length) failures.push(`seed ${n}: ${wrong.join(", ")}`);
        if (SHOW) console.log(`seed ${n}\n${events.join("\n")}\npage ${JSON.stringify(page)}\nrecovered ${JSON.stringify(recovered)}\n${wrong.join(", ")}`);
        for (const release of cleanup.splice(0).reverse()) await release();
      }
      console.log(
        `CATWALK seeds ${seeds[0]}-${seeds[seeds.length - 1]}${disk ? ` disk ${disk}` : ""} changes ${hits}, own tokens ${own}\n${failures.map((f) => `FAILS ${f}`).join("\n")}`,
      );
      expect(failures).toEqual([]);
    },
    600_000,
  );
});
