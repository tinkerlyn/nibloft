import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { act, useId, useImperativeHandle, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocumentDrafts } from "../../../src/document/drafts";
import type { DocumentEditing as Editing } from "../../../src/document/edit/editing";
import { documentEditable, EditorGateContext, type EditorGate } from "../../../src/document/edit/gate";
import type { RemoteWire } from "../../../src/document/edit/remote";
import type { InputEvent, Snapshot } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import type { DownloadQueue } from "../../../src/downloads/queue";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { holdDocumentEdits } from "../../../src/policy/document-access";
import { markReset } from "../../../src/sync/catalog";
import { refuse } from "./fake-server";
import { deleteFirst, LIMIT, rowWaits } from "./large-page-fixture";
import { world, type Launch, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * The editor screen over a real session: `DocumentReader`, `EditablePage`, `DocumentEditor`, `DocumentEditing`, the
 * session, the drafts, the download queue and the replica are the app's own; the native views are recorded, not drawn,
 * and the account provider and the slot's lookup (`sync/native`) hand the test's account and editing to the screen.
 * When access ends, the native input is gone, nothing the screen still draws or hands a native view holds the page's
 * text, and the iPad's own typing is offered as recovery text alone.
 */

type Node = { kind: string; children?: ReactNode; [prop: string]: unknown };
const ui = vi.hoisted(() => ({
  nodes: new Map<string, Node>(),
  delivered: [] as unknown[],
  queue: undefined as DownloadQueue | undefined,
  drafts: undefined as DocumentDrafts | undefined,
  editing: undefined as Editing | undefined,
  /** The slot's answer when the screen asks for the account's editing again (after a destroy). */
  editingAgain: undefined as (() => Promise<Editing>) | undefined,
  account: { identity: { issuer: "https://127.0.0.1:4100", instanceId: "a".repeat(32), userId: "owner" } },
}));
function record(kind: string, props: object) {
  const id = useId();
  useLayoutEffect(() => {
    ui.nodes.set(id, { kind, ...props });
    return () => void ui.nodes.delete(id);
  }, [id, props]);
}
const recorded = (kind: string) => [...ui.nodes.values()].filter((node) => node.kind === kind);

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => {
  const leaf = (kind: string) => (props: object) => {
    record(kind, props);
    return null;
  };
  const box = (kind: string) => (props: { children?: ReactNode }) => {
    record(kind, props);
    return props.children ?? null;
  };
  return {
    View: box("view"),
    ScrollView: box("scroll"),
    Text: leaf("text"),
    TextInput: leaf("textinput"),
    Pressable: box("button"),
    ActivityIndicator: () => null,
    StyleSheet: { create: (rules: unknown) => rules },
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn(async () => undefined) },
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
  };
});
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../modules/shell", () => ({ copyShellText: vi.fn(async () => undefined) }));
vi.mock("../../../modules/document-input", () => ({ documentInputModule: { writeCheckResult: vi.fn(async () => undefined) } }));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light", locale: "en" }),
  useAccountPreferences: () => ({
    account: ui.account,
    profile: { profile: { descriptor: { operations: { documents: { snapshot: true, changes: true, updates: true } } } } },
  }),
}));
// The account's download queue as `DownloadsProvider` hands it to the page, and its readiness as `usePageReadiness`
// reads it (`downloads/context.tsx`), over the test's real queue.
vi.mock("../../../src/downloads/context", async () => {
  const { notDownloaded } = await import("../../../src/downloads/model");
  const idle = () => () => undefined;
  return {
    useDownloadQueue: () => ui.queue,
    usePageReadiness: (pageId: string) =>
      useSyncExternalStore(ui.queue?.subscribe ?? idle, () => ui.queue?.getSnapshot().pages.get(pageId)?.readiness ?? notDownloaded),
  };
});
vi.mock("../../../src/sync/native", () => ({
  openDocumentDrafts: async () => ui.drafts,
  openDocumentEditing: async () => (ui.editing ? ui.editing : ui.editingAgain!()),
  flushDocumentDrafts: vi.fn(async () => undefined),
}));
vi.mock("../../../src/tabs/PaneScroll", async () => ({ PaneHeightContext: (await import("react")).createContext(undefined) }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/design/Sheet", () => ({
  Sheet: (props: { children?: ReactNode }) => {
    record("sheet", props);
    return props.children;
  },
}));
// `LocalDocument` offers a draft's text around the read view; with no draft it draws the read view, as here.
vi.mock("../../../src/document/LocalDocument", () => ({ LocalDocument: (props: { children?: ReactNode }) => props.children }));
vi.mock("../../../src/document/input/DocumentInput", () => ({
  DocumentInput: (props: { ref?: unknown }) => {
    useImperativeHandle(props.ref as never, () => ({
      deliver: async (delivery: unknown) => void ui.delivered.push(delivery),
      command: vi.fn(),
      checkStep: vi.fn(),
    }));
    record("input", props);
    return null;
  },
}));
vi.mock("../../../src/document/read/blocks", () => ({
  blockGap: () => 0,
  DocumentBlock: (props: object) => {
    record("block", props);
    return null;
  },
}));
vi.mock("../../../src/document/read/usePageImages", () => ({ usePageImages: () => new Map(), useCardPreviews: () => undefined }));

const { copyShellText } = await import("../../../modules/shell");
const { DocumentEditing } = await import("../../../src/document/edit/editing");
const { DocumentReader } = await import("../../../src/document/read/DocumentReader");
const { loadDocument } = await import("../../../src/document/read/load");
const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};

const { paragraph, node } = content;
const FOREIGN = ["qzxownertoken", "qzxcardtoken"];
const OWN = "ownunsent";

const cleanup: (() => Promise<unknown>)[] = [];
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  ui.nodes.clear();
  ui.delivered = [];
  ui.editing = undefined;
  ui.editingAgain = undefined;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__DEV__", false);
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
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.unstubAllGlobals();
});

function seed(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** The account slot's editing on the launch, as `openDocumentEditing` builds it: the real queue holds the page. */
function slotEditing(w: World, d: Launch) {
  const wire: RemoteWire = {
    changes: async (generation, documents, beforeSend) => {
      await beforeSend();
      beforeSend.checkAtDispatch?.();
      return w.server.changes(generation, documents);
    },
    snapshot: async (pageId, generation, stateVector, beforeSend) => {
      await beforeSend();
      beforeSend.checkAtDispatch?.();
      return w.server.snapshotAt(pageId, generation, stateVector);
    },
  };
  const editing = new DocumentEditing(
    {
      replica: d.replica,
      drafts: d.drafts,
      downloads: { holdForEditing: (pageId, hold) => d.queue!.holdForEditing(pageId, hold) },
      wire,
      available: d.alive,
      active: () => true,
      newId: w.newId,
      tracking: { user: { id: "ipad", name: "iPad" }, now: w.time.real },
      timers: w.time.timers,
      clock: w.time.now,
    },
    ui.account.identity.issuer,
  );
  cleanup.push(async () => editing.destroy());
  return editing;
}

const frames = new Map([["p", { title: "Page", kind: "page" as const, pageType: null, role: "full" as const, locked: false }]]);
const checkBuild: EditorGate = (input) => documentEditable(input, { released: false, editorCheck: true });
async function show(gate: EditorGate) {
  await act(async () =>
    root.render(
      <EditorGateContext.Provider value={gate}>
        <DocumentReader pageId="p" pages={frames} otherwise="otherwise" />
      </EditorGateContext.Provider>,
    ),
  );
}

/** Lets the session, the journal, the queue and the screen's reads finish, inside `act`. */
async function settle(w: World, d: Launch) {
  for (let round = 0; round < 3; round++)
    await act(async () => {
      await w.time.advance(0);
      await d.queue!.settled();
      await ui.editing?.sessions.session("p")?.settled();
      await d.drafts.journal.settled();
      await w.time.advance(0);
    });
}

const input = () => recorded("input")[0] as (Node & { initial: Snapshot; readOnly: boolean; onEvent: (event: InputEvent) => void }) | undefined;
/** Every token found in what the screen draws now or handed a native view since `from`: nodes' props, deliveries. */
function shownTokens(tokens: readonly string[], from = 0) {
  const drawn = JSON.stringify(
    [...ui.nodes.values()].map(({ children, ...props }) => ({ ...props, children: typeof children === "string" ? children : undefined })),
  );
  const handed = JSON.stringify(ui.delivered.slice(from));
  return tokens.filter((token) => drawn.includes(token) || handed.includes(token));
}

/** The page open in the editor with a card's sheet showing and the iPad's typing unsent. `team`: a shared space's page. `unsent`: it stays unsent, as every send fails. */
async function openWithSheet({ team = false, unsent = false } = {}) {
  const w = await world(cleanup, undefined, { team });
  if (unsent) w.fault.send = () => refuse(500, "internal");
  seed(w, [paragraph(null, "Owner qzxownertoken words"), node("callout", { emoji: "💡" }, paragraph(null, "Card qzxcardtoken"))]);
  const d = await w.launch({ realQueue: true });
  ui.queue = d.queue;
  ui.drafts = d.drafts;
  // The read view as before draws the page's text through the real queue: what "shows none of the text" looks for.
  await show(() => false);
  await settle(w, d);
  expect(shownTokens(FOREIGN)).toEqual(FOREIGN);

  ui.editing = slotEditing(w, d);
  await show(checkBuild);
  await settle(w, d);
  const opened = input();
  expect(opened, "the native input").toBeDefined();
  expect(opened!.readOnly).toBe(false);
  expect(JSON.stringify(opened!.initial)).toContain("qzxownertoken");
  const blocks = (opened!.initial as unknown as { blocks: { ref: string; kind: string; runs?: { text: string }[] }[] }).blocks;
  const text = blocks.find((block) => block.runs?.some((run) => run.text.includes("words")))!;
  const card = blocks.find((block) => block.kind === "card")!;
  // The iPad's typing, unsent (offline sending is not attached here: the sender has no flush).
  await act(async () =>
    opened!.onEvent({
      type: "edits",
      revision: opened!.initial.revision,
      edits: [{ sequence: 1, edit: { type: "insert", at: { block: text.ref, offset: text.runs!.map((run) => run.text).join("").length }, text: ` ${OWN}` } }],
    } as InputEvent),
  );
  await settle(w, d);
  expect(await d.drafts.editorTyped("p")).toBe(` ${OWN}`);
  await act(async () => input()!.onEvent({ type: "open", block: card.ref } as InputEvent));
  expect(recorded("sheet")).toHaveLength(1);
  expect(shownTokens(["qzxcardtoken"])).toEqual(["qzxcardtoken"]);
  return { w, d };
}

it("when the catalog ends access, clears the native input and the card sheet, and the read view shows none of the page's text", async () => {
  const { w, d } = await openWithSheet();
  const from = ui.delivered.length;
  await act(async () => d.publish({ frames: [] }));
  await settle(w, d);
  expect(ui.editing!.sessions.session("p")?.state).toEqual({ status: "ended" });
  expect(input()).toBeUndefined();
  expect(recorded("sheet")).toEqual([]);
  // Nothing drawn or handed to a native view since holds the page's text: not the read view, not a delivery.
  expect(shownTokens(FOREIGN, from)).toEqual([]);
  expect(recorded("block")).toEqual([]);
  // The read view reads the page through the queue as `loadDocument` does: no readable copy is left to draw.
  expect(await loadDocument(d.queue!, "p", ui.account.identity.issuer)).toBeNull();
  // The iPad's own typing is offered, alone, above the editor.
  expect(recorded("text").map((text) => text.children)).toContain(` ${OWN}`);
  expect(await d.recovered()).toBe(` ${OWN}`);
});

it("says that typing has not been sent when the page is too large to read whole, to VoiceOver once, with Discard and Copy", async () => {
  const { AccessibilityInfo, Alert } = await import("react-native");
  const { copyShellText } = await import("../../../modules/shell");
  const page = await rowWaits(cleanup, { realQueue: true });
  const { w, d } = page;
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  ui.queue = d.queue;
  ui.drafts = d.drafts;
  ui.editing = slotEditing(w, d);
  vi.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
  await show(checkBuild);
  await settle(w, d);
  for (let minute = 0; minute < 10; minute++) {
    await act(async () => w.time.advance(60_000));
    await settle(w, d);
  }
  const message = "mobileDocumentEditor.tooLargeUnsent";
  const announced = () => vi.mocked(AccessibilityInfo.announceForAccessibility).mock.calls.filter(([text]) => text === message);
  const button = (label: string) => recorded("button").find((node) => node.accessibilityLabel === label) as (Node & { onPress: () => void }) | undefined;
  expect(recorded("text").filter((text) => text.children === message)).toEqual([
    expect.objectContaining({ accessible: true, accessibilityRole: "summary", accessibilityLabel: `mobileDocumentEditor.banner: ${message}` }),
  ]);
  expect(announced()).toHaveLength(1);
  expect(input()!.readOnly).toBe(true);
  expect(JSON.stringify(input()!.initial).includes(" mine")).toBe(true);
  await act(async () => button("mobileDocumentEditor.copyTyped")!.onPress());
  expect(copyShellText).toHaveBeenLastCalledWith(" mine kept");
  await act(async () => button("mobileDocumentEditor.discard")!.onPress());
  await settle(w, d);
  const choices = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  await act(async () => choices.find(({ style }) => style === "destructive")!.onPress!());
  await settle(w, d);
  expect(await d.rows()).toEqual([]);
  expect(recorded("text").map((text) => text.children)).not.toContain(message);
  expect(button("mobileDocumentEditor.discard")).toBeUndefined();
  // The input takes the page without them as a delivery.
  const rebuilt = ui.delivered as { type: string; snapshot: Snapshot }[];
  expect(rebuilt.map(({ type }) => type)).toEqual(["snapshot"]);
  expect(JSON.stringify(rebuilt[0]!.snapshot).includes(" mine")).toBe(false);
  await act(async () => w.time.advance(3_600_000));
  expect(announced()).toHaveLength(1);
});

it("asks for the account's editing once each time the slot destroys it, and the page opens in the new one", async () => {
  const { w, d } = await openWithSheet();
  let asked = 0;
  let current = ui.editing!;
  // The slot's rule: it forgets a destroyed editing first, and makes one when it is asked (`openDocumentEditing`).
  ui.editing = undefined;
  ui.editingAgain = async () => {
    asked++;
    return current;
  };
  for (let round = 1; round <= 3; round++) {
    const destroyed = current;
    current = slotEditing(w, d);
    await act(async () => destroyed.destroy());
    await settle(w, d);
    await act(async () => current.sessions.session("p")!.settled());
    // Once a round, however often the screen drew meanwhile: no opening leads to another.
    expect(asked).toBe(round);
    expect(current.sessions.session("p")!.state).toEqual({ status: "open", readOnly: null });
    expect(destroyed.sessions.session("p")).toBeUndefined();
    expect(JSON.stringify(input()!.initial)).toContain(OWN);
  }
  await act(async () => w.time.advance(60_000));
  expect(asked).toBe(3);
});

it("when the slot destroys the account's editing (recovery, sign-out) and scrubs the account, the screen shows none of the page's text", async () => {
  const { w, d } = await openWithSheet();
  const from = ui.delivered.length;
  const { endAccountDocumentAccess } = await import("../../../src/document/edit/access");
  const { purgeReplicaDerivedData } = await import("../../../src/storage");
  // As `beginRecovery` in `sync/native.ts`: the sessions go first, then the scrub; the slot opens no editing again.
  ui.editingAgain = () => Promise.reject(new Error("The account is ending."));
  const destroyed = ui.editing!;
  ui.editing = undefined;
  // The account leaves `online`: the slot's download queue goes offline with it (`observeAccountDownloads` in
  // downloads/native.ts) and downloads nothing more; the screen keeps it and reads the replica through it.
  d.setOnline(() => false);
  await act(async () => {
    destroyed.destroy();
    // The recovery scrub's write (`prepareChoice` in `account/recovery/flow.ts`).
    await d.replica.write(function* (tx) {
      yield* endAccountDocumentAccess(tx);
      yield* purgeReplicaDerivedData(tx);
    });
  });
  await settle(w, d);
  expect(input()).toBeUndefined();
  expect(recorded("sheet")).toEqual([]);
  expect(shownTokens(FOREIGN, from)).toEqual([]);
  expect(recorded("block")).toEqual([]);
  expect(await loadDocument(d.queue!, "p", ui.account.identity.issuer)).toBeNull();
  expect(await d.recovered()).toBe(` ${OWN}`);
});

it.each([
  ["leaves the iPad's unsent typing out of an open read view of a shared page while its access is checked again, and draws it once the catalog is back", true],
  ["keeps the iPad's unsent typing in an open read view of the account's own page while access is checked again", false],
])("%s", async (_name, team) => {
  const { w, d } = await openWithSheet({ team, unsent: true });
  // The read view again, with the typing still unsent: it draws the body with the editor's rows on it.
  await show(() => false);
  await settle(w, d);
  expect(shownTokens([...FOREIGN, OWN])).toEqual([...FOREIGN, OWN]);
  expect(w.server.text("p")).not.toContain(OWN);
  const from = ui.delivered.length;
  await act(async () => d.replica.write((tx) => markReset(tx, "access_changed")));
  await settle(w, d);
  expect(await d.replica.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
  // What was downloaded stays readable, as everywhere in the app; the unsent typing alone counts as locked.
  expect(shownTokens([...FOREIGN, OWN], from)).toEqual(team ? FOREIGN : [...FOREIGN, OWN]);
  await act(async () => d.publish({}));
  await settle(w, d);
  expect(shownTokens([...FOREIGN, OWN], from)).toEqual([...FOREIGN, OWN]);
});

it("takes recovered text off the screen as its page is locked, and a Copy pressed before that copies nothing", async () => {
  const { w, d } = await openWithSheet();
  await act(async () => d.publish({ frames: [] }));
  await settle(w, d);
  const drawn = () => recorded("text").map((text) => text.children);
  const copy = () => recorded("button").find((button) => button.accessibilityLabel === "documentReader.copyDraft")?.onPress as (() => void) | undefined;
  expect(drawn()).toContain(` ${OWN}`);
  const pressed = copy()!;
  await act(async () => pressed());
  await settle(w, d);
  expect(vi.mocked(copyShellText).mock.calls).toEqual([[` ${OWN}`]]);

  vi.mocked(copyShellText).mockClear();
  await act(async () => d.replica.write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation)));
  await settle(w, d);
  expect(drawn()).not.toContain(` ${OWN}`);
  expect(copy()).toBeUndefined();
  await act(async () => pressed());
  await settle(w, d);
  expect(copyShellText).not.toHaveBeenCalled();
});
