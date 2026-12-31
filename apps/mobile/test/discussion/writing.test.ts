import { describe, expect, it } from "vitest";
import looks from "../../../../packages/shared/test/fixtures/comment-looks.json";
import typed from "../../../../packages/shared/test/fixtures/comment-typed.json";
import { CommentDraft, type DraftOptions, type DraftStart } from "../../src/discussion/writing/draft";
import { blockText, validText, type Delivery, type Run, type Snapshot } from "../../src/document/input/protocol";
import type { CommentText } from "../../src/reuse/comments";
import { Field } from "./field";

const issuer = "https://nibloft.example";
const item = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a12";
const options: DraftOptions = {
  issuer,
  formatting: true,
  label: (name, attrs) => ({ kind: "known", label: name === "userMention" ? `@${attrs.name}` : name === "pageLink" ? `page ${attrs.pageId}` : "file" }),
  copying: {
    address: (href) => href,
    repeat: () => null,
    page: (href) => /^https:\/\/nibloft\.example\/page\/([\w-]+)$/.exec(href)?.[1] ?? null,
    pageAddress: (id) => `${issuer}/page/${id}`,
    pageTitle: () => undefined,
    label: (name, attrs) => (name === "userMention" ? `@${attrs.name}` : name),
    opaque: () => "",
    card: () => "",
  },
};

/** Runs with the same marks are one: a view may hold them apart. */
const tidy = ({ revision, blocks }: Snapshot) => ({
  revision,
  blocks: blocks.map((block) => {
    const runs: Run[] = [];
    for (const run of block.runs) {
      const last = runs.at(-1);
      if (last && !last.atom && !run.atom && JSON.stringify(last.marks) === JSON.stringify(run.marks))
        runs[runs.length - 1] = { ...last, text: last.text + run.text };
      else runs.push(run);
    }
    return { ...block, runs };
  }),
});

/** The native view, which must show what the draft has after each thing it is told. */
class View extends Field {
  readonly detach: () => void;

  constructor(readonly draft: CommentDraft) {
    super(draft.snapshot, (event) => draft.receive(event));
    this.detach = draft.attach((delivery) => this.deliver(delivery));
  }

  override deliver(delivery: Delivery) {
    super.deliver(delivery);
    // Where the native view moves the caret with the text around it.
    if (delivery.type === "remote") this.caret = this.draft.selection;
    expect(tidy(this.shown)).toEqual(tidy(this.draft.snapshot));
    if (delivery.type === "acks")
      for (const point of [this.caret.from, this.caret.to]) {
        const block = this.shown.blocks.find(({ ref }) => ref === point.block);
        expect(block && point.offset <= blockText(block).length).toBe(true);
      }
    for (const block of this.shown.blocks) for (const run of block.runs) if (!run.atom) expect(validText(run.text)).toBe(true);
  }
}

const write = (start?: DraftStart, more: Partial<DraftOptions> = {}) => new View(new CommentDraft({ ...options, ...more }, start));
const from = (comment: CommentText): DraftStart => ({ comment, names: new Map([["ada-1", "Ada"]]) });

describe("a comment that is written on the iPad", () => {
  it("stays a plain comment until it has some formatting", async () => {
    const view = write();
    view.type("One & two");
    expect(await view.draft.finish()).toEqual({ body: "One & two", format: "plain" });
    view.type(" **three** ");
    expect(await view.draft.finish()).toEqual({ body: "One & two **three**", format: "markdown" });
  });

  it("shows formatting while it is typed, and Backspace gives the signs back", async () => {
    const view = write();
    view.type("a **b**");
    expect(tidy(view.shown).blocks[0]!.runs).toEqual([{ text: "a " }, { text: "b", marks: [{ type: "bold" }] }]);
    view.back();
    expect(view.text).toEqual(["a **b**"]);
    expect(view.undo[1]).toBe(true);
  });

  it("makes lists, quotes and code of what is typed at the start of a line", () => {
    const view = write();
    view.type("- one\ntwo\n\n> said\n\n```ts x\ny");
    expect(view.text).toEqual(["• one", "• two", "| said", "# x\ny"]);
    expect(view.shown.blocks.at(-1)).toMatchObject({ kind: "codeBlock", label: "ts" });
  });

  it("answers what was typed ahead of a change as stale, so that the view asks again in the new text", () => {
    const view = write();
    view.type("**b*");
    const { from } = view.caret;
    const acks = view.ask({ type: "insert", at: from, text: "*" }, { type: "insert", at: { ...from, offset: from.offset + 1 }, text: "c" });
    expect(acks.map((ack) => (ack.status === "refused" ? ack.reason : ack.status))).toEqual(["applied", "stale"]);
    expect(view.text).toEqual(["b"]);
  });

  it("goes on in bold on the next line, and where the caret goes that ends", () => {
    const view = write();
    view.ask({ type: "toggleMark", range: view.caret, mark: { type: "bold" } });
    expect(view.draft.state().active.bold).toBe(true);
    // The view tells of the caret it was just given.
    view.draft.receive({ type: "selection", selectionIntent: { revision: view.shown.revision, selection: view.caret } });
    view.type("a\u2028");
    view.type("b");
    expect(view.shown.blocks.map(({ runs }) => runs)).toEqual([[{ text: "a", marks: [{ type: "bold" }] }], [{ text: "b", marks: [{ type: "bold" }] }]]);
  });

  it("formats several lines from the bar", async () => {
    const view = write();
    view.ask({ type: "paste", range: view.caret, text: "one\ntwo" });
    expect(view.draft.state().pasted).toBe(true);
    view.select(0, 0, 1, 3);
    view.ask({ type: "formatBlocks", range: view.caret, format: "ordered" });
    expect(view.text).toEqual(["1. one", "2. two"]);
    expect(view.draft.state().active.ordered).toBe(true);
    expect(await view.draft.finish()).toEqual({ body: "1. one\n2. two", format: "markdown" });
  });

  it("makes code of the lines that were just pasted", async () => {
    const view = write();
    view.ask({ type: "paste", range: view.caret, text: "if (a) {\n  b\n}" });
    view.draft.pastedToCode();
    expect(view.text).toEqual(["# if (a) {\n  b\n}"]);
    expect(view.draft.state().pasted).toBe(false);
  });

  it("links words and addresses, and refuses one that is none", async () => {
    const view = write();
    view.type("see it");
    view.select(0, 4, 0, 6);
    view.ask({ type: "setLink", range: view.caret, href: "example.com/a" });
    expect(await view.draft.finish()).toEqual({ body: "see [it](https://example.com/a)", format: "markdown" });
    for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"])
      expect(view.ask({ type: "setLink", range: view.caret, href })).toMatchObject([{ status: "refused", reason: "invalid-text" }]);
  });

  it("puts somebody and an item in the place of the word after an @", async () => {
    const view = write();
    view.type("Ask @ad");
    const { from } = view.caret;
    const range = { from: { ...from, offset: 4 }, to: from };
    expect(view.ask({ type: "insertInline", range, expected: "@xx", inline: "{}" })).toMatchObject([{ reason: "conflict" }]);
    view.ask({
      type: "insertInline",
      range,
      expected: "@ad",
      inline: JSON.stringify({ name: "userMention", attrs: { id: "m1", userId: "ada-1", name: "Ada" } }),
    });
    view.type("now");
    expect(view.text).toEqual(["Ask @Ada now"]);
    expect(await view.draft.finish()).toEqual({ body: "Ask <@ada-1> now", format: "plain" });
  });

  it("makes a link of a key the iPad knows, and of no other", async () => {
    const view = write(undefined, { pageOf: async (key) => (key === "WEB-12" ? item : null) });
    view.type("WEB-12 and WEB-13 ");
    await new Promise((resolve) => setTimeout(resolve));
    expect(view.text).toEqual([`page ${item} and WEB-13 `]);
    view.type("WEB-12");
    expect(await view.draft.finish()).toEqual({ body: `[@](/page/${item}) and WEB-13 [@](/page/${item})`, format: "markdown" });
  });

  it.each(typed.typed)("makes of what is typed what the web makes of it: %j", async (text, body, format) => {
    const view = write(undefined, { pageOf: async (key) => (key === "WEB-12" ? item : null) });
    for (const letter of text!) {
      view.type(letter);
      await new Promise((resolve) => setTimeout(resolve));
    }
    expect(await view.draft.finish()).toEqual({ body: body!.replaceAll("PAGE", item), format });
  });

  it("asks for a key again when nobody could say before, and once is enough when somebody could", async () => {
    const asked: string[] = [];
    let online = false;
    const view = write(undefined, { pageOf: async (key) => (asked.push(key), online ? (key === "WEB-12" ? item : null) : undefined) });
    view.type("WEB-12 and ACME-1 ");
    await new Promise((resolve) => setTimeout(resolve));
    expect(view.text).toEqual(["WEB-12 and ACME-1 "]);
    online = true;
    expect(await view.draft.finish()).toEqual({ body: `[@](/page/${item}) and ACME-1`, format: "markdown" });
    await view.draft.finish();
    expect(asked).toEqual(["WEB-12", "ACME-1", "WEB-12", "ACME-1"]);
  });

  it("sends a key as text when the search for it does not end", async () => {
    const view = write(undefined, { pageOf: () => Promise.reject(new Error("closed")) });
    view.type("WEB-12");
    expect(await view.draft.finish()).toEqual({ body: "WEB-12", format: "plain" });
  });

  it("writes lines of text for a server without formatting", async () => {
    const view = write(undefined, { formatting: false });
    view.type("**a** - ");
    view.ask({ type: "paste", range: view.caret, text: "x\n- y https://example.com ", html: "<b>x</b>" });
    expect(view.ask({ type: "toggleMark", range: view.caret, mark: { type: "bold" } })).toMatchObject([{ reason: "unsupported" }]);
    expect(await view.draft.finish()).toEqual({ body: "**a** - x\n- y https://example.com", format: "plain" });
  });

  it("keeps the form of a comment with formatting there, also without any left", async () => {
    const view = write(from({ body: "**a**", format: "markdown" }), { formatting: false });
    view.select(0, 0, 0, 1);
    view.ask({ type: "toggleMark", range: view.caret, mark: { type: "bold" } });
    view.type("1 * 2");
    expect(await view.draft.finish()).toMatchObject({ format: "markdown" });
  });

  it("copies with its form and pastes it again, with no page or address of elsewhere", async () => {
    const view = write(from({ body: `**a** [@](/page/${item}) <@ada-1>\n- b`, format: "markdown" }));
    const last = view.shown.blocks.at(-1)!;
    const range = { from: { block: view.shown.blocks[0]!.ref, offset: 0 }, to: { block: last.ref, offset: 1 } };
    view.draft.receive({ type: "copy", id: 1, revision: view.shown.revision, range });
    const copied = view.told.at(-1) as Extract<Delivery, { type: "copied" }>;
    expect(copied.html).toContain("<strong>a</strong>");
    for (const form of [{ fragment: copied.fragment }, { html: copied.html }]) {
      const other = write();
      other.ask({ type: "paste", range: other.caret, text: "a", ...form });
      expect(await other.draft.finish()).toEqual({ body: `**a** [@](/page/${item}) <@ada-1>\n- b`, format: "markdown" });
    }
    const strange = write();
    const fragment = {
      version: 1,
      openStart: 0,
      openEnd: 0,
      content: [
        { type: "heading", content: [{ type: "text", text: "T", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] },
        { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: item, href: `https://elsewhere.example/page/${item}`, title: "Theirs" } }] },
        { type: "commentFile", attrs: { key: "file-of-another" } },
        { type: "image", attrs: { src: "https://elsewhere.example/x.png" } },
      ],
    };
    strange.ask({ type: "paste", range: strange.caret, text: "x", fragment: JSON.stringify(fragment) });
    expect(await strange.draft.finish()).toEqual({ body: "T\nTheirs", format: "plain" });
  });

  it("holds more than a page could be in an answer to what does not fit", () => {
    const view = write();
    expect(view.ask({ type: "paste", range: view.caret, text: "x".repeat(10_001) })).toMatchObject([{ reason: "too-large" }]);
  });
});

describe("a comment that is edited on the iPad", () => {
  const cases = looks.map(({ body }, index): [string, CommentText] => [`${index + 1}`, { body, format: "markdown" }]);
  it("has the list of cases that the web shows", () => expect(cases.length).toBeGreaterThan(20));
  it.each(cases)("is the same text again when nothing was changed: %s", async (_name, comment) => {
    const view = write(from(comment));
    const once = await view.draft.finish();
    const again = await write(from(once)).draft.finish();
    expect(again).toEqual(once);
    expect(view.draft.changed).toBe(false);
  });
});

describe("any order of edits", () => {
  // A small generator, so that a failure can be run again.
  const random = (seed: number) => () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648), seed / 2_147_483_648);
  it.each(Array.from({ length: 60 }, (_, seed) => seed + 1))("leaves the view with what is stored (%i)", async (seed) => {
    const next = random(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
    const view = write(from({ body: "One **two** 😀\n\n1. a\n2. b\n   - c\n\n> q\n\n```js\nx\n  y\n```", format: "markdown" }));
    const place = () => {
      const line = Math.floor(next() * view.shown.blocks.length);
      const text = blockText(view.shown.blocks[line]!);
      let offset = Math.floor(next() * (text.length + 1));
      if (/[\udc00-\udfff]/.test(text[offset] ?? "")) offset--;
      return { line, offset };
    };
    for (let step = 0; step < 80; step++) {
      const [a, b] = [place(), place()].sort((x, y) => x.line - y.line || x.offset - y.offset) as [ReturnType<typeof place>, ReturnType<typeof place>];
      if (next() < 0.4) view.select(a.line, a.offset);
      else if (next() < 0.3) view.select(a.line, a.offset, b.line, b.offset);
      const { caret } = view;
      const at = caret.to;
      pick<() => void>([
        () => view.type(pick(["a", "😀", "**x** ", "`c` ", "- ", "1. ", "> ", "*i*", "```\n", "https://example.com ", "\u2028"])),
        () => view.type("\n"),
        () => view.back(),
        () => view.ask({ type: "joinForward", at }),
        () => view.ask({ type: "delete", range: caret }),
        () => view.ask({ type: "toggleMark", range: caret, mark: { type: pick(["bold", "italic", "code"] as const) } }),
        () =>
          view.ask({ type: "formatBlocks", range: caret, format: pick(["bullet", "ordered", "quote", "codeBlock", "indent", "outdent"] as const) as never }),
        () => view.ask({ type: "paste", range: caret, text: pick(["p\nq", "one", "- a\n\n- b"]) }),
        () => view.ask({ type: "setLink", range: caret, href: pick(["example.com", null]) }),
        () => view.ask({ type: "exitCode", at }),
        () => view.ask({ type: pick(["undo", "redo"] as const) }),
        () => view.draft.pastedToCode(),
      ])();
    }
    // What is stored is read as what was written: the same document again.
    const stored = await view.draft.finish();
    expect(await write(from(stored)).draft.finish()).toEqual(stored);
  });
});
