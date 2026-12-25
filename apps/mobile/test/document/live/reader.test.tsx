import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorGateContext } from "../../../src/document/edit/gate";
import { DocumentReader } from "../../../src/document/read/DocumentReader";

/** The read view and its live room: when it is joined, whom it names, and that a changed text is read at its place. */

type Node = { kind: string; [prop: string]: unknown };
const h = vi.hoisted(() => ({
  nodes: new Map<string, Node>(),
  queue: { readAgain: vi.fn(async () => undefined) },
  documents: undefined as Record<string, unknown> | undefined,
  document: null as unknown,
  readiness: { status: "ready" } as object,
  mounts: 0,
  openEditing: vi.fn(),
  /** The account's drafts, as `LocalDocument` gives them to the page below it. */
  drafts: undefined as { watchUnsent: ReturnType<typeof vi.fn> } | undefined,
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
  AccessibilityInfo: { announceForAccessibilityWithOptions: vi.fn() },
  View: (props: { children?: ReactNode }) => {
    record("view", props);
    return props.children;
  },
  ScrollView: ({ children }: { children?: ReactNode }) => children,
  Pressable: () => null,
  Alert: {},
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../modules/shell", () => ({ copyShellText: vi.fn() }));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: string, values?: { name?: string }) => `${key} ${values?.name ?? ""}`, locale: "en" }),
  useAccountPreferences: () => ({ account: h.account, profile: { profile: { descriptor: { operations: { documents: h.documents } } } } }),
}));
vi.mock("../../../src/downloads/ReaderActions", () => ({
  usePageReader: () => ({ queue: h.queue, readiness: h.readiness }),
  ReaderActions: () => null,
}));
vi.mock("../../../src/downloads/messages", () => ({ reasons: {} }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/document/read/blocks", () => ({
  blockGap: () => 0,
  DocumentBlock: (props: object) => {
    record("block", props);
    const id = useId();
    useLayoutEffect(() => void h.mounts++, [id]);
    return null;
  },
}));
vi.mock("../../../src/document/read/load", () => ({ loadDocument: async () => h.document }));
vi.mock("../../../src/document/read/usePageImages", () => ({ usePageImages: () => undefined, useCardPreviews: () => undefined }));
vi.mock("../../../src/document/LocalDocument", async () => {
  const { DraftStore } = await import("../../../src/document/UnsentStatus");
  return { LocalDocument: ({ children }: { children: ReactNode }) => <DraftStore.Provider value={h.drafts as never}>{children}</DraftStore.Provider> };
});
vi.mock("../../../src/document/edit/DocumentEditor", () => ({ DocumentEditor: () => null }));
vi.mock("../../../src/sync/native", () => ({ openDocumentDrafts: vi.fn(), openDocumentEditing: h.openEditing, flushDocumentDrafts: vi.fn() }));

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;

/** An account's editing with its live rooms, as the slot hands it out. */
function fakeEditing() {
  const listeners = new Set<() => void>();
  let list: object[] = [];
  let destroyed = () => {};
  const pane = {
    peers: () => list,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: vi.fn(),
  };
  return {
    pane,
    joinReader: vi.fn((_pageId: string, _readAgain: () => Promise<unknown>) => pane),
    onDestroyed: (listener: () => void) => {
      destroyed = listener;
      return () => (destroyed = () => {});
    },
    destroy: () => destroyed(),
    name: (...names: string[]) => {
      list = names.map((name, clientId) => ({ clientId, name, color: "#16a34a" }));
      for (const listener of listeners) listener();
    },
  };
}
const people = () => recorded("view").flatMap((node) => (node.accessibilityRole === "image" ? [node.accessibilityLabel] : []));
/** The row the names stand in, which keeps its height without any. */
const rows = () => recorded("view").filter(({ style }) => (style as { height?: number } | undefined)?.height === 24 && !(style as { minWidth?: number }).minWidth);
const text = (shown: string) => ({ version: "1", shown, blocks: [{ key: "b", kind: "paragraph", text: shown }] });

beforeEach(() => {
  h.nodes.clear();
  h.mounts = 0;
  h.drafts = undefined;
  vi.clearAllMocks();
  h.documents = { snapshot: true, liveRead: true, presence: true, livePath: "/collab?device=1" };
  h.document = text("1");
  h.readiness = { status: "ready" };
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document, namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener() {}, textContent: "" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
const show = () =>
  act(async () =>
    root.render(
      <EditorGateContext.Provider value={() => false}>
        <DocumentReader pageId="p" pages={new Map() as never} otherwise={null} />
      </EditorGateContext.Provider>,
    ),
  );

it("joins once the text shows, names the others, and reads the page again at its place", async () => {
  const editing = fakeEditing();
  h.openEditing.mockResolvedValue(editing);
  h.document = null;
  await show();
  expect(h.openEditing).not.toHaveBeenCalled();
  h.document = text("1");
  h.readiness = { status: "ready", again: 1 };
  await show();
  expect(editing.joinReader).toHaveBeenCalledExactlyOnceWith("p", expect.any(Function));
  expect(rows()).toHaveLength(1);
  await act(async () => editing.name("Ada"));
  expect(people()).toEqual(["editor.presence Ada"]);
  expect(rows()).toHaveLength(1);
  await editing.joinReader.mock.lastCall![1]();
  expect(h.queue.readAgain).toHaveBeenCalledExactlyOnceWith("p");

  // The body fetched for it: the same view shows it, in the same room.
  h.document = text("1/1");
  h.readiness = { status: "ready", again: 2 };
  await show();
  expect(recorded("block")).toEqual([expect.objectContaining({ block: expect.objectContaining({ text: "1/1" }) })]);
  expect(h.mounts).toBe(1);
  expect(editing.joinReader).toHaveBeenCalledOnce();

  // The account's sessions were destroyed, and its rooms with them: it asks for new ones.
  const next = fakeEditing();
  h.openEditing.mockResolvedValue(next);
  await act(async () => editing.destroy());
  expect(editing.pane.close).toHaveBeenCalledOnce();
  expect(people()).toEqual([]);
  expect(next.joinReader).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  expect(next.pane.close).toHaveBeenCalledOnce();
});

it("opens no room for a server without live routes, and shows the page while the account cannot have one", async () => {
  h.documents = { snapshot: true, presence: true };
  await show();
  expect(h.openEditing).not.toHaveBeenCalled();
  expect(rows()).toEqual([]);
  h.documents = { snapshot: true, liveRead: true, livePath: "/collab?device=1" };
  h.openEditing.mockRejectedValue(new Error("Finish account recovery before opening sync."));
  await show();
  expect(h.openEditing).toHaveBeenCalledOnce();
  expect(recorded("block")).toHaveLength(1);
  expect(people()).toEqual([]);
});

it("says that edits of the page are not sent, made in the editor before, beside the people who are there", async () => {
  let tell: (status: string | undefined, sent: boolean) => void = () => {};
  const stop = vi.fn();
  h.drafts = { watchUnsent: vi.fn((_pageId, listener) => ((tell = listener), stop)) };
  const editing = fakeEditing();
  h.openEditing.mockResolvedValue(editing);
  await show();
  expect(h.drafts.watchUnsent).toHaveBeenCalledExactlyOnceWith("p", expect.any(Function));
  const said = () => recorded("text").map(({ children }) => String(children).trim());
  expect(said().filter((text) => text.includes("unsent"))).toEqual([]);
  await act(async () => {
    editing.name("Ada");
    tell("offline", false);
  });
  expect(said()).toContain("mobileDocumentEditor.unsent.offline");
  expect(people()).toEqual(["editor.presence Ada"]);
  await act(async () => tell(undefined, true));
  expect(said().filter((text) => text.includes("unsent"))).toEqual([]);
  await act(async () => root.render(null));
  expect(stop).toHaveBeenCalledOnce();
});
