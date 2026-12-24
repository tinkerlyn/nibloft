import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * The repair a body stored under the open page calls for (the edit README, "Storing a read", step 5), when no later read
 * can make it again. The replica holds the new body already, and a build without the repair's rows does not make all of
 * it. "gone": the iPad joins "Beta line" into "Mid line", and a browser joins Mid into "Alpha line": the paragraph Beta
 * went to is gone. The page carries Beta along as it applies the body; without that, the page shows Beta nowhere, and the
 * join takes it from every device. "twice": the iPad joins Beta into Mid and Mid into Alpha, and a browser joins Beta
 * into Mid too. The page copies the browser's Beta after the moved Mid and takes its own away; without that, the build
 * after Retry makes the copy and not the settle.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function run(strict: boolean, fails: number, { twice = false, kill = false } = {}) {
  const w = await world(cleanup, undefined, { strict });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const text = (index: number) => (lines.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha line", "Mid line", "Beta line"].map((line) => content.paragraph(null, line)),
    ),
  );
  let d = await w.launch();
  await d.download();
  let a = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  save(() => {
    text(twice ? 1 : 0).insert(text(twice ? 1 : 0).length, twice ? "Beta line" : "Mid line");
    lines.delete(twice ? 2 : 1, 1);
  });
  for (const at of twice ? [2, 1] : [2]) {
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[at]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
  }

  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const { journal } = d.drafts;
  const queue = journal.queue.bind(journal);
  let armed = false;
  let failed = 0;
  journal.queue = (...args) => {
    armed = true;
    return queue(...args);
  };
  replica.write = (...args: unknown[]) => {
    // The journal's own writes: other writes of the page go on beside them.
    if (!armed || failed >= fails || !String(args[0]).includes("recoveryLocked")) return write(...args);
    failed++;
    return Promise.reject(new Error("disk I/O error"));
  };
  // The sender is at work as the body arrives.
  if (twice) d.sendContext.online = () => d.alive();
  await d.download();
  if (twice) await d.send();
  await d.settle();
  expect({ armed, failed }).toEqual({ armed: true, failed: fails });
  if (kill) {
    d.kill();
    d = await w.launch();
    a = d.open();
  } else if (d.sessions.session("p")?.state.status === "open") d.sessions.session("p")!.retry();
  await d.settle();
  d.setOnline(() => true);
  d.sendContext.online = () => d.alive();
  for (let i = 0; i < 4; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  const page = paragraphs(w.server.doc("p")).join("|");
  expect(a.text().join("|")).toBe(page);
  return { page, rows: (await d.rows()).length, state: d.sessions.session("p")?.state };
}

describe.each([false, true])("a body calls for a repair of the iPad's join (strict: %s)", { timeout: 30_000 }, (strict) => {
  const kept = { page: "Alpha lineMid lineBeta line", rows: 0, state: { status: "open", readOnly: null } };
  it("the repair carries Beta along, and its write fails once: it is written again, and the page stays editable", async () =>
    expect(await run(strict, 1)).toEqual(kept));
  // On `main` too. The README, "Not yet supported", "A newer body an open session applies".
  it.fails("FAULT: the repair carries Beta along, and its write fails twice: Beta is on no device", async () =>
    expect((await run(strict, 2)).page).toContain("Beta line"),
  );
  it.fails("FAULT: the app is killed between the body and the repair, and Beta is on no device", async () =>
    expect((await run(strict, 2, { kill: true })).page).toContain("Beta line"),
  );
  it("the repair takes the iPad's own copy away, and its write fails once: Beta shows once", async () =>
    expect(await run(strict, 1, { twice: true })).toEqual(kept));
  // Not on `main`, where the rows leave at once: the server's next state settles them.
  it.fails("FAULT: the repair takes the iPad's own copy away, and its write fails twice: Beta shows twice", async () =>
    expect((await run(strict, 2, { twice: true })).page.split("Beta line")).toHaveLength(2),
  );
});
