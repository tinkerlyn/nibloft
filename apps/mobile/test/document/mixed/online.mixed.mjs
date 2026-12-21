import { expect, it, onTestFailed } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, seeded, tokens } from "./model.mjs";
import { expectOnceInOrder, runSeed } from "./expect.mjs";

const SEED = runSeed();

it(`both clients type in the same and in neighbouring paragraphs, online (seed ${SEED})`, async () => {
  onTestFailed(() => console.log(`Reproduce with NIBLOFT_MIXED_SEED=${SEED}`));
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
});
