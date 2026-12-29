import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { AccountConnection } from "../../src/connection/types";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import type { DownloadQueue } from "../../src/downloads/queue";
import { downloadWire, type BodyDownloader } from "../../src/downloads/wire";
import { tIn, type Locale } from "../../src/reuse/i18n";
import { restoreScene } from "../../src/scenes/state";
import { downloadTarget } from "../../src/shell/pageDownload";
import { usePageDownload, usePaneStatus } from "../../src/shell/usePageDownload";
import type { Target } from "../../src/sidebar/model";
import type { Replica } from "../../src/storage";
import { activate, displayedPanes, makeWindow, openBeside, openTab, shownEntry, shownTab, swapPanes, type WindowTabs } from "../../src/tabs/model";
import { fakeProjection, row } from "../database/fixture";
import { catalog, content, fixture, generation, hash, identity, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const native = vi.hoisted(() => ({
  queue: undefined as DownloadQueue | undefined,
  open: vi.fn<() => Promise<Replica>>(),
  alert: vi.fn<(...args: [string, string?, { text: string; onPress?: () => void }[]?]) => void>(),
  state: "active",
  change: () => {},
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Alert: { alert: native.alert },
  AppState: {
    get currentState() {
      return native.state;
    },
    addEventListener(_name: string, change: () => void) {
      native.change = change;
      return { remove() {} };
    },
  },
}));
vi.mock("../../src/downloads/context", () => ({ useDownloadQueue: () => native.queue }));
vi.mock("../../src/storage/expo", () => ({ replicaStorage: { open: native.open } }));

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};
const owner: AccountConnection = {
  identity: { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId },
  state: "online",
};
const sidebar = { type: "sidebar" as const, homePageId: "home-id", inboxPageId: null, captureTargetPageId: null, hidden: [] };
const frames = [
  page("home-id"),
  page("one"),
  page("two"),
  { ...page("db"), kind: "database" as const },
  { ...page("file"), pageType: "file" },
  { ...page("board"), pageType: "whiteboard" },
];
const signed = { authorization: 0 };
const tree = { sidebar, spaces: [{ space: space(), roots: [] }], shared: [], unlisted: frames, recents: [], favorites: [] };
const pages = new Map(frames.map((frame) => [frame.id, frame]));
const target = (id: string, databaseId?: string): Target => ({ type: "page", id, databaseId });
const one = { kind: "page" as const, id: "one" };
const workspace = { kind: "space" as const, id: "w" };
const noCalls = { bodies: [], manifests: [], chunks: [], changes: [] };

type Fixture = Awaited<ReturnType<typeof fixture>>;
let accounts: { f: Fixture; other: Fixture };
// Creating a database runs every migration with full syncs. Each case gets its own two before its time starts.
beforeEach(async (context) => {
  const dir = makeTestTempDir("page-toolbar-");
  const opened: Fixture[] = [];
  context.onTestFinished(async () => {
    await Promise.all(opened.map((account) => account.close()));
    await removeTestTempDir(dir);
  });
  const open = async (accountId?: string) => {
    const account = await fixture(dir, { accountId });
    opened.push(account);
    await catalog(account.replica, [space(), ...frames]);
    await account.queue.settled();
    return account;
  };
  accounts = { f: await open(), other: await open("second") };
});

async function mount() {
  const { f, other } = accounts;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  // Keep this before the first await. Vitest gives a late registration to the case running by then, which would
  // lose its window when a timed-out case finishes mounting.
  onTestFinished(async () => {
    await act(async () => root.unmount());
    native.queue = undefined;
    native.state = "active";
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });
  native.queue = f.queue;
  native.open.mockResolvedValue(f.replica);
  const pins = vi.spyOn(f.queue, "pin");
  const openOffline = vi.fn();
  const renders = vi.fn();
  let control!: ReturnType<typeof usePageDownload>;
  type Props = { navigation: WindowTabs; account?: AccountConnection; visible?: boolean; locale?: Locale };
  function Toolbar({ navigation, account = owner, visible = true, locale = "en" }: Props) {
    const pane = navigation[navigation.focused]!;
    const entry = shownEntry(pane).target;
    usePaneStatus(entry);
    control = usePageDownload({
      entry,
      tree,
      signed,
      grantsCurrent: () => true,
      target: downloadTarget(entry, pages, sidebar, false),
      account,
      visible,
      pane: navigation.focused,
      tab: shownTab(pane).id,
      title: entry.id,
      locale,
      t: (key, vars) => tIn(locale, key, vars),
      openOffline,
    });
    renders();
    return null;
  }
  const render = async (navigation: WindowTabs, options?: Omit<Props, "navigation">) => {
    await act(async () => root.render(<Toolbar navigation={navigation} {...options} />));
    return control;
  };
  const settle = async () => {
    await Promise.all(pins.mock.results.map(({ value }) => value));
    await f.queue.settled();
  };
  return { f, other, render, pins, openOffline, renders, current: () => control, settle };
}

it("switches the focused pane, restored tabs, foreground and language without Load or pin, and rejects late and duplicate presses", async () => {
  const { f, render, pins, current, settle } = await mount();
  const home = makeWindow();
  expect((await render(home, { visible: false })).button).toBeUndefined();
  const first = await render(home);
  const split = openBeside(home, target("one"));
  const side = await render(split);
  const swapped = swapPanes(split);
  expect(displayedPanes(swapped, false)).toEqual(["main"]);
  const main = await render(swapped);
  const tabs = { ...swapped, main: openTab(swapped.main, target("two")) };
  const anotherPage = await render(tabs);
  const back = { ...tabs, main: activate(tabs.main, swapped.main.active) };
  const restoredScene = restoreScene(JSON.stringify({ version: 1, account: "owner", focus: true, navigation: back }), "owner", (id) => pages.has(id))!;
  expect(restoredScene.state.focus).toBe(true);
  const restored = await render(restoredScene.state.navigation);
  expect(new Set([first, side, main, anotherPage, restored].map(({ button }) => button?.token)).size).toBe(5);
  for (const old of [first, side, main, anotherPage]) {
    old.press(old.button!.token);
    restored.press(old.button!.token);
  }
  await act(async () => {
    native.state = "background";
    native.change();
  });
  expect(current().button).toBeUndefined();
  await act(async () => {
    native.state = "active";
    native.change();
  });
  restored.press(restored.button!.token);
  const french = await render(back, { locale: "fr" });
  expect(french.button?.label).toContain("hors ligne");
  expect(pins).not.toHaveBeenCalled();
  expect(f.calls).toEqual(noCalls);
  const remove = vi.spyOn(f.queue, "removeDownloads");
  await act(async () => {
    french.press(french.button!.token);
    french.press(french.button!.token);
    await settle();
  });
  expect(pins.mock.calls).toEqual([[one, true]]);
  expect(f.calls.bodies).toEqual(["one"]);
  expect(current().button?.checked).toBe(true);
  await act(async () => {
    current().press(current().button!.token);
    await settle();
  });
  expect(pins.mock.calls).toEqual([
    [one, true],
    [one, false],
  ]);
  expect(remove).not.toHaveBeenCalled();
  expect(current().button?.checked).toBe(false);
  expect(current().notice?.message).toBe(tIn("fr", "mobileDownloads.unpinHelp"));
});

it("offers Manage and independent retention, never toggles a space, and fences stale alerts, revoked grants and account changes", async () => {
  const { f, other, render, pins, current, settle, openOffline } = await mount();
  f.network("offline");
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  const nav = openBeside(makeWindow(), target("one"));
  const inherited = await render(nav);
  expect(inherited.button).toMatchObject({ checked: false, symbol: "pause.circle" });
  inherited.press(inherited.button!.token);
  inherited.press(inherited.button!.token);
  expect(native.alert).toHaveBeenCalledOnce();
  native.alert.mock.calls[0]![2]![1]!.onPress!();
  expect(openOffline).toHaveBeenCalledOnce();
  inherited.press(inherited.button!.token);
  const choices = native.alert.mock.calls.at(-1)![2]!;
  await act(async () => {
    choices[0]!.onPress!();
    await settle();
  });
  expect(current().button?.value).toContain("also kept");
  await act(async () => {
    await f.queue.pin(workspace, false);
    await settle();
  });
  expect(f.queue.getSnapshot().pins).toMatchObject([one]);
  expect(current().button?.label).toContain("Stop");
  await act(async () => {
    await f.queue.pin(workspace, true);
    await settle();
  });
  await act(async () => {
    current().press(current().button!.token);
    await settle();
  });
  expect(f.queue.getSnapshot().pins).toMatchObject([workspace]);
  const before = current();
  native.queue = other.queue;
  const second = await render(nav, { account: { ...owner, identity: { ...owner.identity, userId: "second" } } });
  expect(second.button?.label).toContain("Keep offline");
  before.press(before.button!.token);
  choices[0]!.onPress!();
  choices[1]!.onPress!();
  expect(openOffline).toHaveBeenCalledOnce();
  expect(other.queue.getSnapshot().pins).toEqual([]);
  expect(pins.mock.calls.filter(([selection]) => selection.kind === "page")).toEqual([
    [one, true],
    [one, false],
  ]);
  native.queue = f.queue;
  for (const account of [
    { ...owner, state: "needs_sign_in" as const },
    { ...owner, recoveryPending: "session_revoked" as const },
    { ...owner, deletionIntent: "pending" as const },
  ])
    expect((await render(nav, { account })).button).toBeUndefined();
  const visible = await render(nav);
  await act(async () => {
    await catalog(f.replica, [space()], "2");
    await settle();
  });
  expect(current().button).toBeUndefined();
  visible.press(visible.button!.token);
  expect(f.calls).toEqual(noCalls);
  expect(other.calls).toEqual(noCalls);
});

it("pins a previously unvisited projected row only from its own unscoped source, then loses the action on revocation", async () => {
  const { f, render, pins, current, settle } = await mount();
  const nav = openBeside(makeWindow(), target("row", "db"));
  const selection = { databaseId: "db" };
  const scoped = { ...selection, rowId: "row" };
  const projection = fakeProjection([]);
  projection.snapshot(selection.databaseId, [{ type: "schema", ...selection, role: "full", properties: [] }, row("row", null, {})]);
  projection.generation(generation);
  const source = new DatabaseReplica(f.replica, { ...projection.transport, session: async () => "session" });
  await source.follow(scoped);
  expect(await source.refresh(scoped)).toBe("current");
  await f.queue.settled();
  expect((await render(nav)).button).toBeUndefined();
  await act(async () => {
    await source.follow(selection);
    expect(await source.refresh(selection)).toBe("current");
    await settle();
  });
  expect(f.queue.getSnapshot().catalog.has("row")).toBe(false);
  expect(current().button?.label).toContain("Keep offline");
  expect(f.calls).toEqual(noCalls);
  await act(async () => {
    current().press(current().button!.token);
    await settle();
  });
  expect(pins.mock.calls).toEqual([[{ kind: "page", id: "row" }, true]]);
  expect(f.calls.bodies).toEqual(["row"]);
  expect(current().button?.checked).toBe(true);
  const prior = current();
  await act(async () => {
    await source.unfollow(selection);
    await settle();
  });
  expect(current().button).toBeUndefined();
  prior.press(prior.button!.token);
  expect(pins).toHaveBeenCalledOnce();
});

it("ignores unrelated progress and suppresses a late write error after navigation", async () => {
  const { f, render, pins, renders } = await mount();
  const nav = openBeside(makeWindow(), target("one"));
  const visible = await render(nav);
  const count = renders.mock.calls.length;
  await act(async () => {
    await f.queue.pin({ kind: "page", id: "two" }, true);
    await f.queue.settled();
  });
  expect(renders).toHaveBeenCalledTimes(count);
  let reject!: () => void;
  pins.mockImplementationOnce(
    () =>
      new Promise<void>((_, fail) => {
        reject = () => fail(new Error("storage"));
      }),
  );
  visible.press(visible.button!.token);
  await render(makeWindow());
  await act(async () => reject());
  expect(native.alert).not.toHaveBeenCalled();
});

it("says what a ! is about and offers to try again, and a tap never switches the download off", async () => {
  const { f, render, pins, current, openOffline } = await mount();
  const manifest = f.wire.manifest;
  let broken = true;
  f.wire.manifest = async (request) => {
    if (broken) throw new ConnectionError("server_error", { status: 503 });
    return manifest(request);
  };
  await render(openBeside(makeWindow(), target("one")));
  await act(async () => {
    await f.queue.pin(one, true);
    await f.queue.settled();
  });
  const button = current().button!;
  expect(button).toMatchObject({ symbol: "exclamationmark.circle", checked: false });
  const asked = () => native.alert.mock.calls.at(-1)!;
  const choose = (label: string) => asked()[2]!.find(({ text }) => text === label)!.onPress!();
  current().press(button.token);
  // Pressed twice, it still asks once.
  current().press(button.token);
  expect(native.alert).toHaveBeenCalledOnce();
  expect(asked()[0]).toBe("one");
  expect(asked()[1]).toContain(tIn("en", "mobileDownloads.networkError"));
  expect(asked()[1]).toContain(tIn("en", "mobilePageOffline.problemHelp"));
  expect(asked()[2]!.map(({ text }) => text)).toEqual(["Try again", "Manage offline downloads", "Stop keeping offline", "Cancel"]);
  choose("Cancel");
  current().press(current().button!.token);
  choose("Manage offline downloads");
  expect(openOffline).toHaveBeenCalledOnce();
  expect(f.queue.getSnapshot().pins).toMatchObject([one]);
  // It works again: no wait for the next try, which the clock here never reaches.
  broken = false;
  current().press(current().button!.token);
  await act(async () => {
    choose("Try again");
    await vi.waitFor(() => expect(f.queue.getStatuses().get("one")).toBe("ready"));
  });
  expect(current().button).toMatchObject({ checked: true, symbol: "checkmark.circle.fill" });
  expect(f.queue.getSnapshot().pins).toMatchObject([one]);
  expect(pins).toHaveBeenCalledOnce();
});

it("waits for publication after a write, permits retry on failure, and never claims unsupported bodies are ready", async () => {
  const { f, render, pins, current } = await mount();
  const nav = openBeside(makeWindow(), target("db"));
  const database = await render(nav);
  const event = database.button!.token;
  pins.mockRejectedValueOnce(new Error("storage"));
  await act(async () => database.press(event));
  expect(native.alert).toHaveBeenCalledWith(tIn("en", "mobileDownloads.saveError"));
  // The SQL write can finish before the next DownloadView is published.
  pins.mockResolvedValueOnce(undefined);
  await act(async () => database.press(event));
  database.press(event);
  expect(pins).toHaveBeenCalledTimes(2);
  expect(f.calls).toEqual(noCalls);
  await act(async () => {
    await f.queue.pin({ kind: "page", id: "db" }, true);
    await f.queue.settled();
  });
  expect(current().button?.value).toContain("isn’t supported");
  expect(current().button?.checked).toBe(false);
  expect(current().button?.label).toContain("wrong");
  native.alert.mockClear();
  current().press(current().button!.token);
  // Nothing to try again: the page type has no offline content yet.
  const [, , choices] = native.alert.mock.calls[0]!;
  expect(choices!.map(({ text }) => text)).toEqual(["Manage offline downloads", "Stop keeping offline", "Cancel"]);
  expect(f.queue.getSnapshot().pins).toHaveLength(1);
  await act(async () => {
    choices![1]!.onPress!();
    await pins.mock.results.at(-1)!.value;
    await f.queue.settled();
  });
  expect(f.queue.getSnapshot().pins).toEqual([]);
  // An explicit pin can request its own manifest before a body adapter exists.
  expect(f.calls).toEqual({ ...noCalls, manifests: ["db"] });
  const old = current();
  await act(async () => {
    f.session(false);
    await f.queue.settled();
  });
  expect(current().button).toBeUndefined();
  old.press(old.button!.token);
  expect(pins).toHaveBeenCalledTimes(4);
});

it("tracks a registered adapter, its staged publication and required assets in a split pane", async () => {
  const { f, render, current, settle } = await mount();
  const pin = { kind: "page" as const, id: "board" };
  await f.queue.pin(pin, true);
  await settle();
  expect(await f.replica.read("SELECT missing_adapter FROM download_pages WHERE page_id='board'")).toEqual([{ missing_adapter: 1 }]);
  f.network("offline");
  await settle();
  const split = openBeside(makeWindow(), target("board"));
  expect((await render(split)).button?.value).toContain("isn’t supported");
  const calls = structuredClone(f.calls);
  const base = f.wire.bodies;
  const document = base.get("document")!;
  let complete = false;
  const adapter: BodyDownloader = {
    ...document,
    kind: "whiteboard",
    async fetch(input) {
      return {
        ...(await document.fetch(input)),
        requiredAssets: complete ? [] : ["missing"],
        stage: {
          bytes: 2,
          *publish(tx) {
            yield* tx.run({ table: "surface_ink_heads", key: "board" }, "INSERT OR REPLACE INTO surface_ink_heads(page_id, manifest) VALUES ('board', '{}')");
          },
        },
      };
    },
  };
  await act(async () => {
    f.wire.bodies = new Map(base).set(adapter.kind, adapter);
    f.queue.wake();
    await settle();
  });
  expect(current().button?.value).not.toContain("isn’t supported");
  expect(current().button?.checked).toBe(false);
  expect(f.calls).toEqual(calls);
  await act(async () => {
    f.network("online");
    await settle();
  });
  expect(f.calls.bodies).toEqual(["board"]);
  expect(await f.replica.read("SELECT manifest FROM surface_ink_heads WHERE page_id='board'")).toEqual([{ manifest: "{}" }]);
  expect(current().button).toMatchObject({ checked: false, value: expect.stringContaining("Incomplete") });
  await act(async () => {
    complete = true;
    f.tick(300001);
    await settle();
  });
  expect(current().button).toMatchObject({ checked: true, symbol: "checkmark.circle.fill" });
  await act(async () => {
    f.wire.bodies = base;
    f.queue.wake();
    await settle();
  });
  expect(current().button).toMatchObject({ checked: false, value: expect.stringContaining("isn’t supported") });
  expect(f.queue.getSnapshot().pins).toMatchObject([pin]);
});

it("never checks a legacy File or a File body with a missing, replaced or mismatched annotation identity", async () => {
  const { f, render, current, settle } = await mount();
  const fallback = downloadWire(
    {
      pinAccount: async () => {
        throw new Error("unexpected connection");
      },
    },
    owner.identity,
  ).bodies.get("file")!;
  f.wire.bodies = new Map(f.wire.bodies).set("file", fallback);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await settle();
  const original = await f.queue.readAsset("file", "file", hash(content));
  expect(original).toBeTruthy();
  expect((await render(openBeside(makeWindow(), target("file")))).button?.checked).toBe(false);
  const document = f.wire.bodies.get("document")!;
  await act(async () => {
    f.wire.bodies = new Map(f.wire.bodies).set("file", {
      ...document,
      kind: "file",
      fetch: async (input) => ({ ...(await document.fetch(input)), requiredAssets: ["file"] }),
    });
    f.queue.wake();
    await settle();
  });
  expect(current().button?.checked).toBe(false);
  const update = (id: string, digest: string, incarnation = generation) =>
    act(async () => {
      await f.replica.write((tx) =>
        tx.run({ table: "file_ink_reads", key: "file" }, "INSERT OR REPLACE INTO file_ink_reads VALUES ('file', ?, NULL, ?, ?)", [incarnation, id, digest]),
      );
      await settle();
    });
  await update("file", hash(content));
  expect(current().button?.checked).toBe(true);
  await act(async () => {
    f.network("offline");
    await settle();
  });
  for (const [id, digest, incarnation] of [
    ["new", hash(content), generation],
    ["file", "0".repeat(64), generation],
    ["file", hash(content), "previous"],
  ] as const) {
    await update(id, digest, incarnation);
    expect(current().button?.checked).toBe(false);
    expect(f.queue.getSnapshot().account.ready).toBe(0);
    expect(await f.queue.readAsset("file", "file", hash(content))).toBe(original);
    await update("file", hash(content));
    expect(current().button?.checked).toBe(true);
  }
  expect(f.calls.chunks).toHaveLength(3);
});

it("checks an explicit Load only after pinning and retires green while a replacement manifest is missing", async () => {
  const { f, render, current, settle } = await mount();
  const reader = f.queue.openReader("one");
  reader.load();
  await settle();
  await render(openBeside(makeWindow(), target("one")));
  expect(current().button).toMatchObject({ checked: false, value: expect.stringContaining("Local copy") });
  await act(async () => {
    await f.queue.pin(one, true);
    await settle();
  });
  expect(current().button?.checked).toBe(true);
  const manifest = f.wire.manifest;
  await act(async () => {
    f.wire.manifest = async () => {
      throw new Error("offline");
    };
    f.setVersion("2");
    f.tick(300_001);
    await settle();
  });
  expect(current().button).toMatchObject({ checked: false, value: expect.stringContaining("Outdated") });
  expect(current().button?.value).toContain("Incomplete");
  await act(async () => {
    f.wire.manifest = manifest;
    await f.queue.retry("one");
    await settle();
  });
  expect(current().button?.checked).toBe(true);
  await act(async () => {
    await f.queue.pin(one, false);
    await settle();
  });
  expect(current().button?.checked).toBe(false);
  expect(f.calls.bodies).toEqual(["one", "one"]);
  await act(async () => {
    reader.close();
    await settle();
  });
  expect(f.queue.getSnapshot().pages.has("one")).toBe(false);
});
