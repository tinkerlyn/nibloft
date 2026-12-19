import type { CheckState } from "./DocumentInput";
import type { FixtureDocument } from "./fixtureModel";
import { atom, blockText, hardBreak, type Block, type InputEvent, type Selection } from "./protocol";

const selection = (block: string, from: number, to = from): Selection => ({ from: { block, offset: from }, to: { block, offset: to } });

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export interface CommandCheck {
  model: FixtureDocument;
  events: InputEvent[];
  step(type: string, other?: object): Promise<CheckState>;
  drain(match: (state: CheckState) => boolean): Promise<CheckState>;
  remote(block: string, from: number, to: number, text: string): Promise<void>;
  setReadOnly(value: boolean): Promise<void>;
}

/** Shortcuts, the edit menu, the shortcut bar, atoms, cards, dividers, to-dos, paste, copy, read-only and undo. */
export async function runCommandCheck({ model, events, step, drain, remote, setReadOnly }: CommandCheck): Promise<string[]> {
  const cases: string[] = [];
  const block = (ref: string) => model.project().blocks.find((item) => item.ref === ref);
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
  const after = (ref: string) => {
    const blocks = model.project().blocks;
    return blocks[blocks.findIndex((item) => item.ref === ref) + 1];
  };
  const run = async (kind: "key" | "menu" | "bar", name: string, until: (block: (ref: string) => Block | undefined) => boolean) => {
    await step(kind, { name });
    await drain(() => until(block));
  };

  // Formatting shortcuts, and the same commands from the edit menu.
  await remote("intro", 0, text("intro")!.length, "alpha beta gamma");
  await step("focus");
  await step("select", { selection: selection("intro", 0, 5) });
  const state = await step("inspect");
  const shortcuts = ["bold", "italic", "underline", "strike", "code", "highlight", "link", "paragraph", "heading1", "heading2", "heading3"];
  for (const name of [...shortcuts, "bullet", "ordered", "task", "undo", "redo", "softBreak", "forward"]) {
    check(state.shortcuts.includes(name), `No ${name} shortcut`);
  }
  for (const name of ["bold", "italic", "underline", "strike", "code", "link"]) check(state.menu.includes(name), `No ${name} menu item`);
  for (const name of ["bold", "italic", "underline", "strike", "code", "highlight"] as const) {
    await run("key", name, () => marks("intro", 0).includes(name));
  }
  cases.push("⌘B, ⌘I, ⌘U, ⌘⇧S, ⌘E and ⌘⇧H mark the selection");
  for (const name of ["bold", "italic", "underline", "strike", "code"] as const) {
    await run("menu", name, () => !marks("intro", 0).includes(name));
  }
  cases.push("Bold, Italic, Underline, Strikethrough and Code in the edit menu remove the marks");

  // The link prompt, then Open Link inside the link.
  await step("key", { name: "link" });
  check((await step("inspect")).linkPrompt, "⌘K did not open the link prompt");
  await step("linkSubmit", { text: "example.com" });
  await drain(() => block("intro")?.runs[0]?.marks?.some((mark) => mark.type === "link" && mark.href === "https://example.com") === true);
  await step("select", { selection: selection("intro", 2) });
  check((await step("inspect")).menu.includes("openLink"), "No Open Link inside a link");
  const opening = events.length;
  await step("menu", { name: "openLink" });
  await drain(() => since(opening).some((event) => event.type === "openLink" && event.href === "https://example.com"));
  await step("select", { selection: selection("intro", 0, 5) });
  await step("key", { name: "link" });
  await step("linkSubmit", { text: "" });
  await drain(() => !marks("intro", 0).includes("link"));
  cases.push("⌘K asks for an address in a native alert, sets and removes the link; Open Link reports it");

  // Block types from the shortcuts and the shortcut bar.
  await step("select", { selection: selection("intro", 3) });
  for (const name of ["heading1", "heading2", "heading3", "bullet", "ordered", "task", "paragraph"] as const) {
    await run("key", name, (find) => find("intro")?.kind === name);
  }
  await run("key", "bullet", (find) => find("intro")?.kind === "bullet");
  await run("key", "indent", (find) => find("intro")?.depth === 1);
  await run("bar", "outdent", (find) => find("intro")?.depth === 0);
  await run("bar", "indent", (find) => find("intro")?.depth === 1);
  await run("key", "outdent", (find) => find("intro")?.depth === 0);
  await run("bar", "heading2", (find) => find("intro")?.kind === "heading2");
  await run("bar", "paragraph", (find) => find("intro")?.kind === "paragraph");
  cases.push("⌘⌥0–3, ⌘⇧7–9, Tab and ⇧Tab, and the shortcut bar's block menu, indent and outdent change the block");

  await step("select", { selection: selection("intro", 3) });
  await run("bar", "quote", () => after("intro")?.quote === 1 && after("intro")?.kind === "paragraph");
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
  cases.push("The shortcut bar inserts a quote and a divider; a selected divider and forward delete before one remove it");

  // To-dos: the shortcut bar's check and the checkbox.
  await step("select", { selection: selection("task-open", 2) });
  await run("bar", "toggleTask", (find) => find("task-open")?.checked === true);
  await step("checkbox", { block: "task-open" });
  await drain(() => block("task-open")?.checked === false);
  cases.push("The shortcut bar's check and the checkbox toggle a to-do");

  // Undo and redo forwarded from the system's undo manager, the shortcut and the shortcut bar.
  const before = blockText(block("task-open")!);
  check((await step("inspect")).canUndo, "The undo manager does not offer undo");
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
  await step("openCard", { block: "archive" });
  await drain(() => since(openEvents).some((event) => event.type === "open" && event.block === "archive"));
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
  await step("select", { selection: { from: { block: "mentions", offset: 0 }, to: { block: "mentions", offset: text("mentions")!.length } } });
  const copied = (await step("copy")).pasteboard ?? "";
  check(copied.includes("12 March") && copied.includes("Plugin content") && !copied.includes(atom), `Copy wrote ${JSON.stringify(copied)}`);
  await step("select", { selection: selection("archive", 0, 1) });
  check((await step("copy")).pasteboard?.startsWith("Trail sightings"), "Copying a card did not write its preview");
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
    (await step("inspect")).shortcuts.every((name) => name !== "bold"),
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
