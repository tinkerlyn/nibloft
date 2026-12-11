import * as Y from "yjs";
import { documentPlugin, editPluginBlock, hasPluginContent, markPlugins, pluginBlockActions } from "../../src/plugins/fallback/document";
import { bindDocument } from "../../src/reuse/document";
import { body, check, close, fresh, load, paragraph, range, remember, run, snapshot, xml } from "../runtime/documentFixtures";
import { defineCorpus } from "../runtime/suite";

const catalog = [{ id: "future", name: "Future Tools", enabled: false, blocks: ["chart"] }];
const data = ' { "y": [-1, null], "x": "🔖", "extra": { "raw": true } } ';
const atom = () => {
  const node = xml("plugin_future__chart");
  node.setAttribute("data", data);
  return node;
};

export const pluginDocumentCorpus = defineCorpus("Document plugins", (test) => {
  test("native edits around opaque nodes and marks preserve original Yjs item IDs and bytes", () => {
    const doc = fresh(96);
    const root = body(doc);
    const block = atom();
    const marked = run("Plugin note");
    marked.format(0, 11, { "plugin_future__accent--AAaa00+/": { extra: [true, { raw: "🪸" }] } });
    root.insert(0, [paragraph("Before"), block, xml("paragraph", marked), paragraph("After")]);
    const peer = load(Y.encodeStateAsUpdate(doc), 97);
    const model = bindDocument(root);
    try {
      const blocks = model.project().blocks;
      check(hasPluginContent(blocks, catalog), "Plugin document was not detected");
      check(!hasPluginContent([blocks[0]!], catalog), "Ordinary prose was detected as a plugin");
      check(blocks[1]?.kind === "opaque-block", "Plugin block was not opaque");
      check(documentPlugin(blocks[1].name, undefined)?.name === "future", "Offline plugin identifier was lost");
      check(blocks[2]?.kind === "text-block", "Marked paragraph was not projected");
      check(markPlugins(blocks[2].inline[0]!, catalog).join(",") === "Future Tools", "Unknown plugin mark was not labelled");
      check(hasPluginContent([blocks[2]], catalog), "A Document with only a plugin mark was not detected");

      const verifyBlock = remember(block);
      const verifyMark = remember(marked);
      const vector = Y.encodeStateVector(doc);
      for (const index of [0, 3]) {
        const point = range(blocks[index]!.ref, 0);
        check(model.apply({ type: "replaceText", range: point, text: "Native " }, model.project().revision).ok, "Nearby typing was blocked");
      }
      const markedEdit = model.apply({ type: "replaceText", range: range(blocks[2].ref, 1), text: "Changed" }, model.project().revision);
      check(!markedEdit.ok && markedEdit.reason === "protected-content", "Unknown plugin mark became writable");
      check(!editPluginBlock(root, block, "delete", true, undefined), "An unconfirmed block became deletable");
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, vector));
      const preserved = [verifyBlock(doc), verifyBlock(peer), verifyMark(doc), verifyMark(peer)];
      return { preserved, active: snapshot(doc), otherClient: snapshot(peer) };
    } finally {
      model.destroy();
      close(doc);
      close(peer);
    }
  });

  test("only declared editable web atoms at valid positions can be moved or deleted", () => {
    const doc = fresh(98);
    const root = body(doc);
    const chart = atom();
    const invalid = atom();
    invalid.setAttribute("__proto__", "invisible extra attribute");
    const wrongData = xml("plugin_future__chart");
    const inner = atom();
    const hasChild = xml("plugin_future__chart", paragraph("opaque child"));
    hasChild.setAttribute("data", data);
    root.insert(0, [chart, paragraph("Next"), invalid, wrongData, hasChild, xml("blockquote", inner)]);
    try {
      for (const target of [invalid, wrongData, hasChild, inner, "text"]) {
        check(!pluginBlockActions(root, target, true, catalog).length, "Malformed or nested content admitted");
      }
      check(!editPluginBlock(root, chart, "earlier", true, catalog), "Moved before the first block");
      check(!editPluginBlock(root, chart, "delete", false, catalog), "Read-only block deleted");
      doc.transact(() => check(!editPluginBlock(root, chart, "later", true, catalog), "An active transaction was edited"));
      check(editPluginBlock(root, chart, "later", true, catalog), "Move refused");
      check(!editPluginBlock(root, chart, "delete", true, catalog), "A stale atom reference deleted live content");
      const moved = root.get(1) as Y.XmlElement;
      check(moved.getAttribute("data") === data, "Move reserialized the payload");
      const race = () => moved.setAttribute("unexpected", "peer");
      doc.once("beforeTransaction", race);
      check(!editPluginBlock(root, moved, "delete", true, catalog), "Removed an atom changed at transaction start");
      moved.removeAttribute("unexpected");
      check(editPluginBlock(root, moved, "delete", true, catalog), "Delete refused");
      check(!(root.get(0) as Y.XmlElement).getAttribute("data"), "Moved or deleted the wrong block");
      check(!documentPlugin("future", catalog), "Generic future block identified as plugin-owned");
      const metadata = doc.getXmlFragment("metadata");
      const other = atom();
      metadata.insert(0, [other, paragraph("metadata")]);
      check(!editPluginBlock(metadata, other, "delete", true, catalog), "An atom outside the Document body was mutable");
      return root.toJSON();
    } finally {
      close(doc);
    }
  });

  test("a sole atom cannot be deleted into an empty Document", () => {
    const doc = fresh(99);
    try {
      const root = body(doc);
      const block = atom();
      root.insert(0, [block]);
      check(!editPluginBlock(root, block, "delete", true, catalog), "The only Document block was removed");
      return root.toJSON();
    } finally {
      close(doc);
    }
  });
});
