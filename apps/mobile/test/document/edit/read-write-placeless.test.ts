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
 * Typing whose place a body stored under the open page takes away (the edit README, "A body stored under an open page").
 * The iPad types "Mine " before "Mid line", unsent, and a browser joins Mid into "Alpha line", or deletes it. After the
 * join, the page's repair carries the typing along to the browser's copy; after the deletion nothing does, and it
 * becomes recovery text. Either is written with the body, or the body is not stored: these tests break that write at every
 * step, with a disk that fails and with an app that dies there, and then go on in every way the page can. A body that is
 * not stored leaves the page as if it had never come. A server without strict sends then hides the typing once it is
 * sent (the README, "A body stored under unsent rows", what stays lost); with strict sends it is always kept.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Act = "joins" | "deletes";
type Then = "open" | "closed" | "closed and opened" | "killed" | "killed there";

/** Fails the next write of a page's build, which reads the page. */
function failReload(d: Launch) {
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const seen = { failed: 0 };
  replica.write = (...args: unknown[]) => {
    if (seen.failed || !String(args[0]).includes("readSession")) return write(...args);
    seen.failed++;
    return Promise.reject(new Error("disk I/O error"));
  };
  return seen;
}

/** `fault`: where the write of the body breaks, or `none` when no body comes. `reload`: the page's next build fails too. */
async function run(strict: boolean, act: Act, then: Then, fault: Pick<BodyFault, "at" | "times"> | "none", reload = false) {
  const w = await world(cleanup, undefined, { strict });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha line", "Mid line"].map((line) => content.paragraph(null, line)),
    ),
  );
  let d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  save(() => {
    const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    if (act === "joins") first.insert(first.length, " Mid line");
    lines.delete(1, 1);
  });
  expect(a.insert(1, 0, "Mine ").status).toBe("applied");
  await d.settle();

  const seen = breakBodyWrite(d, { ...(fault === "none" ? { at: 0 } : fault), broken: then === "killed there" ? () => d.kill() : undefined });
  const failing = reload ? failReload(d) : undefined;
  const stored = fault !== "none" && (await d.download());
  await d.settle();
  if (failing) expect(failing.failed).toBe(1);
  // In the write of the body or not at all.
  const offered = await d.recovered();
  if (then.startsWith("closed")) a.close();
  else if (then.startsWith("killed")) {
    d.kill();
    d = await w.launch();
    d.open();
  } else if (reload) d.sessions.session("p")!.retry();
  if (then === "closed and opened") d.open();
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
  return { ...seen, stored, offered, page, recovered: await d.recovered(), rows: (await d.rows()).length };
}

describe.each([
  { strict: false, act: "joins" },
  { strict: true, act: "joins" },
  { strict: false, act: "deletes" },
  { strict: true, act: "deletes" },
] as const)("a browser $act the paragraph of unsent typing, and a body brings it (strict: $strict)", { timeout: 60_000 }, ({ strict, act }) => {
  const followed = { page: "Alpha line Mine Mid line", recovered: undefined, rows: 0 };
  const recovered = { page: "Alpha line", recovered: "Mine ", rows: 0 };
  const kept = act === "joins" ? followed : recovered;
  const ways = ["open", "closed", "closed and opened", "killed"] as const;
  /**
   * The end when the body is not stored: the typing kept, or without strict sends what it is when no body comes. While
   * the page stays open after a repair that was not stored, its rows wait for a read, and the typing is kept there too.
   */
  const without = async (then: Then) => {
    if (strict || (act === "joins" && then === "open")) return kept;
    const { page, recovered, rows } = await run(strict, act, then === "killed there" ? "killed" : then, "none");
    return { page, recovered, rows };
  };

  it.each(ways)("stored, then the page %s: the typing is kept, once", async (then) =>
    expect(await run(strict, act, then, { at: "commit", times: 0 })).toMatchObject({ ...kept, stored: true, offered: kept.recovered }),
  );

  it.each(ways)("their write fails twice, then the page %s: the typing is kept, once, or as if no body had come", async (then) =>
    expect(await run(strict, act, then, { at: "commit", times: 2 })).toMatchObject({ ...(await without(then)), stored: false, broken: 2, offered: undefined }),
  );

  it.each(ways)(
    "their write fails twice and the page's next build fails too, then the page %s: the typing is kept, once, or as if no body had come",
    async (then) =>
      expect(await run(strict, act, then, { at: "commit", times: 2 }, true)).toMatchObject({
        ...(await without(then)),
        stored: false,
        broken: 2,
        offered: undefined,
      }),
  );

  describe.each(["closed", "killed there"] as const)("their write breaks at any of its steps, then the page %s", (then) => {
    it.each(PARTS)("the typing is kept, once, or as if no body had come (part %i of 8)", async (part) => {
      const { steps } = await run(strict, act, "open", { at: "commit", times: 0 });
      expect(steps).toBeGreaterThan(8);
      const missed = await without(then);
      for (const at of stepsOf(steps, part)) {
        const result = await run(strict, act, then, { at });
        const end = result.stored ? { ...kept, offered: kept.recovered } : { ...missed, offered: undefined };
        expect({ at, ...result }).toMatchObject({ at, ...end, broken: 1 });
      }
    });
  });
});

/**
 * The person joins the paragraph they typed into with the one above, unsent, so the page holds a copy of their typing
 * beside a copy of the other line's text. A browser deletes the paragraph above, and the body with that comes under the
 * open page. Only with the body before at hand can the copy be followed back to the typing: the recovery text holds the
 * person's words, and not "Mid line".
 */
describe.each([false, true])("a browser deletes the paragraph the person joined their typing into (strict: %s)", (strict) => {
  it.each(["alone", "with the joined paragraph"])("%s: the typing is recovery text, without the text joined along", async (how) => {
    const w = await world(cleanup, undefined, { strict });
    const web = author(2);
    cleanup.push(async () => web.destroy());
    const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
    const save = (change: () => void) => {
      const before = Y.encodeStateVector(web.doc);
      web.doc.transact(change);
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    };
    save(() =>
      writeContent(
        lines,
        ["Top line", "Alpha line", "Mid line"].map((line) => content.paragraph(null, line)),
      ),
    );
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    d.setOnline(() => false);
    d.sendContext.online = () => false;
    expect(a.insert(2, 0, "Mine ").status).toBe("applied");
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[2]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    save(() => lines.delete(1, how === "alone" ? 1 : 2));
    expect(await d.download()).toBe(true);
    await d.settle();
    expect(await d.recovered()).toBe("Mine ");
    d.setOnline(() => true);
    d.sendContext.online = () => d.alive();
    for (let i = 0; i < 4; i++) {
      d.drafts.sender.resume();
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(paragraphs(w.server.doc("p")).join("|")).not.toContain("Mine");
    expect(await d.recovered()).toBe("Mine ");
    expect(await d.rows()).toEqual([]);
  });
});
