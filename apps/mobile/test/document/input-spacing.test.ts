import { createRequire } from "node:module";
import { createElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { DocumentInput } from "../../src/document/input/DocumentInput";
import { blockGap } from "../../src/document/read/blocks";
import type { ReadBlock } from "../../src/document/read/model";

/** The editor's text view gets the space above each kind of block from the read view, so a page does not jump between them. */

const h = vi.hoisted(() => ({ appearance: "" }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  useColorScheme: () => "light",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
}));
vi.mock("../../modules/document-input", () => ({
  NativeDocumentInput: (props: { appearance: string }) => {
    h.appearance = props.appearance;
    return null;
  },
}));
vi.mock("../../src/plugins/fallback/PluginDocument", () => ({ PluginBlock: () => null }));
vi.mock("../../src/plugins/fallback/BrowserHandoff", () => ({ BrowserHandoff: () => null }));
vi.mock("../../src/plugins/fallback/document", () => ({ documentPlugin: () => undefined }));
vi.mock("../../src/document/read/ExternalImage", () => ({ ExternalImage: () => null }));
vi.mock("../../src/document/read/Prose", () => ({ typeStyle: () => ({}) }));

const { renderToStaticMarkup } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/server") as {
  renderToStaticMarkup: (node: ReactNode) => string;
};

it("gives headings and paragraphs in the editor the space above that the read view gives them", () => {
  renderToStaticMarkup(createElement(DocumentInput, { initial: { revision: 0, blocks: [] } as never, onEvent: () => undefined }));
  const { spaceAbove } = JSON.parse(h.appearance);
  const heading = (level: 1 | 2 | 3) => blockGap({ kind: "heading", level } as ReadBlock);
  expect(spaceAbove).toEqual({
    heading1: heading(1),
    heading2: heading(2),
    heading3: heading(3),
    item: 2,
    block: blockGap({ kind: "paragraph" } as ReadBlock),
  });
  expect(spaceAbove).toEqual({ heading1: 32, heading2: 24, heading3: 16, item: 2, block: 8 });
  // The text view takes the space of a block off that of a heading that is a toggle's title (`spaceAbove` in InputRendering.swift).
  for (const level of [1, 2, 3] as const) expect(blockGap({ kind: "toggle", level } as ReadBlock)).toBe(spaceAbove[`heading${level}`] - spaceAbove.block);
});
