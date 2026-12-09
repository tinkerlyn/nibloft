import type { Block } from "./protocol";

export const sampleNote: readonly Block[] = [
  { ref: "title", kind: "heading1", runs: [{ text: "Field notes" }] },
  {
    ref: "intro",
    kind: "paragraph",
    runs: [
      { text: "A place for " },
      { text: "observations", marks: [{ type: "bold" }] },
      { text: ", " },
      { text: "questions", marks: [{ type: "italic" }] },
      { text: " and " },
      { text: "things to try", marks: [{ type: "underline" }] },
      { text: "." },
    ],
  },
  { ref: "heading", kind: "heading2", runs: [{ text: "On the trail" }] },
  { ref: "bullet", kind: "bullet", depth: 0, runs: [{ text: "Follow the river toward the old bridge. 🌿" }] },
  { ref: "nested", kind: "bullet", depth: 1, runs: [{ text: "Look for the stone steps under the willows." }] },
  { ref: "ordered", kind: "ordered", number: 1, runs: [{ text: "Take a picture of the crossing." }] },
  { ref: "task", kind: "task", checked: true, runs: [{ text: "Pack pencils and a rain jacket." }] },
  { ref: "task-open", kind: "task", checked: false, runs: [{ text: "Add the photographs to the journal." }] },
  { ref: "quote", kind: "quote", runs: [{ text: "The river is highest just before the bend." }] },
  { ref: "divider", kind: "divider", runs: [] },
  { ref: "archive", kind: "opaque", label: "Trail sightings database", runs: [] },
  { ref: "heading-small", kind: "heading3", runs: [{ text: "Margin notes" }] },
  {
    ref: "marks",
    kind: "paragraph",
    runs: [
      { text: "North path", marks: [{ type: "strike" }] },
      { text: "   " },
      { text: "trail-map.txt", marks: [{ type: "code" }] },
      { text: "   " },
      { text: "Map", marks: [{ type: "link", href: "https://www.openstreetmap.org/" }] },
      { text: "   " },
      { text: "alder", marks: [{ type: "color", color: "green" }] },
      { text: "   " },
      { text: "follow up", marks: [{ type: "highlight", color: "yellow" }] },
    ],
  },
  { ref: "languages", kind: "paragraph", runs: [{ text: "雨のあと、川を歩く。  春天的笔记。  👩🏽‍🚀  café" }] },
  {
    ref: "long",
    kind: "paragraph",
    runs: [
      {
        text: "The water had reached the low branches overnight. In the morning the stream was quiet enough to hear the reeds moving along the shore. We took the longer footpath back through the woods, where patches of late sunlight reached the trail. I left room here for measurements and for comparisons with the next visit.",
      },
    ],
  },
];
