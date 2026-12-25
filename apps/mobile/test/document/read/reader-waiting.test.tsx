import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentReader } from "../../../src/document/read/DocumentReader";

// What the reader hands a draft of the page to show while it waits for the body (`waiting` of LocalDocument).
const h = vi.hoisted(() => ({
  queue: {},
  readiness: { status: "ready" } as { status: string },
  document: null as unknown,
  local: undefined as { children: ReactNode; waiting: ReactNode } | undefined,
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Text: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }),
  useAccountPreferences: () => ({ account: { identity: { issuer: "https://example.test" } } }),
}));
vi.mock("../../../src/downloads/ReaderActions", () => ({
  usePageReader: () => ({ queue: h.queue, readiness: h.readiness }),
  ReaderActions: function ReaderActions() {
    return null;
  },
}));
vi.mock("../../../src/downloads/messages", () => ({ reasons: {} }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/document/read/blocks", () => ({ blockGap: () => 0, DocumentBlock: () => "a block" }));
vi.mock("../../../src/document/read/load", () => ({ loadDocument: async () => h.document }));
vi.mock("../../../src/document/read/usePageImages", () => ({ usePageImages: () => undefined, useCardPreviews: () => undefined }));
// The native editor's path, which the gate keeps closed here (no Document routes advertised).
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../src/sync/native", () => ({ openDocumentEditing: vi.fn() }));
vi.mock("../../../src/document/edit/EditablePage", () => ({ EditablePage: () => null }));
vi.mock("../../../src/document/LocalDocument", () => ({
  LocalDocument: (props: { children: ReactNode; waiting: ReactNode }) => {
    h.local = props;
    return null;
  },
}));

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  h.local = undefined;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    addEventListener() {},
    textContent: "",
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

/** The strings in a node's tree and the names of the components in it, without rendering them. */
function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join(" ");
  const { type, props } = node as unknown as { type: unknown; props: { children?: ReactNode } };
  return `${typeof type === "function" ? `<${type.name}>` : ""} ${text(props.children)}`;
}

it("gives a waiting draft the page loading, not the body, once the reader has the body", async () => {
  h.document = { version: "v1", shown: "v1", blocks: [{ key: "b1" }] };
  await act(async () => root.render(<DocumentReader pageId="page" pages={undefined as never} otherwise={null} />));
  expect(text(h.local!.children)).toContain("<DocumentBody>");
  expect(text(h.local!.waiting)).toContain("common.loading");
  expect(text(h.local!.waiting)).not.toContain("<DocumentBody>");
});

it("gives a waiting draft why the page cannot load when it cannot", async () => {
  h.document = null;
  h.readiness = { status: "not_downloaded" };
  await act(async () => root.render(<DocumentReader pageId="page" pages={undefined as never} otherwise={null} />));
  expect(text(h.local!.waiting)).toContain("<ReaderActions>");
});
