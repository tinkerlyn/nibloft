import type { DocumentInputHandle } from "./DocumentInput";
import type { FixtureDocument } from "./fixtureModel";
import { runCommandCheck } from "./prototypeCommandCheck";
import { at, blockText, type BatchMember, type InputEvent, type Patch, type Selection } from "./protocol";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const selection = (block: string, from: number, to = from): Selection => ({ from: { block, offset: from }, to: { block, offset: to } });

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const batches = (events: readonly InputEvent[]) => events.flatMap((event) => (event.type === "edits" ? [event.edits] : []));
const members = (events: readonly InputEvent[]): BatchMember[] => batches(events).flat();

export async function runPrototypeCheck(
  input: DocumentInputHandle,
  model: FixtureDocument,
  deliver: (patch: Patch) => Promise<void>,
  events: InputEvent[],
  onNextEdit: (patch: () => Patch | undefined) => void,
  setReadOnly: (value: boolean) => Promise<void>,
) {
  const cases: string[] = [];
  const step = (type: string, other = {}) => input.checkStep({ type, ...other });
  const inspect = (extra = {}) => step("inspect", { expectedText: model.project().blocks.map(blockText).join("\n"), ...extra });
  const remote = async (block: string, from: number, to: number, text: string) => {
    const patch = model.remoteText(block, { from, to }, text);
    check(patch, "The fixture refused the scripted remote edit");
    await deliver(patch);
  };
  const drain = async (match: (state: Awaited<ReturnType<typeof step>>) => boolean) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const current = await inspect();
      if (current.revision === model.project().revision && current.matchesExpectedText && match(current)) return current;
      await sleep(20);
    }
    const current = await inspect();
    throw new Error(
      `The view did not converge at revision ${current.revision}/${model.project().revision} (selection ${JSON.stringify(current.selection)}, text: ${current.matchesExpectedText})`,
    );
  };
  const intro = () => blockText(model.project().blocks.find((block) => block.ref === "intro")!);
  await drain(() => true);
  await step("focus");
  const state = await step("mapping");
  check(state.textKit2, "UITextView fell back from TextKit 2");
  cases.push("UTF-16 caret and cross-block selection round trips in UITextView");
  await step("accessibility");
  cases.push("The body, cards, the divider, inline atoms and checkboxes expose accessibility labels");

  for (const candidate of ["👩🏽‍🚀", "日本語"]) {
    for (const where of ["before", "after", "overlap"] as const) {
      await remote("intro", 0, intro().length, "aa INPUT zz");
      await step("select", { selection: selection("intro", 3, 8) });
      const since = events.length;
      const partial = await step("mark", { text: candidate === "日本語" ? "にほん" : "👩" });
      check(partial.marked, "UIKit did not retain the provisional candidate");
      await step("mark", { text: candidate });
      if (where === "before") await remote("intro", 0, 0, "R ");
      else if (where === "after") await remote("intro", 11, 11, " R");
      else await remote("intro", 4, 6, "R");
      const composing = await inspect({ candidate });
      check(composing.marked && composing.candidateVisible && composing.revision < model.project().revision, "Remote edit interrupted composition");
      check(!members(events.slice(since)).length, "Provisional text escaped to the fixture");
      await step("commit");
      const result = where === "before" ? `R aa ${candidate} zz` : where === "after" ? `aa ${candidate} zz R` : `aa ${candidate}IRUT zz`;
      await drain((display) => !display.marked && intro() === result);
      check(members(events.slice(since)).length === 1, "The candidate committed more than once");
      cases.push(`${candidate === "日本語" ? "CJK" : "Emoji"} marked-text commit with a remote patch ${where}`);
    }
  }

  await remote("intro", 0, intro().length, "teh path");
  await step("select", { selection: selection("intro", 3) });
  await step("replace", { selection: selection("intro", 0, 3), text: "the" });
  await drain(() => intro() === "the path");
  check(members(events).at(-1)?.edit.type === "replace", "Autocorrect did not send a replace intent");
  cases.push("Autocorrect-style UITextInput replacement");

  const quote = model.project().blocks.find((block) => block.ref === "quote")!;
  await step("select", { selection: at({ block: "quote", offset: blockText(quote).length }) });
  const visited = new Set<string>();
  for (let index = 0; index < 6; index++) {
    const moved = await step("move");
    if (moved.selection) visited.add(moved.selection.from.block);
    if (moved.selection?.from.block === "heading-small") break;
  }
  check(visited.has("heading-small"), "UIKit movement did not pass the atomic blocks");
  await step("select", { selection: selection("heading-small", 0) });
  const revision = model.project().revision;
  const beforeRefusal = events.length;
  await step("backspace");
  await drain(() => events.slice(beforeRefusal).some((event) => event.type === "refused" && event.reason === "protected"));
  check(model.project().revision === revision, "An opaque block was deleted");
  cases.push("UIKit movement across blocks and local refusal before an opaque block");

  const mixed = "👩🏽‍🚀é雨";
  await remote("intro", 0, intro().length, mixed);
  await step("select", { selection: selection("intro", mixed.length) });
  for (const remaining of ["👩🏽‍🚀é", "👩🏽‍🚀", ""]) {
    await step("backspace");
    await drain((display) => intro() === remaining && display.selection?.from.offset === remaining.length);
  }
  cases.push("Backspace removes CJK, a combining-mark cluster and a ZWJ emoji one grapheme at a time");

  await remote("intro", 0, intro().length, "start ");
  await step("select", { selection: selection("intro", 6) });
  const typingEvents = events.length;
  onNextEdit(() => model.remoteText("intro", { from: 0, to: 0 }, "R "));
  const typed = "abcde fgh";
  await step("type", { text: typed });
  await drain(
    (display) =>
      intro() === `R start ${typed}` &&
      display.selection?.from.block === "intro" &&
      display.selection.from.offset === `R start ${typed}`.length &&
      events.slice(typingEvents).filter((event) => event.type === "timing").length >= typed.length,
  );
  const burstBatches = batches(events.slice(typingEvents)).map((batch) => batch.length);
  const burst = { ...timingStats(events.slice(typingEvents)), batches: burstBatches };
  cases.push("Rapid typing with an in-flight stale revision, final text and caret match");
  check(burstBatches.length <= 3 && Math.max(...burstBatches) >= typed.length - 1, `The burst was not batched: ${JSON.stringify(burstBatches)}`);
  cases.push("Keys typed while a batch is in flight are sent together in the next batch");

  // The first key is refused twice as stale, so the backspace that would have removed it must not remove the space.
  await remote("intro", 0, intro().length, "start ");
  await step("select", { selection: selection("intro", 6) });
  const dependentEvents = events.length;
  const rearm = (times: number) =>
    onNextEdit(() => {
      if (times > 1) rearm(times - 1);
      return model.remoteText("intro", { from: 0, to: 0 }, "R ");
    });
  rearm(2);
  await step("type", { text: "x\u0008" });
  await drain(
    () =>
      intro() === "R R start " &&
      events.slice(dependentEvents).some((event) => event.type === "refused" && event.reason === "conflict") &&
      events.slice(dependentEvents).some((event) => event.type === "refused" && event.reason === "stale"),
  );
  cases.push("A backspace computed from a refused key is refused as a conflict");

  const pacedEvents = events.length;
  for (const letter of " paced input") {
    const since = events.length;
    const target = intro() + letter;
    await step("type", { text: letter });
    await drain(() => intro() === target && events.slice(since).some((event) => event.type === "timing"));
  }
  cases.push(...(await runCommandCheck({ model, events, step, drain, remote, setReadOnly })));
  await step("blur");
  return { cases, latency: { paced: timingStats(events.slice(pacedEvents)), burst } };
}

function timingStats(events: readonly InputEvent[]) {
  const inOrderMs = events.flatMap((event) => (event.type === "timing" ? [event.milliseconds] : []));
  const samplesMs = [...inOrderMs].sort((a, b) => a - b);
  const count = samplesMs.length;
  check(count > 0 && samplesMs.every((ms) => Number.isFinite(ms) && ms > 0), "Invalid display timing sample");
  return { count, p50Ms: samplesMs[Math.ceil(count / 2) - 1], p95Ms: samplesMs[Math.ceil(count * 0.95) - 1], samplesMs, inOrderMs };
}
