import type { DocumentInputHandle } from "./DocumentInput";
import { longDocument } from "./longDocument";
import { runBurstCheck } from "./prototypeBurstCheck";
import { runCommandCheck } from "./prototypeCommandCheck";
import { batches, check, members, selection, sleep, timingStats } from "./prototypeCheckTools";
import type { ContentNode } from "./prototypeDocument";
import { runLongCheck } from "./prototypeLongCheck";
import { at, blockText, type Block, type Delivery, type InputEvent, type Snapshot, type Span } from "./protocol";

/**
 * The Document the check edits. Blocks are named by their `blockId`, since the model's refs change when a block is
 * recreated; a display ref is accepted wherever a name is.
 */
export interface CheckModel {
  project(): Snapshot;
  ref(name: string): string | undefined;
  block(name: string): Block | undefined;
  after(name: string): Block | undefined;
  /** A collaborator's edit, applied by the second peer and delivered as a remote patch. */
  remoteText(name: string, range: Span, text: string): boolean;
  /** A collaborator's edit made now; the returned function delivers its update. */
  prepareRemote(name: string, range: Span, text: string): () => void;
}

/** What the prototype screen gives the scripted check. Input and model are read again after `load` mounts a new Document. */
export interface CheckHarness {
  input(): DocumentInputHandle;
  model(): CheckModel;
  /** Resolves once the view has taken every delivery sent so far. */
  delivered(): Promise<void>;
  events: InputEvent[];
  deliveries: Delivery[];
  onNextEdit(run: () => void): void;
  setReadOnly(value: boolean): Promise<void>;
  load(body: readonly ContentNode[]): Promise<void>;
}

export async function runPrototypeCheck(harness: CheckHarness) {
  const input = harness.input();
  const model = harness.model();
  const { events, deliveries, onNextEdit, setReadOnly } = harness;
  const cases: string[] = [];
  const step = (type: string, other = {}) => input.checkStep({ type, ...other });
  const ref = (name: string) => {
    const found = model.ref(name);
    check(found, `No block named ${name}`);
    return found;
  };
  const inspect = (extra = {}) => step("inspect", { expectedText: model.project().blocks.map(blockText).join("\n"), ...extra });
  const remote = async (block: string, from: number, to: number, text: string) => {
    check(model.remoteText(block, { from, to }, text), "The peer's model refused the scripted remote edit");
    await harness.delivered();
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
  const intro = () => blockText(model.block("intro")!);
  // The check can start before UIKit gives the view its frame, and the gutter is drawn only for what fits in it.
  await drain((current) => current.height > 0);
  await step("focus");
  const state = await step("mapping");
  check(state.textKit2, "UITextView fell back from TextKit 2");
  cases.push("UTF-16 caret and cross-block selection round trips in UITextView");
  await step("accessibility");
  cases.push("The body, cards, the divider, inline atoms and checkboxes expose accessibility labels");

  for (const candidate of ["👩🏽‍🚀", "日本語"]) {
    for (const where of ["before", "after", "overlap"] as const) {
      await remote("intro", 0, intro().length, "aa INPUT zz");
      await step("select", { selection: selection(ref("intro"), 3, 8) });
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
  await step("select", { selection: selection(ref("intro"), 3) });
  await step("replace", { selection: selection(ref("intro"), 0, 3), text: "the" });
  await drain(() => intro() === "the path");
  check(members(events).at(-1)?.edit.type === "replace", "Autocorrect did not send a replace intent");
  cases.push("Autocorrect-style UITextInput replacement");

  const quote = model.block("quote")!;
  await step("select", { selection: at({ block: quote.ref, offset: blockText(quote).length }) });
  const visited = new Set<string>();
  for (let index = 0; index < 6; index++) {
    const moved = await step("move");
    if (moved.selection) visited.add(moved.selection.from.block);
    if (moved.selection?.from.block === ref("heading-small")) break;
  }
  check(visited.has(ref("heading-small")), "UIKit movement did not pass the atomic blocks");
  await step("select", { selection: selection(ref("heading-small"), 0) });
  const revision = model.project().revision;
  const beforeRefusal = events.length;
  await step("backspace");
  await drain(() => events.slice(beforeRefusal).some((event) => event.type === "refused" && event.reason === "protected"));
  check(model.project().revision === revision, "An opaque block was deleted");
  cases.push("UIKit movement across blocks and local refusal before an opaque block");

  const mixed = "👩🏽‍🚀é雨";
  await remote("intro", 0, intro().length, mixed);
  await step("select", { selection: selection(ref("intro"), mixed.length) });
  for (const remaining of ["👩🏽‍🚀é", "👩🏽‍🚀", ""]) {
    await step("backspace");
    await drain((display) => intro() === remaining && display.selection?.from.offset === remaining.length);
  }
  cases.push("Backspace removes CJK, a combining-mark cluster and a ZWJ emoji one grapheme at a time");

  await remote("intro", 0, intro().length, "start ");
  await step("select", { selection: selection(ref("intro"), 6) });
  const typingEvents = events.length;
  // The collaborator's update is made before the keys and arrives while the first key is in flight.
  onNextEdit(model.prepareRemote("intro", { from: 0, to: 0 }, "R "));
  const typed = "abcde fgh";
  await step("type", { text: typed });
  await drain(
    (display) =>
      intro() === `R start ${typed}` &&
      display.selection?.from.block === ref("intro") &&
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
  await step("select", { selection: selection(ref("intro"), 6) });
  const dependentEvents = events.length;
  const rearm = (times: number) => {
    const deliver = model.prepareRemote("intro", { from: 0, to: 0 }, "R ");
    onNextEdit(() => {
      deliver();
      if (times > 1) rearm(times - 1);
    });
  };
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
  const paced = timingStats(events.slice(pacedEvents));
  cases.push(...(await runCommandCheck({ model, events, deliveries, step, drain, remote, setReadOnly })));
  await step("blur");
  cases.push(...(await runBurstCheck(harness)));

  await harness.load(longDocument());
  const long = await runLongCheck(harness);
  cases.push(...long.cases);
  return { cases, latency: { paced, burst, long: long.latency }, decorations: long.decorations };
}
