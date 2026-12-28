import { expect, it } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";

// The browser's cursor and selection while someone else types before them in the same paragraph, which was edited before
// (apps/web/src/editor/remoteCursor.ts): from another browser, and from the iPad. The iPad's own caret is moved by its
// native view with each change it is given (`InputQueue.swift`, held by `InputQueueTests.swift`).

const TRIES = 50;

/** The browser with a page whose paragraph has been edited, so that the block names who did. */
async function setup() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Above"), paragraph("Start alpha beta"), paragraph("Below")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.typeAt("beta", "!");
  await tab.ready();
  return { w, ipad, pageId, pane, tab };
}

/** Someone else types `text` before "Start", over and over, and the browser goes on where it was. */
async function stays({ tab }, type) {
  let before = "";
  const slipped = [];
  for (let n = 0; n < TRIES; n++) {
    const selects = n % 5 === 4;
    if (selects) await tab.selectText("alpha", "alpha");
    else await tab.caret("alpha", false);
    const typed = `<${n}>`;
    await type(typed);
    await tab.waitFor(`${typed}Start`);
    before += typed;
    const expected = selects ? `${before}Start |alpha| beta!` : `${before}Start alpha| beta!`;
    const shown = await tab.selection();
    if (shown !== expected) slipped.push({ expected, shown });
  }
  expect(slipped).toEqual([]);
  await tab.caret("alpha", false);
  await type("last ");
  await tab.waitFor("last Start");
  await tab.page.keyboard.type(" mine");
  await tab.waitFor("last Start alpha mine beta!");
}

it("the browser's cursor stays in its place while another browser types before it", async () => {
  const world = await setup();
  const other = await (await world.w.freshWeb()).open(world.pageId);
  await stays(world, (text) => other.typeAt("Start", text, { before: true }));
  expect(world.w.web.errors).toEqual([]);
});

it("the browser's cursor stays in its place while the iPad types before it", async () => {
  const world = await setup();
  const { w, ipad, pane, pageId, tab } = world;
  await tab.ready();
  await stays(world, async (text) => {
    // The iPad reads what the browser typed, and sends its own, within the server's budget of requests.
    await w.advance(10_000);
    expect(pane.typeAt("Start", text, { before: true }).every(({ status }) => status === "applied")).toBe(true);
    await ipad.flush();
  });
  await tab.ready();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
});
