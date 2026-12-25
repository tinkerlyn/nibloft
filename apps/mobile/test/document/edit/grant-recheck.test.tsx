import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDrafts } from "../../../src/document/drafts";
import { markReset, replaceCatalog } from "../../../src/sync/catalog";
import type { SyncTransport } from "../../../src/sync/types";
import { page, space } from "../../downloads/fixtures";
import { HOME, recheckDocumentGrant, START } from "./access-fixture";
import { database, draftRow, rowsDevice } from "./row-fixture";
import { TYPED } from "./row-hold-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * An open page's draft (`LocalDocument`) over the app's own drafts and replica while the catalog awaits a grant check,
 * which locks nothing by itself. A shared page's draft leaves the screen with all that acts on it, and comes back whole
 * once a fresh catalog proves the grant; the account's own page keeps its draft in sight.
 */
type Node = { kind: string; children?: ReactNode; [prop: string]: unknown };
const ui = vi.hoisted(() => ({
  nodes: new Map<string, Node>(),
  drafts: undefined as DocumentDrafts | undefined,
  identity: {},
  alert: vi.fn(),
  copy: vi.fn(async (_text: string) => undefined),
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => {
  const drawn = (kind: string) => (props: { children?: ReactNode }) => {
    const id = useId();
    useLayoutEffect(() => {
      ui.nodes.set(id, { kind, ...props });
      return () => void ui.nodes.delete(id);
    }, [id, props]);
    return kind === "view" ? props.children : null;
  };
  const StyleSheet = { create: (rules: unknown) => rules };
  return { StyleSheet, Alert: { alert: ui.alert }, View: drawn("view"), Text: drawn("text"), TextInput: drawn("input"), Pressable: drawn("button") };
});
vi.mock("../../../modules/shell", () => ({ copyShellText: ui.copy }));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: { identity: ui.identity } }),
  useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }),
}));
vi.mock("../../../src/sync/native", () => ({
  openDocumentDrafts: async () => ui.drafts,
  flushDocumentDrafts: () => undefined,
  wakeAccountSync: vi.fn(),
}));

const { LocalDocument } = await import("../../../src/document/LocalDocument");
const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  ui.nodes.clear();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
// Runs before the fixture's own hook, which closes the replica.
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const MINE = "kvwtypedonmypage";
type Drafts = Awaited<ReturnType<typeof rowsDevice>>;

let seq = 5_000;
/** A catalog with the account's own page `mine`, and with shared space `w` and its page `p` unless `team` is false. */
function publish(d: Drafts, team = true) {
  const list = [
    { type: "sidebar", hidden: [], homePageId: HOME, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } },
    page(HOME, "own"),
    page("mine", "own"),
    ...(team ? [space(), database(), page("p")] : []),
  ] as Parameters<typeof replaceCatalog>[3];
  seq++;
  return replaceCatalog(d.replica, d.session(), { incarnation: d.generation(), seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, START);
}
const recheck = (d: Drafts) => d.replica.write((tx) => markReset(tx, "access_changed"));

type Field = { value: string; editable: boolean; onChangeText(value: string): void };
const field = () => [...ui.nodes.values()].find(({ kind }) => kind === "input") as unknown as Field | undefined;
const buttons = () => [...ui.nodes.values()].filter(({ kind }) => kind === "button");
const press = (label: string) => {
  const button = buttons().find(({ children }) => (children as { props: { children: string } }).props.children === label);
  return act(async () => (button!.onPress as () => void)());
};
const texts = () => [...ui.nodes.values()].filter(({ kind }) => kind === "text").map(({ children }) => children);

/** The screen once the reads that follow a commit are done. */
const settled = (check: () => void) => vi.waitFor(async () => {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  check();
}, 5_000);
/** Lets the reads and writes still under way end. */
async function idle() {
  for (let round = 0; round < 5; round++) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}
/** Nothing on the screen has the typing or acts on it, now and after the reads still under way. */
async function expectHidden() {
  await settled(() => expect(field()).toBeUndefined());
  await idle();
  expect(field()).toBeUndefined();
  expect(buttons()).toEqual([]);
  expect(texts().join("\n")).not.toContain(TYPED);
}

/** The app with a draft on the shared page `p` and on the account's own `mine`. */
async function bothDrafts() {
  const d = await rowsDevice([], { team: true });
  await publish(d);
  const team = await draftRow(d, "p", null);
  const own = await draftRow(d, "mine", null);
  await team.save(TYPED);
  await own.save(MINE);
  // As an earlier launch left them: what is typed on the screen goes into a row of its own.
  d.drafts["openRows"].clear();
  ui.drafts = d.drafts;
  return d;
}
const open = (pageId: string) => act(async () => root.render(<LocalDocument pageId={pageId}>{null}</LocalDocument>));
const unsent = (d: Drafts, id: string) =>
  d.replica.read<{ operation_id: string }>("SELECT operation_id FROM document_updates WHERE page_id = ? AND acknowledged = 0 ORDER BY sequence", [id]);

describe("an open page's draft while its access is checked again", () => {
  it("leaves the screen on a shared page and comes back whole and editable, with a word typed as the check began, and is sent once", async () => {
    const d = await bothDrafts();
    await open("p");
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: true }));
    const typing = field()!;
    await act(async () => {
      const checked = recheck(d);
      typing.onChangeText(`${TYPED} and more`);
      await checked;
    });
    await expectHidden();
    // The word is in the replica, so that closing the page or the app does not lose it, and nothing was sent.
    expect(await unsent(d, "p")).toHaveLength(2);
    await d.flush();
    expect(d.requests).toEqual([]);

    await act(async () => publish(d));
    await settled(() => expect(field()).toMatchObject({ value: `${TYPED} and more`, editable: true }));
    d.drafts["openRows"].clear();
    await act(async () => field()!.onChangeText(`${TYPED} and more still`));
    await settled(() => expect(field()).toMatchObject({ value: `${TYPED} and more still`, editable: true }));
    const operations = (await unsent(d, "p")).map(({ operation_id }) => operation_id);
    await d.flush();
    await d.flush();
    expect(operations).toHaveLength(3);
    expect(d.requests.filter(({ pageId }) => pageId === "p").flatMap(({ ids }) => ids)).toEqual(operations);
    expect(d.server.text("p")).toBe(`<paragraph>${TYPED} and more still</paragraph>`);
    expect(await unsent(d, "p")).toEqual([]);
  });

  it("offers a refused draft's text, Copy and Discard no more on a shared page, and a confirmation still open discards nothing", async () => {
    const d = await bothDrafts();
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "p" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'p'"),
    );
    await open("p");
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: false }));
    await press("documentReader.discardDraft");
    const before = await unsent(d, "p");
    await act(async () => recheck(d));
    await expectHidden();
    const { onPress } = ui.alert.mock.lastCall![2].find(({ style }: { style: string }) => style === "destructive");
    await act(async () => onPress());
    await expectHidden();
    expect(await unsent(d, "p")).toEqual(before);
    expect(ui.copy).not.toHaveBeenCalled();

    await act(async () => publish(d));
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: false }));
    await press("documentReader.copyDraft");
    await settled(() => expect(ui.copy.mock.calls).toEqual([[TYPED]]));
  });

  it("is offered on a page opened during the check once the grant is proven, without opening it again", async () => {
    const d = await bothDrafts();
    await recheck(d);
    await open("p");
    await expectHidden();
    await act(async () => publish(d));
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: true }));
  });

  it("stays off the screen when the grant is gone, all of it kept", async () => {
    const d = await bothDrafts();
    await open("p");
    await settled(() => expect(field()).toMatchObject({ value: TYPED }));
    const before = await unsent(d, "p");
    await act(async () => recheck(d));
    await expectHidden();
    await act(async () => publish(d, false));
    await expectHidden();
    expect(await unsent(d, "p")).toEqual(before);
    expect(await d.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "p" }]);
  });

  it("stays in sight on the account's own page, and is editable again after the check", async () => {
    const d = await bothDrafts();
    await open("mine");
    await settled(() => expect(field()).toMatchObject({ value: MINE, editable: true }));
    await act(async () => recheck(d));
    await settled(() => expect(field()).toMatchObject({ value: MINE }));
    await act(async () => publish(d));
    await settled(() => expect(field()).toMatchObject({ value: MINE, editable: true }));
  });

  it("is not touched by commits that raise no check, as while offline", async () => {
    const d = await bothDrafts();
    await open("p");
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: true }));
    await act(async () => field()!.onChangeText(`${TYPED} offline`));
    await settled(() => expect(field()).toMatchObject({ value: `${TYPED} offline`, editable: true }));
    expect(await unsent(d, "p")).toHaveLength(2);
  });
});

/**
 * A lock (`document_edit_holds`) that is written as the person types: the change was typed while the page could be
 * edited, but its save comes after the lock and is refused. The app closes the page at once, as it is no longer listed,
 * so nothing the open page still holds would be there when access returns.
 */
describe("a change typed on a shared page in the instant before a lock", () => {
  const MORE = `${TYPED} and more`;
  const holds = (d: Drafts) => d.replica.read("SELECT page_id FROM document_edit_holds");
  const sentTo = (requests: Drafts["requests"], id: string) => requests.filter(({ pageId }) => pageId === id).flatMap(({ ids }) => ids);

  /** The shared page open, held by nothing but its own pane. `sent`: the server has all that was typed before. */
  async function opened(sent: boolean) {
    const d = await bothDrafts();
    if (sent) await d.flush();
    expect(await unsent(d, "p")).toHaveLength(sent ? 0 : 1);
    ui.drafts = new DocumentDrafts(
      d.replica,
      () => true,
      d.newId,
      () => true,
      () => START,
    );
    await open("p");
    await settled(() => expect(field()).toMatchObject({ value: TYPED, editable: true }));
    await idle();
    return d;
  }

  /** Each starts the write that ends access, types, and returns that write: the app is told of it only once it is done. */
  const races: [string, (d: Drafts, typing: Field) => Promise<unknown>][] = [
    [
      "the lock is being written",
      (d, typing) => {
        const locked = publish(d, false);
        typing.onChangeText(MORE);
        return locked;
      },
    ],
    [
      "the change before it is still being saved",
      (d, typing) => {
        typing.onChangeText(`${TYPED} and`);
        const locked = publish(d, false);
        typing.onChangeText(MORE);
        return locked;
      },
    ],
    [
      "a check of its access begins and finds the grant gone",
      (d, typing) => {
        const checked = recheck(d);
        const locked = publish(d, false);
        typing.onChangeText(MORE);
        return Promise.all([checked, locked]);
      },
    ],
  ];

  describe.each([
    ["with earlier typing unsent", false],
    ["with nothing else unsent", true],
  ])("%s", (_work, sent) => {
    it.each(races)("is locked though the page closes at once, and is back and sent once after an exact grant (%s)", async (_when, race) => {
      const d = await opened(sent);
      const earlier = d.requests.length;
      const typing = field()!;
      let locked: Promise<unknown> | undefined;
      await act(async () => {
        locked = race(d, typing);
        root.render(null);
      });
      await locked;
      await idle();
      expect(await holds(d)).toEqual([{ page_id: "p" }]);
      const operations = (await unsent(d, "p")).map(({ operation_id }) => operation_id);

      // Opened again, and listed again, which is not yet proof: nothing is shown, and nothing was or is sent.
      await open("p");
      await expectHidden();
      await act(async () => publish(d));
      await expectHidden();
      await d.flush();
      expect(sentTo(d.requests.slice(earlier), "p")).toEqual([]);
      expect((await unsent(d, "p")).map(({ operation_id }) => operation_id)).toEqual(operations);

      await act(async () => recheckDocumentGrant(d.replica, page("p")));
      expect(await holds(d)).toEqual([]);
      // What the server had went with the access: the draft waits for the page's body, and never shows its last change alone.
      if (sent) {
        await expectHidden();
        await act(async () => d.download(d.server.snapshot("p").update, "p"));
      }
      await settled(() => expect(field()).toMatchObject({ value: MORE, editable: true }));
      await d.flush();
      await d.flush();
      expect(sentTo(d.requests.slice(earlier), "p")).toEqual(operations);
      expect(d.server.text("p")).toBe(`<paragraph>${MORE}</paragraph>`);
      expect(await unsent(d, "p")).toEqual([]);
    });

    it("is stored nowhere when the event arrives after the app was told of the lock", async () => {
      const d = await opened(sent);
      const typing = field()!;
      const before = await unsent(d, "p");
      await act(async () => publish(d, false));
      const locks = await holds(d);
      expect(locks).toEqual(sent ? [] : [{ page_id: "p" }]);
      await act(async () => typing.onChangeText(MORE));
      await expectHidden();
      await act(async () => root.render(null));
      await idle();
      expect(await unsent(d, "p")).toEqual(before);
      expect(await holds(d)).toEqual(locks);
    });
  });

  it.each([
    ["a shared page", "p", TYPED],
    ["the account's own page", "mine", MINE],
  ])("is locked on %s though the page closes as its policy deadline passes, and is back and sent once after renewal", async (_page, id, text) => {
    const d = await rowsDevice([], { team: true });
    await publish(d);
    let elapsedMs = 0;
    const transport: Partial<SyncTransport> = {
      clientPolicy: async (_session, _workspace, _signal, observe) => {
        observe?.({ mode: "enabled", serverTime: String(1_000 + elapsedMs), authorizedUntil: String(2_000 + elapsedMs) });
        return { revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: null };
      },
      policyClock: () => ({ bootId: "boot", elapsedMs, wallMs: 1_000 + elapsedMs }),
    };
    const renew = () => recheckDocumentGrant(d.replica, page(id, id === "mine" ? "own" : "w"), transport);
    await renew();
    const draft = await draftRow(d, id, null);
    await draft.save(text);
    ui.drafts = d.drafts;
    await open(id);
    await settled(() => expect(field()).toMatchObject({ value: text, editable: true }));
    await idle();
    await act(async () => {
      field()!.onChangeText(`${text} and more`);
      elapsedMs = 1_000;
      root.render(null);
    });
    await idle();
    expect(await holds(d)).toEqual([{ page_id: id }]);
    const operations = (await unsent(d, id)).map(({ operation_id }) => operation_id);
    expect(operations).toHaveLength(2);
    await open(id);
    await expectHidden();
    await d.flush();
    expect(sentTo(d.requests, id)).toEqual([]);

    await act(renew);
    await settled(() => expect(field()).toMatchObject({ value: `${text} and more`, editable: true }));
    await d.flush();
    await d.flush();
    expect(sentTo(d.requests, id)).toEqual(operations);
    expect(d.server.text(id)).toBe(`<paragraph>${text} and more</paragraph>`);
  });

  it("changes nothing on the account's own page, whose change is saved as ever", async () => {
    const d = await bothDrafts();
    await open("mine");
    await settled(() => expect(field()).toMatchObject({ value: MINE, editable: true }));
    await idle();
    const keep = vi.spyOn(d.drafts, "keepOvertaken");
    await act(async () => {
      const locked = publish(d, false);
      field()!.onChangeText(`${MINE} and more`);
      await locked;
    });
    await settled(() => expect(field()).toMatchObject({ value: `${MINE} and more`, editable: true }));
    expect(d.drafts.typing("mine")).toBeUndefined();
    expect(keep).not.toHaveBeenCalled();
    expect(await unsent(d, "mine")).toHaveLength(2);
    expect(await holds(d)).toEqual([{ page_id: "p" }]);
  });
});
