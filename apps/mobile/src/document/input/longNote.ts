import type { Block } from "./protocol";

const places = ["north post", "old bridge", "willow bend", "stone steps", "upper gate", "reed bed"];

/** The item typed into by the scripted check: the middle of the list. */
export const longNoteMiddle = "item-2500";

/**
 * A Document with one list of 5,000 items, to-dos and numbered items mixed, with a card and a two-level quote after
 * every 1,000 items. The scripted check types in its middle and scrolls through it to show that drawing the gutter
 * costs what is visible, not the length of the Document.
 */
export function longNote(items = 5_000): Block[] {
  const blocks: Block[] = [
    { ref: "long-title", kind: "heading1", runs: [{ text: "Gauge readings" }] },
    { ref: "long-intro", kind: "paragraph", runs: [{ text: "One line per reading, oldest first." }] },
  ];
  for (let index = 1; index <= items; index++) {
    const text = `Reading ${index}: check the gauge at the ${places[index % places.length]}.`;
    if (index % 3 === 0) blocks.push({ ref: `item-${index}`, kind: "task", depth: 0, checked: index % 6 === 0, runs: [{ text }] });
    else blocks.push({ ref: `item-${index}`, kind: "ordered", depth: index % 5 === 0 ? 1 : 0, runs: [{ text }] });
    if (index % 1_000 === 0 && index < items) {
      blocks.push({
        ref: `card-${index}`,
        kind: "card",
        label: "Database",
        icon: "tablecells",
        preview: `Readings ${index - 999}–${index}\n1,000 rows`,
        runs: [],
      });
      blocks.push({ ref: `quote-${index}`, kind: "paragraph", quote: 1, runs: [{ text: "Readings after this point use the new gauge." }] });
      blocks.push({ ref: `quote-inner-${index}`, kind: "paragraph", quote: 2, runs: [{ text: "Calibrated at the start of the season." }] });
    }
  }
  blocks.push({ ref: "long-end", kind: "paragraph", runs: [{ text: "End of readings." }] });
  return blocks;
}
