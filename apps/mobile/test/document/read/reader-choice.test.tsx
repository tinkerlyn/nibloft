import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentEditable, EditorGateContext, type EditorGate } from "../../../src/document/edit/gate";
import { DocumentReader, type CatalogPages } from "../../../src/document/read/DocumentReader";

/**
 * The choice inside `DocumentReader`: the read view as before when the gate says no, `LocalDocument` for a page created
 * on this iPad whose draft has not retired, the native editor for every other editable page. The gate is injected.
 */

type Node = { kind: string; [prop: string]: unknown };
const h = vi.hoisted(() => ({
  nodes: new Map<string, Node>(),
  queue: { holdForEditing: () => () => undefined },
  documents: { snapshot: true, changes: true, updates: true } as Record<string, boolean> | undefined,
  read: vi.fn(async (_pageId: string): Promise<unknown> => undefined),
  changed: undefined as (() => void) | undefined,
  setLabels: vi.fn(),
  discard: vi.fn(async () => undefined),
  openDrafts: vi.fn(),
  openEditing: vi.fn(),
  alert: vi.fn(),
  destroyed: undefined as (() => void) | undefined,
  // One account, as the provider keeps it between renders.
  account: { identity: { issuer: "https://127.0.0.1:4100", instanceId: "i", userId: "u" } },
}));
function record(kind: string, props: object) {
  const id = useId();
  useLayoutEffect(() => {
    h.nodes.set(id, { kind, ...props });
    return () => void h.nodes.delete(id);
  }, [id, props]);
}
const recorded = (kind: string) => [...h.nodes.values()].filter((node) => node.kind === kind);

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Text: (props: object) => {
    record("text", props);
    return null;
  },
  View: ({ children }: { children?: ReactNode }) => children,
  ScrollView: ({ children }: { children?: ReactNode }) => children,
  Pressable: (props: object) => {
    record("button", props);
    return null;
  },
  Alert: { alert: h.alert },
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../modules/shell", () => ({ copyShellText: vi.fn(async () => undefined) }));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key, locale: "en" }),
  useAccountPreferences: () => ({
    account: h.account,
    profile: { profile: { descriptor: { operations: { documents: h.documents } } } },
  }),
}));
vi.mock("../../../src/downloads/ReaderActions", () => ({
  usePageReader: () => ({ queue: h.queue, readiness: { status: "ready" } }),
  ReaderActions: () => null,
}));
vi.mock("../../../src/downloads/messages", () => ({ reasons: {} }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/document/read/blocks", () => ({ blockGap: () => 0, DocumentBlock: () => null }));
vi.mock("../../../src/document/read/load", () => ({ loadDocument: async () => ({ version: "1", shown: "1", blocks: [] }) }));
vi.mock("../../../src/document/read/usePageImages", () => ({ usePageImages: () => undefined, useCardPreviews: () => undefined }));
vi.mock("../../../src/document/LocalDocument", () => ({
  LocalDocument: (props: object) => {
    record("local", props);
    return null;
  },
}));
vi.mock("../../../src/document/edit/DocumentEditor", () => ({
  // The editor draws the read view while no document is open: it is drawn here too.
  DocumentEditor: (props: { readView?: ReactNode }) => {
    record("editor", props);
    return props.readView;
  },
}));
vi.mock("../../../src/sync/native", () => ({
  openDocumentDrafts: h.openDrafts,
  openDocumentEditing: h.openEditing,
  flushDocumentDrafts: vi.fn(),
}));

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
const drafts = {
  read: (pageId: string) => h.read(pageId),
  discard: h.discard,
  subscribe: (_pageId: string, changed: () => void) => {
    h.changed = changed;
    return () => (h.changed = undefined);
  },
};
/** The account's editing sessions as the slot hands them out; the slot destroys them on recovery or sign-out. */
const newEditing = () => ({
  setLabels: h.setLabels,
  onDestroyed: (listener: () => void) => {
    h.destroyed = listener;
    return () => (h.destroyed = undefined);
  },
});
const editing = newEditing();

beforeEach(() => {
  h.nodes.clear();
  vi.clearAllMocks();
  h.documents = { snapshot: true, changes: true, updates: true };
  h.read.mockResolvedValue(undefined);
  h.openDrafts.mockResolvedValue(drafts);
  h.openEditing.mockResolvedValue(editing);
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

const frame = (role: "editor" | "viewer" = "editor", locked = false) =>
  new Map([["p", { title: "Page", kind: "page" as const, pageType: null, role, locked }]]) as CatalogPages;
/** The gate's rule as an editor check build signed in to a loopback server sees it. */
const checkBuild: EditorGate = (input) => documentEditable(input, { released: false, editorCheck: true });

async function show(gate: EditorGate, pages: CatalogPages = frame()) {
  await act(async () =>
    root.render(
      <EditorGateContext.Provider value={gate}>
        <DocumentReader pageId="p" pages={pages} otherwise="unavailable" />
      </EditorGateContext.Provider>,
    ),
  );
}

it("draws the read view exactly as before when the gate says no", async () => {
  const gate = vi.fn(() => false);
  await show(gate);
  expect(gate).toHaveBeenCalledWith({
    documents: { snapshot: true, changes: true, updates: true },
    page: { kind: "page", pageType: null, role: "editor", locked: false },
    issuer: "https://127.0.0.1:4100",
  });
  // The page as before: the read view inside LocalDocument, which offers a draft's text.
  expect(recorded("local")).toEqual([expect.objectContaining({ pageId: "p" })]);
  expect(recorded("editor")).toEqual([]);
  expect(h.openDrafts).not.toHaveBeenCalled();
  expect(h.openEditing).not.toHaveBeenCalled();
});

it("keeps LocalDocument for a page created on this iPad whose draft has not retired", async () => {
  h.read.mockResolvedValue({ text: "Draft words", base: new Uint8Array() });
  await show(checkBuild);
  expect(h.read).toHaveBeenCalledWith("p");
  expect(recorded("local")).toEqual([expect.objectContaining({ pageId: "p" })]);
  expect(recorded("editor")).toEqual([]);
  // The draft retires: the page opens in the editor, and LocalDocument is gone.
  h.read.mockResolvedValue(undefined);
  await act(async () => h.changed!());
  expect(recorded("editor")).toEqual([expect.objectContaining({ pageId: "p", editing })]);
  expect(recorded("local")).toEqual([]);
});

it("shows the typing of a row held while its editor is open in LocalDocument, in place of the editor, until the row is back", async () => {
  await show(checkBuild);
  expect(recorded("editor")).toHaveLength(1);
  h.read.mockResolvedValue({ text: "Typed in the row", issue: "forbidden" });
  await act(async () => h.changed!());
  expect(recorded("editor")).toEqual([]);
  expect(recorded("local")).toEqual([expect.objectContaining({ pageId: "p" })]);
  h.read.mockResolvedValue(undefined);
  await act(async () => h.changed!());
  expect(recorded("editor")).toHaveLength(1);
  expect(recorded("local")).toEqual([]);
});

it("opens every other editable page in the native editor, never also in LocalDocument", async () => {
  await show(checkBuild);
  expect(h.openEditing).toHaveBeenCalledWith(expect.objectContaining({ issuer: "https://127.0.0.1:4100" }), h.queue);
  expect(recorded("editor")).toEqual([expect.objectContaining({ pageId: "p", editing, locked: false })]);
  // The read view the editor draws while no document is open is the page alone, never inside LocalDocument.
  expect(recorded("editor")[0]!.readView).toBeDefined();
  expect(recorded("local")).toEqual([]);
  expect(h.setLabels).toHaveBeenCalledWith(expect.objectContaining({ locale: "en" }));
});

it("offers typing that became recovery text above the editor, saying only its characters are kept", async () => {
  h.read.mockResolvedValue({ text: "lost words", issue: "dependencies", recovered: true });
  await show(checkBuild);
  expect(recorded("editor")).toHaveLength(1);
  expect(recorded("local")).toEqual([]);
  const message = recorded("text").map((node) => String(node.children));
  expect(message).toContain("mobileDocumentEditor.recovered.dependencies mobileDocumentEditor.recoveredNote");
  expect(message).toContain("lost words");
  expect(recorded("button").map((node) => node.accessibilityLabel)).toEqual(["documentReader.copyDraft", "documentReader.discardDraft"]);
  // Discard asks first: the recovered text goes only once the person confirms.
  const discard = recorded("button").find((node) => node.accessibilityLabel === "documentReader.discardDraft") as Node & { onPress: () => void };
  await act(async () => discard.onPress());
  expect(h.discard).not.toHaveBeenCalled();
  const [title, confirm, choices] = h.alert.mock.lastCall! as [string, string, { text: string; style?: string; onPress?: () => void }[]];
  expect([title, confirm]).toEqual(["documentReader.discardDraft", "documentReader.confirmDiscard"]);
  expect(choices.map((choice) => choice.style)).toEqual(["cancel", "destructive"]);
  await act(async () => choices[1]!.onPress!());
  expect(h.discard).toHaveBeenCalledWith("p");
});

it("shows typing that leaves the open page as recovery text above the editor at once, without a reopen", async () => {
  // A strict round moves typing the server cannot place out of the open page into the recovery text; the drafts'
  // subscription fires on that write, and the screen reads again.
  await show(checkBuild);
  expect(recorded("editor")).toHaveLength(1);
  expect(recorded("text").map((node) => String(node.children))).not.toContain("lost words");
  h.read.mockResolvedValue({ text: "lost words", issue: "dependencies", recovered: true });
  await act(async () => h.changed!());
  expect(recorded("editor")).toEqual([expect.objectContaining({ pageId: "p", editing })]);
  const message = recorded("text").map((node) => String(node.children));
  expect(message).toContain("mobileDocumentEditor.recovered.dependencies mobileDocumentEditor.recoveredNote");
  expect(message).toContain("lost words");
  expect(h.openEditing).toHaveBeenCalledTimes(1);
});

it("names a reason for recovered typing the screen does not know in neutral words", async () => {
  h.read.mockResolvedValue({ text: "lost words", issue: "something new", recovered: true });
  await show(checkBuild);
  expect(recorded("text").map((node) => String(node.children))).toContain("mobileDocumentEditor.recovered.other mobileDocumentEditor.recoveredNote");
});

it("keeps the editor when the catalog withdraws edit rights after it opened: the session shows that read-only", async () => {
  await show(checkBuild);
  expect(recorded("editor")).toHaveLength(1);
  await show(checkBuild, frame("viewer"));
  expect(recorded("editor")).toEqual([expect.objectContaining({ locked: false })]);
  // A lock on a page the person may otherwise edit reaches the screen, so its banner says the page is locked.
  await show(checkBuild, frame("editor", true));
  expect(recorded("editor")).toEqual([expect.objectContaining({ locked: true })]);
  // Without the server's Document routes the gate closes: the read view as before.
  h.documents = undefined;
  await show(checkBuild);
  expect(recorded("editor")).toEqual([]);
  expect(recorded("local")).toHaveLength(1);
});

it("never opens a page the catalog does not let this account edit", async () => {
  await show(checkBuild, frame("viewer"));
  expect(recorded("editor")).toEqual([]);
  expect(recorded("local")).toHaveLength(1);
});

it("asks for the account's editing again when its sessions are destroyed under the page, or reads the page if it cannot", async () => {
  await show(checkBuild);
  expect(recorded("editor")).toEqual([expect.objectContaining({ editing })]);
  expect(h.openEditing).toHaveBeenCalledTimes(1);
  // Another download queue or engine: the slot destroys the sessions and hands out new ones.
  const next = newEditing();
  h.openEditing.mockResolvedValueOnce(next);
  await act(async () => h.destroyed!());
  expect(h.openEditing).toHaveBeenCalledTimes(2);
  expect(recorded("editor")).toEqual([expect.objectContaining({ editing: next })]);
  // Recovery: the account cannot edit until it ends, so the page is read as before, never a closed session.
  h.openEditing.mockRejectedValueOnce(new Error("Finish account recovery before opening sync."));
  await act(async () => h.destroyed!());
  expect(recorded("editor")).toEqual([]);
  expect(recorded("local")).toHaveLength(1);
});
