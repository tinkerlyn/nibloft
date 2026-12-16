import { createRequire } from "node:module";
import { act, Fragment, useLayoutEffect, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { profileApi } from "../../src/account/profile/api";
import { lostSidebarMembership, observeProfile } from "../../src/account/profile/current";
import type { AccountConnection, AccountIdentity } from "../../src/connection/types";
import { OfflineSettings } from "../../src/downloads/OfflineSettings";
import type { DownloadRow } from "../../src/downloads/hierarchy";
import type { DownloadQueue } from "../../src/downloads/queue";
import { downloadWire } from "../../src/downloads/wire";
import { useReplicaSidebar } from "../../src/sidebar/useReplicaSidebar";
import { appendDocumentUpdate } from "../../src/storage";
import { SyncEngine } from "../../src/sync";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import { cacheCopy, catalog, fixture, generation, identity, now, page, space } from "./fixtures";
import { independentAsset, linkedAsset, linkedAttachment } from "./linked-attachment";

type Control = {
  accessibilityLabel: string;
  accessibilityState?: { expanded?: boolean; checked?: boolean };
  accessibilityValue?: { text: string };
  onPress(): void;
  onValueChange(value: boolean): void;
};
type Search = { value: string; onChangeText(text: string): void };
type List = {
  data: DownloadRow[];
  renderItem(input: { item: DownloadRow; index: number }): ReactNode;
  ListHeaderComponent: ReactNode;
  ListEmptyComponent: ReactNode;
};
type Button = { text: string; onPress?: () => void };
const host = vi.hoisted(() => ({
  queue: undefined as DownloadQueue | undefined,
  userId: "owner",
  controls: new Map<string, Control>(),
  search: undefined as Search | undefined,
  text: new Set<string>(),
  offset: 0,
  state: "active",
  change: () => {},
  alert: vi.fn<(_title: string, _message: string, _buttons: Button[]) => void>(),
  remote: vi.fn(),
  open: vi.fn(),
  authorizations: new Set<(identity: AccountIdentity) => void>(),
}));

function Container({ children }: { children: ReactNode }) {
  return children;
}
function TextHost({ children }: { children: string }) {
  useLayoutEffect(() => {
    host.text.add(children);
    return () => {
      host.text.delete(children);
    };
  }, [children]);
  return null;
}
function ControlHost(props: Control) {
  useLayoutEffect(() => {
    host.controls.set(props.accessibilityLabel, props);
    return () => {
      host.controls.delete(props.accessibilityLabel);
    };
  }, [props]);
  return null;
}
function ListHost({ data, renderItem, ListHeaderComponent, ListEmptyComponent }: List) {
  return (
    <>
      {ListHeaderComponent}
      {!data.length && ListEmptyComponent}
      {data.slice(host.offset, host.offset + 10).map((item, index) => (
        <Fragment key={item.node.key}>{renderItem({ item, index: host.offset + index })}</Fragment>
      ))}
    </>
  );
}
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
  View: Container,
  Text: TextHost,
  Pressable: ControlHost,
  Switch: ControlHost,
  FlatList: ListHost,
  Alert: { alert: host.alert },
  AppState: {
    get currentState() {
      return host.state;
    },
    addEventListener(_name: string, change: () => void) {
      host.change = change;
      return { remove() {} };
    },
  },
  useWindowDimensions: () => ({ fontScale: 3.12, width: 320 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Container }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null, NativeSheetBar: () => null }));
vi.mock("../../modules/controls", () => ({
  MenuButton: () => null,
  SegmentedControl: () => null,
  SearchField: (props: Search) => {
    host.search = props;
    return null;
  },
}));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { scheme: "light", locale: "en", t: tIn.bind(null, "en") };
  return {
    useAccountPresentation: () => presentation,
    useAccountPreferences: () => ({ account: { identity: { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: host.userId } } }),
  };
});
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: {} }));
vi.mock("../../src/sync/native", () => ({ openAccountSync: host.open, retainCoverPreparation: () => () => {} }));
vi.mock("../../src/connection/runtime", () => ({
  onConnectionPathChanged: () => ({ remove() {} }),
  connection: {
    subscribeAuthorization: (listener: (identity: AccountIdentity) => void) => {
      host.authorizations.add(listener);
      return () => host.authorizations.delete(listener);
    },
    forAccount: host.remote,
  },
}));
vi.mock("../../src/downloads/context", async (original) => ({ ...(await original<object>()), useDownloadQueue: () => host.queue }));

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
type Device = Awaited<ReturnType<typeof fixture>>;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.controls.clear();
  host.text.clear();
  host.offset = 0;
  host.state = "active";
  host.queue = undefined;
  host.search = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
async function open(accountId = "owner") {
  const dir = makeTestTempDir("nibloft-offline-settings-");
  cleanup.push(() => removeTestTempDir(dir));
  const f = await fixture(dir, { accountId });
  cleanup.push(f.close);
  return f;
}

function mountRoot() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", host.remote);
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  cleanup.push(async () => {
    await act(async () => root.unmount());
  });
  return (node: ReactNode) => act(async () => root.render(node));
}

function mount() {
  const render = mountRoot();
  return async (device: Device, offset = 0) => {
    host.offset = offset;
    host.queue = device.queue;
    host.userId = device.account.accountId;
    await render(<OfflineSettings goBack={vi.fn()} />);
  };
}
async function waitForLabel(label: string) {
  await vi.waitFor(async () => {
    await act(async () => {
      await host.queue?.settled();
    });
    expect(host.controls.has(label), [...host.controls.keys()].join(" / ")).toBe(true);
  });
}
function control(label: string) {
  const props = host.controls.get(label);
  if (!props) throw new Error("Missing " + label + " among " + [...host.controls.keys()].join(" / "));
  return props;
}
async function press(label: string) {
  await act(async () => {
    control(label).onPress();
    await host.queue!.settled();
  });
}
async function search(term: string) {
  await act(async () => host.search!.onChangeText(term));
}
const info = { parentId: null, section: "space" as const, createdAt: 0, spaceRow: null, sharedGrant: null };
const listed = (id: string, position: number, parentId: string | null = null) => ({ ...page(id), position, parentId, tree: { ...info, parentId } });

it("browses and searches a virtual window past 20 without transfers, then independently toggles page and space pins offline", async () => {
  const f = await open();
  const frames = [
    space(),
    listed("Parent", 0),
    { ...listed("Database", 1, "Parent"), kind: "database" as const },
    listed("Nested", 2, "Database"),
    ...Array.from({ length: 44 }, (_, i) => listed("Page " + i, 3 + i)),
  ];
  await catalog(f.replica, frames);
  await f.queue.settled();
  const pin = vi.spyOn(f.queue, "pin");
  const remove = vi.spyOn(f.queue, "removeDownloads");
  const read = vi.spyOn(f.queue, "readDocument");
  const visit = vi.spyOn(f.queue, "recordOpen");
  const render = mount();
  await render(f);
  await waitForLabel("Expand, Parent");
  expect(control("Keep offline, w").accessibilityValue?.text).toContain("0 of 47 pages ready");
  expect(control("Keep offline, Parent").accessibilityValue?.text).toBe("Not downloaded\n0 MiB on iPad\nNo local copy");
  await press("Expand, Parent");
  expect(control("Collapse, Parent").accessibilityState?.expanded).toBe(true);
  expect(control("Keep offline, Database").accessibilityValue?.text).toContain("unavailable offline");
  await press("Expand, Database");
  expect(control("Keep offline, Nested").accessibilityState?.checked).toBe(false);
  await press("Collapse, Parent");
  await search(" NESTED ");
  expect(control("Collapse, Database").accessibilityState?.expanded).toBe(true);
  expect(host.controls.has("Keep offline, Page 0")).toBe(false);
  await search("");
  expect(host.controls.has("Keep offline, Nested")).toBe(false);
  await render(f, 40);
  expect(control("Keep offline, Page 43")).toBeDefined();
  await render(f);
  expect(pin).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(visit).not.toHaveBeenCalled();
  expect(host.remote).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
  await act(async () => {
    f.network("offline");
    await f.queue.settled();
  });
  await press("Keep offline, w");
  await search("Nested");
  expect(control("Pin this page separately, Nested").accessibilityValue?.text).toContain("Included in “w”");
  expect(host.controls.has("Remove downloads, Nested")).toBe(false);
  await press("Pin this page separately, Nested");
  expect(control("Unpin this page, Nested").accessibilityState?.checked).toBe(true);
  await press("Unpin this page, Nested");
  expect(control("Pin this page separately, Nested").accessibilityState?.checked).toBe(false);
  expect(f.queue.getSnapshot().pages.get("Nested")?.selected).toBe(true);
  await press("Pin this page separately, Nested");
  await press("Manage space, Nested");
  expect(host.alert.mock.lastCall?.[0]).toBe("w");
  // An unrelated queue replan does not change this space's grant.
  await act(async () => {
    await f.queue.pin({ kind: "page", id: "Page 0" }, true);
    await f.queue.settled();
  });
  await act(async () => {
    host.alert.mock.lastCall![2][1]!.onPress!();
    await f.queue.settled();
  });
  expect(f.queue.getSnapshot().pins).toMatchObject([
    { kind: "page", id: "Nested" },
    { kind: "page", id: "Page 0" },
  ]);
  expect(control("Stop keeping offline, Nested").accessibilityState?.checked).toBe(true);
  expect(remove).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
  await act(async () => {
    control("Download over Wi-Fi only").onValueChange(false);
    await f.queue.settled();
  });
  expect(f.queue.getSnapshot().settings).toEqual({ wifiOnly: false, budget: null });
});

it("keeps safe removal separate, revokes old actions on account switch and grant loss, and observes guest restrictions", async () => {
  const f = await open();
  const g = await open("second");
  const frames = [space(), listed("Existing", 0), listed("Untouched", 1)];
  for (const device of [f, g]) {
    await catalog(device.replica, frames);
    await cacheCopy(device, "Existing");
  }
  const firstRemove = vi.spyOn(f.queue, "removeDownloads");
  const secondRemove = vi.spyOn(g.queue, "removeDownloads");
  const pin = vi.spyOn(g.queue, "pin");
  const render = mount();
  await render(f);
  await waitForLabel("Remove downloads, Existing");
  expect(control("Keep offline, Existing").accessibilityValue?.text).toContain("Local copy without a pin");
  await act(async () => control("Show only pins and local copies").onValueChange(true));
  expect(host.controls.has("Keep offline, Untouched")).toBe(false);
  await search("Existing");
  await press("Remove downloads, Existing");
  const stale = host.alert.mock.lastCall![2][1]!.onPress!;
  expect(firstRemove).not.toHaveBeenCalled();
  await render(g);
  await waitForLabel("Remove downloads, Existing");
  expect(host.search?.value).toBe("");
  await act(async () => stale());
  expect(firstRemove).not.toHaveBeenCalled();
  expect(secondRemove).not.toHaveBeenCalled();
  await press("Remove downloads, Existing");
  await act(async () => {
    host.alert.mock.lastCall![2][1]!.onPress!();
    await g.queue.settled();
  });
  expect(secondRemove).toHaveBeenCalledWith({ kind: "page", id: "Existing" });
  expect(g.queue.getSnapshot().pages.has("Existing")).toBe(false);
  const oldPin = control("Keep offline, Untouched").onPress;
  await act(async () => {
    await catalog(g.replica, [space(), listed("Existing", 0)], "2");
    await g.queue.settled();
  });
  await waitForLabel("Keep offline, Existing");
  await act(async () => oldPin());
  expect(pin).not.toHaveBeenCalled();
  expect(host.controls.has("Keep offline, Untouched")).toBe(false);
  await act(async () => {
    await observeProfile({ issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: "second" }, async () => ({
      role: "guest",
      id: "second",
      name: "Guest",
      email: "",
      avatarUrl: null,
    }));
  });
  expect(host.controls.has("Keep offline, w")).toBe(false);
  expect(host.controls.has("Keep offline, Existing")).toBe(false);
  await render(f);
  await waitForLabel("Remove downloads, Existing");
  await act(async () => {
    await f.replica.write((tx) => markReset(tx, "grants_changed"));
    await f.queue.settled();
  });
  expect(host.controls.has("Keep offline, w")).toBe(false);
  expect(host.controls.has("Remove downloads, Existing")).toBe(false);
  expect(host.remote).not.toHaveBeenCalled();
});

it("retries an incomplete selection, reports protected local work and keeps the existing copy on a refused removal", async () => {
  const f = await open();
  await catalog(f.replica, [space(), listed("bad", 0), listed("draft", 1), listed("quote", 2), listed("source", 3)]);
  await cacheCopy(f, "draft");
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "draft", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) }));
  await f.queue.pin({ kind: "page", id: "bad" }, true);
  await f.queue.pin({ kind: "page", id: "quote" }, true);
  await f.queue.settled();
  const retry = vi.spyOn(f.queue, "retry");
  const render = mount();
  await render(f);
  await waitForLabel("Try again, bad");
  expect(control("Stop keeping offline, bad").accessibilityValue?.text).toContain("Incomplete");
  expect(control("Keep offline, source").accessibilityValue?.text).toContain("Needed by another page");
  expect(host.controls.has("Remove downloads, source")).toBe(false);
  expect(control("Keep offline, draft").accessibilityValue?.text).toContain("Protected for local changes");
  await press("Remove downloads, draft");
  await act(async () => {
    host.alert.mock.lastCall![2][1]!.onPress!();
    await f.queue.settled();
  });
  expect([...host.text].some((text) => typeof text === "string" && text.includes("changes that have not been sent"))).toBe(true);
  expect(await f.queue.readDocument("draft")).toBeTruthy();
  f.wire.manifest = async () => [];
  await press("Try again, bad");
  expect(retry).toHaveBeenCalledWith("bad");
  expect(control("Stop keeping offline, bad").accessibilityValue?.text).toContain("Ready offline");
});

const owner = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId };
const sharedPage = (id: string, workspaceId: string) => ({
  ...page(id, workspaceId),
  tree: { ...info, section: "shared" as const, sharedGrant: "0:1" },
});

async function personalCatalog(f: Device, extra: Parameters<typeof replaceCatalog>[3] = [], seq = "1") {
  // The account workspace has no space frame, even for its owner.
  const frames: Parameters<typeof replaceCatalog>[3] = [
    { type: "sidebar", hidden: [], homePageId: "start", inboxPageId: "in", captureTargetPageId: null },
    page("start", "private"),
    page("in", "private"),
    ...extra,
  ];
  await replaceCatalog(f.replica, "session", { incarnation: generation, seq, frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
}

it("manages ready Home and Inbox pins on a cold offline replica with no spaces or signed profile", async () => {
  const dir = makeTestTempDir("nibloft-offline-reopen-");
  cleanup.push(() => removeTestTempDir(dir));
  const first = await fixture(dir);
  try {
    await personalCatalog(first);
    for (const id of ["start", "in"]) await first.queue.pin({ kind: "page", id }, true);
    await first.queue.settled();
  } finally {
    await first.close();
  }
  const f = await fixture(dir);
  cleanup.push(f.close);
  f.network("offline");
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(2);
  expect(f.queue.getSnapshot().catalogSpaces.size).toBe(0);
  await mount()(f);
  await waitForLabel("Stop keeping offline, Home");
  expect(control("Stop keeping offline, Inbox").accessibilityValue?.text).toContain("Ready offline");
  await press("Stop keeping offline, Home");
  expect(f.queue.getSnapshot().pins).toMatchObject([{ kind: "page", id: "in" }]);
  await press("Keep offline, Home");
  expect(f.queue.getSnapshot().pins).toHaveLength(2);
  const stale = control("Stop keeping offline, Inbox").onPress;
  const pin = vi.spyOn(f.queue, "pin");
  await act(async () => {
    await catalog(f.replica, [sharedPage("Invitation", "outside")], "2");
    await f.queue.settled();
  });
  await waitForLabel("Keep offline, Invitation");
  expect(host.controls.has("Stop keeping offline, Home")).toBe(false);
  expect(host.controls.has("Stop keeping offline, Inbox")).toBe(false);
  await act(async () => stale());
  expect(pin).not.toHaveBeenCalled();
  expect(host.remote).not.toHaveBeenCalled();
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
});

async function delayTransfer(f: Device) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const chunk = f.wire.chunk;
  f.wire.chunk = async (...args) => {
    started.resolve();
    await release.promise;
    return chunk(...args);
  };
  await act(async () => {
    await f.queue.pin({ kind: "space", id: "B" }, true);
    await started.promise;
  });
  return release.resolve;
}

it.each([
  { from: "A", to: "C", pinnedC: false, independent: false },
  { from: "C", to: "A", pinnedC: false, independent: false },
  { from: "A", to: "C", pinnedC: true, independent: true },
  { from: "A", to: "C", pinnedC: false, independent: true },
])("uses current placement during $from → $to (C pinned: $pinnedC, separate pin: $independent)", async ({ from, to, pinnedC, independent }) => {
  const f = await open("move-" + from + pinnedC + independent);
  const frames = (workspaceId: string, parentId: string | null) => [
    space("A"),
    space("B"),
    space("C"),
    { ...listed("Note", 0, parentId), workspaceId },
    { ...listed("Folder", 1), workspaceId: to },
    { ...listed("file", 0), workspaceId: "B" },
  ];
  await catalog(f.replica, frames(from, null));
  await f.queue.pin({ kind: "space", id: "A" }, true);
  if (pinnedC) await f.queue.pin({ kind: "space", id: "C" }, true);
  if (independent) await f.queue.pin({ kind: "page", id: "Note" }, true);
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Stop keeping offline, A");
  const old = [...host.controls.values()].filter((item) => item.accessibilityLabel?.endsWith(", Note"));
  expect(old.length).toBeGreaterThan(0);
  if (from === "A") await press("Manage space, Note");
  const confirm = host.alert.mock.lastCall?.[2][1]?.onPress;
  const sql = () => f.replica.read("SELECT kind, id FROM download_pins ORDER BY kind, id");
  const release = await delayTransfer(f);
  try {
    const pin = vi.spyOn(f.queue, "pin");
    const calls = structuredClone(f.calls);
    const pins = await sql();
    await act(async () => {
      await catalog(f.replica, frames(to, pinnedC ? "Folder" : null), "2");
    });
    await search("Note");
    await vi.waitFor(async () => {
      await act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(host.controls.has("Collapse, " + to)).toBe(true);
    });
    expect(f.queue.getSnapshot().catalog.get("Note")?.workspaceId).toBe(from);
    expect(host.controls.has("Collapse, Folder")).toBe(pinnedC);
    expect([...host.controls.keys()].some((label) => label?.endsWith(", Note"))).toBe(false);
    expect([...host.text, ...[...host.controls.values()].map((item) => item.accessibilityValue?.text)].join(" ")).not.toContain("Included in “" + from + "”");
    await act(async () => {
      for (const item of old) item.onPress();
      confirm?.();
    });
    expect(host.alert).toHaveBeenCalledTimes(from === "A" ? 1 : 0);
    expect(pin).not.toHaveBeenCalled();
    expect(await sql()).toEqual(pins);
    await search("");
    await act(async () => control("Manage space, file").onPress());
    expect(host.alert.mock.lastCall?.[0]).toBe("B");
    expect(f.calls).toEqual(calls);
  } finally {
    await act(async () => {
      f.network("offline");
      release();
      await f.queue.settled();
    });
  }
  await search("Note");
  const inherited = to === "A" || pinnedC;
  const action = independent ? (inherited ? "Unpin this page" : "Stop keeping offline") : inherited ? "Pin this page separately" : "Keep offline";
  const note = control(action + ", Note");
  expect(note.accessibilityState?.checked).toBe(independent);
  expect(host.controls.has("Manage space, Note")).toBe(inherited);
  if (inherited) expect(note.accessibilityValue?.text).toContain("Included in “" + to + "”");
  else expect(note.accessibilityValue?.text).not.toContain("Included in");
  if (pinnedC) {
    await press("Manage space, Note");
    expect(host.alert.mock.lastCall?.[0]).toBe("C");
    await act(async () => {
      host.alert.mock.lastCall![2][1]!.onPress!();
      await f.queue.settled();
    });
    expect(control("Stop keeping offline, Note").accessibilityState?.checked).toBe(true);
    expect(await sql()).not.toContainEqual({ kind: "space", id: "C" });
  }
  expect(await sql()).toContainEqual({ kind: "space", id: "A" });
});

it("expires Manage on app switch, external unpin and a move queued ahead of confirmation", async () => {
  const f = await open("manage");
  f.network("offline");
  const frames = (workspaceId: string) => [space("A"), space("C"), { ...listed("Note", 0), workspaceId }];
  const a = { kind: "space", id: "A" } as const;
  await catalog(f.replica, frames("A"));
  await f.queue.pin(a, true);
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Manage space, Note");
  const pin = vi.spyOn(f.queue, "pin");
  const prompt = async () => {
    await press("Manage space, Note");
    return host.alert.mock.lastCall![2][1]!.onPress!;
  };
  const stale = await prompt();
  const tap = control("Pin this page separately, Note").onPress;
  for (const state of ["background", "active"]) {
    await act(async () => {
      host.state = state;
      host.change();
      stale();
    });
  }
  await waitForLabel("Manage space, Note");
  await act(async () => {
    tap();
    stale();
  });
  expect(pin).not.toHaveBeenCalled();
  const obsolete = await prompt();
  const separate = control("Pin this page separately, Note").onPress;
  await act(async () => {
    await f.queue.pin(a, false);
    await f.queue.settled();
    separate();
  });
  expect(pin).toHaveBeenCalledTimes(1);
  expect(host.controls.has("Manage space, Note")).toBe(false);
  await act(async () => {
    await f.queue.pin(a, true);
    await f.queue.settled();
  });
  // A new pin belongs to the window that restored it.
  await act(async () => {
    obsolete();
    await f.queue.settled();
  });
  expect(pin).toHaveBeenCalledTimes(2);
  const confirm = await prompt();
  pin.mockClear();
  await act(async () => {
    const move = catalog(f.replica, frames("C"), "2");
    confirm();
    await move;
    await pin.mock.results[0]?.value;
    await f.queue.settled();
  });
  expect(pin).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT kind, id FROM download_pins")).toEqual([a]);
  expect(control("Keep offline, Note").accessibilityState?.checked).toBe(false);
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
});

it("drops a revoked space from a still-shared page while a different space's chunk is in flight", async () => {
  const f = await open("revoked");
  const a = "Lost workspace";
  const remaining = [space("B"), { ...listed("file", 0), workspaceId: "B" }];
  await catalog(f.replica, [space(a), { ...listed("Note", 0), workspaceId: a }, { ...listed("bad", 1), workspaceId: a }, ...remaining]);
  const reader = f.queue.openReader("bad");
  await f.queue.pin({ kind: "space", id: a }, true);
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Manage space, Note");
  const manage = control("Manage space, Note").onPress;
  const oldPin = control("Pin this page separately, Note").onPress;
  const oldRetry = control("Try again, bad").onPress;
  await press("Manage space, Note");
  const confirm = host.alert.mock.lastCall![2][1]!.onPress!;
  const release = await delayTransfer(f);
  try {
    const pin = vi.spyOn(f.queue, "pin");
    const retry = vi.spyOn(f.queue, "retry");
    const calls = structuredClone(f.calls);
    await act(async () => {
      await catalog(f.replica, [sharedPage("Note", a), sharedPage("bad", a), ...remaining], "2");
    });
    await vi.waitFor(async () => {
      await act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
      expect(host.controls.has("Collapse, Shared with me")).toBe(true);
    });
    expect(f.queue.getSnapshot().catalogSpaces.has(a)).toBe(true);
    expect(host.controls.has("Manage space, Note")).toBe(false);
    expect(f.queue.getSnapshot().pages.get("bad")).toMatchObject({ reader: "view", selected: true });
    expect(host.controls.has("Try again, bad")).toBe(false);
    await act(async () => lostSidebarMembership({ ...owner, userId: f.account.accountId }));
    expect(host.controls.has("Try again, bad")).toBe(false);
    expect(host.controls.has("Keep offline, bad")).toBe(true);
    await search("Note");
    expect([...host.text, ...host.controls.keys(), ...[...host.controls.values()].map((c) => c.accessibilityValue?.text)].join(" ")).not.toContain(a);
    expect(host.controls.has("Manage space, Note")).toBe(false);
    expect(control("Keep offline, Note").accessibilityState?.checked).toBe(false);
    await search(a);
    expect(host.controls.has("Keep offline, Note")).toBe(false);
    await act(async () => {
      oldPin();
      oldRetry();
      manage();
      confirm();
    });
    expect(host.alert).toHaveBeenCalledTimes(1);
    expect(pin).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(f.calls).toEqual(calls);
    await search("Note");
    await act(async () => control("Keep offline, Note").onPress());
    expect(pin).toHaveBeenCalledWith({ kind: "page", id: "Note" }, true);
  } finally {
    reader.close();
    release();
    await act(async () => f.queue.settled());
  }
  expect(control("Stop keeping offline, Note").accessibilityState?.checked).toBe(true);
  expect(f.calls.bodies.filter((id) => id === "Note")).toEqual(["Note"]);
});

it("clears a revoked copy and its dependent while an unrelated transfer is held", async () => {
  const f = await open("copy-regrant");
  const source = { ...listed("source", 0), workspaceId: "A" };
  const remaining = [
    space("A"),
    { ...listed("quote", 1), workspaceId: "A" },
    space("B"),
    { ...listed("file", 0), workspaceId: "B" },
    space("C"),
    { ...listed("independent", 0), workspaceId: "C" },
  ];
  const frames = [source, ...remaining];
  await catalog(f.replica, frames);
  await f.queue.pin({ kind: "space", id: "A" }, true);
  await f.queue.pin({ kind: "page", id: "independent" }, true);
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Pin this page separately, source");
  const metadata = (label: string) => control(label).accessibilityValue!.text!;
  const sourceLabel = "Pin this page separately, source";
  const quoteLabel = "Pin this page separately, quote";
  const old = metadata(sourceLabel);
  expect(old).toContain("Ready offline (full copy)");
  expect(old).toContain("2 B on iPad");
  expect(old).toContain("Last updated");

  const release = await delayTransfer(f);
  try {
    const calls = structuredClone(f.calls);
    await act(async () => catalog(f.replica, frames, "2"));
    await vi.waitFor(() => expect(metadata(sourceLabel)).toBe(old));
    f.tick(60_000);
    await act(async () => catalog(f.replica, remaining, "3"));
    expect(await f.replica.read("SELECT page_id FROM download_pages WHERE page_id = 'source'")).toEqual([]);
    await act(async () => catalog(f.replica, frames, "4"));
    await act(async () => catalog(f.replica, remaining, "5"));
    await act(async () => catalog(f.replica, frames, "6"));
    expect(await f.queue.readDocument("source")).toBeNull();
    expect(await f.queue.readDocument("quote")).toMatchObject({ version: "1" });
    await vi.waitFor(() => expect(metadata(sourceLabel)).toContain("0 MiB on iPad\nNo local copy"));
    expect(metadata(sourceLabel)).not.toContain("Ready offline");
    expect(metadata(quoteLabel)).not.toContain("Ready offline");
    const aggregate = metadata("Stop keeping offline, A");
    expect(aggregate).toContain("0 of 2 pages ready\n2 B on iPad\nUpdate time unknown");
    expect(f.queue.getSnapshot().pages.get("quote")?.copy).toMatchObject({ used: 2, updatedAt: null });
    expect(f.queue.getSnapshot().pages.get("independent")?.copy).toMatchObject({ updatedAt: now, readiness: { status: "ready" } });
    expect(f.calls).toEqual(calls);
  } finally {
    await act(async () => {
      release();
      await f.queue.settled();
    });
  }
  expect(f.calls.chunks).toHaveLength(3);
  expect(await f.queue.readDocument("source")).toMatchObject({ version: "1" });
  const { pages, spaces } = f.queue.getSnapshot();
  for (const id of ["source", "quote"]) expect(pages.get(id)?.copy).toMatchObject({ used: 2, updatedAt: now + 60_000, readiness: { status: "ready" } });
  expect(spaces.get("A")).toEqual({ used: 4, total: 4, ready: 2, pages: 2 });
  expect(metadata("Stop keeping offline, A")).toContain("2 of 2 pages ready\n4 B on iPad\nLatest page update");
  expect(metadata(sourceLabel)).not.toBe(old);
});

it("clears linked attachment readiness and its dependent in Offline settings while another space transfers", async () => {
  const f = await open("attachment-regrant");
  const update = linkedAttachment(f);
  const owner = { ...listed("owner", 0), workspaceId: "A" };
  const remaining = [
    space("A"),
    space("B"),
    { ...listed("file", 0), workspaceId: "B" },
    space("C"),
    { ...listed("linked", 0), workspaceId: "C" },
    { ...listed("quote", 1), workspaceId: "C" },
    { ...listed("independent", 2), workspaceId: "C" },
  ];
  const frames = [owner, ...remaining];
  await catalog(f.replica, frames);
  await f.queue.pin({ kind: "space", id: "A" }, true);
  await f.queue.pin({ kind: "space", id: "C" }, true);
  await f.queue.settled();
  await mount()(f);
  const label = "Pin this page separately, linked";
  await waitForLabel(label);
  const metadata = (name: string) => control(name).accessibilityValue!.text;
  const old = metadata(label);
  expect(old).toContain("Ready offline (full copy)");
  expect(old).toContain("Last updated");
  const used = update.length + linkedAsset.size;
  const spaceUsed = used + 4;
  const independentPath = await f.queue.readAsset("independent", independentAsset.id);
  expect(independentPath).toBeTruthy();

  const release = await delayTransfer(f);
  try {
    const calls = structuredClone(f.calls);
    await act(async () => catalog(f.replica, frames, "2"));
    expect(metadata(label)).toBe(old);
    f.tick(60_000);
    await act(async () => catalog(f.replica, remaining, "3"));
    expect(await f.replica.read("SELECT grant_pending FROM download_assets WHERE page_id = 'linked'")).toEqual([{ grant_pending: 1 }]);
    expect(await f.queue.readAsset("linked", linkedAsset.id)).toBeNull();
    expect(await f.queue.readAsset("independent", independentAsset.id)).toBe(independentPath);
    expect.soft(metadata(label)).not.toContain("Ready offline");
    await act(async () => catalog(f.replica, frames, "4"));
    expect(await f.queue.readAsset("owner", linkedAsset.id)).toBeNull();
    expect(await f.queue.readAsset("linked", linkedAsset.id)).toBeNull();
    expect(await f.queue.readDocument("linked")).toMatchObject({ body: update });
    expect.soft(metadata(label)).not.toContain("Ready offline");
    expect.soft(metadata("Pin this page separately, quote")).not.toContain("Ready offline");
    expect.soft(metadata("Pin this page separately, independent")).toContain("Ready offline");
    expect.soft(metadata("Stop keeping offline, C")).toContain("1 of 3 pages ready");
    const { pages, spaces } = f.queue.getSnapshot();
    expect.soft(pages.get("linked")?.copy).toMatchObject({ used, updatedAt: now });
    expect.soft(pages.get("quote")?.copy).toMatchObject({ used: 2, updatedAt: null });
    expect.soft(spaces.get("C")).toEqual({ used: spaceUsed, total: spaceUsed, ready: 1, pages: 3 });
    expect(f.calls).toEqual(calls);
  } finally {
    await act(async () => {
      release();
      await f.queue.settled();
    });
  }
  expect(f.calls.chunks).toHaveLength(6);
  expect(f.calls.manifests.filter((id) => id === "linked")).toHaveLength(2);
  expect(f.calls.manifests.filter((id) => id === "independent")).toHaveLength(1);
  expect(await f.queue.readAsset("linked", linkedAsset.id)).toBe(independentPath);
  expect(metadata(label)).toBe(old);
  expect(metadata("Stop keeping offline, C")).toContain("3 of 3 pages ready");
});

it.each(["invalidation", "guest"])("hides the entire account workspace on %s and rejects old actions while keeping direct shares", async (change) => {
  const f = await open(change);
  const account = { ...owner, userId: change };
  await personalCatalog(f, [
    space(),
    { ...page("Private child", "private"), parentId: "start" },
    { ...page("Private grandchild", "private"), parentId: "Private child" },
    page("Private favorite", "private"),
    { type: "favorite", pageId: "Private favorite", order: 0 },
    sharedPage("Invitation", "elsewhere"),
  ]);
  await cacheCopy(f, "Private child");
  f.network("offline");
  await f.queue.settled();
  const pin = vi.spyOn(f.queue, "pin");
  const remove = vi.spyOn(f.queue, "removeDownloads");
  const settings = vi.spyOn(f.queue, "settings");
  await mount()(f);
  await waitForLabel("Keep offline, Home");
  const setWifi = control("Download over Wi-Fi only").onValueChange;
  const oldShare = control("Keep offline, Invitation").onPress;
  const oldFavorite = control("Keep offline, Private favorite").onPress;
  await search("Private");
  const oldChild = control("Keep offline, Private grandchild").onPress;
  await press("Remove downloads, Private child");
  const confirm = host.alert.mock.lastCall![2][1]!.onPress!;
  await act(async () => {
    if (change === "invalidation") lostSidebarMembership(account);
    else await observeProfile(account, async () => ({ role: "guest", id: account.userId, name: "Guest", email: "", avatarUrl: null }));
    // Native controls may still dispatch in the same turn, before React redraws.
    oldChild();
    confirm();
  });
  expect([...host.controls.keys()].join(" ")).not.toContain("Private");
  await search("");
  expect(host.controls.has("Keep offline, Home")).toBe(false);
  expect(host.controls.has("Keep offline, Inbox")).toBe(false);
  await act(async () => {
    oldFavorite();
    oldChild();
    confirm();
    oldShare();
    setWifi(false);
    await f.queue.settled();
  });
  expect(pin).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(settings).not.toHaveBeenCalled();
  await press("Keep offline, Invitation");
  const unpin = control("Stop keeping offline, Invitation").onPress;
  await act(async () => {
    f.session(false);
    await f.queue.settled();
    unpin();
  });
  expect(host.controls.has("Stop keeping offline, Invitation")).toBe(false);
  expect(pin).toHaveBeenCalledTimes(1);
  expect(await f.replica.read("SELECT kind, id FROM download_pins")).toEqual([{ kind: "page", id: "Invitation" }]);
  expect(host.remote).not.toHaveBeenCalled();
});

it.each(["loss", "guest", "reauthorization"])("requires a fresh member profile after %s across offline account switches and remounts", async (change) => {
  const a = await open("switch-" + change);
  const b = await open("other");
  const account = { ...owner, userId: a.account.accountId };
  const other = { ...owner, userId: b.account.accountId };
  const extra = [{ ...page("Private child", "private"), parentId: "in" }, sharedPage("Invitation", "outside")];
  await personalCatalog(a, [space(), ...extra]);
  await personalCatalog(b);
  const engines = new Map(
    [a, b].map(({ replica, account }) => [
      account.accountId,
      SyncEngine.open(replica, {
        transport: { session: vi.fn(), snapshot: vi.fn(), changes: vi.fn(), commands: vi.fn(), revisions: vi.fn() },
        digest: vi.fn(),
        randomBytes: vi.fn(),
      }),
    ]),
  );
  host.open.mockImplementation(async (id: AccountIdentity) => engines.get(id.userId));
  const response = (role: "member" | "guest") => ({ data: { user: { id: account.userId, role, name: "Pat", email: "", avatarUrl: null } } });
  const request = vi.fn().mockResolvedValueOnce(response("member")).mockRejectedValue(new Error("offline"));
  const remote = { request, getSmallAsset: vi.fn(), postSmallAsset: vi.fn() };
  host.remote.mockReturnValue(remote);
  const api = profileApi(remote, account);
  let current!: ReturnType<typeof useReplicaSidebar>;
  function Sidebar({ account }: { account: AccountConnection }) {
    const replica = useReplicaSidebar(account);
    useLayoutEffect(() => {
      current = replica;
    });
    return null;
  }
  const render = mountRoot();
  const show = (device: Device, state: "online" | "offline", settings = true) => {
    host.queue = device.queue;
    host.userId = device.account.accountId;
    return render(
      <>
        <Sidebar account={{ identity: device === a ? account : other, state }} />
        {settings && <OfflineSettings goBack={vi.fn()} />}
      </>,
    );
  };
  await show(a, "online");
  await waitForLabel("Keep offline, Home");
  expect(current.profile?.role).toBe("member");
  await search("Private");
  const stale = control("Keep offline, Private child").onPress;
  await search("");
  await act(async () => {
    if (change === "loss") await personalCatalog(a, extra, "2");
    else if (change === "guest") {
      request.mockResolvedValueOnce(response("guest"));
      await api.read();
    } else for (const listener of host.authorizations) listener(account);
    a.network("offline");
    b.network("offline");
    await a.queue.settled();
  });
  await waitForLabel("Keep offline, Invitation");
  expect(request).toHaveBeenCalledTimes(2);
  expect(current.guest).toBe(true);
  expect(host.controls.has("Keep offline, Inbox")).toBe(false);
  // This read starts after invalidation, but belongs to the old subscription.
  const delayed = Promise.withResolvers<ReturnType<typeof response>>();
  request.mockReturnValueOnce(delayed.promise);
  const pending = api.read();
  await show(b, "offline");
  await waitForLabel("Keep offline, Inbox");
  expect(current.profile).toBeUndefined();
  await show(a, "offline", false);
  await act(async () => {
    delayed.resolve(response("member"));
    await pending;
  });
  await show(a, "offline");
  await waitForLabel("Keep offline, Invitation");
  await search("Private");
  await act(async () => {
    stale();
    host.controls.get("Keep offline, Private child")?.onPress();
    await a.queue.settled();
  });
  expect(await a.replica.read("SELECT kind, id FROM download_pins")).toEqual([]);
  expect([...host.controls.keys()].join(" ")).not.toContain("Private");
  expect(current.profile).toBeUndefined();
  expect(current.guest).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
  await render(null);
  expect(host.authorizations.size).toBe(0);
  await show(a, "offline");
  await waitForLabel("Keep offline, Invitation");
  expect(host.controls.has("Keep offline, Home")).toBe(false);
  expect(host.controls.has("Keep offline, Inbox")).toBe(false);
  await search("Private");
  expect(host.controls.has("Keep offline, Private child")).toBe(false);
  request.mockResolvedValueOnce(response("member"));
  await act(async () => {
    await api.read();
  });
  await press("Keep offline, Private child");
  expect(await a.replica.read("SELECT kind, id FROM download_pins")).toEqual([{ kind: "page", id: "Private child" }]);
  await render(null);
  await show(a, "offline");
  await waitForLabel("Keep offline, Home");
  expect(current.profile).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
});

it("restores independent legacy pins offline and only counts bodies a registered adapter completes", async () => {
  const dir = makeTestTempDir("nibloft-legacy-controls-");
  cleanup.push(() => removeTestTempDir(dir));
  const adapter = downloadWire(
    {
      pinAccount: async () => {
        throw new Error("unexpected connection");
      },
    },
    owner,
  ).bodies.get("file")!;
  const old = await fixture(dir);
  const pins = [
    { kind: "page", id: "board" },
    { kind: "page", id: "file" },
  ] as const;
  try {
    old.wire.bodies = new Map(old.wire.bodies).set("file", adapter);
    await catalog(old.replica, [space(), { ...listed("board", 0), pageType: "whiteboard" }, { ...listed("file", 1), pageType: "file" }]);
    for (const pin of pins) await old.queue.pin(pin, true);
    await old.queue.settled();
    expect(await old.queue.readAsset("file", "file")).toBeTruthy();
  } finally {
    await old.close();
  }
  const f = await fixture(dir);
  cleanup.push(f.close);
  f.wire.bodies = new Map(f.wire.bodies).set("file", adapter);
  f.network("offline");
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Stop keeping offline, board");
  const count = () => control("Keep offline, w").accessibilityValue?.text;
  expect(count()).toContain("0 of 2 pages ready");
  for (const { id } of pins) {
    expect(control("Stop keeping offline, " + id).accessibilityValue?.text).toContain("Incomplete");
    expect(host.controls.has("Try again, " + id)).toBe(false);
  }
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  await act(async () => {
    f.network("wifi");
    await f.queue.settled();
  });
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
  await act(async () => {
    f.wire.bodies = new Map(f.wire.bodies).set("whiteboard", { ...f.wire.bodies.get("document")!, kind: "whiteboard" });
    f.queue.wake();
    await f.queue.settled();
  });
  expect(count()).toContain("1 of 2 pages ready");
  expect(control("Stop keeping offline, board").accessibilityValue?.text).toContain("Ready offline");
  expect(control("Stop keeping offline, file").accessibilityValue?.text).toContain("Incomplete");
  expect(f.calls).toEqual({ bodies: ["board"], manifests: ["board"], chunks: [], changes: [] });
  expect(f.queue.getSnapshot().pins).toMatchObject(pins);
});

it("shows the local size and verification time at large text, separately from pinning, freshness and failure", async () => {
  const f = await open();
  const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
  const doc = listed("Doc", 0);
  await catalog(f.replica, [space(), space("Empty"), doc, listed("Next", 1)]);
  const pane = f.queue.openReader("Doc");
  await f.queue.settled();
  await mount()(f);
  await waitForLabel("Keep offline, Doc");
  const value = (label: string) => control(label).accessibilityValue!.text;
  expect(value("Keep offline, Empty")).not.toContain("full copy");
  expect(value("Keep offline, Empty")).toContain("No local copy");
  expect(value("Keep offline, Doc")).toContain("No local copy");
  expect(f.calls.bodies).toEqual([]);
  await act(async () => {
    pane.load();
    await f.queue.settled();
  });
  const initial = value("Keep offline, Doc");
  expect(initial).toContain("Open on this iPad");
  expect(initial).toContain("full copy");
  expect(initial).toContain("\n2 B on iPad\nLast updated " + date.format(now));
  expect(host.text.has(initial)).toBe(true);
  expect(value("Keep offline, w")).toContain("Partial copy");
  await act(async () => {
    f.tick(60_000);
    await f.queue.settled();
  });
  await press("Keep offline, Doc");
  await press("Keep offline, w");
  expect(value("Unpin this page, Doc")).toContain("Last updated " + date.format(now));
  expect(value("Stop keeping offline, w")).toContain("full copy");
  expect(value("Stop keeping offline, w")).toContain("\n4 B on iPad\nLatest page update " + date.format(now + 60_000));
  await search("Doc");
  expect(value("Stop keeping offline, w")).toContain("2 of 2 pages ready");
  await act(async () => {
    f.wire.changes = async () => ({ changed: [{ id: "Doc", sequence: "2" }], unavailable: [] });
    f.wire.manifest = async () => {
      throw new Error("offline");
    };
    f.setVersion("2");
    f.tick(300_001);
    await f.queue.settled();
  });
  const stale = value("Unpin this page, Doc");
  expect(stale).toContain("Outdated");
  expect(stale).toContain("Incomplete");
  expect(stale).toContain("Last updated " + date.format(now));
  expect(value("Stop keeping offline, w")).toContain("Outdated");
  expect(value("Stop keeping offline, w")).toContain("1 of 2 pages ready");
  await act(async () => {
    pane.close();
    f.network("offline");
    await catalog(f.replica, [space(), listed("Next", 1)], "2");
    await f.queue.settled();
  });
  await search("");
  await waitForLabel("Pin this page separately, Next");
  expect(value("Stop keeping offline, w")).toContain("1 of 1 pages ready");
  expect(value("Stop keeping offline, w")).toContain("2 B on iPad");
  expect(value("Stop keeping offline, w")).not.toContain("Outdated");
  expect(host.controls.has("Unpin this page, Doc")).toBe(false);
  expect(host.remote).not.toHaveBeenCalled();
});
