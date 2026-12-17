import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ReaderActions, usePageReader } from "../../src/downloads/ReaderActions";
import type { DownloadQueue } from "../../src/downloads/queue";
import { useHomeDocument } from "../../src/home/useHomeData";
import { catalog, fixture, page, space } from "./fixtures";

const native = vi.hoisted(() => ({ queue: undefined as DownloadQueue | undefined, message: "" }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: unknown) => rules },
  ActivityIndicator: () => null,
  Text: ({ children }: { children: string }) => {
    native.message = children;
    return null;
  },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }),
  useAccountPreferences: () => ({}),
}));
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
  native.message = "";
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

it("loads Home and restored pages when mounted, and resumes the open page on reconnect without pinning", async () => {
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
  const settle = () => act(async () => f.queue.settled());
  try {
    await catalog(f.replica, [space(), page("home"), page("restored"), page("next")]);
    await act(async () => root.render(<Home />));
    await settle();
    await act(async () => root.render(<Pane id="restored" />));
    await settle();
    await act(async () => f.network("offline"));
    await act(async () => root.render(<Pane id="next" />));
    await settle();
    await Promise.all(opens.mock.results.map(({ value }) => value));
    expect(opens.mock.calls.map(([id]) => id)).toEqual(["home", "restored", "next"]);
    expect(f.calls.bodies).toEqual(["home", "restored"]);
    expect(native.message).toBe("mobileDownloads.unavailableOffline");
    await act(async () => f.network("online"));
    await settle();
    expect(f.calls.bodies).toEqual(["home", "restored", "next"]);
    expect(f.queue.getSnapshot().pins).toEqual([]);
    await act(async () => root.render(<Home />));
    await settle();
    expect(await f.queue.readDocument("next")).toBeTruthy();
    expect(await f.queue.readDocument("home")).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    await f.close();
    await removeTestTempDir(dir);
  }
});
