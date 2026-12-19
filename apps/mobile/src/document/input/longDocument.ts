import { content, type ContentNode } from "./prototypeDocument";

const places = ["north post", "old bridge", "willow bend", "stone steps", "upper gate", "reed bed"];

/** The item typed into by the scripted check and the benchmark: the middle of the list. */
export const longDocumentMiddle = "item-2500";
export const longDocumentLast = "item-5000";

/**
 * A Document with 5,000 numbered items in lists of 1,000, every fifth holding a nested to-do, with a database card and a
 * two-level quote between the lists. The scripted check types in its middle and scrolls through it; the benchmark
 * measures the controller there.
 */
export function longDocument(items = 5_000): ContentNode[] {
  const { paragraph, heading, node } = content;
  const body: ContentNode[] = [heading("long-title", 1, "Gauge readings"), paragraph("long-intro", "One line per reading, oldest first.")];
  let list: ContentNode[] = [];
  const close = (start: number) => {
    if (list.length) body.push(node("orderedList", { start }, ...list));
    list = [];
  };
  let start = 1;
  for (let index = 1; index <= items; index++) {
    const text = `Reading ${index}: check the gauge at the ${places[index % places.length]}.`;
    const children = [paragraph(`item-${index}`, text)];
    if (index % 5 === 0) {
      children.push(node("taskList", {}, node("taskItem", { checked: index % 10 === 0 }, paragraph(`todo-${index}`, `Recheck reading ${index}.`))));
    }
    list.push(node("listItem", {}, ...children));
    if (index % 1_000 === 0 && index < items) {
      close(start);
      start = index + 1;
      body.push(node("databaseBlock", { blockId: `card-${index}`, databaseId: `readings-${index}`, title: `Readings ${index - 999}–${index}` }));
      body.push(
        node(
          "blockquote",
          {},
          paragraph(`quote-${index}`, "Readings after this point use the new gauge."),
          node("blockquote", {}, paragraph(`quote-inner-${index}`, "Calibrated at the start of the season.")),
        ),
      );
    }
  }
  close(start);
  body.push(paragraph("long-end", "End of readings."));
  return body;
}
