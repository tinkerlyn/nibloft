import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { applyPatch, blockText, hardBreak, type Delivery, type Snapshot } from "../../../src/document/input/protocol";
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
 * a word that was not on the screen when the person asked for it**, and never makes one bold or gives its line another type.
 */

const { paragraph, node, text } = content;
const p = (value: string) => paragraph(null, value);
const code = (value: string) => node("codeBlock", {}, text(value));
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

  it.each([
    ["", false, false],
    [", with Move up and Move down among the edits", true, false],
    [", with a toggle that opens and closes", false, true],
    [", with a toggle, Move up and Move down", true, true],
  ])("no edit over several blocks takes away or marks a word the person had not seen%s", { timeout: 120_000 }, async (_name, moves, toggle) => {
    const seen = { made: 0, refused: 0, taken: 0, moved: 0, marked: 0, formatted: 0, closed: 0 };
    for (let seed = 1; seed <= RUNS; seed++) await run(seed, seen, moves, toggle);
    if (process.env.QUEUE_RUNS) process.stdout.write(`${JSON.stringify(seen)}\n`);
    // The runs do meet both ends: edits made that take seen words away, and edits refused for a change.
    expect(seen.made).toBeGreaterThan(RUNS * 3);
    expect(seen.refused).toBeGreaterThan(RUNS);
    expect(seen.taken).toBeGreaterThan(RUNS);
    // A closed toggle in the range refuses some of the marks.
    expect(seen.marked).toBeGreaterThan(toggle ? RUNS / 2 : RUNS);
    expect(seen.moved > RUNS).toBe(moves);
    expect(seen.formatted).toBeGreaterThan(RUNS);
    // Refused for the closed toggle in the way.
    expect(seen.closed > RUNS / 2).toBe(toggle);
  });

  it("a word typed quickly over several blocks is whole, whatever someone else types beside them meanwhile", async () => {
    const table = node("table", {}, node("tableRow", {}, node("tableCell", {}, p("cell"))));
    // Three lines, the line break after a card, the one before it; and what is left of the page.
    const pages = [
      { body: [p("one 1"), p("two 2"), p("three 3")], over: [1, 3, 3, 5], left: ["onehello 3"] },
      { body: [node("bulletList", {}, ...["one 1", "two 2"].map((line) => node("listItem", {}, p(line)))), p("three 3")], over: [1, 0, 3, 7], left: ["hello"] },
      { body: [table, p("one")], over: [1, 1, 2, 0], left: ["\ufffc", "helloone"] },
      { body: [p("one"), table], over: [1, 3, 2, 0], left: ["onehello", "\ufffc"] },
      // Out of code, whose box and other lines stay, and into it.
      { body: [code("zero\none 1"), p("three 3")], over: [1, 8, 2, 5], left: [`zero${hardBreak}onehello 3`] },
      { body: [p("one 1"), code("two\nthree 3")], over: [1, 3, 2, 9], left: ["onehello 3"] },
    ];
    for (let seed = 1; seed <= RUNS; seed++) {
      const random = randomOf(seed);
      const { body, over, left } = pages[seed % pages.length];
      const context = createEditingContext(contentDocument([p("above"), ...body, p("below")]).getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true });
      const toView: Delivery[] = [];
      const toModel: InputAnswer[] = [];
      const refusals: string[] = [];
      const controller = new DocumentController(context, {
        describe: documentDescriber(() => context.doc, describeOptions),
        schedule: () => () => {},
        send: (delivery) => void toView.push(delivery),
      });
      const heard = (answer: InputAnswer) => {
        refusals.push(...answer.refusals);
        if (answer.edits.length) toModel.push(answer);
      };
      const snapshot = controller.snapshot();
      const [first, from, last, to] = over;
      await ask({ snapshot, time: 0 });
      heard(
        await ask({ select: { from: { block: snapshot.blocks[first].ref, offset: from }, to: { block: snapshot.blocks[last].ref, offset: to } }, time: 0 }),
      );
      const keys = [..."hello"].map((text) => () => ask({ action: "text", text, time: 0 }).then(heard));
      // Backspace first, or the word alone.
      if (random.chance(0.3)) keys.unshift(() => ask({ action: "backward", time: 0 }).then(heard));
      const elsewhere = random.chance(0.5) ? "above" : "below";
      const others = [
        () => {
          const lines = context.doc.getXmlFragment(DOCUMENT_FIELD).toArray() as Y.XmlElement[];
          const line = lines[elsewhere === "above" ? 0 : lines.length - 1].get(0) as Y.XmlText;
          context.doc.transact(() => line.insert(0, "Z"), "peer");
        },
      ];
      while (keys.length || others.length || toModel.length || toView.length) {
        const turn = random.below(8);
        if (turn < 3) await keys.shift()?.();
        else if (turn < 4) others.shift()?.();
        else if (turn < 6 && toModel.length) {
          const { revision, edits } = toModel.shift()!;
          controller.receive({ type: "edits", revision, edits });
        } else if (toView.length) heard(await ask({ deliver: toView.shift()!, time: 0 }));
      }
      const [above, below] = ["above", "below"].map((line) => (line === elsewhere ? `Z${line}` : line));
      expect({ texts: controller.snapshot().blocks.map(blockText), refusals }, `seed ${seed}`).toEqual({ texts: [above, ...left, below], refusals: [] });
      controller.destroy();
      context.destroy();
    }
  });

  it("lines cut with their last line break and pasted in the same place are the page again, as text and with their structure", async () => {
    const lines = ["one", "", "three", "four"];
    const list = node("bulletList", {}, ...lines.map((line) => node("listItem", {}, p(line))));
    const bodies = [lines.map(p), [list], [node("blockquote", {}, ...lines.map(p))]];
    for (const [form, body] of [undefined, "fragment", "html"].flatMap((form) => bodies.map((body) => [form, body] as const))) {
      const context = createEditingContext(contentDocument([...body, p("below")]).getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true });
      const toView: Delivery[] = [];
      const controller = new DocumentController(context, {
        describe: documentDescriber(() => context.doc, describeOptions),
        schedule: () => () => {},
        send: (delivery) => void toView.push(delivery),
      });
      const texts = () => controller.snapshot().blocks.map(blockText);
      const act = async (command: object) => {
        const { revision, edits } = await ask(command);
        controller.receive({ type: "edits", revision, edits });
        let answer: InputAnswer | undefined;
        for (const delivery of toView.splice(0)) answer = await ask({ deliver: delivery });
        expect(answer?.refusals).toEqual([]);
      };
      const snapshot = controller.snapshot();
      const at = (index: number) => ({ block: snapshot.blocks[index].ref, offset: 0 });
      await ask({ snapshot });
      // Down with Shift held: from the start of one line to the start of a later one.
      const range = { from: at(0), to: at(3) };
      const { copied } = await ask({ select: range });
      expect(copied).toBe("one\n\nthree\n");
      const stored = () =>
        context.doc
          .getXmlFragment(DOCUMENT_FIELD)
          .toString()
          .replace(/ (blockId|edited\w*)="[^"]*"/g, "");
      const before = stored();
      controller.receive({ type: "copy", id: 1, revision: snapshot.revision, range });
      const { fragment, html } = toView.pop() as Extract<Delivery, { type: "copied" }>;
      await act({ action: "backward" });
      expect(texts()).toEqual(["four", "below"]);
      await act({ action: "paste", text: copied, ...(form === "fragment" ? { fragment } : form && { html }) });
      expect(texts()).toEqual([...lines, "below"]);
      if (form) expect(stored()).toBe(before);
      controller.destroy();
      context.destroy();
    }
  });

  it("lines cut from code and pasted in the same place are the same code again, their line breaks real ones on the pasteboard", async () => {
    const lines = ["one", "", "\tthree", "four"];
    const context = createEditingContext(contentDocument([p("above"), code(lines.join("\n")), p("below")]).getXmlFragment(DOCUMENT_FIELD), {
      trailingParagraph: true,
    });
    const toView: Delivery[] = [];
    const controller = new DocumentController(context, {
      describe: documentDescriber(() => context.doc, describeOptions),
      schedule: () => () => {},
      send: (delivery) => void toView.push(delivery),
    });
    const page = () => context.doc.getXmlFragment(DOCUMENT_FIELD).toString();
    const before = page();
    const act = async (command: object) => {
      const { revision, edits } = await ask(command);
      controller.receive({ type: "edits", revision, edits });
      let answer: InputAnswer | undefined;
      for (const delivery of toView.splice(0)) answer = await ask({ deliver: delivery });
      expect(answer?.refusals).toEqual([]);
    };
    const snapshot = controller.snapshot();
    const at = (index: number, offset: number) => ({ block: snapshot.blocks[index].ref, offset });
    await ask({ snapshot });
    // From the line above into the code, and out of it into the line below.
    expect((await ask({ select: { from: at(0, 3), to: at(1, 5) } })).copied).toBe("ve\none\n\n");
    expect((await ask({ select: { from: at(1, 5), to: at(2, 2) } })).copied).toBe("\tthree\nfour\nbe");
    const { copied } = await ask({ select: { from: at(1, 0), to: at(1, 12) } });
    expect(copied).toBe("one\n\n\tthree\n");
    await act({ action: "backward" });
    expect(controller.snapshot().blocks.map(blockText)).toEqual(["above", "four", "below"]);
    await act({ action: "paste", text: copied });
    expect(page()).toBe(before);
    controller.destroy();
    context.destroy();
  });

  async function run(
    seed: number,
    seen: Record<"made" | "refused" | "taken" | "moved" | "marked" | "formatted" | "closed", number>,
    moves: boolean,
    toggle: boolean,
  ) {
    const random = randomOf(seed);
    const items = ["four", "five"].map((line) => node("listItem", {}, p(line)));
    const details = node("details", {}, node("detailsSummary", {}, text("title")), node("detailsContent", {}, p("inner"), p("inmost")));
    const doc = contentDocument([
      ...[p("one"), p("two two"), node("horizontalRule"), p("three"), ...(toggle ? [details] : [])],
      ...[node("bulletList", {}, ...items), p("six"), p("seven")],
    ]);
    const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true });
    const toView: Delivery[] = [];
    /** What the view sent and has not arrived: a batch, or the toggle opened or closed. */
    const toModel: ({ answer: InputAnswer } | { block: string; open: boolean })[] = [];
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
    /** Every word there was on the screen until then, by the same times. */
    const known = new Map<number, string>();
    let ever = "";
    const log: string[] = [];
    const heard = (answer: InputAnswer, what: string) => {
      log.push(`${what}${answer.refusals.length ? `: refused ${answer.refusals}` : ""}`);
      seen.refused += answer.refusals.filter((reason) => reason === "changed").length;
      seen.closed += answer.refusals.filter((reason) => reason === "closed").length;
      if (answer.edits.length) toModel.push({ answer });
      return answer;
    };
    /** An item of a list and a line. */
    const [item, line] = ["a", "b"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }));
    const copied = [{ type: "bulletList", content: [{ type: "listItem", content: [item] }] }, line];
    const fragment = JSON.stringify({ version: 1, openStart: 0, openEnd: 1, content: copied });
    let last = heard(await ask({ snapshot: view, time: 0 }), "open");
    let words = 0;

    const person = async (time: number) => {
      const title = view.blocks.find((block) => block.toggle);
      if (title && random.chance(0.15)) {
        toModel.push({ block: title.ref, open: title.toggle === "closed" });
        log.push(`${title.toggle === "closed" ? "open" : "close"} the toggle`);
        return;
      }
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
      const actions = [
        { action: "backward" },
        { action: "text", text: "k" },
        { action: "paste", text: "a\nb", ...(random.chance(0.5) && { fragment }) },
        { action: "undo" },
        { action: "bold" },
      ];
      const formats = ["bullet", "heading1", "quote"].map((action) => ({ action }));
      const other = random.chance(0.25) ? formats[random.below(3)] : actions[random.below(12) % 5];
      const action = moves && random.chance(0.3) ? { action: random.chance(0.5) ? "moveUp" : "moveDown" } : other;
      for (let key = random.chance(0.3) ? 3 : 1; key > 0; key--) {
        shown.set(time, screen());
        known.set(time, (ever += screen()));
        last = heard(await ask({ ...action, time }), `${action.action} at ${time}`);
      }
    };
    /** Someone else types a word in a line, or in a new one: one character that nothing else writes, so that no edit takes half of it. */
    const others = () => {
      const fragment = peer.getXmlFragment(DOCUMENT_FIELD);
      const word = String.fromCharCode(0x4e00 + words++);
      const lines: Y.XmlElement[] = [];
      const collect = (parent: Y.XmlFragment | Y.XmlElement) => {
        for (const child of parent.toArray())
          if (child instanceof Y.XmlElement) /^(paragraph|heading|detailsSummary)$/.test(child.nodeName) ? lines.push(child) : collect(child);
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
      const next = toModel.shift()!;
      if ("block" in next) {
        controller.receive({ type: "disclose", ...next });
        log.push("model: disclose");
        return;
      }
      const { answer } = next;
      const member = answer.edits.at(-1)!;
      const { edit } = member;
      const across = "range" in edit && edit.range.from.block !== edit.range.to.block;
      const start = body();
      const from = toView.length;
      const { blocks } = controller.snapshot();
      const place = (ref: string) => blocks.findIndex((block) => block.ref === ref);
      const covered = across && edit.type === "formatBlocks" ? blocks.slice(place(edit.range.from.block), place(edit.range.to.block) + 1) : [];
      attempts.length = 0;
      controller.receive({ type: "edits", revision: answer.revision, edits: answer.edits });
      const acks = toView.slice(from).flatMap((delivery) => (delivery.type === "acks" ? delivery.acks : []));
      log.push(`model: ${answer.edits.map(({ edit }) => edit.type)} ${acks.map((ack) => (ack.status === "refused" ? ack.reason : "applied"))}`);
      const own = attempts.findIndex(({ sequences }) => sequences.includes(member.sequence));
      if (!across || !attempts[own]?.accepted) return;
      seen.made++;
      if (edit.type === "moveBlock") seen.moved++;
      // The edit over several blocks alone: an edit in one block before it in the batch follows its own rule.
      const before = attempts[own - 1]?.after ?? start;
      const { after } = attempts[own];
      const gone = [...(before.match(/[\u4e00-\u9fff]/gu) ?? [])].filter((word) => !after.includes(word));
      seen.taken += gone.length;
      const bold = (page: string) => [...page.matchAll(/<bold>(.*?)<\/bold>/gsu)].flatMap(([, text]) => text.match(/[\u4e00-\u9fff]/gu) ?? []);
      const marked = edit.type === "toggleMark" ? bold(after).filter((word) => !bold(before).includes(word)) : [];
      seen.marked += marked.length;
      const formatted = covered.flatMap((block) => blockText(block).match(/[\u4e00-\u9fff]/gu) ?? []);
      seen.formatted += formatted.length;
      const [saw, knew] = [shown, known].map((screens) => screens.get(answer.asked.at(-1)!)!);
      // A line that an undo brings back between two selected ones takes the format asked for after that undo. Its words are not
      // new to the person, who had deleted it.
      const unseen = [...[...gone, ...marked].filter((word) => !saw.includes(word)), ...formatted.filter((word) => !knew.includes(word))];
      for (const word of unseen) throw new Error(`Seed ${seed}: ${word} went unseen\n${log.slice(-25).join("\n")}\nshown: ${saw}`);
    };
    const arrive = async (time: number) => {
      const delivery = toView.shift()!;
      if (delivery.type === "remote") view = applyPatch(view, delivery.patch);
      if (delivery.type === "acks") for (const ack of delivery.acks) if (ack.status === "applied" && ack.patch) view = applyPatch(view, ack.patch);
      ever += screen();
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
