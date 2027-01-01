// The page of a row with a header and two columns, as people have it open while somebody else arranges it: what is being
// edited stays where it is, in whichever place that is, and the title and the text are never drawn anew.
import type { DatabaseProperty, PageDetail } from "@nibloft/shared";
import type { LayoutHeader, PresentationDocument, PresentationLayout } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rowKey, type RowData } from "../src/database/hooks";
import { keepPresentation } from "../src/database/presentation";
import { closeSuggestions } from "../src/editor/suggestion";
import { keys } from "../src/lib/queries";
import { SurfaceFrame } from "../src/page-types/SurfaceFrame";
import { PagePage } from "../src/pages/PagePage";
import type { TinyNode } from "./tinyDom";

const { pool, listeners, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  const listeners = new Set<[string, (event: object) => void]>();
  Object.assign(tinyDom(), {
    addEventListener: (type: string, listener: (event: object) => void) => listeners.add([type, listener]),
    removeEventListener: (type: string, listener: (event: object) => void) => {
      for (const entry of listeners) if (entry[0] === type && entry[1] === listener) listeners.delete(entry);
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  return { pool: { opened: 0, closed: 0 }, listeners, server: { asked: [] as string[], answers: new Map<string, (data: unknown) => void>() } };
});
// The server answers what a test tells it to, when it tells it to.
vi.mock("../src/lib/api", async (original) => {
  const ask = (path: string) => (server.asked.push(path), new Promise((answer) => server.answers.set(path, answer)));
  return { ...(await original<object>()), api: ask, apiWithSource: async (path: string) => ({ data: await ask(path), fromOffline: false }) };
});
vi.mock("../src/editor/document-pool", () => ({
  acquire: () => (pool.opened++, { doc: {}, provider: {} }),
  release: () => void pool.closed++,
}));
vi.mock("../src/editor/collabStatus", async (original) => ({ ...(await original<object>()), watchCollab: () => ({ stop() {} }) }));
vi.mock("../src/editor/authorized-collab", () => ({ useDocumentEditing: () => ({ editing: true, local: null }) }));
vi.mock("../src/plugins/registry", async (original) => ({ ...(await original<object>()), usePlugins: () => ({}) }));
vi.mock("../src/plugins/resourceScope", async () => ({
  DatabasePluginWorkspace: (await import("react")).createContext(null),
  usePluginResourceWorkspace: () => null,
}));
vi.mock("../src/lib/session", async (original) => {
  const user = { id: "me", name: "Me" };
  return { ...(await original<object>()), useSession: () => ({ user }), getSessionUser: () => user };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy() {} }));
vi.mock("../src/lib/open-resource", async (original) => ({ ...(await original<object>()), useOpenResource() {} }));
vi.mock("../src/lib/visit", () => ({ useVisit() {} }));
vi.mock("../src/lib/prefetch", () => ({}));
// A cell is a field with the name of its column.
vi.mock("../src/database/Cell", () => ({ Cell: ({ prop }: { prop: DatabaseProperty }) => <i data-cell={prop.id} />, ReadOnlyCell: () => null }));
vi.mock("../src/components/Backlinks", () => ({ Backlinks: () => <i data-part="backlinks" /> }));
vi.mock("../src/components/Activity", () => ({ Activity: ({ whole }: { whole: boolean }) => <i data-part={whole ? "whole activity" : "activity"} /> }));
vi.mock("../src/components/Files", () => ({
  usePageUploads: () => ({}),
  Files: ({ whole, alone }: { whole: boolean; alone: boolean }) => <i data-part={`${whole ? "whole " : ""}files${alone ? " alone" : ""}`} />,
}));
vi.mock("../src/comments/CommentsPanel", async () => ({
  CommentDraftsContext: (await import("react")).createContext(null),
  CommentsPanel: ({ inline }: { inline?: boolean }) => (inline ? <i data-part="comments" /> : null),
}));
vi.mock("../src/editor/suggestion", async (original) => ({ ...(await original<object>()), closeSuggestions: vi.fn() }));
vi.mock("../src/components/PageFrame", async (original) => ({ ...(await original<object>()), PageTrail: () => null }));
vi.mock("../src/components/IconPicker", () => ({ IconPicker: ({ beside }: { beside?: boolean }) => <i data-part={beside ? "icon beside" : "icon"} /> }));
vi.mock("../src/components/PageCover", () => ({ PageCover: () => <i data-part="cover" />, AddCoverButton: () => <i data-part="add cover" /> }));
vi.mock("../src/components/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("../src/components/SyncStatus", () => ({ SyncStatus: () => null }));
vi.mock("../src/components/EditedAt", () => ({ EditedAt: () => null }));
vi.mock("../src/components/SidebarLayout", () => ({ MenuButton: () => null }));

const ids = ["state", "due", "notes"];
const properties = [{ id: "name", type: "title" }, ...ids.map((id) => ({ id, type: "text" }))].map(
  (column, position) => ({ ...column, name: column.id, config: {}, position }) as DatabaseProperty,
);
const list = (id: string, ...items: string[]) => ({
  id,
  kind: "properties",
  title: id,
  folded: false,
  items: items.map((propertyId) => ({ propertyId, show: "always" })),
});
const arrange = (main: object[], side: object[] = [], header?: Partial<LayoutHeader>): PresentationDocument => ({
  format: 1,
  layouts: [
    {
      id: "l",
      name: "",
      ...(header && { header: { icon: "above", cover: true, pinned: [], ...header } }),
      tabs: [{ id: "t", name: "", main, side }],
    } as unknown as PresentationLayout,
  ],
  properties: {},
});

let root: Root;
let shown: TinyNode;
let client: QueryClient;
const page = document as unknown as { activeElement: unknown };
beforeEach(() => {
  pool.opened = pool.closed = 0;
  server.asked.length = 0;
  server.answers.clear();
  page.activeElement = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: () => new Promise(() => {}) } } });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(() => act(() => root.unmount()));

let version = 0;
/** What changed in the cache is drawn after a timer. */
const drawn = () => new Promise((done) => setTimeout(done, 5));
/** Somebody saved it: every open page gets it. */
const save = (arranged: PresentationDocument | null) =>
  act(async () => {
    keepPresentation(client, "db", { version: ++version, document: arranged });
    await drawn();
  });
const detail = {
  ...{ id: "p", workspaceId: "w", parentId: "db", kind: "row", pageType: "document", title: "Item", role: "editor", breadcrumb: [] },
  ...{ icon: "🐛", cover: "color:blue", locked: false },
} as unknown as PageDetail;
const cells = (values = {}) =>
  ({
    row: { id: "p", title: "Item", icon: null, values },
    properties,
    role: "editor",
    people: {},
    related: {},
    rollupTargets: {},
  }) as unknown as RowData;
async function open(arranged: PresentationDocument | null, more: Partial<PageDetail> = {}) {
  client.setQueryData(keys.page("p"), { ...detail, ...more });
  client.setQueryData(rowKey("p"), cells());
  await save(arranged);
  await visit();
}
/** Where the page is, and how to go elsewhere. */
let address: { path: string; go: ReturnType<typeof useNavigate> };
const Address = () => {
  const { search, hash } = useLocation();
  address = { path: search + hash, go: useNavigate() };
  return null;
};
const visit = (path = "/page/p") =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter key={path} initialEntries={[path]}>
          <Address />
          <Routes>
            <Route path="/page/:id" element={<PagePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
const answer = (path: string, data: unknown) =>
  act(async () => {
    server.answers.get(path)!(data);
    await drawn();
  });
const inside = (node: TinyNode, attribute: string) => {
  for (let at = node.parentNode; at; at = at.parentNode) if (attribute in at.attributes) return at.attributes[attribute]!;
  return undefined;
};
/** Where a cell stands: under the title, or in a column. */
const placeOf = (cell: TinyNode) => (inside(cell, "data-pinned") !== undefined ? "title" : inside(cell, "data-layout-column")!);
/** The page from top to bottom. */
const order = () =>
  shown.all().flatMap((node) => {
    const { attributes: a } = node;
    if (node.nodeName === "TEXTAREA") return ["TITLE"];
    if ("data-text-place" in a) return ["TEXT"];
    if ("data-cell" in a) return [`${placeOf(node)} ${a["data-cell"]}`];
    return a["data-part"] ?? [];
  });
const cellAt = (place: string, id: string) => shown.having("data-cell").find((cell) => cell.attributes["data-cell"] === id && placeOf(cell) === place)!;
const lasting = () => [shown.all().find(({ nodeName }) => nodeName === "TEXTAREA")!, shown.having("data-text-place")[0]!];

it("has the header, the text and both columns as the layout says, with the title above all of it", async () => {
  const side = [list("Beside", "due")];
  await open(arrange([list("Main", "state")], side, { pinned: ["notes", "state"] }));
  const main = ["title notes", "title state", "main state", "TEXT", "backlinks", "activity", "side due"];
  expect(order()).toEqual(["cover", "icon", "TITLE", ...main]);
  const [title, text] = lasting();
  const moves = [title!.moves, text!.moves];
  const looks: [Partial<LayoutHeader>, string[]][] = [
    [{ icon: "beside" }, ["cover", "icon beside", "TITLE"]],
    [{ icon: "none" }, ["cover", "TITLE"]],
    [{ icon: "none", cover: false }, ["TITLE"]],
    [{ cover: false }, ["icon", "TITLE"]],
  ];
  for (const [header, above] of looks) {
    await save(arrange([list("Main", "state")], side, header));
    // No longer under the title, the notes are among those without a section.
    expect(order()).toEqual([...above, ...main.slice(2), "side notes"]);
  }
  await save(null);
  expect(order()).toEqual(["cover", "icon", "TITLE", ...ids.map((id) => `main ${id}`), "TEXT", "backlinks", "activity"]);
  // The same title and text all along, where they were.
  expect(lasting()).toEqual([title, text]);
  expect([title!.moves, text!.moves]).toEqual(moves);
  expect(pool).toEqual({ opened: 1, closed: 0 });
});

it.each([
  ["title", "notes"],
  ["main", "state"],
  ["side", "due"],
])("waits with somebody else's arrangement while a property is edited: %s", async (place, id) => {
  const mine = arrange([list("Main", "state")], [list("Beside", "due", "notes")], { pinned: ["notes"] });
  // Each property goes to the other column, and the header has another one.
  const theirs = arrange([list("Beside", "due", "notes")], [list("Main", "state")], { icon: "none", pinned: ["due"] });
  await open(mine);
  const before = order();
  expect(before).toEqual(["cover", "icon", "TITLE", "title notes", "main state", "TEXT", "backlinks", "activity", "side due", "side notes"]);
  const [title, text] = lasting();

  // The focus in its field, as React tells the element around it.
  const field = Object.assign(cellAt(place, id), { isConnected: true, closest: () => null, matches: (selector: string) => selector === "input" });
  const { moves } = field;
  page.activeElement = field;
  let watched = field.parentNode!;
  const propsOf = (node: TinyNode) => (node as unknown as Record<string, any>)[Object.keys(node).find((key) => key.startsWith("__reactProps$")) ?? ""];
  while (!propsOf(watched)?.onFocus) watched = watched.parentNode!;
  await act(async () => propsOf(watched).onFocus({ target: field }));

  await save(theirs);
  expect(order()).toEqual(before);
  expect([cellAt(place, id) === field, field.moves]).toEqual([true, moves]);

  // They leave it: now it is the page as arranged.
  page.activeElement = null;
  await act(async () => {
    for (const [type, listener] of [...listeners]) if (type === "focusout") listener({ type });
    await drawn();
  });
  expect(order()).toEqual(["cover", "TITLE", "title due", "main due", "main notes", "TEXT", "backlinks", "activity", "side state"]);
  expect(lasting()).toEqual([title, text]);
  expect(text!.moves).toBe(1);
  expect(pool).toEqual({ opened: 1, closed: 0 });
});

it("leaves pages that are no rows alone", async () => {
  await open(arrange([list("Main", "state")], [list("Beside", "due")], { icon: "none", cover: false, pinned: ["notes"] }), { kind: "page", parentId: null });
  expect(order()).toEqual(["cover", "icon", "TITLE", "TEXT", "backlinks"]);
});

/** What can be seen: what is still on its way is transparent, or not there. */
const seen = () => {
  const nodes = shown.all();
  const isVeiled = (node: TinyNode) => {
    for (let at: TinyNode | null = node; at; at = at.parentNode as TinyNode | null) if (/\bnt-waits\b/.test(at.attributes.class ?? "")) return true;
    return false;
  };
  const veiled = nodes.filter(
    (node) => isVeiled(node) && (node.nodeName === "TEXTAREA" || "data-text-place" in node.attributes || "data-part" in node.attributes),
  );
  return order().slice(0, order().length - veiled.length);
};

describe("opened by its address, with nothing known", () => {
  const arranged = (when?: object) => {
    const document = arrange([list("Main", "state")], [list("Beside", "due", "notes")], { icon: "beside", pinned: ["notes"] });
    if (when) Object.assign(document.layouts[0]!, { when });
    return document;
  };
  const whole = ["cover", "icon beside", "TITLE", "title notes", "main state", "TEXT", "backlinks", "activity", "side due", "side notes"];
  const row = "/databases/db/rows/p";

  it.each([
    ["the whole", 4],
    ["the part of somebody who may read the row alone", null],
  ])("has its own header at once, and nothing on it moves when the cells come: %s", async (_, version) => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version, document: arranged() } });
    expect(seen()).toEqual(["cover", "icon beside", "TITLE"]);
    const [title, text] = lasting();
    await answer(row, cells());
    expect(seen()).toEqual(whole);
    // The text was on its way meanwhile, and is the same one.
    expect(lasting()).toEqual([title, text]);
    expect(pool).toEqual({ opened: 1, closed: 0 });
    // It came with the page.
    expect(server.asked.filter((path) => path.includes("presentation"))).toEqual([]);
  });

  it("shows nothing before the cells where they decide which layout it has", async () => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version: 4, document: arranged({ propertyId: "kind", isAnyOf: ["bug"] }) } });
    expect(seen()).toEqual([]);
    // No layout is for this row.
    const kind = { id: "kind", name: "kind", type: "select", config: {}, position: 9 } as DatabaseProperty;
    await answer(row, { ...cells({ kind: "task" }), properties: [...properties, kind] });
    expect(seen()).toEqual(["cover", "icon", "TITLE", ...[...ids, "kind"].map((id) => `main ${id}`), "TEXT", "backlinks", "activity"]);
  });

  it("shows nothing before the cells where they decide whether there is a side column, which makes the page wider", async () => {
    await visit();
    const document = arranged();
    for (const item of (document.layouts[0]!.tabs[0]!.side[0] as unknown as { items: { show: string }[] }).items) item.show = "filled";
    await answer("/pages/p", { page: detail, presentation: { version: 4, document } });
    expect(seen()).toEqual([]);
    await answer(row, cells({ due: "x" }));
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "main state", "TEXT", "backlinks", "activity", "side due"]);
  });

  it("shows the text at once for a row that hides its properties", async () => {
    await visit();
    await answer("/pages/p", { page: { ...detail, propertiesView: "hidden" }, presentation: { version: 4, document: arranged() } });
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "TEXT", "backlinks", "activity"]);
  });

  it("waits for nothing without an arrangement", async () => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version: 0, document: null } });
    expect(seen()).toEqual(["cover", "icon", "TITLE", "TEXT", "backlinks", "activity"]);
  });

  it("shows the text when the cells can't be read", async () => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version: 4, document: arranged() } });
    await act(async () => {
      server.answers.get(row)!(Promise.reject(new Error("busy")));
      await drawn();
    });
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "TEXT", "backlinks", "activity"]);
  });
});

describe("with tabs", () => {
  const plain = (kind: string) => ({ id: kind, kind, title: "", folded: false });
  const tab = (id: string, name: string, main: object[], side: object[] = []) => ({ id, name, main, side });
  const tabbed = (...tabs: object[]) => ({ format: 1, layouts: [{ id: "l", name: "", tabs }], properties: {} }) as unknown as PresentationDocument;
  const report = tab("r", "Report", [list("Steps", "notes"), plain("text")]);
  const work = tab("w", "Work", [list("Plan", "state")], [list("When", "due")]);
  const talk = tab("d", "Discussion", [plain("comments"), plain("backlinks")]);
  const bar = () => shown.having("role").filter(({ attributes }) => attributes.role === "tab");
  const names = () => bar().map((button) => `${button.attributes["aria-selected"] === "true" ? "*" : ""}${button.textContent}`);
  const propsOf = (node: TinyNode) => (node as unknown as Record<string, any>)[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!];
  const press = (name: string) => act(async () => propsOf(bar().find((button) => button.textContent === name)!).onClick());
  const hidden = () => "hidden" in shown.having("data-text-place")[0]!.attributes;
  /** What stands under the tabs. */
  const under = () =>
    order()
      .slice(order().indexOf("TITLE") + 1)
      .flatMap((part) => (part === "TEXT" && hidden() ? [] : [part]));
  let stored: Record<string, string>;
  const start = async (path: string, arranged: PresentationDocument, values = {}) => {
    client.setQueryData(keys.page("p"), detail);
    client.setQueryData(rowKey("p"), cells(values));
    await save(arranged);
    await visit(path);
  };
  beforeEach(() => {
    stored = {};
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => void (stored[key] = value) });
  });

  it("shows the open one, keeps it in the address and for the next row, and leaves the text where it is", async () => {
    await start("/page/p", tabbed(work, report, talk));
    expect([names(), under(), address.path]).toEqual([["*Work", "Report", "Discussion"], ["main state", "side due"], "?tab=w"]);
    const [title, text] = lasting();
    await press("Report");
    expect([names(), under(), address.path]).toEqual([["Work", "*Report", "Discussion"], ["main notes", "TEXT"], "?tab=r"]);
    await press("Discussion");
    expect([under(), address.path]).toEqual([["comments", "backlinks"], "?tab=d"]);
    expect([lasting(), text!.moves, pool]).toEqual([[title, text], 1, { opened: 1, closed: 0 }]);
    // The next row starts there, one of another layout too, by the name of the tab.
    await visit("/page/p?again");
    expect(names()).toEqual(["Work", "Report", "*Discussion"]);
    await save(tabbed(work, report, { ...talk, id: "other" }));
    await visit("/page/p?more");
    expect(names()).toEqual(["Work", "Report", "*Discussion"]);
    await visit("/page/p?tab=w");
    expect(names()).toEqual(["*Work", "Report", "Discussion"]);
    // One that isn't there: as without it.
    await visit("/page/p?tab=gone");
    expect([names(), address.path]).toEqual([["Work", "Report", "*Discussion"], "?tab=other"]);
  });

  it.each(["#block-a1", "#task-3", "#find=word", "?comment=t1"])("opens the tab with the text for a link into it: %s", async (link) => {
    await start(`/page/p${link}`, tabbed(work, report));
    expect([names(), under()]).toEqual([
      ["Work", "*Report"],
      ["main notes", "TEXT"],
    ]);
    expect(address.path).toBe(link.startsWith("#") ? `?tab=r${link}` : "?tab=r");
    // From the page itself, twice: the place in the address goes with the text.
    for (const _ of [1, 2]) {
      await press("Work");
      expect([under(), address.path]).toEqual([["main state", "side due"], "?tab=w"]);
      await act(async () => address.go(`/page/p${link}`));
      expect(under()).toEqual(["main notes", "TEXT"]);
    }
  });

  it("has no tabs with one, and offers none that has nothing for the row", async () => {
    await start("/page/p", tabbed(tab("one", "Alone", [list("Steps", "notes"), plain("text")])));
    expect([bar(), under(), address.path]).toEqual([[], ["main notes", "main state", "main due", "TEXT"], ""]);
    // Its only section is for other rows. What it lists is hidden, and counted on a tab that has something else.
    const kind = { id: "kind", name: "kind", type: "select", config: {}, position: 9 } as DatabaseProperty;
    const row = (value: string) =>
      act(async () => (client.setQueryData(rowKey("p"), { ...cells({ kind: value }), properties: [...properties, kind] }), drawn()));
    const bugs = tab("b", "Bug", [{ ...list("Bug", "due"), when: { propertyId: "kind", isAnyOf: ["bug"] } }]);
    await row("task");
    await save(tabbed(report, tab("w", "Work", [list("Plan", "state", "kind")]), bugs));
    expect(names()).toEqual(["*Report", "Work"]);
    const count = () => shown.having("data-hidden-properties").length;
    expect(count()).toBe(0);
    await press("Work");
    expect(count()).toBe(1);
    await row("bug");
    expect([names(), count()]).toEqual([["Report", "*Work", "Bug"], 0]);
    // The open one stays until it is left, also when nothing is left on it.
    await press("Bug");
    await row("task");
    expect(names()).toEqual(["Report", "Work", "*Bug"]);
    await press("Work");
    expect(names()).toEqual(["Report", "*Work"]);
  });

  it("leaves people on their tab when somebody rearranges the page, and takes them to the text's if it is gone", async () => {
    await start("/page/p?tab=w", tabbed(report, work, talk));
    await save(tabbed(talk, { ...work, name: "Work now" }, report));
    expect(names()).toEqual(["Discussion", "*Work now", "Report"]);
    await save(tabbed(talk, report));
    expect([names(), address.path]).toEqual([["Discussion", "*Report"], "?tab=r"]);
    // Who is writing in the text goes along with it, to whichever tab.
    const [, text] = lasting();
    const moved = tabbed(tab("d", "Discussion", [plain("comments"), plain("text")]), tab("r", "Report", [list("Steps", "notes")]));
    await save(moved);
    expect(names()).toEqual(["Discussion", "*Report"]);
    await save(tabbed(talk, report));
    page.activeElement = text;
    await save(structuredClone(moved));
    expect(names()).toEqual(["*Discussion", "Report"]);
    expect([pool, text!.moves]).toEqual([{ opened: 1, closed: 0 }, 1]);
  });

  it.each([
    ["on the body of the page", (body: TinyNode) => body],
    ["in a note over it", () => Object.assign(document.createElement("textarea"), { attributes: { "data-reader-floating": "" } })],
  ])("takes who is writing %s that fills the window along to its new tab, and leaves the others where they are", async (_, focused) => {
    const [facts, body] = [tab("f", "Facts", [list("Steps", "notes")]), tab("b", "Body", [list("Plan", "state"), plain("text")])];
    const swapped = tabbed({ ...facts, main: [...facts.main, plain("text")] }, { ...body, main: [list("Plan", "state")] });
    client.setQueryData(rowKey("p"), cells());
    await save(tabbed(facts, body));
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/page/p?tab=b"]}>
            <SurfaceFrame page={{ ...detail, pageType: "whiteboard" }}>board</SurfaceFrame>
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    expect(names()).toEqual(["Facts", "*Body"]);
    await save(swapped);
    expect([names(), hidden()]).toEqual([["Facts", "*Body"], true]);
    await save(tabbed(facts, body));
    page.activeElement = focused(shown.having("data-text-place")[0]!);
    await save(structuredClone(swapped));
    expect([names(), hidden()]).toEqual([["*Facts", "Body"], false]);
  });

  describe("when the text is left", () => {
    /** Presses another tab with the focus and the selection in the text or, `outside`, in the title. */
    const leave = async (outside = false) => {
      await start("/page/p?tab=r", tabbed(work, report));
      const [title, text] = lasting();
      const at = outside ? title! : text!;
      const field = Object.assign(at, { blur: vi.fn(() => void (page.activeElement = null)) });
      const selection = { anchorNode: at, removeAllRanges: vi.fn() };
      page.activeElement = field;
      vi.stubGlobal("getSelection", () => selection);
      vi.mocked(closeSuggestions).mockClear();
      await press("Work");
      expect(hidden()).toBe(true);
      return { text, field, selection };
    };
    afterEach(() => vi.stubGlobal("getSelection", () => null));

    it("takes the focus out of it", async () => {
      expect((await leave()).field.blur).toHaveBeenCalledTimes(1);
      expect((await leave(true)).field.blur).not.toHaveBeenCalled();
    });

    it("takes the selection out of it, where Safari would go on typing", async () => {
      expect((await leave()).selection.removeAllRanges).toHaveBeenCalledTimes(1);
      expect((await leave(true)).selection.removeAllRanges).not.toHaveBeenCalled();
    });

    it("closes its menus", async () => {
      const { text } = await leave();
      expect(vi.mocked(closeSuggestions).mock.calls).toEqual([[text]]);
    });

    it("refuses the browser's own undo and redo in it until it is shown again", async () => {
      const listen = vi.spyOn(Object.getPrototypeOf(shown), "addEventListener" as never) as ReturnType<typeof vi.fn>;
      const { text } = await leave();
      const at = listen.mock.calls.findIndex(([type]) => type === "beforeinput");
      expect((listen.mock.contexts[at] as TinyNode).contains(text)).toBe(true);
      const refused = (inputType: string, target = text) => {
        const event = { inputType, target, preventDefault: vi.fn() };
        listen.mock.calls[at]![1](event);
        return event.preventDefault.mock.calls.length > 0;
      };
      expect([refused("historyUndo"), refused("historyRedo"), refused("insertText")]).toEqual([true, true, false]);
      // A field on the open tab has its own.
      expect(refused("historyUndo", cellAt("main", "state"))).toBe(false);
      await press("Report");
      expect(refused("historyUndo")).toBe(false);
      listen.mockRestore();
    });
  });

  it("offers no tab that has only sections nothing draws", async () => {
    const kind = "of a newer version";
    const unseen = tab("x", "Unseen", [plain(kind)]);
    await start("/page/p", tabbed(report, unseen, work));
    expect(names()).toEqual(["*Report", "Work"]);
    // Asked for by its address too; it is stored all the same, and offered once it has something else.
    await visit("/page/p?tab=x");
    expect(names()).toEqual(["*Report", "Work"]);
    await save(tabbed(report, { ...unseen, side: [plain("backlinks")] }, work));
    expect(names()).toEqual(["*Report", "Unseen", "Work"]);
    // Properties that no section lists don't go to it either, where it has an empty list of them.
    const kindOf = { id: "kind", name: "kind", type: "select", config: {}, position: 9 } as DatabaseProperty;
    client.setQueryData(rowKey("p"), { ...cells({ kind: "task" }), properties: [...properties, kindOf] });
    const never = { ...list("Never", "due"), when: { propertyId: "kind", isAnyOf: ["bug"] } };
    await save(tabbed(report, tab("w", "Work", [list("Plan", "state", "kind")]), { ...unseen, main: [never, plain(kind)] }));
    expect(names()).toEqual(["*Report", "Work"]);
    await press("Work");
    expect(shown.having("data-hidden-properties").length).toBe(1);
  });

  it("offers a tab with only the files, whose address opens it at once, and gives it what is pasted there", async () => {
    const papers = tab("p", "Papers", [plain("files")]);
    await start("/page/p?tab=p", tabbed(report, papers, work));
    expect([names(), under(), address.path]).toEqual([["Report", "*Papers", "Work"], ["whole files alone"], "?tab=p"]);
    await press("Report");
    expect(under()).toEqual(["main notes", "TEXT"]);
    // Beside the text a picture that is pasted is for the text.
    await save(tabbed({ ...report, side: [plain("files")] }, work));
    expect(under()).toEqual(["main notes", "TEXT", "whole files"]);
  });

  it("puts every tab on paper, one after the other under its name, and the text once", async () => {
    await start("/page/p?tab=d", tabbed(work, report, talk));
    const [, text] = lasting();
    Object.assign(document.documentElement, { dataset: {}, classList: { contains: () => false, remove() {}, add() {} } });
    await act(async () => void window.dispatchEvent(new Event("beforeprint")));
    const sheets = shown.all().flatMap((node) => ("data-print-tab" in node.attributes ? [node.textContent] : []));
    expect(sheets).toEqual(["Work", "Report", "Discussion"]);
    expect(order().slice(3)).toEqual(["main state", "side due", "main notes", "TEXT", "comments", "backlinks"]);
    expect([lasting()[1], text!.moves]).toEqual([text, 1]);
    await act(async () => void window.dispatchEvent(new Event("afterprint")));
    expect([names(), under(), text!.moves]).toEqual([["Work", "Report", "*Discussion"], ["comments", "backlinks"], 1]);
  });

  it("prints a tab with the comments alone only when one of them is open", async () => {
    Object.assign(document.documentElement, { dataset: {}, classList: { contains: () => false, remove() {}, add() {} } });
    const sheets = async (...threads: object[]) => {
      client.setQueryData(["comments", "p"], threads);
      await start("/page/p?tab=r", tabbed(work, report, tab("d", "Discussion", [plain("comments")])));
      await act(async () => void (await drawn()));
      await act(async () => void window.dispatchEvent(new Event("beforeprint")));
      const printed = shown.having("data-print-tab").map(({ textContent }) => textContent);
      await act(async () => void window.dispatchEvent(new Event("afterprint")));
      return printed;
    };
    const resolved = { id: "r", resolvedAt: "2026-12-30T11:00:00Z", comments: [] };
    expect(await sheets(resolved)).toEqual(["Work", "Report"]);
    expect(await sheets(resolved, { ...resolved, id: "o", resolvedAt: null })).toEqual(["Work", "Report", "Discussion"]);
  });

  it("shows nothing before the cells where they decide which tabs there are, and the tab asked for with them", async () => {
    const some = tabbed(report, tab("w", "Work", [{ ...list("Plan", "state"), items: [{ propertyId: "state", show: "filled" }] }]));
    await visit("/page/p?tab=w");
    await answer("/pages/p", { page: detail, presentation: { version: 9, document: some } });
    expect(seen()).toEqual([]);
    await answer("/databases/db/rows/p", cells({ state: "open" }));
    expect([names(), under(), address.path]).toEqual([["Report", "*Work"], ["main state", "main due"], "?tab=w"]);
  });

  it("opens the tab asked for where the cells decide which layout the page has", async () => {
    const kind = { id: "kind", name: "kind", type: "select", config: {}, position: 9 } as DatabaseProperty;
    const [{ tabs }] = tabbed(report, work).layouts as [PresentationLayout];
    const rest = tabbed(talk).layouts[0]!;
    const layouts = [{ id: "bugs", name: "", when: { propertyId: "kind", isAnyOf: ["bug"] }, tabs }, rest] as PresentationLayout[];
    await visit("/page/p?tab=w");
    await answer("/pages/p", { page: detail, presentation: { version: 9, document: { format: 1, layouts, properties: {} } } });
    await answer("/databases/db/rows/p", { ...cells({ kind: "bug" }), properties: [...properties, kind] });
    expect([names(), address.path]).toEqual([["Report", "*Work"], "?tab=w"]);
  });
});
