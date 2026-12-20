import type { CheckState } from "./DocumentInput";
import { longDocumentLast, longDocumentMiddle } from "./longDocument";
import type { CheckHarness } from "./prototypeCheck";
import { batches, check, selection, sleep, timingStats } from "./prototypeCheckTools";
import { blockText, type InputEvent } from "./protocol";

/** Views the gutter may keep alive: what a screen and TextKit's overdraw hold, far below the Document's 5,000 items. */
const decorationLimit = 300;

const timings = (events: readonly InputEvent[]) => events.filter((event) => event.type === "timing").length;

/**
 * Typing and scrolling in a Document with one 5,000-item list. Each inspection compares only the edited block, so the
 * check itself does not walk the Document while it measures.
 */
export async function runLongCheck(harness: CheckHarness) {
  const input = harness.input();
  const model = harness.model();
  const { events, onNextEdit } = harness;
  const cases: string[] = [];
  const step = (type: string, other = {}) => input.checkStep({ type, ...other });
  const name = longDocumentMiddle;
  const text = () => blockText(model.block(name)!);
  const settle = async (match: (state: CheckState) => boolean = () => true) => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const expectedText = text();
      const current = await step("inspect", { block: model.ref(name), expectedText }).catch(() => undefined);
      if (current && current.revision === model.project().revision && current.matchesBlockText && match(current)) return current;
      await sleep(20);
    }
    throw new Error(`The long Document did not converge at revision ${model.project().revision}`);
  };
  // Waits on the events JavaScript has received, without calling into the view: an inspection is a synchronous call that
  // holds the JavaScript thread until the main thread is free, which would delay the very events being timed.
  const waitForEvents = async (done: () => boolean) => {
    for (let attempt = 0; attempt < 1_000 && !done(); attempt++) await sleep(5);
  };
  // TextKit 2 estimates the height of text it has not laid out, so a jump lands near the target and UIKit corrects it
  // over the next frames: repeat it until the target is in the viewport.
  const until = async (type: string, other: object, done: (state: CheckState) => boolean) => {
    let state = await step(type, other);
    for (let attempt = 0; attempt < 30 && !done(state); attempt++) {
      await sleep(50);
      state = await step(type, other);
    }
    return state;
  };
  const blockCount = model.project().blocks.length;
  check(blockCount > 5_000, "The long Document is missing");
  await settle((state) => state.height > 0);
  // The input for the long Document is a new view: its first layout pass can come after the first inspection.
  const atTop = await until("scrollTo", { fraction: 0 }, (state) => state.decorations > 0);
  check(atTop.decorations > 0 && atTop.decorations <= decorationLimit, `${atTop.decorations} gutter views at the top`);

  await step("focus");
  const ref = model.ref(name)!;
  await step("select", { selection: selection(ref, text().length) });
  const revealed = await until("reveal", { block: ref }, (state) => state.blockDecorated);
  check(
    revealed.blockDecorated,
    `The item typed into has no marker or checkbox drawn (viewport ${JSON.stringify(revealed.viewport)}, item ${JSON.stringify(revealed.blockRange)}, offset ${revealed.contentOffset}, ${revealed.decorations} views)`,
  );
  const pacedEvents = events.length;
  for (const letter of " paced input") {
    const since = events.length;
    const target = text() + letter;
    await step("type", { text: letter });
    await waitForEvents(() => timings(events.slice(since)) > 0);
    await settle(() => text() === target && timings(events.slice(since)) > 0);
  }
  const paced = timingStats(events.slice(pacedEvents));
  cases.push("Paced typing in the middle of a 5,000-item list");

  const before = text();
  const burstEvents = events.length;
  onNextEdit(model.prepareRemote(name, { from: 0, to: 0 }, "R "));
  const typed = "abcde fgh";
  await step("type", { text: typed });
  await waitForEvents(() => timings(events.slice(burstEvents)) >= typed.length);
  await settle(() => text() === `R ${before}${typed}` && timings(events.slice(burstEvents)) >= typed.length);
  const burstBatches = batches(events.slice(burstEvents)).map((batch) => batch.length);
  check(burstBatches.length <= 3 && Math.max(...burstBatches) >= typed.length - 1, `The burst was not batched: ${JSON.stringify(burstBatches)}`);
  const burst = { ...timingStats(events.slice(burstEvents)), batches: burstBatches };
  const middle = await step("inspect");
  cases.push("A nine-key burst in the middle of a 5,000-item list goes out together");

  const samples: number[] = [atTop.decorations, revealed.decorations, middle.decorations];
  for (let tenth = 0; tenth <= 10; tenth++) {
    const state =
      tenth === 10
        ? await until("scrollTo", { fraction: 1, block: model.ref(longDocumentLast) }, (current) => current.blockDecorated)
        : await step("scrollTo", { fraction: tenth / 10 });
    samples.push(state.decorations);
    check(state.decorations > 0, `No gutter views at ${tenth * 10} %`);
    if (tenth === 10) check(state.blockDecorated, "The last item has no marker drawn after scrolling to the end");
  }
  const max = Math.max(...samples);
  check(max <= decorationLimit, `${max} gutter views alive while scrolling ${blockCount} blocks`);
  cases.push(`Scrolling top to bottom keeps at most ${max} gutter views alive for ${blockCount} blocks`);
  await step("blur");
  return { cases, latency: { paced, burst }, decorations: { blocks: blockCount, max, samples } };
}
