// The page of a row with a header and two columns, as people have it open while somebody else arranges it: what is being
// edited stays where it is, in whichever place that is, and the title and the text are never drawn anew.
import type { DatabaseProperty, PageDetail } from "@nibloft/shared";
import type { LayoutHeader, PresentationDocument, PresentationLayout } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rowKey, type RowData } from "../src/database/hooks";
import { keepPresentation } from "../src/database/presentation";
import { keys } from "../src/lib/queries";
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
vi.mock("../src/comments/CommentsPanel", () => ({ CommentsPanel: () => null }));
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
const visit = () =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/page/p"]}>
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
  const main = ["title notes", "title state", "main state", "TEXT", "backlinks", "side due", "side notes"];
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
    expect(order()).toEqual([...above, ...main.slice(2)]);
  }
  await save(null);
  expect(order()).toEqual(["cover", "icon", "TITLE", ...ids.map((id) => `main ${id}`), "TEXT", "backlinks"]);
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
  expect(before).toEqual(["cover", "icon", "TITLE", "title notes", "main state", "TEXT", "backlinks", "side due", "side notes"]);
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
  expect(order()).toEqual(["cover", "TITLE", "title due", "main due", "main notes", "TEXT", "backlinks", "side state"]);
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
  const whole = ["cover", "icon beside", "TITLE", "title notes", "main state", "TEXT", "backlinks", "side due", "side notes"];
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
    expect(seen()).toEqual(["cover", "icon", "TITLE", ...[...ids, "kind"].map((id) => `main ${id}`), "TEXT", "backlinks"]);
  });

  it("shows nothing before the cells where they decide whether there is a side column, which makes the page wider", async () => {
    await visit();
    const document = arranged();
    for (const item of (document.layouts[0]!.tabs[0]!.side[0] as unknown as { items: { show: string }[] }).items) item.show = "filled";
    await answer("/pages/p", { page: detail, presentation: { version: 4, document } });
    expect(seen()).toEqual([]);
    await answer(row, cells({ due: "x" }));
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "main state", "TEXT", "backlinks", "side due"]);
  });

  it("shows the text at once for a row that hides its properties", async () => {
    await visit();
    await answer("/pages/p", { page: { ...detail, propertiesView: "hidden" }, presentation: { version: 4, document: arranged() } });
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "TEXT", "backlinks"]);
  });

  it("waits for nothing without an arrangement", async () => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version: 0, document: null } });
    expect(seen()).toEqual(["cover", "icon", "TITLE", "TEXT", "backlinks"]);
  });

  it("shows the text when the cells can't be read", async () => {
    await visit();
    await answer("/pages/p", { page: detail, presentation: { version: 4, document: arranged() } });
    await act(async () => {
      server.answers.get(row)!(Promise.reject(new Error("busy")));
      await drawn();
    });
    expect(seen()).toEqual(["cover", "icon beside", "TITLE", "TEXT", "backlinks"]);
  });
});
