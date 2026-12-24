import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { breakBodyWrite, PARTS, stepsOf, type BodyFault } from "./body-fault";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A newer body stored under the open page and the repair it calls for (the edit README, "A body stored under an open
 * page"), when no later read can make that repair again: a build of the newer body without the repair's rows does not
 * make all of it. "gone": the iPad joins "Beta line" into "Mid line", and a browser joins Mid into "Alpha line": the
 * paragraph Beta went to is gone. The page carries Beta along as it applies the body; without that, the page shows Beta
 * nowhere, and the join takes it from every device. "twice": the iPad joins Beta into Mid and Mid into Alpha, and a
 * browser joins Beta into Mid too. The page copies the browser's Beta after the moved Mid and takes its own away; a build
 * of the newer body makes the copy and not the settle. So both are stored in one write or not at all: these tests break
 * that write at every step, with a disk that fails and with an app that dies there.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Break = Pick<BodyFault, "at" | "times"> & { kill?: boolean; typing?: boolean };

async function run(strict: boolean, twice: boolean, fault: Break) {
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
  const before = { shown: a.text(), rows: await rowsOf(d), body: await bodyOf(d) };

  const seen = breakBodyWrite(d, {
    ...fault,
    broken: fault.kill ? () => d.kill() : undefined,
    applied: fault.typing ? () => expect(a.type(" typed", 0).status).toBe("applied") : undefined,
  });
  // The sender is at work as the body arrives.
  if (twice) d.sendContext.online = () => d.alive();
  const stored = d.download();
  if (twice) await d.send();
  const result = { stored: await stored, ...seen };
  await d.settle();
  // All of it is on the disk, or nothing is.
  const after = { rows: await rowsOf(d), body: await bodyOf(d) };
  const state = d.sessions.session("p")?.state;
  const shown = a.text();
  if (fault.kill) {
    d.kill();
    d = await w.launch();
    a = d.open();
  } else if (state?.status === "open" && state.readOnly === "failed") d.sessions.session("p")!.retry();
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
  expect((await d.rows()).length).toBe(0);
  expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  return { ...result, page, recovered: await d.recovered(), before, after, state, shown };
}

/** Every row of the page on the disk, in order: whose change it is, and "sent" once the server confirmed it. */
const rowsOf = async (d: Launch) => (await d.allRows()).map(({ origin, acknowledged }) => (acknowledged ? `${origin}, sent` : origin));

async function bodyOf(d: Launch) {
  const [row] = await d.replica.read<{ version: string }>("SELECT version FROM download_pages WHERE page_id = 'p'");
  return row!.version;
}

/**
 * What is on the disk when the body was not stored. With the sender at work ("twice"), its own read of the page is there,
 * the repair that read calls for, and nothing else: all of it sent.
 */
const without = (twice: boolean, before: string[]) => (twice ? ["local, sent", "remote, sent", "local, sent", "local, sent"] : before);

const kept = { page: "Alpha lineMid lineBeta line", recovered: undefined };

describe.each([
  { strict: false, twice: false, repair: "carries Beta along" },
  { strict: true, twice: false, repair: "carries Beta along" },
  { strict: false, twice: true, repair: "takes the iPad's own copy away" },
  { strict: true, twice: true, repair: "takes the iPad's own copy away" },
])("a body whose repair $repair (strict: $strict)", { timeout: 60_000 }, ({ strict, twice }) => {
  it("their write fails once: it is written again, and the page stays editable", async () => {
    const result = await run(strict, twice, { at: "commit" });
    expect(result).toMatchObject({ ...kept, stored: true, broken: 1, applied: true, state: { status: "open", readOnly: null } });
    expect(result.after.body).not.toBe(result.before.body);
  });

  it("their write fails twice: neither is stored, the page is as before and editable, and Beta shows once", async () => {
    const result = await run(strict, twice, { at: "commit", times: 2 });
    expect(result).toMatchObject({ ...kept, stored: false, broken: 2, applied: true, state: { status: "open", readOnly: null } });
    expect(result.before.rows).toEqual(twice ? ["local", "local"] : ["local"]);
    expect({ ...result.after, shown: result.shown }).toEqual({ ...result.before, rows: without(twice, result.before.rows) });
  });

  it("their write fails twice with typing behind it: the page is failed until Retry, and Beta shows once", async () => {
    const result = await run(strict, twice, { at: "commit", times: 2, typing: true });
    expect(result).toMatchObject({ ...kept, stored: false, broken: 2, applied: true, state: { status: "open", readOnly: "failed" } });
    expect(result.after.body).toBe(result.before.body);
  });

  describe.each(["fails", "is cut off as the app is killed"])("their write %s at any of its steps", (how) => {
    it.each(PARTS)("all of it is stored or nothing, and Beta shows once (part %i of 8)", async (part) => {
      const kill = how !== "fails";
      const { steps } = await run(strict, twice, { at: "commit", times: 0 });
      expect(steps).toBeGreaterThan(8);
      for (const at of stepsOf(steps, part)) {
        const { before, after, ...result } = await run(strict, twice, { at, kill });
        expect({ at, broken: result.broken, page: result.page, recovered: result.recovered }).toEqual({ at, broken: 1, ...kept });
        if (result.stored) expect({ at, applied: result.applied, body: after.body === before.body }).toEqual({ at, applied: true, body: false });
        else expect({ at, ...after }).toEqual({ at, body: before.body, rows: without(twice && !kill, before.rows) });
        // Before the page applied the body, a failure leaves the body to a later download; after, the write is made again.
        if (!kill) expect({ at, stored: result.stored }).toEqual({ at, stored: result.applied });
      }
    });
  });
});
