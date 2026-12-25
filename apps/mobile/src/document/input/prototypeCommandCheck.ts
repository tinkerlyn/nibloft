import type { CheckState } from "./DocumentInput";
import type { CheckModel } from "./prototypeCheck";
import { check, selection as span, sleep } from "./prototypeCheckTools";
import { atom, blockText, hardBreak, type Block, type Delivery, type InputEvent, type Mark, type Refusal, type Selection } from "./protocol";

export interface CommandCheck {
  model: CheckModel;
  events: InputEvent[];
  deliveries: Delivery[];
  step(type: string, other?: object): Promise<CheckState>;
  drain(match: (state: CheckState) => boolean): Promise<CheckState>;
  remote(block: string, from: number, to: number, text: string): Promise<void>;
  setReadOnly(value: boolean): Promise<void>;
}

/** Shortcuts, the edit menu, the shortcut bar, atoms, cards, dividers, to-dos, paste, copy, read-only and undo. */
export async function runCommandCheck({ model, events, deliveries, step, drain, remote, setReadOnly }: CommandCheck): Promise<string[]> {
  const cases: string[] = [];
  // Blocks by name (their blockId) or by display ref.
  const block = (name: string) => model.block(name);
  const selection = (name: string, from: number, to = from) => span(model.ref(name) ?? name, from, to);
  const refusedAck = (count: number, reason: Refusal) =>
    deliveries.slice(count).some((delivery) => delivery.type === "acks" && delivery.acks.some((ack) => ack.status === "refused" && ack.reason === reason));
  const text = (ref: string) => {
    const found = block(ref);
    return found ? blockText(found) : undefined;
  };
  const marks = (ref: string, offset: number) => {
    let start = 0;
    for (const run of block(ref)?.runs ?? []) {
      if (offset >= start && offset < start + run.text.length) return (run.marks ?? []).map((mark) => mark.type);
      start += run.text.length;
    }
    return [];
  };
  const since = (count: number) => events.slice(count);
  const refusedSince = (count: number, reason: string) => since(count).some((event) => event.type === "refused" && event.reason === reason);
  const after = (name: string) => model.after(name);
  const run = async (kind: "key" | "menu" | "bar" | "voiceAction", name: string, until: (block: (ref: string) => Block | undefined) => boolean) => {
    await step(kind, { name });
    await drain(() => until(block));
  };

  // Formatting shortcuts, and the same commands from the edit menu.
  await remote("intro", 0, text("intro")!.length, "alpha beta gamma");
  await step("focus");
  await step("select", { selection: selection("intro", 0, 5) });
  const state = await step("controls");
  const shortcuts = ["bold", "italic", "underline", "strike", "code", "highlight", "link", "paragraph", "heading1", "heading2", "heading3"];
  for (const name of [...shortcuts, "bullet", "ordered", "task", "undo", "redo", "softBreak", "forward", "moveUp", "moveDown"]) {
    check(state.shortcuts.includes(name), `No ${name} shortcut`);
  }
  for (const name of ["bold", "italic", "underline", "strike", "code", "link"]) check(state.menu.includes(name), `No ${name} menu item`);
  check(state.menu.slice(0, 3).join() === "bold,italic,link" && state.menu.at(-1) === "system", "The edit menu does not start with Bold, Italic and Link");
  // Each block type is an action in the shortcut bar's menu, which works outside the text view's responder chain.
  for (const name of [
    "blockType",
    "indent",
    "outdent",
    "toggleTask",
    "undo",
    "redo",
    "paragraph",
    "heading1",
    "heading2",
    "heading3",
    "bullet",
    "ordered",
    "task",
    "quote",
    "callout",
    "codeBlock",
    "divider",
    "moveUp",
    "moveDown",
  ]) {
    check(state.bar.includes(name), `No ${name} in the shortcut bar`);
  }
  // Code excludes every other mark, as on the web: it is checked on its own.
  for (const name of ["bold", "italic", "underline", "strike", "highlight"] as const) {
    await run("key", name, () => marks("intro", 0).includes(name));
  }
  await run("key", "code", () => marks("intro", 0).join() === "code");
  cases.push("⌘B, ⌘I, ⌘U, ⌘⇧S, ⌘⇧H and ⌘E mark the selection; code replaces the other marks");
  await run("menu", "code", () => !marks("intro", 0).includes("code"));
  for (const name of ["bold", "italic", "underline", "strike"] as const) {
    await run("menu", name, () => marks("intro", 0).includes(name));
    await run("menu", name, () => !marks("intro", 0).includes(name));
  }
  cases.push("Bold, Italic, Underline, Strikethrough and Code in the edit menu add and remove the marks, before the system's own items");

  // The link prompt, then Open Link inside the link.
  await step("key", { name: "link" });
  check((await step("inspect")).linkPrompt, "⌘K did not open the link prompt");
  await step("linkSubmit", { text: "example.com" });
  await drain(() => block("intro")?.runs[0]?.marks?.some((mark) => mark.type === "link" && mark.href === "https://example.com") === true);
  await step("select", { selection: selection("intro", 2) });
  check((await step("controls")).menu.includes("openLink"), "No Open Link inside a link");
  const opening = events.length;
  await step("menu", { name: "openLink" });
  await drain(() => since(opening).some((event) => event.type === "openLink" && event.href === "https://example.com"));
  await step("select", { selection: selection("intro", 0, 5) });
  await step("key", { name: "link" });
  await step("linkSubmit", { text: "" });
  await drain(() => !marks("intro", 0).includes("link"));
  cases.push("⌘K asks for an address in a native alert, sets and removes the link; Open Link reports it");

  // While the prompt is open the page changes before the selected text: the answer is for the same words.
  await step("select", { selection: selection("intro", 6, 10) });
  await step("key", { name: "link" });
  await remote("intro", 0, 0, "My ");
  await step("linkSubmit", { text: "example.com" });
  await drain(() => marks("intro", 9).includes("link"));
  const linked = block("intro")!.runs.filter((item) => item.marks?.some((mark) => mark.type === "link"));
  check(linked.map((item) => item.text).join() === "beta", `The answered prompt linked ${JSON.stringify(linked)}`);
  await step("key", { name: "link" });
  await step("linkSubmit", { text: "" });
  await drain(() => !marks("intro", 9).includes("link"));
  await remote("intro", 0, 3, "");
  cases.push("The link prompt's answer is for the text it was opened for, wherever a change made meanwhile moved it");

  // The same over lines of two blocks, from the middle of one to the middle of the next. The selection stays.
  const lines: Selection = { from: { block: model.ref("centered")!, offset: 6 }, to: { block: model.ref("quote-outer")!, offset: 5 } };
  const linesHave = (type: Mark["type"]) =>
    marks("centered", 6).includes(type) &&
    marks("centered", text("centered")!.length - 1).includes(type) &&
    marks("quote-outer", 0).includes(type) &&
    marks("quote-outer", 4).includes(type);
  const linesLack = (type: Mark["type"]) =>
    !["centered", "quote-outer"].some((name) => block(name)!.runs.some((item) => item.marks?.some((mark) => mark.type === type)));
  const outside = () => [...marks("centered", 5), ...marks("quote-outer", 5)].length === 0;
  const kept = async (what: string) => {
    const now = (await step("inspect")).selection;
    const same = (["from", "to"] as const).every((end) => now?.[end].block === lines[end].block && now[end].offset === lines[end].offset);
    check(same, `The selection over two blocks did not stay after ${what}: ${JSON.stringify(now)}`);
  };
  await step("select", { selection: lines });
  for (const kind of ["key", "menu"] as const) {
    for (const name of ["bold", "italic", "underline", "strike"] as const) {
      await run(kind, name, () => linesHave(name) && outside());
      await kept(name);
      await run(kind, name, () => linesLack(name));
    }
  }
  await step("key", { name: "link" });
  check((await step("inspect")).linkPrompt, "⌘K did not open the link prompt over two blocks");
  await step("linkSubmit", { text: "example.com" });
  await drain(() => linesHave("link") && outside());
  await kept("a link");
  await sleep(600);
  await run("key", "undo", () => linesLack("link"));
  await run("key", "redo", () => linesHave("link"));
  await step("select", { selection: lines });
  await step("key", { name: "link" });
  await step("linkSubmit", { text: "" });
  await drain(() => linesLack("link"));
  cases.push("Marks and links go over the selected lines of two blocks, as one undo step, and the selection stays");

  // Block types, a quote, a callout and depth over the first three lines, which are a title, text and a heading.
  const three = ["title", "intro", "heading"] as const;
  const over = (...names: readonly string[]): Selection => ({
    from: { block: model.ref(names[0])!, offset: 2 },
    to: { block: model.ref(names.at(-1)!)!, offset: 4 },
  });
  const all = (names: readonly string[], match: (found: Block) => boolean) => names.every((name) => match(block(name)!));
  const keeps = async (names: readonly string[], what: string) => {
    const [now, wanted] = [(await step("inspect")).selection, over(...names)];
    const same = (["from", "to"] as const).every((end) => now?.[end].block === wanted[end].block && now[end].offset === wanted[end].offset);
    check(same, `The selection over several lines did not stay after ${what}: ${JSON.stringify(now)}`);
  };
  const written = three.map((name) => text(name)).join("\n");
  const kinds = () => three.map((name) => block(name)!.kind).join();
  await step("select", { selection: over(...three) });
  await run("key", "bullet", () => all(three, ({ kind, depth }) => kind === "bullet" && depth === 0));
  await keeps(three, "making a list");
  await run("key", "undo", () => kinds() === "heading1,paragraph,heading2");
  await run("key", "redo", () => all(three, ({ kind }) => kind === "bullet"));
  await step("select", { selection: over("intro", "heading") });
  for (const [kind, depth] of [
    ["key", 1],
    ["bar", 0],
  ] as const) {
    await run(kind, depth ? "indent" : "outdent", () => all(["intro", "heading"], (line) => line.depth === depth));
    await keeps(["intro", "heading"], depth ? "indenting" : "outdenting");
  }
  await step("select", { selection: over(...three) });
  await run("bar", "paragraph", () => all(three, ({ kind, depth }) => kind === "paragraph" && depth === undefined));
  await keeps(three, "making text of a list");
  for (const quote of [1, undefined]) await run("bar", "quote", () => all(three, (line) => (line.quote || undefined) === quote));
  for (const callouts of [1, undefined]) {
    await run("bar", "callout", () => all(three, (line) => line.callouts?.length === callouts && line.callouts?.[0].ref === block("title")!.callouts?.[0].ref));
    await keeps(three, "a callout");
  }
  await run("key", "heading2", () => all(three, ({ kind }) => kind === "heading2"));
  await keeps(three, "making headings");
  const dividers = events.length;
  await step("bar", { name: "divider" });
  await drain(() => refusedSince(dividers, "unsupported"));
  check(written === three.map((name) => text(name)).join("\n"), "Block types over several lines changed their text");
  await step("select", { selection: selection("intro", 3) });
  await run("key", "paragraph", (find) => find("intro")?.kind === "paragraph");
  await step("select", { selection: selection("title", 3) });
  await run("key", "heading1", (find) => find("title")?.kind === "heading1");
  cases.push(
    "Block types, a list, a quote, a callout and depth go over several selected lines, each as one undo step, and the selection stays; a divider is refused",
  );

  // Block types from the shortcuts and the shortcut bar. Text lifts the item out of its list.
  await step("select", { selection: selection("intro", 3) });
  for (const name of ["heading1", "heading2", "heading3", "paragraph", "bullet", "paragraph", "ordered", "paragraph", "task", "paragraph"] as const) {
    await run("key", name, (find) => find("intro")?.kind === name && !find("intro")?.depth);
    await step("select", { selection: selection("intro", 3) });
  }
  await run("key", "bullet", (find) => find("intro")?.kind === "bullet");
  await step("select", { selection: selection("intro", 3) });
  const words = text("intro");
  for (const name of ["ordered", "task", "bullet"] as const) {
    await run("bar", name, (find) => find("intro")?.kind === name && text("intro") === words);
    await step("select", { selection: selection("intro", 3) });
  }
  const headingInList = deliveries.length;
  await step("key", { name: "heading1" });
  await drain(() => refusedAck(headingInList, "unsupported"));
  check(block("intro")?.kind === "bullet", "A refused heading in a list changed the Document");
  await run("key", "paragraph", (find) => find("intro")?.kind === "paragraph");
  // An item indents under the item before it.
  await step("select", { selection: selection("ordered-next", 3) });
  await run("key", "indent", (find) => find("ordered-next")?.depth === 1);
  await run("bar", "outdent", (find) => find("ordered-next")?.depth === 0);
  await run("bar", "indent", (find) => find("ordered-next")?.depth === 1);
  await run("key", "outdent", (find) => find("ordered-next")?.depth === 0);
  await step("select", { selection: selection("intro", 3) });
  await run("bar", "heading2", (find) => find("intro")?.kind === "heading2");
  await step("select", { selection: selection("intro", 3) });
  check((await step("controls")).caretFitsFont, "The caret is not as tall as the heading's font");
  await run("bar", "paragraph", (find) => find("intro")?.kind === "paragraph");
  await step("select", { selection: selection("intro", 3) });
  check((await step("controls")).caretFitsFont, "The caret is not as tall as the paragraph's font");
  cases.push("The caret is as tall as its line's font in a heading and a paragraph");
  for (const callouts of [1, undefined]) {
    await step("select", { selection: selection("intro", 3) });
    await run("bar", "callout", (find) => find("intro")?.callouts?.length === callouts);
  }
  // In code, Enter, Tab and a paste write plain text, and none of the text's formatting is offered.
  await run("bar", "codeBlock", (find) => find("intro")?.kind === "codeBlock");
  const line = text("intro")!;
  await step("select", { selection: selection("intro", 0) });
  await step("type", { text: "\n" });
  await run("key", "indent", () => text("intro") === `${hardBreak}  ${line}`);
  await run("key", "outdent", () => text("intro") === `${hardBreak}${line}`);
  await step("select", { selection: selection("intro", 0) });
  await step("paste", { text: "one\ntwo" });
  await drain(() => text("intro") === `one${hardBreak}two${hardBreak}${line}`);
  await step("select", { selection: selection("intro", 0, 3) });
  check(!(await step("controls")).menu.includes("bold"), "The edit menu offers Bold in code");
  await step("select", { selection: selection("intro", 0, `one${hardBreak}two${hardBreak}`.length) });
  await step("backspace");
  await drain(() => text("intro") === line);
  await step("select", { selection: selection("intro", 3) });
  await run("bar", "paragraph", (find) => find("intro")?.kind === "paragraph");
  cases.push("The block menu's Code block makes the line code, where Enter, Tab and a paste write plain text, and Text makes it a line again");
  cases.push("⌘⌥0–3, ⌘⇧7–9, Tab and ⇧Tab, and the shortcut bar's block menu, indent and outdent change the block");
  cases.push("The block menu's Callout puts the line in a callout and takes it out again");
  const below = after("intro")!.ref;
  for (const kind of ["key", "bar", "voiceAction"] as const) {
    await step("select", { selection: selection("intro", 3) });
    await run(kind, "moveDown", () => after(below)?.ref === model.ref("intro"));
    const moved = (await step("inspect")).selection?.from;
    check(moved?.block === model.ref("intro") && moved?.offset === 3, "The caret did not stay in the moved line");
    await run(kind, "moveUp", () => after("intro")?.ref === below);
  }
  cases.push("⌘⇧↓ and ⌘⇧↑, the block menu and VoiceOver's actions move the line past the next one and back, with the caret in it");
  cases.push("The shortcut bar's block menu makes a list one of another kind, with its text; a heading in a list is refused");

  await step("select", { selection: selection("intro", 3) });
  await run("bar", "quote", (find) => find("intro")?.quote === 1 && text("intro") === words);
  await step("select", { selection: selection("intro", 3) });
  await run("bar", "quote", (find) => !find("intro")?.quote && text("intro") === words);
  await step("select", { selection: selection("intro", 3) });
  await run("bar", "divider", () => after("intro")?.kind === "divider");
  const inserted = after("intro")!.ref;
  // A selection over just the divider deletes it.
  await step("select", { selection: { from: { block: inserted, offset: 0 }, to: { block: inserted, offset: 1 } } });
  await step("backspace");
  await drain(() => !block(inserted));
  // Forward delete at the end of the line before the fixture's divider deletes the divider.
  await step("select", { selection: selection("quote", text("quote")!.length) });
  await run("key", "forward", () => !block("divider"));
  cases.push("The shortcut bar puts a line in a quote, takes it out and inserts a divider; a selected divider and forward delete before one remove it");

  // To-dos: the shortcut bar's check and the checkbox.
  await step("select", { selection: selection("task-open", 2) });
  await run("bar", "toggleTask", (find) => find("task-open")?.checked === true);
  // Edits within 500 ms are one undo step, as on the web: wait so that undo takes back only the checkbox.
  await sleep(600);
  await step("checkbox", { block: model.ref("task-open") });
  await drain(() => block("task-open")?.checked === false);
  cases.push("The shortcut bar's check and the checkbox toggle a to-do");

  // Undo and redo forwarded from the system's undo manager, the shortcut and the shortcut bar.
  const before = blockText(block("task-open")!);
  check((await step("inspect")).canUndo, "The undo manager does not offer undo");
  await sleep(600);
  await step("undoGesture");
  await drain(() => block("task-open")?.checked === true);
  await step("redoGesture");
  await drain(() => block("task-open")?.checked === false);
  await run("key", "undo", (find) => find("task-open")?.checked === true);
  await run("key", "redo", (find) => find("task-open")?.checked === false);
  await run("bar", "undo", (find) => find("task-open")?.checked === true);
  await run("bar", "redo", (find) => find("task-open")?.checked === false);
  check(blockText(block("task-open")!) === before, "Undo changed the to-do's text");
  cases.push("Undo and redo travel to JavaScript from the undo manager, ⌘Z, ⌘⇧Z and the shortcut bar");

  // ⇧Return inserts a soft break.
  await step("select", { selection: selection("intro", 5) });
  await run("key", "softBreak", () => text("intro")!.includes(hardBreak));
  cases.push("⇧Return inserts a line break inside the block");

  // Inline atoms are deleted as a unit; an opaque one is protected.
  const mentions = text("mentions")!;
  await step("select", { selection: selection("mentions", mentions.indexOf(atom) + 1) });
  await step("backspace");
  await drain(() => !block("mentions")!.runs.some((item) => item.atom?.label === "@Ada Lovelace"));
  const protectedAt = blockText(block("mentions")!).lastIndexOf(atom) + 1;
  const refusals = events.length;
  await step("select", { selection: selection("mentions", protectedAt) });
  await step("backspace");
  await drain(() => refusedSince(refusals, "protected"));
  check(
    block("mentions")!.runs.some((item) => item.atom?.kind === "opaque"),
    "The protected atom was deleted",
  );
  cases.push("A mention is deleted as a unit and protected content is refused");

  // A card refuses typing, reports open, and Enter on it adds a paragraph after it.
  const cardRefusals = events.length;
  await step("select", { selection: selection("archive", 1) });
  await step("type", { text: "x" });
  await drain(() => refusedSince(cardRefusals, "protected"));
  const openEvents = events.length;
  await step("openCard", { block: model.ref("archive") });
  await drain(() => since(openEvents).some((event) => event.type === "open" && event.block === model.ref("archive")));
  await step("select", { selection: selection("archive", 1) });
  await step("type", { text: "\n" });
  await drain(() => after("archive")?.kind === "paragraph" && text(after("archive")!.ref) === "");
  cases.push("A card refuses edits, its View button reports open, and Enter after it adds a paragraph");

  // Paste of several lines, a text drop, and copy with atom labels and card previews.
  await step("select", { selection: selection("long", text("long")!.length) });
  await step("paste", { text: " one\ntwo\r\nthree" });
  await drain(() => text("long")!.endsWith(" one") && text(after("long")!.ref) === "two" && text(after(after("long")!.ref)!.ref) === "three");
  await step("drop", { text: "Dropped ", selection: selection("languages", 0) });
  await drain(() => text("languages")!.startsWith("Dropped "));
  await step("select", { selection: selection("mentions", 0, text("mentions")!.length) });
  const copied = (await step("copy")).pasteboard ?? "";
  const labels = block("mentions")!.runs.flatMap((item) => (item.atom ? [item.atom.label] : []));
  check(labels.length > 0 && labels.every((label) => copied.includes(label)) && !copied.includes(atom), `Copy wrote ${JSON.stringify(copied)}`);
  await step("select", { selection: selection("archive", 0, 1) });
  const archive = block("archive")!;
  const cardCopy = (await step("copy")).pasteboard;
  check(cardCopy === (archive.preview ?? archive.label), `Copying a card wrote ${JSON.stringify(cardCopy)}`);
  cases.push("Paste turns lines into blocks, a drop is a paste, and copy writes atom labels and card previews");

  // Find and Replace goes through the ordinary replacement path.
  const replaceEvents = events.length;
  await step("findReplace", { candidate: "gamma", text: "delta" });
  await drain(() => text("intro")!.includes("delta"));
  const replaced = since(replaceEvents).flatMap((event) => (event.type === "edits" ? event.edits : []));
  check(
    replaced.some((member) => member.edit.type === "replace"),
    "Replace did not send a replacement",
  );
  cases.push("Find's Replace sends an ordinary replacement");

  // Read-only: no edits, selection and copy still work.
  await setReadOnly(true);
  check(!(await step("inspect")).editable, "The view stayed editable");
  const readOnlyEvents = events.length;
  const revision = model.project().revision;
  await step("select", { selection: selection("intro", 0, 5) });
  await step("type", { text: "x" });
  const copiedReadOnly = (await step("copy")).pasteboard;
  check(model.project().revision === revision && !since(readOnlyEvents).some((event) => event.type === "edits"), "A read-only view sent an edit");
  check(copiedReadOnly === "alpha", `Copy in read-only wrote ${JSON.stringify(copiedReadOnly)}`);
  check(
    (await step("controls")).shortcuts.every((name) => name !== "bold"),
    "Formatting shortcuts stayed on in read-only",
  );
  await setReadOnly(false);
  check((await step("inspect")).editable, "The view did not become editable again");
  cases.push("Read-only keeps selection and copy and sends no edits");

  // The scroll offset is reported.
  const scrollEvents = events.length;
  await step("scroll");
  await drain(() => since(scrollEvents).some((event) => event.type === "scroll"));
  cases.push("The scroll offset is reported");
  return cases;
}
