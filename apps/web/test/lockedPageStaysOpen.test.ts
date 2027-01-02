import { QueryClient } from "@tanstack/react-query";
import { setLocaleResolver, t } from "@nibloft/shared";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PagePage } from "../src/pages/PagePage";
import { SurfaceFrame } from "../src/page-types/SurfaceFrame";
import { SyncedBlockView } from "../src/editor/SyncedBlockView";
import { useSurfaceStore } from "../src/surface/sync/useSurfaceStore";

/*
 * A page that gets locked stays open: only its editing stops (resource-loss.test.ts, "a lock"). What it is made of
 * must go on as a page opened locked, where a remount used to start it again.
 *
 * The web tests run without a DOM: as in public-unavailable.test.tsx, components are called as functions, and each
 * keeps its hooks under its place in the tree.
 */
type Slot = { value?: unknown; deps?: unknown[]; stop?: void | (() => void) };
const view = vi.hoisted(() => ({
  slots: new Map<string, unknown>(),
  effects: [] as (() => void)[],
  path: "",
  hook: 0,
  page: {} as Record<string, unknown>,
  block: {} as Record<string, unknown>,
  client: undefined as unknown,
  fences: new Set<{ id?: string; run: (locked?: string) => void }>(),
  parked: [] as unknown[],
  kept: [] as unknown[],
  stores: [] as { suspended: boolean; stopped: boolean }[],
  provider: {
    isSynced: true,
    listeners: new Map<string, Set<() => void>>(),
    close: vi.fn(),
    on: (event: string, run: () => void) => void view.provider.listeners.set(event, (view.provider.listeners.get(event) ?? new Set()).add(run)),
    off: (event: string, run: () => void) => void view.provider.listeners.get(event)?.delete(run),
    configuration: { websocketProvider: { status: "connected", webSocket: { close: () => view.provider.close() } } },
  },
}));
const slot = vi.hoisted(() => () => {
  const key = `${view.path}#${view.hook++}`;
  if (!view.slots.has(key)) view.slots.set(key, {});
  return view.slots.get(key) as Slot;
});
const changed = vi.hoisted(() => (at: Slot, deps?: unknown[]) => {
  const same = at.deps && deps?.every((dep, i) => Object.is(dep, at.deps![i]));
  at.deps = deps ?? [];
  return !same;
});
vi.hoisted(() => {
  const events = () => Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("document", events());
  vi.stubGlobal("window", Object.assign(events(), { setTimeout, clearTimeout, matchMedia: () => ({ matches: false, addEventListener() {} }) }));
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:" });
  vi.stubGlobal("navigator", { onLine: true, platform: "", userAgent: "" });
});

vi.mock("react", async (importOriginal) => {
  const useEffect = (run: () => void | (() => void), deps?: unknown[]) => {
    const at = slot();
    if (!changed(at, deps)) return;
    view.effects.push(() => {
      at.stop?.();
      at.stop = run();
    });
  };
  const useMemo = (make: () => unknown, deps?: unknown[]) => {
    const at = slot();
    if (changed(at, deps)) at.value = make();
    return at.value;
  };
  return {
    ...(await importOriginal<typeof import("react")>()),
    useState: (initial: unknown) => {
      const at = slot();
      if (!("value" in at)) at.value = typeof initial === "function" ? initial() : initial;
      return [at.value, (to: unknown) => void (at.value = typeof to === "function" ? to(at.value) : to)];
    },
    useRef: (current: unknown) => (slot().value ??= { current }),
    useCallback: (run: unknown, deps?: unknown[]) => useMemo(() => run, deps),
    useMemo,
    useEffect,
    useLayoutEffect: useEffect,
    useEffectEvent: (run: unknown) => run,
    useId: () => "id",
    useContext: (context: { _currentValue: unknown }) => context._currentValue,
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  };
});
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => view.client,
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({ data: queryKey[0] === "synced-block" ? view.block : undefined, refetch: () => {} }),
}));
vi.mock("react-router-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router-dom")>()),
  useNavigate: () => () => {},
  useParams: () => ({ id: "page" }),
  useLocation: () => ({ pathname: "/page/page" }),
  useSearchParams: () => [new URLSearchParams(), () => {}],
}));
vi.mock("../src/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/queries")>()),
  usePage: () => ({ data: view.page }),
  useRefreshPages: () => async () => {},
  useWorkspacePages: () => ({ data: [] }),
  useWorkspaces: () => ({ data: [] }),
}));
vi.mock("../src/lib/session", async (importOriginal) => {
  const user = { id: "alice", name: "Alice" };
  return { ...(await importOriginal<typeof import("../src/lib/session")>()), useSession: () => ({ user }), getSessionUser: () => user };
});
vi.mock("../src/lib/offline-authorization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/offline-authorization")>()),
  subscribeAuthorizationFence: (run: (locked?: string) => void, id?: string) => {
    const fence = { id, run };
    view.fences.add(fence);
    return () => view.fences.delete(fence);
  },
}));
vi.mock("../src/lib/offline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/offline")>()),
  canUseOfflineOwner: () => true,
  parkPageEdit: (...edit: unknown[]) => void view.parked.push(edit),
  keepPageEdit: (...edit: unknown[]) => void view.kept.push(edit),
}));
vi.mock("../src/lib/open-resource", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/open-resource")>()),
  useOpenResource() {},
}));
vi.mock("../src/lib/client-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/client-policy")>()),
  useWorkspacePolicy() {},
  usePluginResourceWorkspace() {},
}));
vi.mock("../src/lib/pageActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/pageActions")>()),
  usePageActions: () => ({}),
}));
vi.mock("../src/lib/capabilities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/capabilities")>()),
  useCapabilities: () => ({ creatable: [] }),
}));
vi.mock("../src/text-inference/usePageInference", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/text-inference/usePageInference")>()),
  usePageInference: () => ({}),
}));
vi.mock("../src/components/TypedCreation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/TypedCreation")>()),
  useTypedCreation: () => ({}),
}));
vi.mock("../src/components/RecurrenceDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/RecurrenceDialog")>()),
  useRecurrence: () => ({}),
}));
vi.mock("../src/comments/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/comments/queries")>()),
  useComments: () => ({}),
}));
vi.mock("../src/plugins/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/plugins/registry")>()),
  usePlugins: () => ({ data: [] }),
}));
// The page here is no row.
vi.mock("../src/database/rowPage", () => ({ useRowPage: () => ({ layout: null, absent: "", settled: true }) }));
vi.mock("../src/editor/PageEditor", () => ({ PageEditor: () => null }));
vi.mock("../src/editor/authorized-collab", () => ({
  authorizedCollab: () => ({ provider: view.provider, destroy() {} }),
  useDocumentEditing: () => ({ editing: true }),
}));
vi.mock("../src/surface/sync/engine", () => ({
  SyncedSurfaceStore: class {
    suspended = false;
    stopped = false;
    constructor() {
      view.stores.push(this);
    }
    start = async () => {};
    refresh = async () => {};
    sessionChanged = () => {};
    setNetwork = () => {};
    peerChanged = () => {};
    suspend = () => void (this.suspended = true);
    stop = () => void (this.stopped = true);
  },
}));
vi.mock("../src/surface/sync/browser-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/surface/sync/browser-sync")>()),
  accountActive: () => true,
  browserSyncOptions: () => ({}),
}));

/** Calls a component where it stands in the tree, runs its effects, and calls it again as what they set may show. */
function render(type: unknown, props: object = {}, path = (type as { name: string }).name): ReactNode {
  let shown: ReactNode;
  for (let i = 0; i < 2; i++) {
    Object.assign(view, { path, hook: 0 });
    shown = (type as (props: object) => ReactNode)(props);
    for (const run of view.effects.splice(0)) run();
  }
  return shown;
}
/** The elements of what a component returned, whose own components aren't called. */
function elements(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, any>>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function component(tree: ReactNode, name: string) {
  const found = elements(tree).find(({ type }) => (type as { name?: string }).name === name);
  if (!found) throw new Error(`No <${name}>`);
  return found;
}
/** What a fence hears: the page that got locked, or nothing when access was lost. */
const fence = (locked?: string) => {
  for (const { id, run } of [...view.fences]) if (!id || id === "page") run(locked);
};

beforeEach(() => {
  vi.useFakeTimers();
  setLocaleResolver(() => "en");
  view.client = new QueryClient();
  view.page = {
    id: "page",
    workspaceId: "space",
    kind: "page",
    pageType: "document",
    title: "Plan",
    role: "editor",
    locked: false,
    breadcrumb: [],
    cover: null,
    icon: null,
  };
});
afterEach(() => {
  for (const at of view.slots.values()) (at as Slot).stop?.();
  view.slots.clear();
  view.effects.length = view.parked.length = view.kept.length = view.stores.length = 0;
  view.fences.clear();
  vi.useRealTimers();
});

const titles: Record<string, () => ReactElement<Record<string, any>>> = {
  Document: () => {
    const { type, props } = component(render(PagePage), "PageView");
    return elements(render(type, props)).find((el) => el.type === "textarea")!;
  },
  "page with a surface": () => {
    const label = t("page.titleLabel");
    return elements(render(SurfaceFrame, { page: view.page, children: null })).find((el) => el.type === "input" && el.props["aria-label"] === label)!;
  },
};
it.each(Object.keys(titles))("keeps the title typed on a %s for the unlock, then follows the page's title again", (kind) => {
  const field = titles[kind]!;
  field().props.onChange({ target: { value: "Plan typed" }, currentTarget: { value: "Plan typed" } });
  expect(field().props.value).toBe("Plan typed");
  fence("page");
  expect(view.parked).toEqual([["alice", "/pages/page", { title: "Plan typed" }]]);
  view.page = { ...view.page, locked: true };
  expect(field().props.value).toBe("Plan typed");
  // Sent on the unlock, and renamed by someone else later.
  view.page = { ...view.page, locked: false, title: "Plan typed" };
  expect(field().props.value).toBe("Plan typed");
  view.page = { ...view.page, title: "Renamed since" };
  expect(field().props.value).toBe("Renamed since");
});

it.each(Object.keys(titles))("keeps the title typed on a %s right before it is closed or hidden, once", (kind) => {
  const field = titles[kind]!;
  const type = (value: string) => field().props.onChange({ target: { value }, currentTarget: { value } });
  type("Pl");
  type("Closed");
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("pagehide"));
  expect(view.kept).toEqual([["alice", "/pages/page", { title: "Closed" }]]);
  type("Hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(view.kept).toHaveLength(1);
  Object.assign(document, { visibilityState: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  Object.assign(document, { visibilityState: "visible" });
  expect(view.kept.slice(1)).toEqual([["alice", "/pages/page", { title: "Hidden" }]]);
  // Nor is it saved a second time.
  expect(vi.getTimerCount()).toBe(0);
  expect(view.parked).toEqual([]);
});

const Notebook = (props: { readOnly: boolean }) =>
  useSurfaceStore("page", { type: "notebook", accountId: "alice", workspaceId: "space", ...props }) as unknown as ReactNode;

it("keeps a notebook readable whose lock is heard of after it reopened to be read, and closes it when access is lost", () => {
  render(Notebook, { readOnly: false });
  // The person's own lock is shown as soon as it is saved: the fence hears of it when the page is fetched again.
  const reading = render(Notebook, { readOnly: true });
  expect(view.stores).toMatchObject([{ stopped: true }, { stopped: false }]);
  expect(reading).toBe(view.stores[1]);
  fence("page");
  expect(view.stores[1]).toMatchObject({ suspended: false });
  fence();
  expect(view.stores[1]).toMatchObject({ suspended: true });
});

it("ends the editing of a notebook as soon as someone else's lock is heard of", () => {
  render(Notebook, { readOnly: false });
  fence("page");
  expect(view.stores).toMatchObject([{ suspended: true }]);
});

it("connects a synced block again when the server closed it alone, because it was locked or unlocked", () => {
  const { provider } = view;
  view.block = { id: "block", role: "editor", locked: false, pages: [], host: { id: "page" } };
  const node = { attrs: { sourceId: "block" } };
  const block = render(SyncedBlockView, {
    node,
    editor: { isEditable: true, options: { editable: true } },
    extension: { options: { pageId: "page", ancestors: ["page"] } },
  });
  const content = component(block, "SyncedContent");
  const { type, props } = component(render(content.type, content.props), "SyncedEditor");
  render(type, props);
  provider.isSynced = false;
  for (const closed of provider.listeners.get("close") ?? []) closed();
  vi.runAllTimers();
  expect(provider.close).toHaveBeenCalledOnce();
  for (const at of view.slots.values()) (at as Slot).stop?.();
  expect([...provider.listeners.values()].every((left) => !left.size)).toBe(true);
});
