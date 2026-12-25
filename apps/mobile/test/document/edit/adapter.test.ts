import * as Y from "yjs";
import { describe, expect, test } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type Block as ModelBlock } from "../../../src/reuse/document";
import { DisplayAdapter } from "../../../src/document/edit/adapter";
import { documentDescriber } from "../../../src/document/edit/describe";
import { characters, isAtom, validRun, type Block } from "../../../src/document/input/protocol";
import { content } from "../../../src/document/input/prototypeDocument";
import { bytes, contentDocument, describeOptions, editorFamilies, goldenDescriber, loadDocument, webUpdates } from "./helpers";

/** Every web-generated family: the editor's own and the model's portable corpus. */
const families: [string, string][] = [
  ...Object.entries(editorFamilies),
  ...(["supported", "knownInline", "unknownInline", "unknownMark", "unknownAttribute", "unknownBlock", "webFamilies", "interop"] as const).map(
    (name) => [`model-${name}`, webUpdates[name]] as [string, string],
  ),
];

/** Refs are positions in the Yjs document: the snapshots name them by order of appearance instead. */
function readable(blocks: readonly Block[]) {
  const names = new Map(blocks.map((block, index) => [block.ref, `#${index}`]));
  const callouts = new Map([...new Set(blocks.flatMap((block) => block.callouts?.map(({ ref }) => ref) ?? []))].map((ref, index) => [ref, `callout ${index}`]));
  return blocks.map((block) => ({
    ...block,
    ref: names.get(block.ref),
    ...(block.callouts && { callouts: block.callouts.map((callout) => ({ ...callout, ref: callouts.get(callout.ref) })) }),
  }));
}

function modelLeaves(blocks: readonly ModelBlock[]): ModelBlock[] {
  return blocks.flatMap((block) => {
    if (block.kind === "block" && block.name !== "horizontalRule") return modelLeaves(block.children);
    return [block];
  });
}

/** The refs of the toggles among blocks and in them. */
function toggles(blocks: readonly ModelBlock[]): string[] {
  return blocks.flatMap((block) => (block.kind === "block" ? [...(block.name === "details" ? [block.ref] : []), ...toggles(block.children)] : []));
}

describe("display flattening of web-generated Documents", () => {
  test.each(families)("%s", async (name, update) => {
    const doc = loadDocument(bytes(update), 900);
    const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
    const projection = binding.project();
    // Every toggle open: all of the page shows.
    const adapter = new DisplayAdapter(projection, { describe: goldenDescriber(doc), open: new Set(toggles(projection.blocks)) });
    const { blocks } = adapter.snapshot();
    await expect(JSON.stringify(readable(blocks), null, 2) + "\n").toMatchFileSnapshot(`golden/${name}.json`);

    // One display block per model leaf, in order, under the model's own ref; offsets are the model's.
    const leaves = modelLeaves(projection.blocks);
    expect(blocks.map((block) => block.ref)).toEqual(leaves.map((leaf) => leaf.ref));
    expect(new Set(blocks.map((block) => block.ref)).size).toBe(blocks.length);
    blocks.forEach((block, index) => {
      const leaf = leaves[index];
      expect(block.runs.every(validRun)).toBe(true);
      if (isAtom(block)) {
        expect(block.runs).toEqual([]);
        return;
      }
      expect(leaf.kind).toBe("text-block");
      if (leaf.kind !== "text-block") return;
      expect(characters(block.runs).length).toBe(leaf.length);
      for (const span of block.protected ?? []) expect(span.from <= span.to && span.to <= leaf.length).toBe(true);
      // Each list item's first leaf knows its item.
      const entry = adapter.entry(block.ref)!;
      if (entry.item && entry.first) expect(["bullet", "ordered", "task"]).toContain(block.kind);
      if (block.continuation) expect(entry.first).toBe(false);
    });
    binding.destroy();
  });
});

test.each(["__proto__", "constructor", "toString"])("a stored page with code in a language called %s opens, with that word as its label", (language) => {
  const doc = contentDocument([content.node("codeBlock", { language }, content.text("x")), content.paragraph(null, "below")]);
  const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
  const snapshot = new DisplayAdapter(binding.project(), { describe: documentDescriber(doc, describeOptions) }).snapshot();
  // As the view reads it: a label that is no text would refuse the whole page.
  const { blocks } = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
  expect(blocks.map(({ kind, label }) => [kind, label])).toEqual([
    ["codeBlock", language],
    ["paragraph", undefined],
  ]);
});

describe("incremental updates", () => {
  test("an unchanged projection publishes no patch, and unchanged blocks keep their display objects", () => {
    const doc = loadDocument(bytes(editorFamilies.lists), 901);
    const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
    const adapter = new DisplayAdapter(binding.project(), { describe: documentDescriber(doc, describeOptions) });
    binding.subscribe((_, changes) => adapter.record(changes.text));
    expect(adapter.update(binding.project())).toBeNull();
    const before = adapter.blocks();
    const ref = before[1].ref;
    expect(
      binding.apply({ type: "replaceText", range: { from: { block: ref, offset: 0 }, to: { block: ref, offset: 0 } }, text: "X" }, binding.project().revision),
    ).toMatchObject({
      ok: true,
    });
    const patch = adapter.update(binding.project())!;
    expect(patch.base + 1).toBe(patch.revision);
    expect(patch.operations).toEqual([{ type: "replaceRuns", block: ref, range: { from: 0, to: 0 }, runs: [{ text: "X" }] }]);
    expect(adapter.unplacedTextChanges).toBe(0);
    // The edited block and its item's other leaves are made again (they hold the changed item); all else is reused.
    const after = adapter.blocks();
    expect(after[0]).toEqual(before[0]);
    after.forEach((block, index) => {
      if (index > 1) expect(block).toBe(before[index]);
    });
    binding.destroy();
  });

  test("a change with no visible effect publishes no patch but moves the model revision it shows", () => {
    const doc = loadDocument(bytes(editorFamilies.prose), 902);
    const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
    const adapter = new DisplayAdapter(binding.project(), { describe: documentDescriber(doc, describeOptions) });
    const revision = adapter.revision;
    // The edit tracking stamp is an attribute the display does not draw.
    doc.transact(() => (doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).setAttribute("editedBy", "someone"));
    expect(binding.project().revision).toBeGreaterThan(adapter.modelRevision);
    expect(adapter.update(binding.project())).toBeNull();
    expect(adapter.revision).toBe(revision);
    expect(adapter.modelRevision).toBe(binding.project().revision);
    binding.destroy();
  });
});
