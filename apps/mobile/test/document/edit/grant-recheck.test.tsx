import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentDrafts } from "../../../src/document/drafts";
import { markReset, replaceCatalog } from "../../../src/sync/catalog";
import { page, space } from "../../downloads/fixtures";
import { HOME, START } from "./access-fixture";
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
  return { Alert: { alert: ui.alert }, View: drawn("view"), Text: drawn("text"), TextInput: drawn("input"), Pressable: drawn("button") };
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
/** Nothing on the screen has the typing or acts on it, now and after the reads still under way. */
async function expectHidden() {
  await settled(() => expect(field()).toBeUndefined());
  for (let round = 0; round < 5; round++) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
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
