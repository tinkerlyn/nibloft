import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer } from "../documentModelHarness";
import { frag, para, survivingMarkers } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

test.each(["native", "web"] as const)("%s split keeps a collaborator's concurrent typing in the left run", (actor) => {
  const base = serialized(schema.node("doc", null, [para("aAbBc")]), 19);
  const editor = clone(base, 20);
  const peer = clone(base, 30);
  try {
    const leading = (frag(peer).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    leading.insert(1, "X");
    if (actor === "native") {
      const model = bindDocument(frag(editor));
      try {
        expect(apply(model, { type: "splitBlock", block: model.project().blocks[0].ref, offset: 2 })).toMatchObject({ ok: true });
      } finally {
        model.destroy();
      }
    } else {
      const view = webPeer(editor);
      try {
        view.dispatch(enter(view.state, 3)!);
      } finally {
        view.destroy();
      }
    }
    expect(survivingMarkers(base, editor, peer, ["X"])).toEqual(["X"]);
  } finally {
    for (const doc of [base, editor, peer]) doc.destroy();
  }
});
