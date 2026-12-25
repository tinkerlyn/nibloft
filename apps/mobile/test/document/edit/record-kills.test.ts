import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, foundRecords, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * A kill at every write of an editing session leaves rows whose records agree with them (`RecordWatch`), and the next
 * launch goes on from there. The random walks check every write too; this one makes each kind of row there is, by every
 * way a row is written again: merged, sent again after a lost reply, given a new ID, moved behind a repair, and with
 * typing taken out of it for the recovery text.
 */

const cleanup: (() => Promise<unknown>)[] = [];
const release = async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
};
afterEach(release);

const p = (value: string) => content.paragraph(null, value);
const ok = (ack: { status: string }) => expect(ack.status).toBe("applied");

/** Kills the launch once its `point`th write from now has committed: before the next one, the disk is as it is then. Counts its writes. */
function killAfterWrite(d: Launch, point: number) {
  const write = d.replica.write.bind(d.replica);
  const count = { writes: 0 };
  d.replica.write = ((run: Parameters<typeof write>[0]) => {
    const mine = ++count.writes === point;
    const result = write(run);
    if (mine) void result.then(d.kill, d.kill);
    return result;
  }) as typeof d.replica.write;
  return count;
}

async function start() {
  const w = await world(cleanup, undefined, { strict: true });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha one"), p("beta two"), p("gamma three"), p("delta four")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  await d.download();
  await d.settle();
  return { w, d };
}

/** A browser that starts from the server's copy, changes it once and saves. */
function browser(w: World, change: (web: ReturnType<typeof author>) => void) {
  const web = author();
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  change(web);
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();
}

function session(w: World, d: Launch): (() => Promise<unknown> | void)[] {
  let a!: TestPane;
  let online = true;
  const line = (text: string) => a.text().findIndex((value) => value.includes(text));
  const at = (text: string) => ({ block: a.view!.blocks[line(text)]!.ref, offset: a.text()[line(text)]!.indexOf(text) });
  const offline = () => {
    online = false;
    d.setOnline(() => online);
  };
  const send = async () => {
    online = true;
    d.drafts.sender.resume();
    await d.send();
    await d.settle();
  };
  let saved!: Uint8Array;
  return [
    () => void (a = d.open()),
    () => d.settle(),
    offline,
    // Rows of one build, merged and sent; the reply is lost, and what was typed meanwhile stays a row of its own.
    () => ok(a.insert(line("alpha"), 5, " typed")),
    () => d.settle(),
    () => ok(a.edit({ type: "split", at: at("two") })),
    () => ok(a.paste("pasted\nlines")),
    () => d.settle(),
    () => ok(a.undo()),
    () => d.settle(),
    () => void (w.fault.send = () => "lose"),
    send,
    () => ok(a.insert(line("alpha"), 0, "more ")),
    () => d.settle(),
    () => void (w.fault.send = undefined),
    send,
    // A browser types into a line that the iPad joins to the one before: the move is repaired, in a row of its own.
    offline,
    () => ok(a.edit({ type: "joinBackward", at: at("gamma") })),
    () => d.settle(),
    () =>
      browser(w, (web) =>
        web.insert(
          paragraphs(web.doc).findIndex((text) => text.includes("gamma")),
          5,
          " web",
        ),
      ),
    () => void (online = true),
    () => w.time.advance(PROBE_INTERVAL),
    send,
    // It deletes a line the iPad typed into, twice: the typing becomes recovery text, and a naming row names it.
    offline,
    () => ok(a.insert(line("delta"), 5, " mine")),
    () => ok(a.insert(line("alpha"), 0, "last ")),
    () => ok(a.insert(line("delta"), 10, " too")),
    () => d.settle(),
    () =>
      browser(w, (web) =>
        web.doc.getXmlFragment(DOCUMENT_FIELD).delete(
          paragraphs(web.doc).findIndex((text) => text.includes("delta")),
          1,
        ),
      ),
    send,
    // The server loses a browser's line that the iPad typed into: what the iPad stored of it goes ahead of its rows.
    () => void (saved = w.server.snapshot("p").update),
    () => browser(w, (web) => void web.append("unsaved")),
    () => w.time.advance(PROBE_INTERVAL),
    offline,
    () => w.server.restore("p", saved),
    () => ok(a.insert(line("unsaved"), 7, " ipad")),
    () => d.settle(),
    send,
    () => w.time.advance(10_000),
    send,
    // A restore from a backup with rows unsent: they get new IDs.
    offline,
    () => ok(a.insert(line("alpha"), 0, "again ")),
    () => d.settle(),
    () => w.server.restoreGeneration("restored"),
    () => d.publish({ generation: "restored" }),
    () => d.download(),
    () => d.settle(),
    send,
    () => ok(a.insert(line("alpha"), 0, "and ")),
    () => d.settle(),
    send,
  ];
}

async function run(steps: ReturnType<typeof session>, d: Launch) {
  for (const step of steps) {
    if (!d.alive()) return;
    try {
      await step();
    } catch (error) {
      // What a killed launch was doing fails.
      if (d.alive()) throw error;
    }
  }
}

it("a kill after any write leaves no row whose record disagrees with it", async () => {
  const whole = await start();
  const count = killAfterWrite(whole.d, Infinity);
  const { rows, complete } = foundRecords;
  const before = { ...foundRecords.kinds };
  await run(session(whole.w, whole.d), whole.d);
  expect(await whole.d.rows()).toEqual([]);
  expect(await whole.d.recovered()).toBe(" mine too");
  const made = Object.fromEntries(
    (["edit", "repair", "naming", "server"] as const).map((kind) => [kind, (foundRecords.kinds[kind] ?? 0) > (before[kind] ?? 0)]),
  );
  expect(made).toEqual({ edit: true, repair: true, naming: true, server: true });
  // Every edit of this session is told whole, and what the naming round took is what the person typed.
  expect(foundRecords.complete - complete).toBe(foundRecords.rows - rows);
  await release();
  expect(count.writes).toBeGreaterThan(30);
  for (let point = 1; point <= count.writes; point++) {
    const { w, d } = await start();
    const label = `write ${point} of ${count.writes}`;
    killAfterWrite(d, point);
    await run(session(w, d), d);
    expect(d.alive(), label).toBe(false);
    // What the dead launch's writes left, each as it committed.
    await d.checkRecords();
    const next = await w.launch();
    await next.checkRecords();
    w.fault.send = undefined;
    next.open();
    await next.settle();
    for (let round = 0; round < 4 && (await next.rows()).length; round++) {
      await next.send();
      await w.time.advance(PROBE_INTERVAL);
      await next.settle();
    }
    expect(await next.rows(), label).toEqual([]);
    await release();
  }
}, 240_000);
