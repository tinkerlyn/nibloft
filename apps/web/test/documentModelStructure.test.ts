import { joinBackward, joinForward, wrapIn } from "@tiptap/pm/commands";
import type { Node as PMNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem, wrapInList } from "@tiptap/pm/schema-list";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { body, close, rememberItems, text } from "../../mobile/test/runtime/documentFixtures";
import {
  atPath as atYPath,
  emptyJoinScenarios,
  emptyLeftProtections,
  expectedRemovedCharacters,
  expectedRemovedNodes,
  originalNodes,
  protectEmptyLeft,
  removedCharacters,
  removedNodes,
  structureFixture,
  structureScenarios,
} from "../../mobile/test/runtime/documentStructureFixtures";
import { apply, bindDocument, clone, enter, listBackspace, normalizedWire, schema, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

function atPath(doc: PMNode, path: readonly number[]) {
  let node = doc;
  let pos = -1;
  for (const index of path) {
    pos += 1;
    for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
    node = node.child(index);
  }
  return { node, pos };
}

function webEdit(view: FakeView, scenario: (typeof structureScenarios)[number]) {
  const { node, pos } = atPath(view.state.doc, scenario.webTarget ?? scenario.target);
  const command = scenario.command;
  const tr = view.state.tr;
  const dispatch = (transaction: typeof tr) => view.dispatch(transaction);
  const select = (start: number) => dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start)));
  switch (command.type) {
    case "backspaceAtBlockStart":
      expect(listBackspace(view, pos + 1) || joinBackward(view.state, dispatch)).toBe(true);
      break;
    case "splitBlock":
      dispatch(enter(view.state, pos + 1 + command.offset)!);
      break;
    case "joinBlocks":
      if (node.content.size === 0) {
        select(pos + 1);
        expect(joinForward(view.state, dispatch)).toBe(true);
      } else {
        dispatch(tr.join(pos + node.nodeSize));
      }
      break;
    case "insertHardBreak":
      dispatch(tr.insert(pos + 1 + command.offset, schema.nodes.hardBreak.create()));
      break;
    case "replaceText":
      dispatch(tr.insertText(command.text, pos + 1 + command.from, pos + 1 + command.to));
      break;
    case "indentListItem":
    case "outdentListItem":
      select(pos + 2);
      expect((command.type === "indentListItem" ? sinkListItem : liftListItem)(node.type)(view.state, dispatch)).toBe(true);
      break;
    case "convertToList":
      select(pos + 1);
      expect(wrapInList(schema.nodes[command.listType])(view.state, dispatch)).toBe(true);
      break;
    case "wrapInQuote":
      select(pos + 1);
      expect(wrapIn(schema.nodes.blockquote)(view.state, dispatch)).toBe(true);
      break;
    case "setBlockType":
      dispatch(tr.setBlockType(pos + 1, pos + 1, schema.nodes[command.blockType], { ...node.attrs, level: command.level }));
      break;
    case "deleteBlock":
      dispatch(tr.delete(pos, pos + node.nodeSize));
      break;
    case "insertBlock":
      dispatch(tr.insert(pos, schema.nodes.horizontalRule.create()));
      break;
    case "insertListItem":
      dispatch(tr.insert(pos, node.type.createAndFill()!));
      break;
  }
}

test.each(structureScenarios)("$name compares the original Yjs nodes with the web", (scenario) => {
  const { source, intent } = structureFixture(scenario);
  const origin = originalNodes(source);
  const native = clone(source, 20);
  const web = clone(source, 20);
  const model = bindDocument(body(native));
  const view = webPeer(web);
  try {
    expect(apply(model, intent)).toMatchObject({ ok: true });
    webEdit(view, scenario);
    const nativeRemoved = removedNodes(origin, native);
    const webRemoved = removedNodes(origin, web);
    expect(normalizedWire(body(native))).toEqual(normalizedWire(body(web)));
    expect(nativeRemoved).toEqual(expectedRemovedNodes(scenario, origin, "native"));
    expect(webRemoved).toEqual(expectedRemovedNodes(scenario, origin, "web"));
    expect(removedCharacters(origin, native)).toEqual(expectedRemovedCharacters(scenario, "native"));
    expect(removedCharacters(origin, web)).toEqual(expectedRemovedCharacters(scenario, "web"));
  } finally {
    model.destroy();
    view.destroy();
    close(source);
    native.destroy();
    web.destroy();
  }
});

test.each(emptyJoinScenarios.filter(({ name }) => /different (block IDs|edit metadata)$/.test(name)))(
  "$name preserves peer data in both merge orders",
  (scenario) => {
    const { source, intent } = structureFixture(scenario);
    const native = clone(source, 20);
    const web = clone(source, 21);
    const peer = clone(source, 31);
    const model = bindDocument(body(native));
    const view = webPeer(web);
    try {
      const peerRight = atYPath(body(peer), [1]);
      if (scenario.name.endsWith("edit metadata")) text(peerRight).insert(5, " world");
      else peerRight.setAttribute("futureAttribute", "keep");
      const verify = rememberItems((peer.store.clients.get(peer.clientID) ?? []).filter((item): item is Y.Item => item instanceof Y.Item && !item.deleted));
      const vector = Y.encodeStateVector(source);
      expect(apply(model, intent).ok).toBe(true);
      webEdit(view, scenario);
      const peerUpdate = Y.encodeStateAsUpdate(peer, vector);
      let mergedBytes: Uint8Array | undefined;
      for (const doc of [native, web]) {
        const edit = Y.encodeStateAsUpdate(doc, vector);
        for (const order of [
          [edit, peerUpdate],
          [peerUpdate, edit],
        ]) {
          const merged = clone(source, 42);
          try {
            for (const update of order) Y.applyUpdate(merged, update);
            expect(verify(merged)).toBeGreaterThan(0);
            if (scenario.name.endsWith("edit metadata")) expect(text(atYPath(body(merged), [0])).toString()).toBe("hello world");
            else expect(atYPath(body(merged), [0]).getAttribute("futureAttribute")).toBe("keep");
            const bytes = Y.encodeStateAsUpdate(merged);
            if (mergedBytes) expect(bytes).toEqual(mergedBytes);
            else mergedBytes = bytes;
          } finally {
            merged.destroy();
          }
        }
      }
    } finally {
      model.destroy();
      view.destroy();
      close(source);
      for (const doc of [native, web, peer]) doc.destroy();
    }
  },
);

for (const scenario of emptyJoinScenarios.filter(({ name }) => name.endsWith("plain prose"))) {
  test.each(emptyLeftProtections)(`${scenario.name} keeps a protected %s that the web discards`, (protection) => {
    const { source, intent } = structureFixture(scenario);
    const web = clone(source, 20);
    const protectedItem = protectEmptyLeft(source, protection);
    const webItem = protectEmptyLeft(web, protection);
    const model = bindDocument(body(source));
    const view = webPeer(web);
    try {
      const verify = rememberItems([protectedItem]);
      const before = Y.encodeStateAsUpdate(source);
      expect(apply(model, intent)).toEqual({ ok: false, reason: "protected-content" });
      expect(verify(source)).toBe(1);
      expect(Y.encodeStateAsUpdate(source)).toEqual(before);
      webEdit(view, scenario);
      expect(Y.getItem(web.store, webItem.id).deleted).toBe(true);
      expect(normalizedWire(body(web))).toEqual([["paragraph", {}, [{ text: [{ insert: "hello" }] }]]]);
    } finally {
      view.destroy();
      model.destroy();
      close(source);
      web.destroy();
    }
  });
}
