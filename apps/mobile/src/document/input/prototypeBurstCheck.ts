import type { CheckHarness } from "./prototypeCheck";
import { check, selection, sleep } from "./prototypeCheckTools";
import { sampleDocument } from "./sampleDocument";
import { blockText } from "./protocol";

const openings = 10;
const burst = "red tent";

/**
 * The first burst after a page opens, at full speed, in a newly mounted view each time. The first letters are typed at
 * once; the rest wait with the keyboard, which finishes them while the view moves its own caret (`waitingKeys`). A
 * single opening passes by luck when no key happens to wait, so this one makes every key after the first ones do so.
 */
export async function runBurstCheck(harness: CheckHarness) {
  for (let opening = 0; opening < openings; opening++) {
    await harness.load(sampleDocument);
    const input = harness.input();
    const model = harness.model();
    const step = (type: string, other = {}) => input.checkStep({ type, ...other });
    const inspect = () => step("inspect", { expectedText: model.project().blocks.map(blockText).join("\n") });
    const settle = async (match: (state: Awaited<ReturnType<typeof step>>) => boolean) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (match(await inspect())) return true;
        await sleep(20);
      }
      return false;
    };
    check(await settle((state) => state.height > 0), "The new view was not laid out");
    await step("focus");
    const block = model.block("intro")!;
    const before = blockText(block);
    const at = opening % 2 ? before.length : 2;
    const typed = opening % 3;
    await step("select", { selection: selection(block.ref, at) });
    await step("waitingKeys", { text: burst.slice(typed + 1) });
    await step("type", { text: burst.slice(0, typed + 1) });
    const expected = before.slice(0, at) + burst + before.slice(at);
    const ends = at + burst.length;
    const right = await settle(
      ({ matchesExpectedText, selection: caret }) =>
        matchesExpectedText &&
        blockText(model.block("intro")!) === expected &&
        caret?.from.block === block.ref &&
        caret.from.offset === ends &&
        caret.to.offset === ends,
    );
    const state = await inspect();
    check(
      right,
      `Opening ${opening + 1}: "${blockText(model.block("intro")!)}", not "${expected}" (on display: ${state.matchesExpectedText}, caret ${JSON.stringify(state.selection)})`,
    );
    await step("blur");
  }
  return [`The first burst after opening a page, ${openings} times, with keys the keyboard finishes as the caret moves`];
}
