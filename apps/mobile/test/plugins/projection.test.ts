import { expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument } from "../../src/reuse/document";
import { markPlugins } from "../../src/plugins/fallback/document";
import { body, fresh, paragraph, run } from "../runtime/documentFixtures";

const catalog = [
  { id: "alpha", name: "Alpha Tools", enabled: true, blocks: [] },
  { id: "beta", name: "Beta Tools", enabled: true, blocks: [] },
];

function marked(doc: Y.Doc) {
  const root = body(doc);
  const text = run("Plugin note");
  text.format(0, 11, { plugin_alpha__accent: { a: 1 } });
  root.insert(0, [paragraph("Before"), new Y.XmlElement("paragraph"), paragraph("After")]);
  (root.get(1) as Y.XmlElement).insert(0, [text]);
  return text;
}

it("unknownMarks is frozen like the rest of the projection", () => {
  const doc = fresh(301);
  marked(doc);
  const model = bindDocument(body(doc));
  const block = model.project().blocks[1];
  if (block?.kind !== "text-block" || block.inline[0]?.kind !== "text") throw new Error("Missing marked run");
  const part = block.inline[0];
  expect(part.unknownMarks).toEqual(["plugin_alpha__accent"]);
  expect(Object.isFrozen(part.unknownMarks)).toBe(true);
  model.destroy();
});

it("a browser swapping one plugin mark for another updates the projected plugin name", () => {
  const doc = fresh(302);
  const text = marked(doc);
  const model = bindDocument(body(doc));
  const first = model.project().blocks[1]!;
  expect(first.kind === "text-block" && markPlugins(first.inline[0]!, catalog)).toEqual(["Alpha Tools"]);
  // A peer replaces the plugin mark on the same run.
  doc.transact(() => {
    text.format(0, 11, { plugin_alpha__accent: null, plugin_beta__accent: { b: 2 } });
  });
  const second = model.project().blocks[1]!;
  expect(second.kind === "text-block" && markPlugins(second.inline[0]!, catalog)).toEqual(["Beta Tools"]);
  model.destroy();
});
