// The browser's own undo while the text is hidden on another tab. How each browser tells of it was seen in them; here it is played.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LayoutSlots, STANDARD_DOCUMENT } from "../src/components/LayoutSlots";
import { TinyNode } from "./tinyDom";

const { listeners } = await vi.hoisted(async () => {
  const { tinyDom, TinyNode } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Only the listeners of the page itself: React's own are put on its root.
  const listeners: [TinyNode, string, (event: unknown) => void][] = [];
  TinyNode.prototype.addEventListener = function (this: TinyNode, ...[type, run]: unknown[]) {
    if (type === "beforeinput" && "data-layout" in this.attributes) listeners.push([this, type, run as (event: unknown) => void]);
  };
  return { listeners };
});

const tabs = (["text", "comments"] as const).map((kind) => ({ id: kind, name: kind, main: [{ id: kind, kind, title: "", folded: false }], side: [] }));
const layout = { ...STANDARD_DOCUMENT, id: "own", tabs };
const shown = document.createElement("div") as unknown as TinyNode;
const root = createRoot(shown as unknown as Element);
const open = (tab: string) =>
  act(async () => root.render(<LayoutSlots layout={layout} tab={tab} parts={{ comments: () => <p data-comment /> }} text={<p data-words />} />));

/** A browser with one change to undo, in the text or in a field. `asks`: whether it finds somebody to ask first. */
function browser(where: string) {
  const target = shown.having(where)[0]!;
  const state = { words: "one two", cleared: 0 };
  const tell = (type: string, inputType: string) => {
    let refused = false;
    const event = Object.assign(new Event(type), { inputType, preventDefault: () => void (refused = true) });
    Object.defineProperty(event, "target", { value: target });
    if (type === "beforeinput") for (const [page, , run] of listeners) page.contains(target) && run(event);
    else window.dispatchEvent(event);
    return !refused;
  };
  const run = (command: "undo" | "redo", asks: boolean) => {
    const inputType = command === "undo" ? "historyUndo" : "historyRedo";
    if (asks && !tell("beforeinput", inputType)) return false;
    state.words = command === "undo" ? "one" : "one two";
    tell("input", inputType);
    return true;
  };
  // By then the undo has put the selection in the text: it asks.
  (document as unknown as { execCommand: unknown }).execCommand = (command: "undo" | "redo") => run(command, true);
  vi.stubGlobal("getSelection", () => ({ removeAllRanges: () => state.cleared++ }));
  return { state, run };
}

it("leaves a hidden text as it is, whether the browser asks before it undoes or only tells", async () => {
  await open("comments");
  const { state, run } = browser("data-words");
  run("undo", true);
  expect(state).toEqual({ words: "one two", cleared: 0 });
  // Firefox, without a selection in the text.
  run("undo", false);
  expect(state).toEqual({ words: "one two", cleared: 1 });
  state.words = "one";
  run("redo", true);
  expect(state.words).toBe("one");
  run("redo", false);
  expect(state).toEqual({ words: "one", cleared: 2 });
});

it("leaves undo alone in a text that is shown, and in the fields of the open tab", async () => {
  await open("text");
  const text = browser("data-words");
  text.run("undo", true);
  expect(text.state).toEqual({ words: "one", cleared: 0 });
  await open("comments");
  const field = browser("data-comment");
  for (const asks of [true, false]) {
    field.run("undo", asks);
    expect(field.state).toEqual({ words: "one", cleared: 0 });
    field.run("redo", asks);
    expect(field.state).toEqual({ words: "one two", cleared: 0 });
  }
});
