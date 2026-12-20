import { content, type ContentNode } from "./prototypeDocument";

const { text, paragraph, heading, node } = content;
const item = (type: "listItem" | "taskItem", attrs: ContentNode["attrs"], ...children: ContentNode[]) => node(type, attrs, ...children);

/**
 * The prototype's sample Document as the web stores it. Every block the checks name carries that name as its `blockId`;
 * the inline atoms, the plugin's inline node, the database and the code block are content the input shows but cannot
 * edit.
 */
export const sampleDocument: readonly ContentNode[] = [
  heading("title", 1, "Field notes"),
  paragraph("intro", "A place for ", text("observations", "bold"), ", ", text("questions", "italic"), " and ", text("things to try", "underline"), "."),
  heading("heading", 2, "On the trail"),
  node(
    "bulletList",
    {},
    item(
      "listItem",
      {},
      paragraph("bullet", "Follow the river toward the old bridge. 🌿"),
      paragraph("bullet-more", "Keep to the left bank after the first gate."),
      node("bulletList", {}, item("listItem", {}, paragraph("nested", "Look for the stone steps under the willows."))),
    ),
  ),
  node(
    "orderedList",
    { start: 1 },
    item("listItem", {}, paragraph("ordered", "Take a picture of the crossing.")),
    item("listItem", {}, paragraph("ordered-next", "Measure the water at the post.")),
  ),
  node(
    "taskList",
    {},
    item("taskItem", { checked: true }, paragraph("task", "Pack pencils and a rain jacket.")),
    item("taskItem", { checked: false }, paragraph("task-open", "Add the photographs to the journal.")),
  ),
  paragraph(
    "mentions",
    "Walked with ",
    node("userMention", { id: "mention-ada", userId: "user-ada", name: "Ada Lovelace" }),
    " on ",
    node("dateMention", { id: "date-march", date: "2026-03-12" }),
    ", see ",
    node("pageLink", { pageId: "page-trail-map", title: "Trail map" }),
    " and ",
    node("trailWeather", { station: "upper-gate" }, text("Plugin content")),
    ".",
  ),
  { type: "paragraph", attrs: { blockId: "centered", textAlign: "center", color: "blue" }, content: [text("Quiet water, clear sky.")] },
  node(
    "blockquote",
    {},
    paragraph("quote-outer", "Notes from the ranger’s hut:"),
    node("blockquote", {}, paragraph("quote", "The river is highest just before the bend.")),
  ),
  node("horizontalRule", { blockId: "divider" }),
  node("databaseBlock", { blockId: "archive", databaseId: "trail-sightings", title: "Trail sightings" }),
  heading("heading-small", 3, "Margin notes"),
  paragraph(
    "marks",
    text("North path", "strike"),
    "   ",
    text("trail-map.txt", "code"),
    "   ",
    text("Map", { type: "link", attrs: { href: "https://www.openstreetmap.org/" } }),
    "   ",
    text("alder", { type: "textColor", attrs: { color: "green" } }),
    "   ",
    text("follow up", { type: "highlight", attrs: { color: "yellow" } }),
  ),
  node("codeBlock", { blockId: "code", language: "js" }, text("const depth = gauge.read();\nlog(depth);")),
  paragraph("languages", "雨のあと、川を歩く。  春天的笔记。  👩🏽‍🚀  café"),
  paragraph(
    "long",
    "The water had reached the low branches overnight. In the morning the stream was quiet enough to hear the reeds moving along the shore. We took the longer footpath back through the woods, where patches of late sunlight reached the trail. I left room here for measurements and for comparisons with the next visit.",
  ),
];
