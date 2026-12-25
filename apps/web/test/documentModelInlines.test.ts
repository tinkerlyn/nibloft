import { CommandManager, commands, getExtensionField, type Editor } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { editing } from "../../mobile/test/document/edit/helpers";
import { dateMention, groupMention, pageLink, personMention, type InlineNode } from "../../mobile/src/document/edit/mentions";
import { baseExtensions } from "../src/editor/extensions";
import { applyLink, readTarget } from "../src/editor/links";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  normalizedWire,
  range,
  schema,
  serialized,
  tiptapEditor,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

/**
 * What the iPad puts in a Document for "@", and a link shown as a chip and back, beside what the web's own commands write
 * for the same choice: the same nodes with the same attributes, at every place of a line.
 */

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
vi.mock("../src/lib/browser", async (original) => ({ ...(await original<object>()), randomId: () => ID }));

const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
const text = (value: string, ...marks: string[]) =>
  schema.text(
    value,
    marks.map((name) => schema.mark(name)),
  );
const math = () => schema.node("mathInline", { latex: "x" });
const br = () => schema.node("hardBreak");
const p = (...content: PMNode[]) => schema.node("paragraph", null, content);

/** The web's insert commands on a page, as a choice in the "@" list runs them: over the typed word. */
function webInsert(view: FakeView, from: number, to: number, run: (chain: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) {
  const extensions = baseExtensions({ collaborative: true, plugins: [] });
  const own = ["pageLink", "dateMention", "userMention"].map((name) => {
    const extension = extensions.find((candidate) => candidate.name === name)!;
    return getExtensionField<() => typeof commands>(extension, "addCommands", {
      name,
      options: extension.options,
      storage: {},
      editor: {} as Editor,
      type: schema.nodes[name],
    })!();
  });
  const editor = Object.assign(tiptapEditor(view), { options: {}, extensionManager: { commands: Object.assign({}, commands, ...own) } });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, to)));
  expect(run(new CommandManager({ editor }).createChain().deleteRange({ from, to })).run()).toBe(true);
}

const CHOICES: Record<string, { node: InlineNode; web: (chain: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]> }> = {
  person: {
    node: personMention(ID, { id: "u1", name: "Ann Example" }, "me"),
    web: (chain) => chain.insertUserMention({ userId: "u1", name: "Ann Example", by: "me" }),
  },
  group: {
    node: groupMention(ID, { id: "g1", name: "Choir" }, "me"),
    web: (chain) => chain.insertUserMention({ userId: null, groupId: "g1", name: "Choir", by: "me" }),
  },
  day: { node: dateMention(ID, "2026-11-15", null), web: (chain) => chain.insertDate({ date: "2026-11-15", reminder: null, remindUser: null }) },
  "day with a reminder": {
    node: dateMention(ID, "2026-11-15", "me"),
    web: (chain) => chain.insertDate({ date: "2026-11-15", reminder: 0, remindUser: "me" }),
  },
  "time with a reminder": {
    node: dateMention(ID, "2026-11-15T17:30", "me"),
    web: (chain) => chain.insertDate({ date: "2026-11-15T17:30", reminder: 0, remindUser: "me" }),
  },
  page: { node: pageLink({ id: "p1", title: "Plans" }), web: (chain) => chain.insertPageLink({ pageId: "p1", title: "Plans" }) },
  "page without a title": { node: pageLink({ id: "p1", title: "" }), web: (chain) => chain.insertPageLink({ pageId: "p1", title: "" }) },
};

/** Lines that hold "@a" at one place; the choice replaces it. */
const LINES: Record<string, PMNode> = {
  alone: p(text("@a")),
  "at the start": p(text("@a then")),
  "in the middle": p(text("Ask @a then")),
  "at the end": p(text("Ask @a")),
  "in bold text": p(text("Ask @a then", "bold")),
  "half bold": p(text("Ask @", "bold"), text("a then", "italic")),
  "between two others": p(math(), text("@a"), math()),
  "after a line break": p(text("One"), br(), text("@a then"), math(), text("end")),
  "in a heading": schema.node("heading", { level: 2 }, text("Ask @a then")),
  "in a to-do": schema.node("taskList", null, schema.node("taskItem", { checked: true }, p(text("Ask @a then")))),
};

const caretOf = (doc: PMNode, view: FakeView) => doc.textBetween(0, view.state.selection.from, "\n", "\ufffc").length;

test.each(Object.entries(CHOICES))("a chosen %s is what the web writes, wherever the word stands", (_, { node, web }) => {
  for (const [where, line] of Object.entries(LINES)) {
    const base = serialized(schema.node("doc", null, [line, p(text("tail"))]), 19);
    const [native, peer] = [clone(base, 20), clone(base, 21)];
    const model = bindDocument(frag(native));
    const view = webPeer(peer);
    let at = 0;
    view.state.doc.descendants((child, pos) => {
      if (child.isTextblock) child.textBetween(0, child.content.size, "", "\ufffc").includes("@a") && (at = pos + 1);
      return !child.isTextblock;
    });
    const content = view.state.doc.resolve(at).parent.textBetween(0, view.state.doc.resolve(at).parent.content.size, "", "\ufffc");
    const from = content.indexOf("@a");
    webInsert(view, at + from, at + from + 2, web);
    const block = blocksInOrder(model.project().blocks).find(({ kind }) => kind === "text-block")!.ref;
    const result = apply(model, { type: "insertInline", range: range(block, from, from + 2), ...node, text: " " });
    expect(result, where).toMatchObject({ ok: true });
    expect(normalizedWire(frag(native)), where).toEqual(normalizedWire(frag(peer)));
    expect(webDoc(native).toJSON(), where).toEqual(view.state.doc.toJSON());
    const caret = result.ok ? model.resolveSelection(result.selection!)!.from.offset : -1;
    expect(caret, where).toBe(caretOf(view.state.doc, view) - caretOf(view.state.doc, { state: { selection: { from: at } } } as FakeView));
    view.destroy();
    model.destroy();
  }
});

/** What someone else types in the line at the same moment, at every place outside the word. */
test("someone else's typing ends up where it does with the web's insertion, and stays where that one loses it", () => {
  const seen = (doc: Y.Doc) => webDoc(doc).firstChild!.textBetween(0, webDoc(doc).firstChild!.content.size, "", "#");
  const left: Record<string, { model: string[]; web: string[] }> = {};
  for (const where of ["at the start", "in the middle", "at the end"]) {
    const line = LINES[where]!;
    const from = line.textContent.indexOf("@a");
    left[where] = { model: [], web: [] };
    for (let offset = 0; offset <= line.textContent.length; offset++) {
      if (offset === from + 1) continue;
      const base = serialized(schema.node("doc", null, [line, p(text("tail"))]), 19);
      const [native, peer, other] = [clone(base, 20), clone(base, 21), clone(base, 22)];
      const model = bindDocument(frag(native));
      const view = webPeer(peer);
      webInsert(view, 1 + from, 3 + from, CHOICES.person!.web);
      apply(model, { type: "insertInline", range: range(model.project().blocks[0]!.ref, from, from + 2), ...CHOICES.person!.node, text: " " });
      ((frag(other).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(offset, "X");
      for (const [side, doc] of [["model", native] as const, ["web", peer] as const]) {
        const merged = clone(doc, 23);
        Y.applyUpdate(merged, Y.encodeStateAsUpdate(other));
        left[where]![side].push(seen(merged));
      }
      view.destroy();
      model.destroy();
    }
  }
  for (const where of ["in the middle", "at the end"]) expect(left[where]!.model).toEqual(left[where]!.web);
  // Text behind the word, written again after the mention: what someone types there shows right before the mention.
  expect([...new Set(left["in the middle"]!.model)].at(-1)).toBe("Ask X#  then");
  // With nothing before the word the model writes nothing again, and the web writes all of it again.
  expect(left["at the start"]!.model).toEqual(["#X  then", "# X then", "#  Xthen", "#  tXhen", "#  thXen", "#  theXn", "#  thenX"]);
  expect(new Set(left["at the start"]!.web)).toEqual(new Set(["#  then"]));
});

const link = (value: string, ...marks: string[]) =>
  schema.text(value, [schema.mark("link", { href: "https://example.org/a" }), ...marks.map((name) => schema.mark(name))]);
const icon = (value: string) => schema.text(value, [schema.mark("link", { href: "https://example.org/a", icon: "📎" })]);
const chip = (title: string, icon: string | null = null) => schema.node("linkChip", { href: "https://example.org/a", title, icon });

/** Lines with one link or chip in them, and the web's name of what "Chip" or "Link" is chosen for. */
const LINKED: Record<string, { line: PMNode; as: "chip" | "link" }> = {
  "a link alone": { line: p(link("Plans")), as: "chip" },
  "a link before a letter": { line: p(link("Plans"), text("x")), as: "chip" },
  "a link before a space": { line: p(text("See "), link("Plans"), text(" now")), as: "chip" },
  "a link before an item": { line: p(link("Plans"), math()), as: "chip" },
  "a link before a line break": { line: p(link("Plans"), br(), text("x")), as: "chip" },
  "a link with spaces around its text": { line: p(text("See"), link(" Plans "), text("now")), as: "chip" },
  "a link with an icon": { line: p(icon("Plans"), text(" now")), as: "chip" },
  "a link that is half bold": { line: p(link("Pl"), link("ans", "bold"), text(" now")), as: "chip" },
  "a chip alone": { line: p(chip("Plans")), as: "link" },
  "a chip between words": { line: p(text("See "), chip("Plans"), text(" now")), as: "link" },
  "a chip between bold words": { line: p(text("See ", "bold"), chip("Plans"), text(" now", "bold")), as: "link" },
  "a chip between coloured and struck words": {
    line: p(schema.text("See ", [schema.mark("textColor", { color: "red" })]), chip("Plans"), text(" now", "strike", "italic")),
    as: "link",
  },
  "a chip with an icon": { line: p(chip("Plans", "📎")), as: "link" },
  "a chip without a name": { line: p(chip("")), as: "link" },
};

test.each(Object.entries(LINKED))("%s, shown the other way, is what the web's link dialog writes", (_, { line, as }) => {
  const base = serialized(schema.node("doc", null, [line, p(text("tail"))]), 19);
  const [native, peer] = [clone(base, 20), clone(base, 21)];
  const view = webPeer(peer);
  let [from, to] = [0, 0];
  view.state.doc.descendants((child, pos) => {
    const wanted = child.type.name === "linkChip" || child.marks.some(({ type }) => type.name === "link");
    if (wanted) [from, to] = [from || pos, pos + child.nodeSize];
    return true;
  });
  const target = as === "chip" ? ({ kind: "mark", from, to } as const) : ({ kind: "chip", pos: from } as const);
  applyLink(view as unknown as EditorView, target, { ...readTarget(view.state, target), style: as });

  const ipad = editing(native);
  const at = { block: ipad.ref(0), offset: from - 1 };
  const ack = ipad.edit({ type: "showLinkAs", at, style: as });
  expect(ack).toMatchObject({ status: "applied" });
  expect(webDoc(ipad.doc).toJSON()).toEqual(view.state.doc.toJSON());
  expect(ack.status === "applied" && ack.selection?.from.offset).toBe(caretOf(view.state.doc, view));
  ipad.verify();
  ipad.destroy();
  view.destroy();
});
