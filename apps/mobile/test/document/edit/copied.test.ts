import * as Y from "yjs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DOCUMENT_FIELD, readFragment } from "../../../src/reuse/document";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { hardBreak, plainText, sliceRuns, type Acknowledgment, type Edit, type Refusal, type Selection } from "../../../src/document/input/protocol";
import { canonicalState, contentDocument, editing, point, range } from "./helpers";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Copy, cut and paste with structure, as the view asks for them: what a copy adds to the text on the pasteboard, and what
 * a paste makes of it. What the page looks like after a paste is the model's decision, held against the web's own editor
 * in `apps/web/test/documentModelPaste.test.ts`; what is read of a pasteboard at all is in the model's `fragment.test.ts`.
 */

const { text, paragraph, node } = content;
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);
const heading = (level: number, ...inline: (ContentNode | string)[]) => ({ ...p("", ...inline), type: "heading", attrs: { level } });
const quote = (...lines: ContentNode[]) => node("blockquote", {}, ...lines);
const callout = (...lines: ContentNode[]) => node("callout", { emoji: "🧭", color: "blue-bg" }, ...lines);
const code = (value: string) => node("codeBlock", { language: "python", wrap: true }, text(value));
const list = (type: string, item: string, ...items: (ContentNode | ContentNode[])[]) =>
  node(type, {}, ...items.map((lines, index) => node(item, item === "taskItem" ? { checked: index === 1 } : {}, ...[lines].flat())));
const bullets = (...items: (ContentNode | ContentNode[])[]) => list("bulletList", "listItem", ...items);
const toggle = (title: ContentNode[], ...held: ContentNode[]) =>
  node("details", { level: 2, color: "red" }, node("detailsSummary", {}, ...title), node("detailsContent", {}, ...held));
const divider = node("horizontalRule");
/** A block the iPad shows as a card. */
const table = node("table", {}, node("tableRow", {}, node("tableCell", {}, p("cell"))));
const link = (value: string, href: string) => text(value, { type: "link", attrs: { href } });
/** A line with all that a line can hold. */
const line = (word: string) =>
  p(
    `${word} `,
    text("bold", "bold"),
    " ",
    link("site", "https://example.org/x"),
    " ",
    node("userMention", { id: "m", by: "b", userId: "u", name: "Ada" }),
    " ",
    node("dateMention", { id: "d", date: "2026-12-31", reminder: 60, remindAt: "2026-12-31T08:00:00Z", remindUser: "u" }),
    " ",
    node("linkChip", { href: "https://example.org/y", title: "Site" }),
    " ",
    node("pageLink", { pageId: "p1", title: "Plans" }),
    node("hardBreak"),
    text("end", { type: "highlight", attrs: { color: "red" } }),
  );
const centred = (line: ContentNode) => ({ ...line, attrs: { color: "red", textAlign: "center" } });
const lines = ["one", "two", "three"].map(line) as [ContentNode, ContentNode, ContentNode];

const TITLES: Record<string, string> = { p1: "Plans for 2027" };
let sessions: ReturnType<typeof editing>[] = [];
afterEach(() => {
  for (const session of sessions) session.destroy();
  sessions = [];
});
/** A page with every toggle on it open. */
function open(...body: ContentNode[]) {
  const session = editing(contentDocument(body), { trailingParagraph: true }, { issuer: "https://notes.example.org", pageTitle: (id) => TITLES[id] });
  sessions.push(session);
  for (let index = 0; index < session.replica.blocks.length; index++) {
    const { ref, toggle } = session.replica.blocks[index]!;
    if (toggle === "closed") session.controller.receive({ type: "disclose", block: ref, open: true });
  }
  return session;
}
type Session = ReturnType<typeof open>;

type Part = [name: string, attributes: object, content?: Part[]];
/** The page as it is stored: without who wrote a block, who and what a mention or a date is for, and a page link's title. */
function stored(session: Session): Part[] {
  const sorted = (value: object): object =>
    Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, inner]): [string, unknown] => [name, inner && typeof inner === "object" ? sorted(inner) : inner]),
    );
  const hidden = /^(blockId|edited.*|id|by|remind.*|title)$/;
  const read = (parent: Y.XmlFragment | Y.XmlElement): Part[] => {
    const parts: Part[] = [];
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        const attributes = Object.entries(child.getAttributes()).filter(
          ([name, value]) => !hidden.test(name) && !(name === "start" && (value as unknown) === 1),
        );
        parts.push([child.nodeName, sorted(Object.fromEntries(attributes)), read(child)]);
        continue;
      }
      for (const { insert, attributes = {} } of (child as Y.XmlText).toDelta() as { insert: string; attributes?: object }[]) {
        const last = parts.at(-1);
        const marks = sorted(attributes);
        if (last && !last[2] && JSON.stringify(last[1]) === JSON.stringify(marks)) last[0] += insert;
        else parts.push([insert, marks]);
      }
    }
    return parts;
  };
  return read(session.doc.getXmlFragment(DOCUMENT_FIELD));
}
/** What the view puts on the pasteboard at once: the text, with its line breaks. */
function textOf(session: Session, { from, to }: Selection) {
  const { blocks } = session.replica;
  const [first, last] = [from, to].map((end) => blocks.findIndex(({ ref }) => ref === end.block));
  return plainText(
    blocks.slice(first, last + 1).map((block, index, { length }) => ({
      ...block,
      runs: sliceRuns(block.runs, index ? 0 : from.offset, index === length - 1 ? to.offset : session.text(first + index).length),
    })),
  );
}
type Pasted = Omit<Extract<Edit, { type: "paste" }>, "type" | "range">;
/** All that a copy of a range puts on the pasteboard. */
function copy(session: Session, selection: Selection): Pasted & { fragment: string; html: string } {
  const { fragment, html, stale } = session.copied(selection);
  expect(stale).toBeUndefined();
  return { text: textOf(session, selection), fragment: fragment!, html: html! };
}
const between = (session: Session, [first, from]: readonly [number, number], [last, to]: readonly [number, number]): Selection => ({
  from: point(session.ref(first), from),
  to: point(session.ref(last), to),
});
const wholeOf = (session: Session): Selection => between(session, [0, 0], [session.replica.blocks.length - 1, session.text(-1).length]);

function applies(session: Session, edit: Edit) {
  const ack = session.edit(edit);
  expect(ack).toMatchObject({ status: "applied" });
  session.verify();
  return ack as Extract<Acknowledgment, { status: "applied" }>;
}
function refuses(session: Session, edit: Edit, reason: Refusal) {
  const before = canonicalState(session.doc);
  expect(session.edit(edit)).toMatchObject({ status: "refused", reason });
  expect(canonicalState(session.doc)).toEqual(before);
  session.verify();
}
const paste = (session: Session, at: readonly [number, number], pasted: Pasted) =>
  applies(session, { type: "paste", range: between(session, at, at), ...pasted });
/** What is done next is an undo step of its own. */
const pause = (session: Session) => session.context.undoManager.stopCapturing();

type Place = readonly [block: number, offset: number];
/** `differs`: the ranges after which the page is another one, as on the web. `alone`: the lines in an empty Document, if others. */
const FAMILIES: Record<string, { body: ContentNode[]; differs?: (from: Place, to: Place) => boolean; alone?: ContentNode[] }> = {
  paragraphs: { body: lines },
  // The first line goes into the empty one, which keeps its look.
  "coloured and centred lines": { body: lines.map(centred), alone: [lines[0], ...lines.slice(1).map(centred)] },
  headings: { body: lines.map((line) => heading(2, ...line.content!)) },
  // What was cut at the start of a line goes into the line that is left, which keeps its level or its tick.
  "headings of three levels": {
    body: lines.map((line, index) => heading(index + 1, ...line.content!)),
    differs: ([first, from], [last]) => !from && first < last,
  },
  "to-dos": { body: [list("taskList", "taskItem", ...lines)], differs: ([first, from], [last]) => !from && first < last },
  // A list cut from its first letter to its last one is gone, and its last item goes into the line below.
  bullets: { body: [bullets(...lines)], differs: ([first, from], [last, to]) => first + from === 1 && last === 3 && to > 20 },
  numbers: { body: [list("orderedList", "listItem", ...lines)], differs: ([first, from], [last, to]) => first + from === 1 && last === 3 && to > 20 },
  // So is one item with those inside it, if it is cut from its first letter. A cut from a line into the first item of a list
  // below it joins the two, and what is pasted is a list of its own above the rest.
  "bullets in a bullet": {
    body: [bullets([line("one"), bullets(line("two"), line("three"))], line("four"))],
    differs: ([first, from], [last]) => !from || (first === 1 && last === 2),
  },
  quote: { body: [quote(...lines)] },
  callout: { body: [callout(...lines)] },
  "a list in a callout": { body: [callout(p("title"), bullets(...lines))], differs: ([first, from]) => !from || first === 1 },
  code: { body: [code("one\n\n\ttwo\nthree")] },
  // Several lines cut from a title on go back into it as text, and a cut that ends in the title of the inner toggle leaves
  // that one with an empty title. Lines cut from their first letter go into the line that is left, as in a list.
  "a toggle": {
    body: [toggle([text("ti"), text("tle", "bold")], lines[0], bullets(lines[1]), toggle([text("inner")], lines[2]))],
    differs: ([first, from], [last, to]) => first < last && (first === 1 || first === 4 || last === 4 || (!from && to <= 3)),
  },
  "lines between dividers": { body: [lines[0], divider, lines[1], divider, lines[2]] },
};

describe.each(Object.entries(FAMILIES))("%s", (_, { body, differs, alone = body }) => {
  const page = () => open(p("above"), ...body, p("below"), p("the end"));

  test("cut from any place to any other one and pasted back, they are the page again, by either form", { timeout: 60_000 }, () => {
    const first = page();
    const own = first.replica.blocks.map((_, index) => index).slice(1, -2);
    const places = own.flatMap((index) => (first.text(index) ? [0, 3, first.text(index).length].map((offset): Place => [index, offset]) : []));
    const wrong: string[] = [];
    let same = 0;
    for (const [index, from] of places.entries()) {
      for (const to of places.slice(index + 1)) {
        const session = page();
        const selection = between(session, from, to);
        const before = stored(session);
        const { text, ...forms } = copy(session, selection);
        let { selection: caret } = applies(session, { type: "delete", range: selection });
        const cut = stored(session);
        for (const [form, value] of Object.entries(forms)) {
          pause(session);
          const pasted = applies(session, { type: "paste", range: caret!, text, [form]: value });
          expect(pasted.selection!.from).toEqual(pasted.selection!.to);
          const back = JSON.stringify(stored(session)) === JSON.stringify(before);
          if (back) same++;
          else if (!differs?.(from, to)) wrong.push(`${form} from ${from} to ${to}`);
          // One undo takes all of it out again.
          ({ selection: caret } = applies(session, { type: "undo" }));
          expect(stored(session)).toEqual(cut);
        }
        session.destroy();
        sessions.splice(sessions.indexOf(session), 1);
      }
    }
    expect(wrong).toEqual([]);
    expect(same).toBeGreaterThan(places.length);
  });

  test("copied and pasted into an empty Document, they are the same lines, in one undo step", () => {
    const source = open(...body);
    const { text: words, ...forms } = copy(source, wholeOf(source));
    for (const [form, value] of Object.entries(forms)) {
      const target = open();
      applies(target, { type: "paste", range: wholeOf(target), text: words, [form]: value });
      expect(stored(target)).toEqual(stored(open(...alone, ...(body.at(-1)!.type === "paragraph" ? [] : [p("")]))));
      applies(target, { type: "undo" });
      expect(target.texts()).toEqual([""]);
    }
  });

  test("pasted over several lines, undone and redone, they leave the caret behind them: a letter typed then is all that changes", () => {
    const source = open(...body);
    const { text: words, ...forms } = copy(source, wholeOf(source));
    for (const [form, value] of Object.entries(forms)) {
      const session = page();
      const over = between(session, [0, 2], [session.replica.blocks.length - 2, 3]);
      const places = ({ from, to }: Selection) => [from, to].map(({ block, offset }) => [session.replica.blocks.findIndex(({ ref }) => ref === block), offset]);
      const [before, selected] = [stored(session), places(over)];
      const left = places(applies(session, { type: "paste", range: over, text: words, [form]: value }).selection!);
      const [after, texts] = [stored(session), session.texts()];

      expect(places(applies(session, { type: "undo" }).selection!)).toEqual(selected);
      expect(stored(session)).toEqual(before);
      const { selection } = applies(session, { type: "redo" });
      expect(stored(session)).toEqual(after);
      expect(places(selection!)).toEqual(left);
      expect(left[0]).toEqual(left[1]);
      applies(session, { type: "insert", at: selection!.to, text: "¤" });
      const [index, offset] = left[0]!;
      expect(session.texts()).toEqual(texts.with(index!, `${texts[index!]!.slice(0, offset)}¤${texts[index!]!.slice(offset)}`));
      expect(texts[index!]!.slice(offset!)).toBe("ow");
    }
  });
});

/** What the web's editor puts on the pasteboard, as another app could write it too. */
const html = (inner: string) => `<meta charset='utf-8'><p data-pm-slice="1 1 []">${inner}</p>`;
const fragment = (content: unknown, openStart = 1, openEnd = openStart, version = 1) => JSON.stringify({ version, openStart, openEnd, content });
const json = (...inline: unknown[]) => [{ type: "paragraph", content: inline }];

describe("what is on the pasteboard is not trusted", () => {
  const plain = "plain\ntext";
  test.each<[name: string, forms: Partial<Pasted>]>([
    ["nothing but text", {}],
    ["no JSON", { fragment: "{" }],
    ["JSON of something else", { fragment: '"text"' }],
    ["a version of tomorrow", { fragment: fragment(json({ type: "text", text: "x" }), 1, 1, 2) }],
    [
      "blocks nested 1,000 deep",
      { fragment: fragment([Array.from({ length: 1000 }).reduce<unknown>((inner) => ({ type: "blockquote", content: [inner] }), json()[0])], 0) },
    ],
    ["more than one paste takes", { fragment: fragment(json({ type: "text", text: "x".repeat(24_001) })) }],
    ["HTML of another app", { html: "<p><b>bold</b></p>" }],
    ["HTML that says it is a copy and is none", { html: '<p data-pm-slice="x">x</p>' }],
  ])("%s: its text is pasted", (_, forms) => {
    const session = open(p("a "));
    paste(session, [0, 2], { text: plain, ...forms });
    expect(stored(session)).toEqual(stored(open(p("a plain"), p("text"))));
  });

  test("one form that cannot be read leaves the other; this app's own comes first", () => {
    const both = { text: plain, fragment: fragment(json({ type: "text", text: "own" })), html: html("<strong>web</strong>") };
    for (const [forms, result] of [
      [both, p("own")],
      [{ ...both, fragment: "{" }, p("", text("web", "bold"))],
    ] as const) {
      const session = open(p(""));
      paste(session, [0, 0], forms);
      expect(stored(session)).toEqual(stored(open(result)));
    }
  });

  test("an address that no typed link could have, and a style nobody can choose, are only their text", () => {
    const evil = ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts"];
    const [marks, chips] = [
      evil.map((href) => ({
        type: "text",
        text: "x",
        marks: [
          { type: "link", attrs: { href } },
          { type: "textColor", attrs: { color: "url(x)" } },
        ],
      })),
      evil.map((href) => ({ type: "linkChip", attrs: { href, title: "y" } })),
    ];
    const written = html(
      `${evil.map((href) => `<a href="${href}" onclick="x()">x</a>`).join("")}<script>z</script>${evil.map((href) => `<a data-link-chip data-title="y" href="${href}">y</a>`).join("")}`,
    );
    for (const forms of [{ fragment: fragment(json(...marks, ...chips)) }, { html: written }]) {
      const session = open(p(""));
      paste(session, [0, 0], { text: "?", ...forms });
      expect(stored(session)).toEqual(stored(open(p("xxxyyy"))));
    }
  });

  test("code with a mention, a chip or bold in it is code with their text", () => {
    const inside = [
      { type: "text", text: "a", marks: [{ type: "bold" }] },
      { type: "userMention", attrs: { userId: "u", name: "Ada" } },
    ];
    const session = open(p(""));
    paste(session, [0, 0], { text: "?", fragment: fragment([{ type: "codeBlock", attrs: { language: "python", wrap: true }, content: inside }], 0) });
    expect(stored(session)).toEqual(stored(open(code("aAda"), p(""))));
  });

  test.each(["__proto__", "constructor", "toString", "hasOwnProperty"])("code in a language called %s is shown under that name", (language) => {
    const written = `<pre data-pm-slice="0 0 []"><code class="language-${language}">x</code></pre>`;
    for (const forms of [{ fragment: fragment([{ type: "codeBlock", attrs: { language }, content: [{ type: "text", text: "x" }] }], 0) }, { html: written }]) {
      const session = open(p(""));
      const { patch } = applies(session, { type: "paste", range: between(session, [0, 0], [0, 0]), text: "?", ...forms });
      // As the view gets them: it can read a label that is a text, and nothing else.
      const sent = JSON.parse(JSON.stringify([patch, session.controller.snapshot().blocks[0]])) as unknown[];
      expect(sent[1]).toMatchObject({ kind: "codeBlock", label: language });
      expect(JSON.stringify(sent[0])).toContain(`"label":"${language}"`);
    }
  });

  describe("a toggle", () => {
    const [title, box] = [
      { type: "detailsSummary", content: [{ type: "text", text: "title" }] },
      { type: "detailsContent", content: json({ type: "text", text: "held" }) },
    ];
    const details = (...content: unknown[]) => [{ type: "details", attrs: { level: 2, color: "red" }, content }];
    const written = (inner: string) => `<details data-pm-slice="0 0 []" data-level="2" data-color="red">${inner}</details>`;
    const [titleHtml, boxHtml] = ["<summary>title</summary>", '<div data-type="detailsContent"><p>held</p></div>'];

    test.each<[name: string, forms: Partial<Pasted>]>([
      ["by its own form", { fragment: fragment(details(title, box), 0) }],
      ["by its HTML", { html: written(titleHtml + boxHtml) }],
      ["cut open in its title and in what it holds", { fragment: fragment(details(title, box), 2, 3) }],
    ])("is pasted as one, open, %s", (_, forms) => {
      const session = open(p(""));
      paste(session, [0, 0], { text: "?", ...forms });
      expect(stored(session)).toEqual(stored(open(toggle([text("title")], p("held")), p(""))));
      const shown = () => session.replica.blocks.map(({ toggle, toggles }, index) => [session.text(index), toggle, toggles?.length ?? 0]);
      const after = shown();
      expect(after.slice(0, 2)).toEqual([
        ["title", "open", 1],
        ["held", undefined, 1],
      ]);
      // It is the reader's to close, and an undo and a redo leave it as they find it.
      applies(session, { type: "undo" });
      expect(session.texts()).toEqual([""]);
      applies(session, { type: "redo" });
      expect(shown()).toEqual(after);
      session.controller.receive({ type: "disclose", block: session.ref(0), open: false });
      expect(shown()[0]).toEqual(["title", "closed", 1]);
    });

    test.each<[name: string, forms: Partial<Pasted>, lines: string[]]>([
      ["two titles", { fragment: fragment(details(title, title, box), 0) }, ["title", "title", "held"]],
      ["its title last", { fragment: fragment(details(box, title), 0) }, ["held", "title"]],
      ["two boxes", { fragment: fragment(details(title, box, box), 0) }, ["title", "held", "held"]],
      ["no box", { fragment: fragment(details(title), 0) }, ["title"]],
      ["no title", { fragment: fragment(details(box), 0) }, ["held"]],
      ["a line beside its box", { fragment: fragment(details(title, json({ type: "text", text: "loose" })[0], box), 0) }, ["title", "loose", "held"]],
      ["its title last, as HTML", { html: written(boxHtml + titleHtml) }, ["held", "title"]],
    ])("with %s is pasted as the lines in it", (_, forms, lines) => {
      const session = open(p(""));
      paste(session, [0, 0], { text: "?", ...forms });
      expect(session.texts().filter(Boolean)).toEqual(lines);
      expect(new Set(session.replica.blocks.map(({ kind }) => kind))).toEqual(new Set(["paragraph"]));
      expect(JSON.stringify(stored(session))).not.toContain("details");
    });
  });

  test("a mention and a date name nobody's notification, and a page link is one of this server", () => {
    const [source, target] = [
      open(line("x"), p("", link("here", "https://notes.example.org/page/p1"), link("there", "https://other.example.org/page/p1"))),
      open(p("")),
    ];
    const copied = copy(source, wholeOf(source));
    for (const form of [copied.fragment, copied.html]) expect(form).not.toMatch(/"(?:id|by|remind\w*)":(?!null)|data-(?:id|by|remind)/);
    paste(target, [0, 0], copied);
    const elements = [...(target.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).toArray()].filter((part) => part instanceof Y.XmlElement);
    const [mention, date, , page] = elements.map((element) => element.getAttributes() as Record<string, unknown>);
    expect(mention).toEqual({ userId: "u", name: "Ada" });
    expect(date).toEqual({ date: "2026-12-31" });
    // The page alone: its title is in what was copied, for other apps, and is not kept.
    expect(copied.html).toContain("Plans for 2027");
    expect(page).toEqual({ pageId: "p1" });
  });
});

describe("what cannot be pasted with its structure is pasted as text, and the steps before it can still be undone", () => {
  const two = fragment(json({ type: "text", text: "own" }), 1);
  const steps = (session: Session) => session.context.undoManager.undoStack.length;
  /** A page with an undo step, the paste, and what it says after each undo. */
  function pasted(forms: Pasted, fail: (session: Session) => void = () => {}, ...body: ContentNode[]) {
    const session = open(p("a "), ...body);
    applies(session, { type: "insert", at: point(session.ref(0), 2), text: "b " });
    pause(session);
    fail(session);
    paste(session, [0, 4], forms);
    return session;
  }
  const undone = (session: Session) => {
    expect(steps(session)).toBe(2);
    for (const text of ["a b ", "a "]) {
      applies(session, { type: "undo" });
      expect(session.texts()[0]).toBe(text);
    }
  };

  test("a page with a very long text takes both, structured", () => {
    for (const block of [p("x".repeat(126_000)), code("x".repeat(126_000))]) {
      const lines = [...json({ type: "text", text: "one", marks: [{ type: "bold" }] }), ...json({ type: "text", text: "two" })];
      const session = pasted({ text: "?", fragment: fragment(lines) }, undefined, block);
      expect(session.texts().slice(0, 2)).toEqual(["a b one", "two"]);
      undone(session);
    }
  });

  test("a form that fails while it is read leaves the other one, and both leave the text", () => {
    const web = html("<strong>web</strong>");
    const failing = (times: number) => (session: Session) => {
      const copying = (session.controller as unknown as { copying: { repeat: unknown } }).copying;
      const real = copying.repeat as (rule: string) => string | null;
      copying.repeat = (rule: string) => {
        if (times-- > 0) throw new RangeError("Too much");
        return real(rule);
      };
    };
    const item = { type: "taskList", content: [{ type: "taskItem", attrs: { repeat: "1w" }, content: json({ type: "text", text: "own" }) }] };
    const own = fragment([item], 0);
    const both = pasted({ text: "plain", fragment: own, html: web }, failing(1));
    expect(both.texts()).toEqual(["a b web"]);
    undone(both);
    const neither = pasted({ text: "plain", fragment: own }, failing(1));
    expect(neither.texts()).toEqual(["a b plain"]);
    undone(neither);
  });

  test("so does an edit that fails before it writes; one that fails later is taken back first", () => {
    const failing = (late: boolean) => (session: Session) => {
      const { binding } = session.context;
      const apply = binding.apply.bind(binding);
      vi.spyOn(binding, "apply").mockImplementation((intent, revision) => {
        if (intent.type !== "insertFragment") return apply(intent, revision);
        if (late) apply(intent, revision);
        throw new RangeError("Too much");
      });
    };
    const early = pasted({ text: "plain", fragment: two }, failing(false));
    expect(early.texts()).toEqual(["a b plain"]);
    undone(early);
    const late = pasted({ text: "plain", fragment: two }, failing(true));
    expect(late.texts()).toEqual(["a b plain"]);
  });

  test("marks and addresses of more bytes than one edit may write", () => {
    const colours = ["textColor", "highlight"].map((type) => ({ type, attrs: { color: "red" } }));
    const marks = [...["bold", "italic", "underline", "strike"].map((type) => ({ type })), ...colours];
    const link = [{ type: "link", attrs: { href: "https://a.example" } }];
    // On both sides of the limit, and close to it: the structure goes in, or the text does, and never at the cost of a step.
    const kinds = new Set<string>();
    for (let count = 400; count <= 520; count += 5) {
      const runs = Array.from({ length: count }, (_, index) => ({ type: "text", text: "x", marks: index % 2 ? marks : link }));
      // It is the bytes that decide: all of these can be read.
      expect(readFragment(JSON.parse(fragment(json(...runs))), { address: (href) => href, repeat: () => null, page: () => null })).toBeDefined();
      const session = pasted({ text: "plain", fragment: fragment(json(...runs)) });
      const [first] = session.texts();
      expect(["a b plain", `a b ${"x".repeat(count)}`]).toContain(first);
      kinds.add(first === "a b plain" ? "text" : "structure");
      undone(session);
    }
    expect(kinds.size).toBe(2);
  });

  test("text over the limit is refused before it is taken apart", () => {
    const session = open(p("alpha"));
    const split = vi.spyOn(String.prototype, "split");
    try {
      refuses(session, { type: "paste", range: range(session.ref(0), 1), text: "x\n".repeat(500_000), fragment: "{" }, "too-large");
      expect(split.mock.contexts.filter((text) => String(text).length > 24_000)).toEqual([]);
    } finally {
      split.mockRestore();
    }
  });
});

describe("where a paste goes", () => {
  const copied = (...body: ContentNode[]) => {
    const source = open(...body);
    return copy(source, wholeOf(source));
  };
  const two = () => copied(quote(line("one")), p("two"));

  test("into code goes the text alone, its line breaks too", () => {
    const session = open(code("ab"), p("below"));
    paste(session, [0, 1], { ...two(), text: "one\n\ntwo" });
    expect(stored(session)).toEqual(stored(open(code("aone\n\ntwob"), p("below"))));
  });

  test("over several blocks, dividers go with the rest; a card in the way stays, and nothing is pasted", () => {
    const session = open(p("alpha"), divider, bullets(p("x")), divider, p("omega"), table, p("end"));
    applies(session, { type: "paste", range: between(session, [0, 2], [4, 3]), ...two() });
    expect(session.texts()).toEqual([`alone bold site \ufffc \ufffc \ufffc \ufffc${hardBreak}end`, "twoga", "[Table]", "end"]);
    expect(session.block(1).quote).toBeUndefined();
    refuses(session, { type: "paste", range: between(session, [1, 1], [3, 1]), ...two() }, "protected");
  });

  test("into a page that is read only it is refused; a copy of it can be made", () => {
    const session = open(p("alpha"), p("omega"));
    session.controller.readOnly = true;
    refuses(session, { type: "paste", range: range(session.ref(0), 1), ...two() }, "read-only");
    expect(copy(session, wholeOf(session)).html).toContain("omega");
  });

  test("text that nobody could type into the page is refused with its forms, as without them", () => {
    const session = open(p("alpha"));
    refuses(session, { type: "paste", range: range(session.ref(0), 1), text: "a\ufffcb", html: "<p>x</p>" }, "invalid-text");
    refuses(session, { type: "paste", range: range(session.ref(0), 1), text: "x".repeat(24_001), fragment: "{" }, "too-large");
  });
});

describe("what a copy adds to its text", () => {
  test("a card is its text, and a page link has the title the page has now", () => {
    const session = open(p("above"), table, line("one"));
    const { text, ...forms } = copy(session, wholeOf(session));
    for (const [form, value] of Object.entries(forms)) {
      const target = open(p(""));
      paste(target, [0, 0], { text, [form]: value });
      expect(target.texts().slice(0, 2)).toEqual(["above", "cell"]);
      const labels = target.replica.blocks[2]!.runs.flatMap(({ atom }) => atom?.label ?? []);
      expect(labels).toEqual(["@Ada", expect.stringMatching(/^@.*Dec 31$/), "Site", "Plans for 2027"]);
    }
    expect(forms.html).toContain("📄 Plans for 2027");
    expect(forms.html).toContain("https://notes.example.org/page/p1");
  });

  test("a caret copies none; of a page that has changed since, the view asks again", () => {
    const session = open(p("alpha"), p("omega"));
    expect(session.copied(range(session.ref(0), 2))).toEqual({ type: "copied", id: 1 });
    const before = session.replica.revision;
    applies(session, { type: "insert", at: point(session.ref(0), 0), text: "x" });
    expect(session.copied(wholeOf(session), before)).toEqual({ type: "copied", id: 1, stale: true });
    expect(session.copied(wholeOf(session)).html).toContain("xalpha");
  });

  test("copying writes nothing and ends no undo step", () => {
    const session = open(p("alpha"), p("omega"));
    applies(session, { type: "insert", at: point(session.ref(0), 0), text: "x" });
    const state = canonicalState(session.doc);
    copy(session, wholeOf(session));
    expect(canonicalState(session.doc)).toEqual(state);
    applies(session, { type: "insert", at: point(session.ref(0), 1), text: "y" });
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["alpha", "omega"]);
  });
});
