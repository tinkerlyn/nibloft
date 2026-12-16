import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import type { AccountConnection } from "../../../src/connection/types";
import { DocumentBlock } from "../../../src/document/read/blocks";
import { readBlocks } from "../../../src/document/read/model";
import { ReaderContext } from "../../../src/document/read/Prose";
import { useCardPreviews } from "../../../src/document/read/usePageImages";
import { CoverPreview } from "../../../src/page-actions/CoverPreview";
import { tIn } from "../../../src/reuse/i18n";
import type { SyncEngine } from "../../../src/sync";
import { catalog, fixture, page, space } from "../../downloads/fixtures";

type Host = {
  children?: ReactNode;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  source?: { uri: string };
  resizeMode?: string;
  style?: unknown;
  onLayout?: (e: unknown) => void;
  onLoad?: (e: unknown) => void;
  onError?: () => void;
  onPress?: () => Promise<void>;
};
const native = vi.hoisted(() => {
  vi.stubGlobal("__DEV__", false);
  return {
    requestCardImage: vi.fn(),
    cancelRequest: vi.fn(async () => {}),
    request: vi.fn(),
    requestBinary: vi.fn(),
    readCredential: vi.fn(),
    pane: 360,
    hosts: new Set<Host>(),
    sources: [] as string[],
  };
});
vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("expo-crypto", () => ({}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { useLayoutEffect } = await import("react");
  function Host(props: Host) {
    useLayoutEffect(() => {
      native.hosts.add(props);
      props.onLayout?.({ nativeEvent: { layout: { width: native.pane } } });
      if (props.source) native.sources.push(props.source.uri);
      return () => {
        native.hosts.delete(props);
      };
    }, [props]);
    return typeof props.children === "string" ? null : props.children;
  }
  return { View: Host, Pressable: Host, Image: Host, Text: Host, StyleSheet: { create: (rules: unknown) => rules, absoluteFill: {}, hairlineWidth: 0.5 } };
});
vi.mock("../../../src/plugins/fallback/BrowserHandoff", () => ({ BrowserHandoff: () => null }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account }),
  useAccountPresentation: () => presentation,
}));
vi.mock("../../../src/downloads/context", () => ({ useDownloadQueue: () => f.queue, usePageReadiness: () => undefined }));

const { connection } = await import("../../../src/connection/runtime");
const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
const jpeg = { mime: "image/jpeg", width: 1800, height: 1200, base64: "/9j/2Q==" } as const;
const png = { mime: "image/png", width: 1200, height: 1800, base64: "iVBORw==" } as const;
const identity = { issuer: "https://downloads.example", instanceId: "a".repeat(32), userId: "owner" };
const presentation = { scheme: "light", locale: "de", t: tIn.bind(null, "de") } as const;
const url = "https://media.example/lake.png?token=private";
const data = "data:image/jpeg;base64,/9j/2Q==";
const pin = { kind: "page", id: "notes" } as const;
let account: AccountConnection;
let f: Awaited<ReturnType<typeof fixture>>;
let dir: string;
let root: ReturnType<typeof createRoot>;
let saved: string;
let pending: string | undefined;
let refresh: () => void;
const engine = {
  readLocalFields: async () => ({}),
  readSidebarRevision: async () => ({
    target: {
      fields: { cover: { value: { cover: saved, coverCredit: { source: "unsplash", author: "Sam", authorUrl: null, url: "https://credit.example/photo" } } } },
    },
  }),
  pendingCover: async () => (pending ? { uri: pending } : undefined),
  subscribeSidebar: (callback: () => void) => {
    refresh = callback;
    return () => {};
  },
} as unknown as SyncEngine;

function Document({ src = url, version = "1", natural = false, width }: { src?: string; version?: string; natural?: boolean; width?: number }) {
  const previews = useCardPreviews(f.queue, "notes", version);
  const attrs = { src, alt: "Lake", caption: "Dawn", align: "right", ...(natural ? { width } : { width: 480, crop: { x: 0.1, y: 0, w: 0.5, h: 1, r: 1.5 } }) };
  const [block] = readBlocks({ type: "doc", content: [{ type: "image", attrs }] }, identity.issuer);
  return (
    <ReaderContext.Provider value={{ ...presentation, pageId: "notes", previews, images: new Map([["local", "/verified/photo"]]) }}>
      <DocumentBlock block={block!} />
    </ReaderContext.Provider>
  );
}

const cover = () => <CoverPreview {...presentation} engine={engine} online pageId="notes" />;
const render = (node: ReactNode) => act(async () => root.render(node));
const button = () => [...native.hosts].find((host) => host.accessibilityRole === "button");
const image = () => [...native.hosts].find((host) => host.source);
const text = () => [...native.hosts].map((host) => (typeof host.children === "string" ? host.children : "")).join(" ");
const press = () =>
  act(async () => {
    await button()!.onPress!();
  });
async function start() {
  const request = Promise.withResolvers<typeof jpeg>();
  native.requestCardImage.mockReturnValueOnce(request.promise);
  const count = native.requestCardImage.mock.calls.length;
  let done!: Promise<void>;
  await act(async () => {
    done = button()!.onPress!();
    await vi.waitFor(() => expect(native.requestCardImage).toHaveBeenCalledTimes(count + 1));
  });
  return { ...request, done };
}

beforeEach(async () => {
  vi.clearAllMocks();
  native.pane = 360;
  native.sources.length = 0;
  native.requestCardImage.mockResolvedValue(jpeg);
  account = { identity, state: "online" };
  saved = url;
  pending = undefined;
  vi.spyOn(connection, "getSnapshot").mockImplementation(() => ({ ready: true, accounts: [account], profiles: [] }));
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
  });
  dir = makeTestTempDir("nibloft-external-images-");
  f = await fixture(dir);
  await catalog(f.replica, [space(), page("notes")]);
  await f.queue.settled();
});
afterEach(async () => {
  await act(async () => root.unmount());
  await f.close();
  await removeTestTempDir(dir);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(native.sources.every((uri) => uri.startsWith("file:///") || /^data:image\/(jpeg|png);base64,/.test(uri))).toBe(true);
  expect(native.request).not.toHaveBeenCalled();
  expect(native.requestBinary).not.toHaveBeenCalled();
  expect(native.readCredential).not.toHaveBeenCalled();
});

it("keeps the caption, alt, alignment and crop across offline restoration, cancel, failure and explicit retry", async () => {
  f.queue.openReader("notes").load();
  await f.queue.settled();
  f.network("offline");
  await render(<Document />);
  expect(text()).toContain("Dawn");
  expect(button()).toBeUndefined();
  await act(async () => {
    f.network("metered");
    await f.queue.settled();
  });
  expect(button()).toBeUndefined();
  await act(async () => {
    f.network("wifi");
    await f.queue.settled();
  });
  expect(button()?.accessibilityLabel).toBe("Bild laden, media.example, Lake");
  expect(text()).not.toContain("private");
  expect(native.requestCardImage).not.toHaveBeenCalled();
  const request = await start();
  expect(button()?.accessibilityLabel).toBe(presentation.t("common.cancel") + ", media.example, Lake");
  await press();
  request.resolve(jpeg);
  expect(native.cancelRequest).toHaveBeenCalledExactlyOnceWith(native.requestCardImage.mock.calls[0]![0]);
  expect(image()).toBeUndefined();
  native.requestCardImage.mockResolvedValueOnce({ error: "timeout" });
  await press();
  expect(button()?.accessibilityLabel).toBe("Bild erneut laden, media.example, Lake");
  expect(native.requestCardImage).toHaveBeenCalledTimes(2);
  await press();
  expect(native.requestCardImage).toHaveBeenLastCalledWith(expect.any(String), url, "media.example", true, 8000, "document");
  expect(image()?.source?.uri).toBe(data);
  expect(image()?.style).toMatchObject({ width: 720, left: -72 });
  expect([...native.hosts].find((host) => host.accessibilityRole === "image")).toMatchObject({
    accessibilityLabel: "Lake",
    style: [{}, { width: 360, height: 480 }],
  });
  expect([...native.hosts].find((host) => host.children === "Dawn")?.style).toContainEqual(expect.objectContaining({ textAlign: "right" }));
  await act(async () => image()!.onError!());
  expect(button()?.accessibilityLabel).toContain("erneut");
  await render(<Document src={identity.issuer + "/file/local"} />);
  expect(image()?.source?.uri).toBe("file:///verified/photo");
  await render(<Document src="https://other.example/file/local" />);
  expect(image()).toBeUndefined();
  expect(button()).toBeUndefined();
});

it("discards document previews on unpin, version change, account switch and close, even while the body stays open", async () => {
  f.queue.openReader("notes");
  await f.queue.pin(pin, true);
  await f.queue.settled();
  await render(<Document />);
  await press();
  expect(image()?.source?.uri).toBe(data);
  await act(async () => {
    await f.queue.pin(pin, false);
    await f.queue.settled();
  });
  expect(image()).toBeUndefined();
  expect(await f.queue.canPreview("notes", "1")).toBe(true);
  const stale = await start();
  await render(<Document version="2" />);
  stale.resolve(jpeg);
  expect(button()).toBeUndefined();
  await render(<Document />);
  const old = await start();
  const stalePress = button()!.onPress!;
  account = { ...account, identity: { ...identity, userId: "second" } };
  await render(<Document />);
  old.resolve(jpeg);
  await stalePress();
  expect(image()).toBeUndefined();
  const closed = await start();
  await render(null);
  closed.resolve(jpeg);
  await render(<Document />);
  expect(native.cancelRequest).toHaveBeenCalledTimes(3);
  expect(native.requestCardImage).toHaveBeenCalledTimes(4);
  expect(image()).toBeUndefined();
});

it("checks a catalog cover without loading the body, including a pending remote photo and stale local edits", async () => {
  await render(cover());
  expect(button()?.accessibilityLabel).toBe("Bild laden, media.example");
  expect(text()).toContain("Sam");
  expect(native.requestCardImage).not.toHaveBeenCalled();
  saved = "https://second.example/a";
  await press();
  expect(native.requestCardImage).not.toHaveBeenCalled();
  await act(async () => refresh());
  const stale = await start();
  pending = "https://pending.example/a";
  await act(async () => {
    stale.resolve(jpeg);
    await stale.done;
  });
  expect(button()?.accessibilityLabel).toContain("erneut");
  expect(image()).toBeUndefined();
  await act(async () => refresh());
  expect(button()?.accessibilityLabel).toBe("Bild laden, pending.example");
  expect(text()).toContain(presentation.t("sync.pending", { count: 1 }));
  expect(native.requestCardImage).toHaveBeenCalledOnce();
  await press();
  expect(image()?.source?.uri).toBe(data);
  pending = undefined;
  await act(async () => refresh());
  expect(image()).toBeUndefined();
  await press();
  expect(image()?.source?.uri).toBe(data);
  expect(text()).toContain("Sam");
  await act(async () => {
    f.network("offline");
    await f.queue.settled();
  });
  expect(image()).toBeUndefined();
  await act(async () => {
    f.network("wifi");
    await f.queue.settled();
  });
  expect(native.requestCardImage).toHaveBeenCalledTimes(3);
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
});

it("cancels a pending cover on replacement, account change and loss of the live catalog grant", async () => {
  pending = url;
  await render(cover());
  const first = await start();
  pending = undefined;
  await act(async () => refresh());
  first.resolve(jpeg);
  expect(image()).toBeUndefined();
  const second = await start();
  account = { ...account, identity: { ...identity, userId: "second" } };
  await render(cover());
  second.resolve(jpeg);
  expect(image()).toBeUndefined();
  await act(async () => {
    await f.queue.settings({ wifiOnly: false, budget: null });
    await f.queue.settled();
    f.network("metered");
    await f.queue.settled();
  });
  const third = await start();
  expect(native.requestCardImage).toHaveBeenLastCalledWith(expect.any(String), url, "media.example", false, 8000, "document");
  await act(async () => {
    await catalog(f.replica, [space()], "2");
    await f.queue.settled();
  });
  third.resolve(jpeg);
  expect(button()).toBeUndefined();
  expect(image()).toBeUndefined();
  expect(native.cancelRequest).toHaveBeenCalledTimes(3);
  expect(native.requestCardImage).toHaveBeenCalledTimes(3);
});

it("keeps staged and verified files and gradients local and rejects unsupported covers", async () => {
  pending = "file:///staged/picked%20photo.jpg";
  await render(cover());
  expect(image()?.source?.uri).toBe(pending);
  pending = undefined;
  saved = "gradient:ocean";
  await act(async () => refresh());
  expect(image()).toBeUndefined();
  expect([...native.hosts].some((host) => JSON.stringify(host.style)?.includes("linear-gradient"))).toBe(true);
  const id = "b".repeat(36);
  saved = "/api/attachments/" + id;
  const read = vi.spyOn(f.queue, "readAsset").mockResolvedValue("/verified/cover");
  await act(async () => refresh());
  expect(read).toHaveBeenCalledWith("notes", id);
  expect(image()?.source?.uri).toBe("file:///verified/cover");
  saved = identity.issuer + "/api/attachments/" + id;
  await act(async () => refresh());
  expect(image()?.source?.uri).toBe("file:///verified/cover");
  for (saved of ["https://downloads.example/foo", "https://localhost/a", "http://unsafe.example/foo", "https://other.example/api/attachments/abc"]) {
    await act(async () => refresh());
    expect(button()).toBeUndefined();
    expect(image()).toBeUndefined();
  }
  expect(native.requestCardImage).not.toHaveBeenCalled();
});

it.each([
  [1200, 1800, 480, 720, undefined, 1024],
  [1800, 1200, 720, 480, undefined, 1024],
  [1200, 3600, 683, 2048, undefined, 1024],
  [300, 450, 300, 450, undefined, 300],
  [1200, 1800, 480, 720, 640, 640],
] as const)("lays out %i × %i by original size despite a %i × %i raster and width %s", async (width, height, w, h, explicit, shown) => {
  native.pane = 1024;
  f.queue.openReader("notes").load();
  await f.queue.settled();
  const source = width < height ? png : jpeg;
  native.requestCardImage.mockResolvedValueOnce({ ...source, width, height });
  await render(<Document natural width={explicit} />);
  await press();
  expect(image()?.source?.uri).toBe(`data:${source.mime};base64,${source.base64}`);
  const frame = () => [...native.hosts].find((host) => host.accessibilityRole === "image")!.style;
  const expected = [{}, { width: shown, height: shown / (width / height) }];
  expect(frame()).toMatchObject(expected);
  await act(async () => image()!.onLoad!({ nativeEvent: { source: { width: w, height: h } } }));
  expect(frame()).toMatchObject(expected);
  expect(text()).toContain("Dawn");
});

it("displays the re-encoded PNG in a cover frame and keeps credit visible", async () => {
  await render(cover());
  native.requestCardImage.mockResolvedValueOnce(png);
  await press();
  expect(native.requestCardImage).toHaveBeenCalledExactlyOnceWith(expect.any(String), url, "media.example", true, 8000, "document");
  expect(image()).toMatchObject({ source: { uri: "data:image/png;base64,iVBORw==" }, resizeMode: "cover", style: {} });
  expect(text()).toContain("Sam");
});

it.each(["response_too_large", "malformed"])("explains format and size limits after %s without retrying", async (error) => {
  await render(cover());
  native.requestCardImage.mockResolvedValueOnce({ error });
  await press();
  expect(text()).toContain("8 MiB");
  expect(text()).toContain("WebP");
  expect(text()).not.toContain("private");
  expect(button()?.accessibilityLabel).toContain("erneut");
  expect(native.requestCardImage).toHaveBeenCalledOnce();
  await press();
  expect(image()?.source?.uri).toBe(data);
});

it("continues measuring verified local images on load", async () => {
  await render(<Document natural src={identity.issuer + "/file/local"} />);
  expect(image()?.source?.uri).toBe("file:///verified/photo");
  await act(async () => image()!.onLoad!({ nativeEvent: { source: { width: 200, height: 100 } } }));
  expect([...native.hosts].find((host) => host.accessibilityRole === "image")?.style).toMatchObject([{}, { width: 200, height: 100 }]);
  expect(native.requestCardImage).not.toHaveBeenCalled();
});
