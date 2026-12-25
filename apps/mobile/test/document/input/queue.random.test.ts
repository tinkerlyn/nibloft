import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { applyPatch, blockText, type Delivery, type Snapshot } from "../../../src/document/input/protocol";
import { content } from "../../../src/document/input/prototypeDocument";
import { createEditingContext } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { hasSwift } from "../../ink/swift";
import { contentDocument, describeOptions } from "../edit/helpers";
import { startInput, type InputAnswer } from "./swift";

/**
 * The input's queue as the iPad runs it (Swift) and the real controller, with someone else typing in the same Document,
 * in a random order: what the person does, what the others do and what travels between the view and the controller, each
 * way in order but arbitrarily late. What must hold is the conflict rule: **an edit over several blocks never takes away
 * a word that was not on the screen when the person asked for it.**
 */

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const RUNS = Number(process.env.QUEUE_RUNS ?? 40);
const STEPS = 150;

function randomOf(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { below: (count: number) => Math.floor(next() * count), chance: (part: number) => next() < part };
}

describe.skipIf(!hasSwift())("the input's queue with a real Document", () => {
  let input: ReturnType<typeof startInput>;
  const ask = (command: object) => input.ask(command);
  beforeAll(() => {
    input = startInput();
  }, 120_000);
  afterAll(() => input.stop());

  it("no edit over several blocks takes away a word the person had not seen", { timeout: 120_000 }, async () => {
    const seen = { made: 0, refused: 0, taken: 0 };
    for (let seed = 1; seed <= RUNS; seed++) await run(seed, seen);
    if (process.env.QUEUE_RUNS) process.stdout.write(`${JSON.stringify(seen)}\n`);
    // The runs do meet both ends: edits made that take seen words away, and edits refused for a change.
    expect(seen.made).toBeGreaterThan(RUNS * 3);
    expect(seen.refused).toBeGreaterThan(RUNS);
    expect(seen.taken).toBeGreaterThan(RUNS);
  });

  async function run(seed: number, seen: Record<"made" | "refused" | "taken", number>) {
    const random = randomOf(seed);
    const items = ["four", "five"].map((line) => node("listItem", {}, p(line)));
    const doc = contentDocument([p("one"), p("two two"), node("horizontalRule"), p("three"), node("bulletList", {}, ...items), p("six"), p("seven")]);
    const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true });
    const toView: Delivery[] = [];
    const toModel: { answer: InputAnswer }[] = [];
    const attempts: { sequences: readonly number[]; accepted: boolean; after: string }[] = [];
    const body = () => context.doc.getXmlFragment(DOCUMENT_FIELD).toJSON();
    const controller = new DocumentController(context, {
      attempted: (sequences, accepted) => void attempts.push({ sequences, accepted, after: body() }),
      describe: documentDescriber(() => context.doc, describeOptions),
      schedule: () => () => {},
      send: (delivery) => void toView.push(delivery),
    });
    const peer = new Y.Doc();
    peer.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(peer, context.encodeReleased());
    context.onUpdate((update) => Y.applyUpdate(peer, update, "iPad"));
    peer.on("update", (update: Uint8Array, origin: unknown) => origin !== "iPad" && Y.applyUpdate(context.doc, update, "peer"));

    // What the person sees, by the display's own patches; and what they saw at each time they asked for something.
    let view: Snapshot = controller.snapshot();
    const shown = new Map<number, string>();
    const screen = () => view.blocks.map(blockText).join("\n");
    const log: string[] = [];
    const heard = (answer: InputAnswer, what: string) => {
      log.push(`${what}${answer.refusals.length ? `: refused ${answer.refusals}` : ""}`);
      seen.refused += answer.refusals.filter((reason) => reason === "changed").length;
      if (answer.edits.length) toModel.push({ answer });
      return answer;
    };
    let last = heard(await ask({ snapshot: view, time: 0 }), "open");
    let words = 0;

    const person = async (time: number) => {
      const place = () => {
        const { ref, ...block } = view.blocks[random.below(view.blocks.length)];
        return { block: ref, offset: random.below(blockText({ ref, ...block }).length + 1) };
      };
      if (random.chance(!last.selection || last.selection.from.block === last.selection.to.block ? 0.8 : 0.2)) {
        const ends = [place(), place()];
        const order = ({ block, offset }: (typeof ends)[number]) => view.blocks.findIndex(({ ref }) => ref === block) * 1e6 + offset;
        const [from, to] = random.chance(0.15) ? [ends[0], ends[0]] : ends.sort((a, b) => order(a) - order(b));
        last = heard(await ask({ select: { from, to }, time }), `select ${JSON.stringify([from.offset, to.offset])}`);
      }
      const action = [{ action: "backward" }, { action: "text", text: "k" }, { action: "paste", text: "a\nb" }, { action: "undo" }][random.below(10) % 4];
      for (let key = random.chance(0.3) ? 3 : 1; key > 0; key--) {
        shown.set(time, screen());
        last = heard(await ask({ ...action, time }), `${action.action} at ${time}`);
      }
    };
    /** Someone else types a word in a line, or in a new one: one character that nothing else writes, so that no edit takes half of it. */
    const others = () => {
      const fragment = peer.getXmlFragment(DOCUMENT_FIELD);
      const word = String.fromCharCode(0x4e00 + words++);
      const lines: Y.XmlElement[] = [];
      const collect = (parent: Y.XmlFragment | Y.XmlElement) => {
        for (const child of parent.toArray()) if (child instanceof Y.XmlElement) child.nodeName === "paragraph" ? lines.push(child) : collect(child);
      };
      collect(fragment);
      const line = lines[random.below(lines.length)];
      if (random.chance(0.15)) {
        const added = new Y.XmlElement("paragraph");
        added.insert(0, [new Y.XmlText(word)]);
        fragment.insert(random.below(fragment.length + 1), [added]);
      } else {
        const inner = line.get(0);
        if (inner instanceof Y.XmlText) inner.insert(random.below(inner.length + 1), word);
        else line.insert(0, [new Y.XmlText(word)]);
      }
      log.push(`others: ${word}`);
    };
    /** The controller takes one batch. Words that go must have been on the screen when the edit that takes them was asked for. */
    const model = () => {
      const { answer } = toModel.shift()!;
      const member = answer.edits.at(-1)!;
      const { edit } = member;
      const across = "range" in edit && edit.range.from.block !== edit.range.to.block;
      const start = body();
      const from = toView.length;
      attempts.length = 0;
      controller.receive({ type: "edits", revision: answer.revision, edits: answer.edits });
      const acks = toView.slice(from).flatMap((delivery) => (delivery.type === "acks" ? delivery.acks : []));
      log.push(`model: ${answer.edits.map(({ edit }) => edit.type)} ${acks.map((ack) => (ack.status === "refused" ? ack.reason : "applied"))}`);
      const own = attempts.findIndex(({ sequences }) => sequences.includes(member.sequence));
      if (!across || !attempts[own]?.accepted) return;
      seen.made++;
      // The edit over several blocks alone: an edit in one block before it in the batch follows its own rule.
      const before = attempts[own - 1]?.after ?? start;
      const { after } = attempts[own];
      const gone = [...(before.match(/[\u4e00-\u9fff]/gu) ?? [])].filter((word) => !after.includes(word));
      seen.taken += gone.length;
      const saw = shown.get(answer.asked.at(-1)!)!;
      for (const word of gone) if (!saw.includes(word)) throw new Error(`Seed ${seed}: ${word} went unseen\n${log.slice(-25).join("\n")}\nshown: ${saw}`);
    };
    const arrive = async (time: number) => {
      const delivery = toView.shift()!;
      if (delivery.type === "remote") view = applyPatch(view, delivery.patch);
      if (delivery.type === "acks") for (const ack of delivery.acks) if (ack.status === "applied" && ack.patch) view = applyPatch(view, ack.patch);
      last = heard(await ask({ deliver: delivery, time }), `arrives: ${delivery.type}`);
    };

    for (let step = 1; step <= STEPS; step++) {
      const time = step / 3;
      const turn = random.below(10);
      if (turn < 2) await person(time);
      else if (turn < 3) others();
      else if (turn < 7 && toModel.length) model();
      else if (toView.length) await arrive(time);
    }
    // Everything arrives: both show the same, and nothing waits.
    while (toModel.length || toView.length) {
      if (toModel.length) model();
      else await arrive(STEPS);
    }
    expect(last.busy, `seed ${seed}`).toBe(false);
    expect(view.blocks.map(blockText), `seed ${seed}`).toEqual(controller.snapshot().blocks.map(blockText));
    controller.destroy();
    context.destroy();
    peer.destroy();
  }
});
