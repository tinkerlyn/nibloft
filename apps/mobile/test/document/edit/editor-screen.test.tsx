import { createRequire } from "node:module";
import { act, useContext, useId, useImperativeHandle, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Delivery, InputEvent, Snapshot } from "../../../src/document/input/protocol";
import type { Place } from "../../../src/document/places";
import type { SessionState } from "../../../src/document/edit/session";
import type { Reader } from "../../../src/document/read/Prose";

/**
 * The editor screen with a stand-in session: what it shows for every state, the actions that end each read-only reason,
 * the card sheet, and the session's lifetime. Native views are recorded, not drawn.
 */

type Node = { kind: string; children?: ReactNode; [prop: string]: unknown };
const ui = vi.hoisted(() => ({
  nodes: new Map<string, Node>(),
  deliver: vi.fn(async (_delivery: unknown) => undefined),
  show: vi.fn(async (_refs: readonly string[]) => undefined),
  insertInline: vi.fn(async (_id: number, _inline: string) => undefined),
  setListOpen: vi.fn(async (_open: boolean) => undefined),
  alert: vi.fn(),
  copy: vi.fn(async (_text: string) => undefined),
  announce: vi.fn(),
  announceStatus: vi.fn(),
  openURL: vi.fn(async () => undefined),
  openPage: vi.fn(),
  writeCheckResult: vi.fn(async (_json: string) => undefined),
  extra: {} as Record<string, unknown>,
  reader: undefined as Reader | undefined,
}));
function record(kind: string, props: object) {
  const id = useId();
  useLayoutEffect(() => {
    ui.nodes.set(id, { kind, ...props });
    return () => void ui.nodes.delete(id);
  }, [id, props]);
}
const recorded = (kind: string) => [...ui.nodes.values()].filter((node) => node.kind === kind);
const texts = () => recorded("text").map((node) => String(node.children));
const buttons = () => recorded("button").map((node) => node as Node & { accessibilityLabel: string; onPress: () => void });
const press = (label: string) =>
  act(async () =>
    buttons()
      .find((button) => button.accessibilityLabel === label)!
      .onPress(),
  );

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => {
    record("view", props);
    return props.children;
  },
  ScrollView: (props: { children?: ReactNode }) => {
    record("scroll", props);
    return null;
  },
  Text: (props: object) => {
    record("text", props);
    return null;
  },
  Pressable: (props: object) => {
    record("button", props);
    return null;
  },
  StyleSheet: { create: (rules: unknown) => rules },
  Alert: { alert: ui.alert },
  Linking: { openURL: ui.openURL },
  AccessibilityInfo: { announceForAccessibility: ui.announce, announceForAccessibilityWithOptions: ui.announceStatus },
}));
vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return { extra: ui.extra };
    },
  },
}));
vi.mock("../../../modules/shell", () => ({ copyShellText: ui.copy, NativeShellSymbol: () => null }));
vi.mock("../../../modules/document-input", () => ({ documentInputModule: { writeCheckResult: ui.writeCheckResult } }));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string, values?: { name?: string }) => (values?.name ? `${key} ${values.name}` : key), scheme: "light", locale: "en" }),
  useAccountPreferences: () => ({ profile: { profile: { descriptor: { operations: { documents: { liveRead: true, presence: true, livePath: "/collab?device=1" } } } } } }),
}));
vi.mock("../../../src/design/Sheet", () => ({
  Sheet: (props: { children?: ReactNode }) => {
    record("sheet", props);
    return props.children;
  },
}));
vi.mock("../../../src/downloads/context", () => ({ useDownloadQueue: () => undefined, usePageReadiness: () => ({ status: "ready" }) }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/sync/native", () => ({ openDocumentEditing: vi.fn() }));
vi.mock("../../../src/document/input/DocumentInput", () => ({
  DocumentInput: (props: { ref?: unknown }) => {
    useImperativeHandle(props.ref as never, () => ({
      deliver: ui.deliver,
      show: ui.show,
      insertInline: ui.insertInline,
      setListOpen: ui.setListOpen,
      command: vi.fn(),
      checkStep: vi.fn(),
    }));
    record("input", props);
    return null;
  },
}));
vi.mock("../../../src/document/read/blocks", () => ({
  DocumentBlock: (props: object) => {
    ui.reader = useContext(ReaderContext) ?? undefined;
    record("block", props);
    return null;
  },
}));
vi.mock("../../../src/document/read/model", () => ({
  linkTarget: (href: string) => {
    if (!href.startsWith("/page/")) return { kind: "web", href };
    const [pageId, block] = href.slice(6).split("#block-");
    return { kind: "page", pageId, ...(block && { block }) };
  },
}));
vi.mock("../../../src/document/read/Prose", async () => ({
  ReaderContext: (await import("react")).createContext(null),
  typeStyle: () => ({}),
}));
vi.mock("../../../src/document/read/usePageImages", () => ({ usePageImages: () => new Map() }));

const { DocumentEditor, discardMessage, editorBanner, refusalMessage } = await import("../../../src/document/edit/DocumentEditor");
const { ShellContext } = await import("../../../src/shell/context");
const { ReaderContext } = await import("../../../src/document/read/Prose");

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};

/** A session and its drafts, as `DocumentEditing` hands them to the screen. */
function fakeEditing() {
  const listeners = new Set<(state: SessionState) => void>();
  const session = {
    state: { status: "loading" } as SessionState,
    retry: vi.fn(),
    subscribe: (listener: (state: SessionState) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const panes: { pageId: string; send: (delivery: Delivery) => void; close: ReturnType<typeof vi.fn>; receive: ReturnType<typeof vi.fn>; reveal: ReturnType<typeof vi.fn> }[] = [];
  const head = { blocked: null as string | null, blockedCatalog: null as string | null, draft: false, unsentTooLarge: false };
  const listenersOfPeople = new Set<() => void>();
  /** The page's live room, as `joinEditor` hands it to the screen: closed panes are counted. */
  const room = {
    list: [] as { clientId: number; name: string; color: string }[],
    peers: () => room.list,
    subscribe: (listener: () => void) => {
      listenersOfPeople.add(listener);
      return () => void listenersOfPeople.delete(listener);
    },
    select: vi.fn(),
    close: vi.fn(),
    set: (names: string[]) => {
      room.list = names.map((name, clientId) => ({ clientId, name, color: "#16a34a" }));
      for (const listener of listenersOfPeople) listener();
    },
  };
  const editing = {
    joinEditor: vi.fn((_pageId: string, _pane: unknown) => room),
    /** What the session delivers to the pane as it opens (a session already open sends its snapshot at once). */
    onOpen: undefined as ((send: (delivery: Delivery) => void) => void) | undefined,
    open: vi.fn((pageId: string, send: (delivery: Delivery) => void) => {
      const pane = { pageId, send, close: vi.fn(), receive: vi.fn(), reveal: vi.fn() };
      panes.push(pane);
      editing.onOpen?.(send);
      return { session, receive: pane.receive, snapshot: () => undefined, reveal: pane.reveal, close: pane.close };
    }),
    card: vi.fn(),
    mentions: { userId: "me", newId: () => "new", people: async () => ({ users: [{ id: "u1", name: "Ann Example" }], groups: [] }) },
    place: vi.fn((_pageId: string, _place: Place): string[] | undefined => undefined),
    drafts: {
      editorBlock: vi.fn(async () => ({ ...head })),
      editorTyped: vi.fn(async () => " typed"),
      editorServerRows: vi.fn(async () => false),
      subscribeEditor: vi.fn(() => () => undefined),
      watchUnsent: vi.fn((_pageId: string, _show: (status: "waiting" | "offline" | undefined, sent: boolean) => void) => () => undefined),
      discardEdits: vi.fn(async () => undefined),
      sender: { retry: vi.fn(async () => undefined) },
    },
  };
  const set = (state: SessionState) => {
    session.state = state;
    for (const listener of listeners) listener(state);
  };
  return { editing, session, panes, head, set, room };
}

const snapshot = (text: string, revision = 0): Snapshot => ({ revision, blocks: [{ ref: "b", kind: "paragraph", runs: [{ text }] }] }) as unknown as Snapshot;

let root: ReturnType<typeof createRoot>;
let fake: ReturnType<typeof fakeEditing>;
const flush = vi.fn();

async function show(pageId = "p", shell?: { open: (target: unknown) => void }, place?: Place) {
  const editor = <DocumentEditor pageId={pageId} editing={fake.editing as never} readView="the read view" flush={flush} place={place} />;
  await act(async () => root.render(shell ? <ShellContext.Provider value={shell as never}>{editor}</ShellContext.Provider> : editor));
}
const input = () => recorded("input")[0] as (Node & { initial: Snapshot; readOnly: boolean; onEvent: (event: InputEvent) => void }) | undefined;
const showsReadView = () => recorded("scroll").some((node) => node.children === "the read view");

beforeEach(() => {
  ui.nodes.clear();
  vi.clearAllMocks();
  ui.extra = {};
  fake = fakeEditing();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__DEV__", false);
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

describe("unsent edits", () => {
  const open = (readOnly: Extract<SessionState, { status: "open" }>["readOnly"]): SessionState => ({ status: "open", readOnly });
  const waiting = "mobileDocumentEditor.unsent.waiting";
  /** Tells the screen a status, as the drafts it watches do. */
  const tell = (...change: Parameters<Parameters<typeof fake.editing.drafts.watchUnsent>[1]>) => {
    const [pageId, listener] = fake.editing.drafts.watchUnsent.mock.lastCall!;
    expect(pageId).toBe("p");
    return act(async () => listener(...change));
  };

  it("are told of above the text, in the row of the people who are there, and never with the text's banner", async () => {
    await show();
    await act(async () => {
      fake.set(open(null));
      fake.panes[0]!.send({ type: "snapshot", snapshot: snapshot("alpha") } as never);
    });
    expect(texts()).toEqual([]);
    await tell("waiting", false);
    expect(texts()).toEqual([waiting]);
    expect(ui.announceStatus.mock.calls).toEqual([[waiting, { queue: true }]]);
    // The input stays the same one: a status that comes and goes takes no caret.
    const shown = input()?.onEvent;
    expect(shown).toBeDefined();

    await act(async () => fake.set(open("forbidden")));
    expect(texts()).not.toContain(waiting);
    expect(texts()).toHaveLength(1);
    await act(async () => fake.set(open(null)));
    expect(texts()).toEqual([waiting]);
    await tell(undefined, true);
    expect(texts()).toEqual([]);
    expect(ui.announceStatus.mock.calls.at(-1)).toEqual(["mobileDocumentEditor.unsent.none", { queue: true }]);
    expect(ui.announceStatus).toHaveBeenCalledTimes(2);
  });

  it("leave the word to the message once access ended", async () => {
    await show();
    await act(async () => fake.set(open(null)));
    await tell("offline", false);
    await act(async () => fake.set({ status: "ended" }));
    await tell(undefined, false);
    expect(texts().filter((text) => text.includes("unsent"))).toEqual([]);
    expect(ui.announceStatus).toHaveBeenCalledOnce();
  });
});

describe("banners", () => {
  const none = { blocked: null, blockedCatalog: null } as const;
  const open = (readOnly: Extract<SessionState, { status: "open" }>["readOnly"]): SessionState => ({ status: "open", readOnly });

  it("says what every read-only reason and state is, with the action that ends it", () => {
    expect(editorBanner(open(null), none)).toBeUndefined();
    expect(editorBanner({ status: "loading" }, none)).toBeUndefined();
    expect(editorBanner({ status: "waiting" }, none)).toBeUndefined();
    expect(editorBanner({ status: "closed" }, none)).toBeUndefined();
    const table: [SessionState, Parameters<typeof editorBanner>[1], string, string[]][] = [
      [open("failed"), none, "mobileDocumentEditor.failed", ["retry"]],
      [open("rejected"), { blocked: "rejected", blockedCatalog: "c" }, "mobileDocumentEditor.rejected", ["resend", "discard", "copy"]],
      [open("dependencies"), { blocked: "dependencies", blockedCatalog: null }, "mobileDocumentEditor.dependencies", ["resend", "discard", "copy"]],
      [open("too-large"), { blocked: "too-large", blockedCatalog: null }, "mobileDocumentEditor.tooLargeEdits", ["resend", "discard", "copy"]],
      [open("too-large"), none, "mobileDocumentEditor.tooLargePage", []],
      [open("gone"), { blocked: "gone", blockedCatalog: "c" }, "mobileDocumentEditor.gone", []],
      [open("gone"), { blocked: "gone", blockedCatalog: null }, "mobileDocumentEditor.goneAgain", ["resend"]],
      [open("locked"), { blocked: "locked", blockedCatalog: "c" }, "mobileDocumentEditor.locked", ["resend"]],
      [open("forbidden"), { blocked: "forbidden", blockedCatalog: "c" }, "mobileDocumentEditor.forbidden", []],
      [open("not-writable"), none, "mobileDocumentEditor.notWritable", []],
      [open("incomplete"), none, "mobileDocumentEditor.incomplete", []],
      [open("restored"), none, "mobileDocumentEditor.restored", []],
      [open(null), { blocked: "clock", blockedCatalog: null }, "documentReader.draft.clock", ["resend"]],
      [{ status: "unsupported" }, none, "mobileDocumentEditor.unsupported", []],
      [{ status: "ended" }, none, "mobileDocumentEditor.ended", []],
      [{ status: "reconciling" }, none, "mobileDocumentEditor.reconciling", []],
    ];
    for (const [state, head, message, actions] of table) expect(editorBanner(state, head), JSON.stringify([state, head])).toEqual({ message, actions });
    // Where the catalog knows of the lock, it says when it goes too: nothing to press.
    expect(editorBanner(open("locked"), { blocked: "locked", blockedCatalog: "c" }, true)).toEqual({ message: "mobileDocumentEditor.locked", actions: [] });
    // A lock that arrives with the catalog, before any send meets the server's 423, says the page is locked.
    expect(editorBanner(open("not-writable"), none, true)).toEqual({ message: "mobileDocumentEditor.locked", actions: [] });
  });

  it("says that edits have not been sent because the page is too large, wherever nothing else says why", () => {
    const head = { ...none, unsentTooLarge: true };
    const message = "mobileDocumentEditor.tooLargeUnsent";
    const states: SessionState[] = [open("incomplete"), open("too-large"), { status: "waiting" }, { status: "reconciling" }];
    for (const state of states) expect(editorBanner(state, head), JSON.stringify(state)).toEqual({ message, actions: ["discard", "copy"] });
    // The page takes edits and shows the unsent ones: nothing to copy, and Discard would drop what is typed meanwhile.
    expect(editorBanner(open(null), head)).toEqual({ message, actions: [] });
    expect(editorBanner(open("incomplete"), { ...head, draft: true })).toEqual({ message, actions: ["copy"] });
    // Another reason holds the edits, or the page is gone from here.
    expect(editorBanner(open(null), { ...head, blocked: "clock" })?.message).toBe("documentReader.draft.clock");
    expect(editorBanner(open("too-large"), { ...head, blocked: "too-large" })?.message).toBe("mobileDocumentEditor.tooLargeEdits");
    expect(editorBanner(open("locked"), head)?.message).toBe("mobileDocumentEditor.locked");
    expect(editorBanner({ status: "ended" }, head)?.message).toBe("mobileDocumentEditor.ended");
    expect(editorBanner({ status: "loading" }, head)).toBeUndefined();
  });

  it("offers no Discard on a page whose draft has not retired, which keeps the drafts' Discard", () => {
    const draft = { blocked: null, blockedCatalog: null, draft: true };
    for (const readOnly of ["rejected", "dependencies"] as const) {
      expect(editorBanner(open(readOnly), draft)).toEqual({ message: `mobileDocumentEditor.${readOnly}`, actions: ["resend", "copy"] });
    }
    expect(editorBanner(open("too-large"), { ...draft, blocked: "too-large" })?.actions).toEqual(["resend", "copy"]);
    expect(editorBanner(open("failed"), draft)).toEqual({ message: "mobileDocumentEditor.failed", actions: ["retry"] });
  });

  it("confirms Discard, naming the rows that give back text the server lost when there are any", () => {
    const t = (key: string) => key;
    expect(discardMessage(t, false)).toBe("mobileDocumentEditor.confirmDiscard");
    expect(discardMessage(t, true)).toBe("mobileDocumentEditor.confirmDiscard mobileDocumentEditor.confirmDiscardServer");
  });

  it("names the refusals the person should hear about, and not the ones the view queues again", () => {
    expect(refusalMessage("stale")).toBeUndefined();
    expect(refusalMessage("conflict")).toBeUndefined();
    expect(refusalMessage("read-only")).toBe("mobileDocumentEditor.refused.readOnly");
    expect(refusalMessage("protected")).toBe("mobileDocumentEditor.refused.protected");
    expect(refusalMessage("too-large")).toBe("mobileDocumentEditor.refused.tooLarge");
    expect(refusalMessage("unsupported")).toBe("mobileDocumentEditor.refused.unsupported");
    expect(refusalMessage("undo-unavailable")).toBe("mobileDocumentEditor.refused.undo");
    expect(refusalMessage("invalid-range")).toBe("mobileDocumentEditor.refused.other");
    expect(refusalMessage("protected", true)).toBe("mobileDocumentEditor.refused.protectedBlock");
    expect(refusalMessage("changed")).toBe("mobileDocumentEditor.refused.rangeChanged");
    expect(refusalMessage("range-too-large")).toBe("mobileDocumentEditor.refused.rangeTooLarge");
  });
});

describe("the editor", () => {
  it("draws the read view until the session opens, then the snapshot the pane sends", async () => {
    await show();
    expect(fake.editing.open).toHaveBeenCalledWith("p", expect.any(Function));
    expect(input()).toBeUndefined();
    expect(showsReadView()).toBe(true);
    await act(async () => {
      fake.panes[0]!.send({ type: "snapshot", snapshot: snapshot("alpha") });
      fake.set({ status: "open", readOnly: null });
    });
    expect(input()?.initial).toEqual(snapshot("alpha"));
    expect(input()?.readOnly).toBe(false);
    expect(showsReadView()).toBe(false);
  });

  it("clears what it shows on every change away from open, and takes the new snapshot when the session opens again", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    expect(input()?.initial).toEqual(snapshot("alpha"));
    // `closed`: the account's sessions were torn down under the screen. It shows the read view with no banner, and the
    // page asks for the account's editing again (reader-choice.test.tsx).
    for (const away of [{ status: "loading" }, { status: "ended" }, { status: "reconciling" }, { status: "waiting" }, { status: "closed" }] as SessionState[]) {
      await act(async () => fake.set(away));
      expect(input()).toBeUndefined();
      expect(showsReadView()).toBe(true);
      if (away.status === "closed") expect(recorded("text")).toEqual([]);
      await act(async () => {
        fake.panes[0]!.send({ type: "snapshot", snapshot: snapshot(`after ${away.status}`) });
        fake.set({ status: "open", readOnly: null });
      });
      expect(input()?.initial).toEqual(snapshot(`after ${away.status}`));
    }
  });

  it("hands the view what followed its snapshot, in order, and later snapshots as deliveries", async () => {
    const acks: Delivery = { type: "acks", acks: [{ sequence: 1, status: "applied" }] };
    const state: Delivery = { type: "state", canUndo: true, canRedo: false };
    fake.editing.onOpen = (send) => {
      send({ type: "snapshot", snapshot: snapshot("alpha") });
      send(acks);
      send(state);
    };
    fake.session.state = { status: "open", readOnly: null };
    await show();
    expect(ui.deliver.mock.calls.map(([delivery]) => delivery)).toEqual([acks, state]);
    const resync: Delivery = { type: "snapshot", snapshot: snapshot("again", 4) };
    await act(async () => fake.panes[0]!.send(resync));
    expect(ui.deliver).toHaveBeenLastCalledWith(resync);
    expect(input()?.initial).toEqual(snapshot("alpha"));
  });

  it("keeps the text readable while read-only, with the banner", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "locked" };
    fake.head.blocked = "locked";
    fake.head.blockedCatalog = "c";
    await show();
    expect(input()?.readOnly).toBe(true);
    expect(texts()).toContain("mobileDocumentEditor.locked");
    expect(recorded("text").find((node) => node.children === "mobileDocumentEditor.locked")).toBeDefined();
    expect(ui.announce).toHaveBeenCalledWith("mobileDocumentEditor.locked");
    // Only the server knows of this lock, so nobody says when it goes.
    expect(buttons().map((button) => button.accessibilityLabel)).toEqual(["mobileDiscussion.retry"]);
  });

  it("reads the banner to VoiceOver as one element, its message once, with the actions after it as buttons", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "rejected" };
    fake.head.blocked = "rejected";
    fake.head.blockedCatalog = "c";
    await show();
    const nodes = [...ui.nodes.values()];
    const labelled = nodes.filter((node) => String(node.accessibilityLabel ?? "").includes("mobileDocumentEditor.rejected"));
    expect(labelled).toEqual([
      expect.objectContaining({
        kind: "text",
        accessible: true,
        accessibilityRole: "summary",
        accessibilityLabel: "mobileDocumentEditor.banner: mobileDocumentEditor.rejected",
        children: "mobileDocumentEditor.rejected",
      }),
    ]);
    // No container speaks for the banner, so the message is not read twice.
    expect(recorded("view").filter((node) => node.accessibilityLabel !== undefined || node.accessibilityRole !== undefined || node.accessible)).toEqual([]);
    const message = nodes.indexOf(labelled[0]!);
    const actions = nodes.flatMap((node, index) => (node.kind === "button" ? [index] : []));
    expect(actions).toHaveLength(3);
    expect(actions.every((index) => index > message)).toBe(true);
    expect(buttons().every((button) => button.accessibilityRole === "button")).toBe(true);
  });

  it("shows a refused keystroke like any other refusal", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    await act(async () => fake.panes[0]!.send({ type: "acks", acks: [{ sequence: 2, status: "refused", reason: "stale" }] }));
    expect(texts().filter((text) => text.startsWith("mobileDocumentEditor.refused"))).toEqual([]);
    await act(async () => fake.panes[0]!.send({ type: "acks", acks: [{ sequence: 3, status: "refused", reason: "read-only" }] }));
    expect(texts()).toContain("mobileDocumentEditor.refused.readOnly");
    await act(async () => input()!.onEvent({ type: "refused", reason: "protected" }));
    expect(texts()).toContain("mobileDocumentEditor.refused.protected");
  });

  it("names the block that keeps an edit over several blocks from being made, on screen and to VoiceOver", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    // The fake `t` gives back the key and the name put into it.
    const named = /^mobileDocumentEditor\.refused\.protectedBlock.*Table/;
    await act(async () => fake.panes[0]!.send({ type: "acks", acks: [{ sequence: 1, status: "refused", reason: "protected", name: "Table" }] }));
    expect(texts()).toContainEqual(expect.stringMatching(named));
    expect(ui.announce).toHaveBeenCalledWith(expect.stringMatching(named));
    await act(async () => input()!.onEvent({ type: "refused", reason: "changed", name: "alpha" }));
    expect(texts()).toContainEqual(expect.stringMatching(/^mobileDocumentEditor\.refused\.rangeChanged/));
    await act(async () => input()!.onEvent({ type: "refused", reason: "protected", name: "Table" }));
    expect(texts()).toContainEqual(expect.stringMatching(named));
  });

  it("puts what is chosen after an @ in the text, and says when the word had changed meanwhile", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("@a") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    const refusals = () => texts().filter((text) => text.startsWith("mobileDocumentEditor.refused"));
    await act(async () => input()!.onEvent({ type: "refused", reason: "conflict" }));
    expect(refusals()).toEqual([]);
    await act(async () => input()!.onEvent({ type: "mention", mention: { id: 3, query: "a", x: 0, top: 0, height: 20, bottom: 600 } }));
    expect(ui.setListOpen).toHaveBeenLastCalledWith(true);
    await act(async () => input()!.onEvent({ type: "listKey", key: "choose" }));
    expect(ui.insertInline.mock.calls).toEqual([[3, expect.stringContaining('"userId":"u1"')]]);
    await act(async () => input()!.onEvent({ type: "refused", reason: "conflict" }));
    expect(refusals()).toEqual(["mobileDocumentEditor.refused.changed"]);
    expect(fake.panes[0]!.receive).not.toHaveBeenCalled();
  });

  it("passes the view's edits to the session, and opens page links in the app", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show("p", { open: ui.openPage });
    const edits: InputEvent = { type: "edits", revision: 0, edits: [{ sequence: 1, edit: { type: "insert", at: { block: "b", offset: 5 }, text: "!" } }] };
    await act(async () => input()!.onEvent(edits));
    expect(fake.panes[0]!.receive).toHaveBeenCalledWith(edits);
    await act(async () => input()!.onEvent({ type: "openLink", href: "/page/other" }));
    expect(ui.openPage).toHaveBeenCalledWith({ type: "page", id: "other" });
    await act(async () => input()!.onEvent({ type: "openLink", href: "https://example.com" }));
    expect(ui.openURL).toHaveBeenCalledWith("https://example.com");
    expect(fake.panes[0]!.receive).toHaveBeenCalledTimes(1);
  });
});

describe("places", () => {
  const opened = (text = "alpha") => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot(text) });
    fake.session.state = { status: "open", readOnly: null };
  };
  const remote: Delivery = { type: "remote", patch: { base: 0, revision: 1, operations: [] } };

  it("shows the place it was opened at once the document is there, and only once", async () => {
    fake.editing.place.mockReturnValue(["item", "paragraph"]);
    await show("p", undefined, { block: "item", find: "word", visit: 0 });
    expect(ui.show).not.toHaveBeenCalled();
    await act(async () => {
      fake.panes[0]!.send({ type: "snapshot", snapshot: snapshot("alpha") });
      fake.set({ status: "open", readOnly: null });
    });
    expect(fake.editing.place).toHaveBeenCalledWith("p", { block: "item", find: "word", visit: 0 });
    expect(ui.show.mock.calls).toEqual([[["item", "paragraph"]]]);
    // A later change, a redraw and a view built again leave the person where they are.
    await act(async () => fake.panes[0]!.send(remote));
    await show("p", undefined, { block: "item", find: "word", visit: 0 });
    await act(async () => fake.set({ status: "reconciling" }));
    await act(async () => {
      fake.panes[0]!.send({ type: "snapshot", snapshot: snapshot("alpha") });
      fake.set({ status: "open", readOnly: null });
    });
    expect(ui.show).toHaveBeenCalledTimes(1);
    // The same result opened again shows its block again.
    await show("p", undefined, { block: "item", find: "word", visit: 1 });
    expect(ui.show).toHaveBeenCalledTimes(2);
  });

  it("opens at the top, with nothing to say, when the block has gone or no place was named", async () => {
    opened();
    await show("p", undefined, { block: "gone" });
    expect(fake.editing.place).toHaveBeenCalled();
    expect(ui.show).not.toHaveBeenCalled();
    expect(ui.alert).not.toHaveBeenCalled();
    expect(texts()).toEqual([]);
    fake.editing.place.mockClear();
    await show("p");
    expect(fake.editing.place).not.toHaveBeenCalled();
  });

  it("finds a block that arrives with the page's next changes, unless the person has moved on", async () => {
    opened();
    await show("p", undefined, { task: 3 });
    fake.editing.place.mockReturnValue(["late"]);
    await act(async () => fake.panes[0]!.send(remote));
    expect(ui.show.mock.calls).toEqual([[["late"]]]);

    fake.editing.place.mockReturnValue(undefined);
    await show("p", undefined, { task: 4 });
    fake.editing.place.mockReturnValue(["later"]);
    await act(async () => input()!.onEvent({ type: "scroll", offset: 200 }));
    await act(async () => fake.panes[0]!.send(remote));
    expect(ui.show).toHaveBeenCalledTimes(1);
  });

  it("opens the toggles around the place first, and shows it once what that changes has gone to the view", async () => {
    opened();
    await show("p", undefined, { block: "gone" });
    const [pane] = fake.panes;
    pane!.reveal.mockImplementation(() => pane!.send(remote));
    fake.editing.place.mockReturnValue(["held", "toggle"]);
    // The place comes with the page's next changes, and its toggle opens with a change of its own.
    await act(async () => pane!.send({ ...remote, patch: { base: 1, revision: 2, operations: [] } }));
    expect(pane!.reveal.mock.calls).toEqual([[["held", "toggle"]]]);
    expect(ui.show.mock.calls).toEqual([[["held", "toggle"]]]);
    expect(ui.deliver).toHaveBeenCalledTimes(2);
    expect(ui.deliver.mock.invocationCallOrder.at(-1)).toBeLessThan(ui.show.mock.invocationCallOrder[0]!);
  });

  it("moves within the page for a link to a block of it, and opens any other page at its block", async () => {
    opened();
    await show("p", { open: ui.openPage });
    fake.editing.place.mockReturnValue(["here"]);
    await act(async () => input()!.onEvent({ type: "openLink", href: "/page/p#block-abc" }));
    expect(fake.editing.place).toHaveBeenCalledWith("p", { block: "abc" });
    expect(ui.show.mock.calls).toEqual([[["here"]]]);
    expect(ui.openPage).not.toHaveBeenCalled();
    await act(async () => input()!.onEvent({ type: "openLink", href: "/page/other#block-abc" }));
    expect(ui.openPage).toHaveBeenCalledWith({ type: "page", id: "other", locator: { pageId: "other", block: "abc" } });
    await act(async () => input()!.onEvent({ type: "openLink", href: "/page/p" }));
    expect(ui.openPage).toHaveBeenLastCalledWith({ type: "page", id: "p" });
    expect(ui.show).toHaveBeenCalledTimes(1);
  });

  it("closes the contents sheet for an entry and shows its heading", async () => {
    opened();
    fake.editing.card.mockReturnValue({ block: { kind: "contents", key: "b.0", headings: [] }, label: "Contents" });
    fake.editing.place.mockReturnValue(["heading"]);
    await show("p", { open: ui.openPage });
    await act(async () => input()!.onEvent({ type: "open", block: "b" }));
    expect(recorded("sheet")).toHaveLength(1);
    await act(async () => ui.reader!.showBlock!("heading-ref"));
    expect(recorded("sheet")).toEqual([]);
    expect(fake.editing.place).toHaveBeenCalledWith("p", { block: "heading-ref" });
    expect(ui.show.mock.calls).toEqual([[["heading"]]]);
  });
});

describe("the page's live room", () => {
  const people = () => recorded("view").filter((node) => node.accessibilityRole === "image").map((node) => node.accessibilityLabel);
  const rows = () => recorded("view").filter(({ style }) => (style as { justifyContent?: string } | undefined)?.justifyContent === "flex-end").map(({ style }) => style);

  it("names the others above the page, by VoiceOver labels, and the rest in one badge", async () => {
    await show();
    expect(fake.editing.joinEditor).toHaveBeenCalledExactlyOnceWith("p", expect.objectContaining({ session: fake.session }));
    expect(people()).toEqual([]);
    // The row is there before anyone comes: the text does not move when somebody does.
    const empty = rows();
    expect(empty).toEqual([expect.objectContaining({ height: 24 })]);
    await act(async () => fake.room.set(["Ada", "🙂 Ben"]));
    expect(rows()).toEqual(empty);
    expect(people()).toEqual(["editor.presence Ada", "editor.presence 🙂 Ben"]);
    expect(texts()).toEqual(expect.arrayContaining(["A", "🙂"]));
    await act(async () => fake.room.set("ABCDEFGHIJ".split("")));
    expect(people()).toEqual([..."ABCDEFG".split("").map((name) => `editor.presence ${name}`), "editor.presence H, editor.presence I, editor.presence J"]);
    expect(texts()).toContain("+3");
    await act(async () => fake.room.set([]));
    expect(people()).toEqual([]);
  });

  it("tells the room of each selection and whether the text has the focus, and leaves with the page", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    const point = { block: "b", offset: 2 };
    const event = (focused?: boolean): InputEvent => ({ type: "selection", selectionIntent: { revision: 0, selection: { from: point, to: point }, focused } }) as InputEvent;
    await act(async () => input()!.onEvent(event(true)));
    await act(async () => input()!.onEvent(event(false)));
    await act(async () => input()!.onEvent(event()));
    expect(fake.room.select.mock.calls).toEqual([[{ from: point, to: point }, true], [{ from: point, to: point }, false], [{ from: point, to: point }, false]]);
    // The session hears of it as before.
    expect(fake.panes[0]!.receive).toHaveBeenCalledTimes(3);
    await show("q");
    expect(fake.room.close).toHaveBeenCalledOnce();
    expect(fake.room.close.mock.invocationCallOrder[0]).toBeLessThan(fake.panes[0]!.close.mock.invocationCallOrder[0]!);
    expect(fake.editing.joinEditor).toHaveBeenLastCalledWith("q", expect.anything());
  });
});

describe("actions", () => {
  it("retries a failed write on the session", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "failed" };
    await show();
    expect(texts()).toContain("mobileDocumentEditor.failed");
    await press("mobileDiscussion.retry");
    expect(fake.session.retry).toHaveBeenCalledTimes(1);
  });

  it("offers the sender's Retry, Discard and Copy of the typing under a sender block", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha typed") });
    fake.session.state = { status: "open", readOnly: "rejected" };
    fake.head.blocked = "rejected";
    fake.head.blockedCatalog = "c";
    await show();
    expect(texts()).toContain("mobileDocumentEditor.rejected");
    expect(buttons().map((button) => button.accessibilityLabel)).toEqual([
      "mobileDiscussion.retry",
      "mobileDocumentEditor.discard",
      "mobileDocumentEditor.copyTyped",
    ]);
    await press("mobileDocumentEditor.copyTyped");
    expect(ui.copy).toHaveBeenCalledWith(" typed");
    // Locked since the banner showed the typing: nothing is copied.
    ui.copy.mockClear();
    fake.editing.drafts.editorTyped.mockResolvedValueOnce(undefined as never);
    await press("mobileDocumentEditor.copyTyped");
    expect(ui.copy).not.toHaveBeenCalled();
    await press("mobileDiscussion.retry");
    expect(fake.editing.drafts.sender.retry).toHaveBeenCalledWith("p");
    expect(flush).toHaveBeenCalled();
    await press("mobileDocumentEditor.discard");
    const [, message, choices] = ui.alert.mock.calls.at(-1)! as [string, string, { text: string; onPress?: () => void }[]];
    expect(message).toBe("mobileDocumentEditor.confirmDiscard");
    expect(fake.editing.drafts.discardEdits).not.toHaveBeenCalled();
    await act(async () => choices.find((choice) => choice.text === "mobileDocumentEditor.discard")!.onPress!());
    expect(fake.editing.drafts.discardEdits).toHaveBeenCalledWith("p");
    // The editing document still holds the discarded rows: the session builds it again.
    expect(fake.session.retry).toHaveBeenCalledTimes(1);
    // With rows giving back text the server lost among the unsent rows, the confirmation says they go too.
    fake.editing.drafts.editorServerRows.mockResolvedValue(true);
    await press("mobileDocumentEditor.discard");
    expect(ui.alert.mock.calls.at(-1)![1]).toBe("mobileDocumentEditor.confirmDiscard mobileDocumentEditor.confirmDiscardServer");
  });

  it("says so when Discard did not discard, and reopens nothing", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "rejected" };
    fake.head.blocked = "rejected";
    fake.editing.drafts.discardEdits.mockRejectedValue(new Error("A page created on this iPad is discarded through its draft."));
    await show();
    await press("mobileDocumentEditor.discard");
    const [, , choices] = ui.alert.mock.calls.at(-1)! as [string, string, { text: string; onPress?: () => void }[]];
    await act(async () => choices.find((choice) => choice.text === "mobileDocumentEditor.discard")!.onPress!());
    expect(ui.alert).toHaveBeenLastCalledWith("mobileSidebar.editFailed");
    expect(fake.session.retry).not.toHaveBeenCalled();
  });

  it("offers no Discard for a page whose draft has not retired", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "rejected" };
    fake.head.blocked = "rejected";
    fake.head.draft = true;
    await show();
    expect(buttons().map((button) => button.accessibilityLabel)).toEqual(["mobileDiscussion.retry", "mobileDocumentEditor.copyTyped"]);
  });

  it("offers no Copy when the unsent rows hold no typing, and Retry alone for a second 404", async () => {
    fake.editing.drafts.editorTyped.mockResolvedValue("");
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "dependencies" };
    fake.head.blocked = "dependencies";
    await show();
    expect(buttons().map((button) => button.accessibilityLabel)).toEqual(["mobileDiscussion.retry", "mobileDocumentEditor.discard"]);
    fake.head.blocked = "gone";
    fake.head.blockedCatalog = null;
    await act(async () => fake.set({ status: "open", readOnly: "gone" }));
    expect(texts()).toContain("mobileDocumentEditor.goneAgain");
    expect(buttons().map((button) => button.accessibilityLabel)).toEqual(["mobileDiscussion.retry"]);
  });

  it("tells the sender's too-large from a body too large to edit, which has no action", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: "too-large" };
    await show();
    expect(texts()).toContain("mobileDocumentEditor.tooLargePage");
    expect(buttons()).toEqual([]);
  });

  it("shows the clock wait with the sender's Retry while the page stays editable", async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    fake.head.blocked = "clock";
    await show();
    expect(texts()).toContain("documentReader.draft.clock");
    expect(input()?.readOnly).toBe(false);
    await press("mobileDiscussion.retry");
    expect(fake.editing.drafts.sender.retry).toHaveBeenCalledWith("p");
  });
});

describe("cards", () => {
  it("opens a card's block, drawn by the read view, in a sheet", async () => {
    const block = { kind: "callout", key: "b0", children: [] };
    fake.editing.card.mockReturnValue({ block, label: "Callout", icon: "lightbulb" });
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    await act(async () => input()!.onEvent({ type: "open", block: "card-ref" }));
    expect(fake.editing.card).toHaveBeenCalledWith("p", "card-ref");
    const [sheet] = recorded("sheet") as (Node & { title: string; cancelLabel: string; onCancel: () => void })[];
    expect(sheet).toMatchObject({ title: "Callout", cancelLabel: "common.close", leading: "close" });
    expect(recorded("block")).toEqual([expect.objectContaining({ block })]);
    await act(async () => sheet!.onCancel());
    expect(recorded("sheet")).toEqual([]);
  });

  it("closes the sheet when the session leaves open", async () => {
    fake.editing.card.mockReturnValue({ block: { kind: "callout", key: "b0", children: [] }, label: "Callout" });
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    await act(async () => input()!.onEvent({ type: "open", block: "card-ref" }));
    expect(recorded("sheet")).toHaveLength(1);
    await act(async () => fake.set({ status: "loading" }));
    expect(recorded("sheet")).toEqual([]);
  });
});

describe("timing", () => {
  const timing = async () => {
    fake.editing.onOpen = (send) => send({ type: "snapshot", snapshot: snapshot("alpha") });
    fake.session.state = { status: "open", readOnly: null };
    await show();
    await act(async () => input()!.onEvent({ type: "timing", milliseconds: 12 } as InputEvent));
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("writes key-to-display samples only in an editor check build", async () => {
    await timing();
    expect(ui.writeCheckResult).not.toHaveBeenCalled();
    ui.extra = { documentEditorCheck: true };
    await timing();
    expect(ui.writeCheckResult).not.toHaveBeenCalled();
    ui.extra = { documentEditorCheck: true, documentInputPrototype: true };
    await timing();
    expect(ui.writeCheckResult).toHaveBeenCalledWith(JSON.stringify({ editorTiming: [12] }));
  });
});

describe("lifetime", () => {
  it("closes the page's session when the page leaves the screen", async () => {
    await show("p");
    expect(fake.panes.map((pane) => pane.pageId)).toEqual(["p"]);
    await show("q");
    expect(fake.panes[0]!.close).toHaveBeenCalledTimes(1);
    expect(fake.panes.map((pane) => pane.pageId)).toEqual(["p", "q"]);
    await act(async () => root.unmount());
    expect(fake.panes[1]!.close).toHaveBeenCalledTimes(1);
    root = createRoot({
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument: (globalThis as { document: unknown }).document,
      namespaceURI: "http://www.w3.org/1999/xhtml",
      addEventListener() {},
      textContent: "",
    });
  });
});
