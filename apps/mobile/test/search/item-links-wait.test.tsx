// A link to an item that only the server knows, while the server is slow: what the person sees, and what a late answer does.
import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountIdentity } from "../../src/connection/types";
import { tIn } from "../../src/reuse/i18n";
import { noticeDelay, useItemLinks } from "../../src/search/useItemLinks";

type Props = { children?: ReactNode; onPress?: () => void };
const native = vi.hoisted(() => ({
  elements: new Map<string, { kind: string; props: Props }>(),
  alert: vi.fn(),
  announce: vi.fn(),
  request: vi.fn<(path: string, options: { signal: AbortSignal }) => Promise<unknown>>(),
}));
function record(kind: string) {
  return function Native(props: Props) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => void native.elements.delete(id);
    }, [id, props]);
    return kind === "text" ? null : props.children;
  };
}
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: native.announce },
  ActivityIndicator: record("spinner"),
  Alert: { alert: native.alert },
  Keyboard: { metrics: () => undefined },
  Linking: { openURL: vi.fn() },
  Pressable: record("pressable"),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
  Text: record("text"),
  View: record("view"),
}));
vi.mock("../../src/design/Sheet", () => ({ Sheet: record("sheet") }));
vi.mock("../../src/connection/runtime", () => ({ connection: { forAccount: () => ({ request: native.request }) } }));
const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light", t }) }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};

const identity: AccountIdentity = { issuer: "https://notes.example", instanceId: "a".repeat(32), userId: "member" };
const looking = t("mobileItem.looking", { key: "WEB-12" });
const open = vi.fn();
let root: ReturnType<typeof createRoot>;
let openItem: (href: string) => void;
let answers: ((ids?: string[]) => void)[];

function Shell({ place, account = identity }: { place: string; account?: AccountIdentity }) {
  const links = useItemLinks({ identity: account, engine: { itemsByKey: async () => [] }, offline: false, supported: true, spaces: new Map(), place, open });
  useLayoutEffect(() => {
    openItem = links.openItem;
  });
  return links.sheet;
}
const show = (place: string, account?: AccountIdentity) => act(async () => root.render(<Shell place={place} account={account} />));
const tap = (href = "/item/web-12") => act(async () => openItem(href));
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const answer = (index = 0, ids = ["item"]) => act(async () => answers[index]!(ids));
const says = (text: string) => [...native.elements.values()].some(({ kind, props }) => kind === "text" && props.children === text);
const signal = (index = 0) => native.request.mock.calls[index]![1].signal;

beforeEach(async () => {
  vi.useFakeTimers();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answers = [];
  // Like a server whose answer is already on its way: an aborted request still answers.
  native.request.mockImplementation(
    () =>
      new Promise((resolve) => {
        answers.push((ids = []) =>
          resolve({
            data: { matches: ids.map((id) => ({ id, databaseId: "tasks", databaseTitle: "Tasks", workspaceId: "space", title: id, icon: null, path: [], key: "WEB-12", shown: "WEB-12", current: true })) },
          }),
        );
      }),
  );
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, addEventListener() {}, textContent: "" });
  await show("page A");
});
afterEach(async () => {
  await act(async () => root.unmount());
  native.elements.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows what the app is looking for while a slow server is asked, and opens the item", async () => {
  await tap();
  await wait(noticeDelay - 1);
  expect(says(looking)).toBe(false);
  await wait(1);
  expect(says(looking)).toBe(true);
  expect(native.announce.mock.calls).toEqual([[looking]]);
  await wait(7_000);
  // Drawn again at the same place, the app keeps looking.
  await show("page A");
  expect(says(looking)).toBe(true);
  await answer();
  expect(open.mock.calls).toEqual([[expect.objectContaining({ id: "item", databaseId: "tasks" })]]);
  expect(says(looking)).toBe(false);
});

it("says nothing about an answer that comes at once", async () => {
  await tap();
  await answer();
  await wait(noticeDelay);
  expect(open).toHaveBeenCalledTimes(1);
  expect(says(looking)).toBe(false);
  expect(native.announce).not.toHaveBeenCalled();
});

it.each([
  ["the item", ["item"]],
  ["several items", ["item", "other"]],
  ["nothing", []],
])("drops a late answer with %s when the person has gone elsewhere", async (_, ids) => {
  await tap();
  await wait(2_000);
  await show("page B");
  expect(says(looking)).toBe(false);
  expect(signal().aborted).toBe(true);
  await answer(0, ids);
  await wait(30_000);
  expect(open).not.toHaveBeenCalled();
  expect(native.alert).not.toHaveBeenCalled();
  expect([...native.elements.values()].some(({ kind }) => kind === "sheet")).toBe(false);
});

it("shows no notice after the person has gone elsewhere before it was due", async () => {
  await tap();
  await show("page B");
  await wait(noticeDelay);
  expect(says(looking)).toBe(false);
});

it("Cancel gives up: the request ends and a late answer does nothing", async () => {
  await tap();
  await wait(2_000);
  const cancel = [...native.elements.values()].find(({ kind }) => kind === "pressable")!;
  await act(async () => cancel.props.onPress!());
  expect(says(looking)).toBe(false);
  expect(signal().aborted).toBe(true);
  await answer();
  expect(open).not.toHaveBeenCalled();
  expect(native.alert).not.toHaveBeenCalled();
  // The same link works again.
  await tap();
  await answer(1);
  expect(open).toHaveBeenCalledTimes(1);
});

it("only the address opened last goes anywhere, and only in its account", async () => {
  await tap();
  await wait(1_000);
  await tap("/item/APP-3");
  await answer(0, ["first"]);
  expect(open).not.toHaveBeenCalled();
  await wait(noticeDelay);
  expect(says(t("mobileItem.looking", { key: "APP-3" }))).toBe(true);
  await show("page A", { ...identity, userId: "other" });
  await answer(1, ["second"]);
  expect(open).not.toHaveBeenCalled();
  expect(says(t("mobileItem.looking", { key: "APP-3" }))).toBe(false);
});

it("says that there is no such item once the server has answered", async () => {
  await tap();
  await wait(2_000);
  await answer(0, []);
  expect(native.alert.mock.calls).toEqual([[t("page.notFound"), t("page.notFoundHelp")]]);
  expect(says(looking)).toBe(false);
});
