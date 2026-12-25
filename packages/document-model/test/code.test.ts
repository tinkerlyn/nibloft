import { describe, expect, it, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type EditIntent, type Written } from "../src/index";
import { ipad, pull, ref, replica, send } from "./moves-fixture";
import { body, code, open, p, pageOf, stored, textBlocks, type Node } from "./ranges-fixture";
import { idsOf, LINE_BREAK, range, units } from "./written-fixture";

// Code blocks: what an edit in one writes and says it wrote, and that no repair puts into one what code cannot hold.
// What each key does is compared with the web's own in `apps/web/test/documentModelCode.test.ts`.

function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc));
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const told: { written: Written | undefined; bytes: number }[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => told.push({ written: writtenBy(body(doc), transaction), bytes: 0 }));
  doc.on("update", (update: Uint8Array) => (told[told.length - 1]!.bytes = update.length));
  const run = (intent: (blocks: string[]) => EditIntent) => {
    const before = units(doc, true);
    const result = model.apply(intent(textBlocks(model).map(({ ref }) => ref)), model.project().revision);
    const { written, bytes } = told.at(-1) ?? {};
    const shows = new Map([...before, ...units(doc, true)]);
    const read = (ids: string[]) => ids.map((id) => shows.get(id)).join("");
    return {
      result,
      bytes,
      typed: written?.typed.map((part) => [read(idsOf(part)), part.inserted]),
      copies: written?.copies.map((part) => [read(idsOf({ ...part, ...part.source })), read(idsOf(part))]),
    };
  };
  return { doc, model, history, run, page: () => stored(body(doc)) };
}

describe("what an edit in code writes", () => {
  test("Enter types a newline and changes nothing else", () => {
    const { run, page, history } = scene(code("ab"), p("t"));
    const { result, typed, copies, bytes } = run(([block]) => ({ type: "splitBlock", block: block!, offset: 1 }));
    expect(result).toMatchObject({ ok: true, inserted: [], removed: [] });
    expect([typed, copies]).toEqual([[[LINE_BREAK, true]], []]);
    expect(bytes).toBeLessThan(40);
    expect(page()).toEqual([code("a\nb"), p("t")]);
    history.undo();
    expect(page()).toEqual([code("ab"), p("t")]);
  });
  test("Enter after two empty lines takes them away, and undo brings them back", () => {
    const { run, page, history } = scene(code("ab\n\n"), p("t"));
    const { typed, copies } = run(([block]) => ({ type: "splitBlock", block: block!, offset: 4 }));
    expect([typed, copies]).toEqual([[], []]);
    expect(page()).toEqual([code("ab"), p(), p("t")]);
    history.undo();
    expect(page()).toEqual([code("ab\n\n"), p("t")]);
  });
  test("an indent types two spaces on each line, and nothing between them is written again", () => {
    const text = `${"x".repeat(2000)}\ny\nz`;
    const { run, page, history } = scene(code(text), p("t"));
    const { result, typed, copies, bytes } = run(([block]) => ({ type: "indentCode", range: range(block!, 0, text.length) }));
    expect(result).toMatchObject({ ok: true, inserted: [], removed: [] });
    expect(typed!.map(([shown]) => shown).join("")).toBe("      ");
    expect(copies).toEqual([]);
    expect(bytes).toBeLessThan(100);
    expect(page()).toEqual([code(text.replace(/^/gm, "  ")), p("t")]);
    history.undo();
    expect(page()).toEqual([code(text), p("t")]);
  });
  test("an indent taken away types nothing; with none to take it writes nothing", () => {
    const { run, page } = scene(code("  a\n b\nc"), p("t"));
    expect(run(([block]) => ({ type: "outdentCode", range: range(block!, 0, 8) }))).toMatchObject({ typed: [], copies: [] });
    expect(page()).toEqual([code("a\nb\nc"), p("t")]);
    expect(run(([block]) => ({ type: "outdentCode", range: range(block!, 0, 5) })).result).toEqual({
      ok: true,
      inserted: [],
      changed: [],
      removed: [],
      selection: expect.anything() as unknown,
    });
  });
  it.each<[string, Node[], (blocks: string[]) => EditIntent, Node[]]>([
    [
      "code made text",
      [code("a\nb")],
      ([block]) => ({ type: "setBlockType", block: block!, blockType: "paragraph" }),
      [["paragraph", { blockId: "id-code" }, "a", ["hardBreak", {}], "b"]],
    ],
    [
      "text made code",
      [p("a", ["hardBreak", {}], { text: "b", marks: { bold: {} } })],
      ([block]) => ({ type: "setBlockType", block: block!, blockType: "codeBlock" }),
      [["codeBlock", { wrap: false }, "a\nb"]],
    ],
    ["code joined to a line", [p("x"), code("a\nb")], ([, block]) => ({ type: "backspaceAtBlockStart", block: block! }), [p("xa", ["hardBreak", {}], "b")]],
    ["a line joined to code", [code("x"), p("a", ["hardBreak", {}], "b")], ([, block]) => ({ type: "backspaceAtBlockStart", block: block! }), [code("xa\nb")]],
  ])("%s: every character, a line break too, is told as the copy of the one it was", (_, nodes, intent, expected) => {
    const { run, page } = scene(...nodes, p("t"));
    const { result, typed, copies } = run(intent);
    expect(result.ok).toBe(true);
    expect(typed).toEqual([]);
    expect(copies!.map(([source]) => source).join("")).toBe(`a${LINE_BREAK}b`);
    expect(copies!.map(([, copy]) => copy).join("")).toBe(`a${LINE_BREAK}b`);
    expect(page()).toEqual([...expected, p("t")]);
  });
  test("a character outside the basic plane is not cut, and an indent goes around it", () => {
    const { run, page } = scene(code("🖋\n🖋"), p("t"));
    expect(run(([block]) => ({ type: "splitBlock", block: block!, offset: 1 })).result).toEqual({ ok: false, reason: "invalid-range" });
    expect(run(([block]) => ({ type: "indentCode", range: range(block!, 0, 1) })).result).toEqual({ ok: false, reason: "invalid-range" });
    expect(run(([block]) => ({ type: "indentCode", range: range(block!, 0, 5) })).result.ok).toBe(true);
    expect(page()).toEqual([code("  🖋\n  🖋"), p("t")]);
  });
  test("code of several text nodes, as edits of several people can leave it", () => {
    const { doc, model, page } = scene(code("ab"), p("t"));
    (body(doc).get(0) as Y.XmlElement).insert(1, [new Y.XmlText("\ncd"), new Y.XmlText("\nef")]);
    const block = textBlocks(model)[0]!.ref;
    expect(model.apply({ type: "indentCode", range: range(block, 0, 8) }, model.project().revision).ok).toBe(true);
    expect(page()).toEqual([code("  ab\n  cd\n  ef"), p("t")]);
    expect(model.apply({ type: "outdentCode", range: range(block, 0, 14) }, model.project().revision).ok).toBe(true);
    expect(page()).toEqual([code("ab\ncd\nef"), p("t")]);
  });
});

/**
 * A line becomes code on the iPad, or part of some, while a browser writes in that line, neither having seen the other's
 * edit. The iPad's repair puts what the browser wrote beside the copy, as it does in a line of text. The web removes a
 * code block for everyone that holds a mark or an inline node, so none may get into one.
 */
describe("a line that becomes code while someone writes in it", () => {
  const edits: Record<string, [Node[], (blocks: (index: number) => string) => EditIntent]> = {
    "made code": [[p("alpha omega"), p("t")], (at) => ({ type: "setBlockType", block: at(0), blockType: "codeBlock" })],
    "joined to code above": [[code("x"), p("alpha omega"), p("t")], (at) => ({ type: "backspaceAtBlockStart", block: at(1) })],
  };
  const marked = (text: string) => {
    const node = new Y.XmlText();
    node.insert(0, text, { bold: {} });
    return node;
  };
  const mention = () => {
    const node = new Y.XmlElement("userMention");
    node.setAttribute("name", "Ann");
    return node;
  };
  const text = (line: Y.XmlElement) => line.get(0) as Y.XmlText;
  /** What the browser writes, and the code after the repair; the second one where the line was joined to code above. */
  const writes: Record<string, [(line: Y.XmlElement) => void, string, string?]> = {
    "types plain text": [(line) => text(line).insert(5, " peer"), "alpha peer omega"],
    "types bold text": [(line) => text(line).insert(5, " peer", { bold: {} }), "alpha peer omega"],
    "makes a word bold": [(line) => text(line).format(0, 5, { bold: {} }), "alpha omega"],
    // As where a line is joined to one of text: the text node they came with is found again, the break before it is not.
    "adds a line break and text": [(line) => line.insert(1, [new Y.XmlElement("hardBreak"), new Y.XmlText("peer")]), "alpha omega\npeer", "alpha omegapeer"],
    "adds a line break and bold text": [(line) => line.insert(1, [new Y.XmlElement("hardBreak"), marked("peer")]), "alpha omega\npeer", "alpha omegapeer"],
    "adds a mention and text": [(line) => line.insert(1, [mention(), new Y.XmlText(" peer")]), "alpha omega peer"],
  };
  for (const [name, [nodes, intent]] of Object.entries(edits)) {
    it.each(Object.entries(writes))(`${name}, and the browser %s`, (_, [write, made, joined = made]) => {
      const line = nodes.findIndex(([node]) => node === "paragraph");
      const origin = pageOf(...nodes);
      const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
      const at = (index: number) => ref(device, index);
      expect(device.model.apply(intent(at), device.model.project().revision).ok).toBe(true);
      web.transact(() => write(body(web).get(line) as Y.XmlElement));
      send(web, server);
      pull(device, server);
      send(device.doc, server);
      // A second read finds nothing more to do.
      expect(pull(device, server)).toBe(false);
      for (const doc of [device.doc, server]) {
        const [[kind, , ...content]] = stored(body(doc)) as [Node];
        expect(kind).toBe("codeBlock");
        expect(content).toEqual([line ? `x${joined}` : made]);
      }
    });
  }
  it("a mention that found no place is not looked for at every read again", () => {
    const origin = pageOf(p("alpha omega"), p("t"));
    const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
    device.model.apply({ type: "setBlockType", block: ref(device, 0), blockType: "codeBlock" }, device.model.project().revision);
    web.transact(() => (body(web).get(0) as Y.XmlElement).insert(1, [mention()]));
    send(web, server);
    let transactions = 0;
    device.doc.on("afterTransaction", ({ local }: Y.Transaction) => (transactions += Number(local)));
    pull(device, server);
    transactions = 0;
    pull(device, server);
    expect(transactions).toBe(0);
    expect(stored(body(device.doc))[0]).toEqual(["codeBlock", { wrap: false }, "alpha omega"]);
  });
});
