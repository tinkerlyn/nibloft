import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, type DocumentBinding, type EditIntent } from "../src/index";
import { body, element, encodeSubtree, load, textType } from "./fixtures";

const apply = (binding: DocumentBinding, intent: EditIntent) => binding.apply(intent, binding.project().revision);

test.each(Array.from({ length: 16 }, (_, i) => i * 7919 + 3))("opaque Y subtrees preserve identity and encoding during mixed edits (seed %i)", (seed) => {
  let state = seed;
  function pick(count: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % count;
  }

  const doc = load("webFamilies");
  const fragment = body(doc);
  const remoteBlock = element(fragment, 6);
  const protectedTypes: (Y.XmlElement | Y.XmlText)[] = fragment.slice(1, 6) as Y.XmlElement[];
  for (const fixture of ["unknownBlock", "unknownAttribute", "unknownMark", "unknownInline"] as const) {
    const source = body(load(fixture));
    const cloned = element(source, fixture === "unknownInline" ? 0 : 1).clone();
    fragment.push([cloned]);
    protectedTypes.push(fixture === "unknownMark" ? textType(cloned) : fixture === "unknownInline" ? element(cloned, 1) : cloned);
  }
  const opaque = protectedTypes.map((y) => ({
    y,
    bytes: encodeSubtree(y),
    position: Y.createRelativePositionFromTypeIndex(y, y.length),
  }));
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
  const remoteText = textType(element(body(replica), 6));
  const binding = bindDocument(fragment);

  for (let step = 0; step < 64; step++) {
    const vector = Y.encodeStateVector(doc);
    // Simulate an offline web edit, including delete-only updates and inserting opaque descendants of an untouched branch.
    if (step % 8 === 0) {
      const unknown = new Y.XmlElement("futureRemoteInline");
      element(body(replica), 6).push([unknown]);
      unknown.setAttribute("keep", "remote");
    } else if (remoteText.length && pick(2)) {
      remoteText.delete(pick(remoteText.length), 1);
    } else {
      remoteText.insert(pick(remoteText.length + 1), "w");
    }
    const remoteUpdate = Y.encodeStateAsUpdate(replica, vector);

    const projection = binding.project();
    const block = projection.blocks[0];
    expect(block.kind).toBe("text-block");
    if (block.kind !== "text-block") throw new Error("Missing scratch text");
    const start = pick(block.length + 1);
    const end = start + pick(block.length - start + 1);
    const range = { from: { block: block.ref, offset: start }, to: { block: block.ref, offset: end } };
    switch (pick(6)) {
      case 0:
        expect(apply(binding, { type: "replaceText", range, text: "" })).toMatchObject({ ok: true });
        break;
      case 1:
        expect(apply(binding, { type: "replaceText", range, text: "native" })).toMatchObject({ ok: true });
        break;
      case 2:
        expect(apply(binding, { type: "toggleMark", range, mark: "bold" })).toMatchObject({ ok: true });
        break;
      case 3:
        expect(apply(binding, { type: "setBlockAttribute", block: block.ref, key: "color", value: pick(2) ? "red" : null })).toMatchObject({ ok: true });
        break;
      case 4: {
        expect(apply(binding, { type: "splitBlock", block: block.ref, offset: start })).toMatchObject({ ok: true });
        const [left, right] = binding.project().blocks;
        expect(apply(binding, { type: "joinBlocks", block: left.ref, next: right.ref })).toMatchObject({ ok: true });
        break;
      }
      default:
        expect(apply(binding, { type: "setBlockType", block: block.ref, blockType: block.name === "paragraph" ? "heading" : "paragraph" })).toMatchObject({
          ok: true,
        });
    }

    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc, vector));
    Y.applyUpdate(doc, remoteUpdate);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(Y.encodeStateAsUpdate(replica));
    expect(fragment.toArray()).toContain(remoteBlock);
    for (const saved of opaque) {
      expect(Y.createAbsolutePositionFromRelativePosition(saved.position, doc)?.type).toBe(saved.y);
      expect(encodeSubtree(saved.y)).toEqual(saved.bytes);
    }
    if (step % 8 === 0) {
      const y = remoteBlock.get(remoteBlock.length - 1) as Y.XmlElement;
      expect(y.nodeName).toBe("futureRemoteInline");
      opaque.push({ y, bytes: encodeSubtree(y), position: Y.createRelativePositionFromTypeIndex(y, y.length) });
    }
  }
});
