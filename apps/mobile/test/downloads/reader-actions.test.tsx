import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ReaderActions, usePageReader } from "../../src/downloads/ReaderActions";
import type { DownloadQueue } from "../../src/downloads/queue";
import { useHomeDocument } from "../../src/home/useHomeData";
import { catalog, fixture, page, space } from "./fixtures";

const native = vi.hoisted(() => ({ queue: undefined as DownloadQueue | undefined, buttons: new Map<string, () => void>() }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: unknown) => rules },
  Text: () => null,
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ children, onPress }: { children: { props: { children: string } }; onPress: () => void }) => {
    native.buttons.set(children.props.children, onPress);
    return null;
  },
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }) }));
vi.mock("../../src/database/useDatabase", () => ({}));
vi.mock("../../src/downloads/context", () => ({
  useDownloadQueue: () => native.queue,
  usePageReadiness: () => missing,
}));
const missing = { status: "not_downloaded" };
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
afterEach(() => {
  native.queue = undefined;
  native.buttons.clear();
  vi.unstubAllGlobals();
});

function Home() {
  const { reader } = useHomeDocument("home");
  return <ReaderActions reader={reader} />;
}

function Pane({ id }: { id: string }) {
  const reader = usePageReader(id);
  return <ReaderActions reader={reader} />;
}

it("mounts Home and switches restored pages without requesting bytes, then separates Load from Keep offline", async () => {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  const dir = makeTestTempDir("nibloft-reader-actions-");
  const f = await fixture(dir);
  native.queue = f.queue;
  const opens = vi.spyOn(f.queue, "recordOpen");
  const pins = vi.spyOn(f.queue, "pin");
  try {
    await catalog(f.replica, [space(), page("home"), page("restored"), page("next")]);
    await act(async () => root.render(<Home />));
    await act(async () => root.render(<Pane id="restored" />));
    await act(async () => root.render(<Pane id="next" />));
    await Promise.all(opens.mock.results.map(({ value }) => value));
    await f.queue.settled();
    expect(opens.mock.calls.map(([id]) => id)).toEqual(["home", "restored", "next"]);
    expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
    await act(async () => native.buttons.get("documentReader.load")!());
    await f.queue.settled();
    expect(f.calls.bodies).toEqual(["next"]);
    expect(pins).not.toHaveBeenCalled();
    await act(async () => root.render(<Home />));
    await f.queue.settled();
    expect(await f.queue.readDocument("next")).toBeNull();
    await act(async () => native.buttons.get("documentReader.keepOffline")!());
    await pins.mock.results[0]!.value;
    await f.queue.settled();
    expect(f.queue.getSnapshot().pins).toMatchObject([{ kind: "page", id: "home" }]);
    expect(await f.queue.readDocument("home")).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    await f.close();
    await removeTestTempDir(dir);
  }
});
