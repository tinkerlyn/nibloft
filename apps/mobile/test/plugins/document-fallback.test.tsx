import { Children, isValidElement, type ReactNode } from "react";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PluginDocumentBlocks, readPluginProjection } from "../../src/plugins/fallback/PluginDocument";
import type { BodyDownloader } from "../../src/downloads/wire";
import type { Block } from "../../src/reuse/document";
import { tIn } from "../../src/reuse/i18n";
import { catalog, fixture, page, space } from "../downloads/fixtures";
import { body, fresh, paragraph, run } from "../runtime/documentFixtures";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));
vi.mock("../../src/downloads/context", () => ({}));
vi.mock("../../src/plugins/usePluginCatalog", () => ({}));
vi.mock("../../src/plugins/fallback/BrowserHandoff", () => ({}));

it("only projects likely plugin snapshots, reuses the authorized revision, and rereads a new one", async () => {
  const root = makeTestTempDir("nibloft-plugin-projection-");
  const ordinary = fresh(801);
  body(ordinary).insert(0, [paragraph("A regular Document")]);
  const marked = fresh(802);
  const mark = run("Plugin note");
  mark.format(0, 11, { plugin_alpha__accent: {} });
  const markedParagraph = new Y.XmlElement("paragraph");
  markedParagraph.insert(0, [mark]);
  body(marked).insert(0, [markedParagraph]);
  const decoded = new Map([
    ["regular", Y.encodeStateAsUpdate(ordinary)],
    ["marked", Y.encodeStateAsUpdate(marked)],
  ]);
  ordinary.destroy();
  marked.destroy();
  const downloader: BodyDownloader = {
    kind: "document",
    fetch: async ({ pageId }) => ({
      version: "1",
      bytes: decoded.get(pageId)!,
      dependencies: [],
      requiredAssets: [],
    }),
    verify: () => true,
    bytes: ({ bytes }: { bytes: Uint8Array }) => bytes.length,
  };
  const f = await fixture(root, { wire: { bodies: new Map([["document", downloader]]) } });
  try {
    await catalog(f.replica, [space(), page("regular"), page("marked")]);
    for (const id of ["regular", "marked"]) await f.queue.pin({ kind: "page", id }, true);
    await f.queue.settled();
    expect(await f.queue.readDocument("regular")).toBeTruthy();
    expect(await readPluginProjection(f.queue, "regular")).toBeUndefined();
    const projection = await readPluginProjection(f.queue, "marked");
    expect(projection?.[0]).toMatchObject({ inline: [{ unknownMarks: ["plugin_alpha__accent"] }] });
    expect(await readPluginProjection(f.queue, "marked")).toBe(projection);
    const changed = fresh(803);
    const atom = new Y.XmlElement("plugin_alpha__card");
    body(changed).insert(0, [atom]);
    const bytes = Y.encodeStateAsUpdate(changed);
    changed.destroy();
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages", key: "marked" }, "UPDATE download_pages SET version = '2', body = ? WHERE page_id = 'marked'", [bytes]);
    });
    expect((await readPluginProjection(f.queue, "marked"))?.[0]).toMatchObject({ name: "plugin_alpha__card" });
    f.session(false);
    expect(await readPluginProjection(f.queue, "marked")).toBeUndefined();
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

function textContent(node: ReactNode): string {
  if (typeof node === "string") return node;
  return isValidElement<{ children?: ReactNode }>(node) ? Children.toArray(node.props.children).map(textContent).join("") : "";
}

it("reads native and plugin inline atom names as part of the surrounding prose", () => {
  const blocks = [
    {
      kind: "text-block",
      name: "paragraph",
      ref: "block",
      attrs: {},
      length: 3,
      inline: [
        { kind: "text", from: 0, to: 1, marks: [], text: "A " },
        { kind: "inline-atom", from: 1, to: 2, name: "pageMention", attrs: {} },
        { kind: "opaque-inline", from: 2, to: 3, name: "plugin_alpha__map", reason: "unknown-inline" },
      ],
    },
  ] as readonly Block[];
  const result = PluginDocumentBlocks({ blocks, catalog: [{ id: "alpha", name: "Alpha Tools", enabled: true, blocks: [] }], pageId: "page" });
  expect(textContent(result)).toBe("A pageMentionAlpha Tools");
});
