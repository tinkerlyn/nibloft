import { expect, it, onTestFailed } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, seeded, shown, tokens } from "./model.mjs";
import { expectOnceInOrder, runSeed } from "./expect.mjs";

const SEED = runSeed();

/** Runs `assertions`, adding the seed and how to rerun with it to the message of whatever fails. */
async function withSeed(assertions) {
  try {
    await assertions();
  } catch (error) {
    if (error instanceof Error) error.message += `\nSeed ${SEED}: rerun with NIBLOFT_MIXED_SEED=${SEED}`;
    throw error;
  }
}

it("both clients type in the same and in neighbouring paragraphs, online, in a seeded random order", () => withSeed(interleave));

async function interleave() {
  onTestFailed(() => console.log(`Seed ${SEED}: rerun with NIBLOFT_MIXED_SEED=${SEED}`));
  const random = seeded(SEED);
  const w = await mixedWorld();
  const ipad = await w.device();
  const anchors = ["Alpha", "Beta", "Gamma"];
  const pageId = await w.page(
    anchors.map((word) => paragraph(`${word} line`)),
    ipad,
  );
  const pane = ipad.open(pageId);
  await ipad.settle();
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  expect(pane.text()).toEqual(["Alpha line", "Beta line", "Gamma line"]);
  const tab = await w.web.open(pageId);

  // Each client types its next token right after its previous one in a paragraph, so its tokens must end in the
  // order typed. Paragraphs are drawn at random: often the same one as the other client, else a neighbour.
  const chains = { web: anchors.map((word) => [word]), ipad: anchors.map((word) => [word]) };
  const next = { web: tokens(random, "w"), ipad: tokens(random, "i") };
  const steps = [];
  for (let step = 0; step < 18; step++) {
    const roll = random();
    const index = Math.floor(random() * anchors.length);
    if (roll < 0.36) {
      const token = next.web();
      steps.push(`web types ${token} in paragraph ${index}`);
      await tab.typeAt(chains.web[index].at(-1), ` ${token}`);
      chains.web[index].push(token);
    } else if (roll < 0.72) {
      const token = next.ipad();
      steps.push(`iPad types ${token} in paragraph ${index}`);
      const acks = pane.typeAt(chains.ipad[index].at(-1), ` ${token}`);
      expect(
        acks.every(({ status }) => status === "applied"),
        JSON.stringify(acks),
      ).toBe(true);
      chains.ipad[index].push(token);
    } else if (roll < 0.86) {
      steps.push("iPad's sender runs");
      await w.advance(2_000);
      await ipad.settle();
    } else {
      steps.push("iPad probes");
      await ipad.poll();
    }
  }
  onTestFailed(() => console.log(steps.join("\n")));
  if (process.env.NIBLOFT_MIXED_EVENTS) console.log(steps.join("\n"));

  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  const all = { web: chains.web.map((chain) => chain.slice(1)), ipad: chains.ipad.map((chain) => chain.slice(1)) };
  expectOnceInOrder(texts, [...all.web, ...all.ipad]);
  // Converged: the same body everywhere, and the browser drew what its document holds.
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(texts.stored).toBe(texts.server);
  expect(texts.replica).toBe(texts.server);
  expect(texts.ipadDisplay).toBe(texts.server.trimEnd());
  expect(await tab.xml()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  expect(ipad.documents.get(pageId)().getXmlFragment("default").toString()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  // Nothing typed was lost on the way.
  expect(count(texts.server, " ")).toBe(anchors.length * 1 + all.web.flat().length + all.ipad.flat().length);
  expect(w.web.errors).toEqual([]);
}

/** The iPad types and sends a word; the browser then types where `browserAt` says; the iPad pulls it. */
async function typedThenRemote(lines, browserAt) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page(lines.map(paragraph), ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  expect(pane.typeAt("base", " iundoword").every(({ status }) => status === "applied")).toBe(true);
  await ipad.flush();
  await tab.waitFor("iundoword");
  await browserAt(tab);
  await w.waitStored(pageId, ["wkeepword", "wotherword"]);
  await ipad.poll();
  return { w, ipad, pageId, pane, tab };
}

it("undoes only the iPad's own typing after the browser typed in another paragraph", async () => {
  const { w, ipad, pageId, pane, tab } = await typedThenRemote(["Undo base line", "Other paragraph"], async (tab) => {
    await tab.typeAt("Other", " wkeepword");
    await tab.typeAt("paragraph", " wotherword");
  });
  expect(pane.text()).toEqual(["Undo base iundoword line", "Other wkeepword paragraph wotherword"]);
  expect(pane.batch([{ type: "undo" }])).toEqual([expect.objectContaining({ status: "applied" })]);
  expect(pane.text()).toEqual(["Undo base line", "Other wkeepword paragraph wotherword"]);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  for (const [side, text] of Object.entries(texts)) expect(count(text, "iundoword"), `iundoword in ${side}`).toBe(0);
  expectOnceInOrder(texts, [["Undo base", "line", "Other", "wkeepword", "paragraph", "wotherword"]]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(w.web.errors).toEqual([]);
});

// Undo across a remote change to the same block is not supported yet (README, Undo: "Remote changes", and "Not yet
// supported"): the browser's typing stamps the paragraph's edit attributes, which clears the iPad's undo stacks. What
// must hold meanwhile: the undo is refused and nothing changes on any side.
it("refuses to undo the iPad's typing after the browser typed in the same paragraph, and changes nothing", async () => {
  const { w, ipad, pageId, pane, tab } = await typedThenRemote(["Undo base line"], async (tab) => {
    await tab.typeAt("iundoword", " wkeepword");
    await tab.typeAt("line", " wotherword");
  });
  expect(pane.text()).toEqual(["Undo base iundoword wkeepword line wotherword"]);
  expect(pane.batch([{ type: "undo" }])).toEqual([expect.objectContaining({ status: "refused", reason: "undo-unavailable" })]);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["Undo base", "iundoword", "wkeepword", "line", "wotherword"]]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(w.web.errors).toEqual([]);
});

// The iPad's Enter in one item of a numbered list, then the browser typing in another. Content stored through the server's
// API can lack attributes that the web's schema gives a default; the browser writes them when it draws the block again.
// For the iPad that is somebody else's change to the list its Enter changed, and clears the undo. A list the browser wrote
// has them, and the undo stays.
it.each([
  ["stored through the API without its start: refused, nothing changes", true],
  ["written by the browser: undone", false],
])(
  'known difference (README, Known differences from the web: "Missing default attributes"): undo of the iPad\'s Enter after the browser typed in another item of a numbered list %s',
  async (_, throughApi) => {
    const item = (text) => ({ type: "listItem", content: [paragraph(text)] });
    const content = [{ type: "orderedList", content: [item("first line"), item("second")] }, paragraph("last")];
    const w = await mixedWorld();
    const ipad = await w.device();
    const pageId = await w.page(throughApi ? content : [], ipad);
    const pane = ipad.open(pageId);
    await ipad.settle();
    const tab = await w.web.open(pageId);
    if (!throughApi) await tab.setContent({ type: "doc", content });
    await w.converge(pageId, ipad, tab);
    const start = () => w.serverDoc(pageId).getXmlFragment("default").get(0).getAttribute("start");
    expect(start()).toBe(throughApi ? undefined : 1);
    expect(pane.splitAt("first").every(({ status }) => status === "applied")).toBe(true);
    await w.converge(pageId, ipad, tab);
    await tab.typeAt("second", " wword");
    await w.converge(pageId, ipad, tab);
    expect(start()).toBe(1);
    const [{ status, reason }] = pane.batch([{ type: "undo" }]);
    expect(reason ?? status).toBe(throughApi ? "undo-unavailable" : "applied");
    const ends = throughApi
      ? ["ordered @0 1.: first", "ordered @0 2.:  line", "ordered @0 3.: second wword", "paragraph: last"]
      : ["ordered @0 1.: first line", "ordered @0 2.: second wword", "paragraph: last"];
    expect(shown(pane.blocks())).toEqual(ends);
    await w.converge(pageId, ipad, tab);
    const texts = await w.observe(pageId, ipad, pane, tab);
    expectOnceInOrder(texts, [["first", "line", "second", "wword", "last"]]);
    expect(texts.browser).toBe(texts.server);
    expect(texts.ipadModel).toBe(texts.server);
    expect(w.web.errors).toEqual([]);
  },
);
