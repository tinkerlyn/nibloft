import type { PageDetail } from "@nibloft/shared";
import { presentationDocumentSchema, type PresentationLayout, type PresentationSection } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentLayout, hasSideColumn, LayoutSlots, STANDARD_DOCUMENT, STANDARD_SURFACE, type LayoutParts } from "../src/components/LayoutSlots";
import { useFoldedSections } from "../src/database/PropertySections";
import { PageEditor } from "../src/editor/PageEditor";
import { keys } from "../src/lib/queries";
import { SurfaceFrame } from "../src/page-types/SurfaceFrame";
import { PagePage } from "../src/pages/PagePage";
import type { TinyNode } from "./tinyDom";

type Kinds = readonly { kind: string }[];

const { pool } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  return { pool: { opened: 0, closed: 0, paper: false } };
});
vi.mock("../src/lib/print", async (original) => ({ ...(await original<object>()), usePrinting: () => pool.paper }));

// The connection of the text: the real editor asks for it when it is mounted, and gives it back when it is taken away.
vi.mock("../src/editor/document-pool", () => ({
  acquire: () => (pool.opened++, { doc: {}, provider: {} }),
  release: () => void pool.closed++,
}));
vi.mock("../src/editor/collabStatus", async (original) => ({ ...(await original<object>()), watchCollab: () => ({ stop() {} }) }));
vi.mock("../src/editor/authorized-collab", () => ({ useDocumentEditing: () => ({ editing: true, local: null }) }));
// Its lines stand for the text until the plugins are known, which they never are here.
vi.mock("../src/plugins/registry", async (original) => ({ ...(await original<object>()), usePlugins: () => ({}) }));
vi.mock("../src/lib/session", async (original) => {
  const user = { id: "me", name: "Me" };
  return { ...(await original<object>()), useSession: () => ({ user }), getSessionUser: () => user };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy() {} }));
vi.mock("../src/lib/open-resource", async (original) => ({ ...(await original<object>()), useOpenResource() {} }));
vi.mock("../src/lib/visit", () => ({ useVisit() {} }));
vi.mock("../src/lib/prefetch", () => ({}));
// The parts, by name.
vi.mock("../src/database/RowProperties", async (original) => {
  const RowProperties = ({ sections }: { sections: Kinds }) => <i data-part={sections.map(({ kind }) => kind).join("+")} />;
  return { ...(await original<object>()), RowProperties, RowPropertyList: RowProperties };
});
vi.mock("../src/components/Backlinks", () => ({ Backlinks: () => <i data-part="backlinks" /> }));
vi.mock("../src/components/Activity", () => ({ Activity: ({ whole }: { whole: boolean }) => <i data-part={whole ? "whole activity" : "activity"} /> }));
vi.mock("../src/components/Files", () => ({
  usePageUploads: () => ({}),
  Files: ({ whole, alone }: { whole: boolean; alone: boolean }) => <i data-part={`${whole ? "whole " : ""}files${alone ? " alone" : ""}`} />,
}));
vi.mock("../src/comments/CommentsPanel", async () => ({
  CommentDraftsContext: (await import("react")).createContext(null),
  CommentsPanel: () => <i data-part="comments" />,
}));
vi.mock("../src/components/PageFrame", async (original) => ({ ...(await original<object>()), PageTrail: () => null }));
vi.mock("../src/components/IconPicker", () => ({ IconPicker: () => null }));
vi.mock("../src/components/PageCover", () => ({ PageCover: () => null, AddCoverButton: () => null }));
vi.mock("../src/components/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("../src/components/SyncStatus", () => ({ SyncStatus: () => null }));
vi.mock("../src/components/EditedAt", () => ({ EditedAt: () => null }));
vi.mock("../src/components/SidebarLayout", () => ({ MenuButton: () => null }));

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(() => {
  Object.assign(pool, { opened: 0, closed: 0, paper: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: () => new Promise(() => {}) } } });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(() => act(() => root.unmount()));
const draw = (node: ReactNode, path = "/page/p") =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
      </QueryClientProvider>,
    ),
  );
/** The parts and the text's place, in the order of the page. */
const order = () => shown.all().flatMap(({ attributes: a }) => a["data-part"] ?? ("data-text-place" in a ? ("hidden" in a ? "(text)" : "text") : []));
const place = () => shown.having("data-text-place")[0]!;

const page = (more: Partial<PageDetail> = {}) =>
  ({
    id: "p",
    workspaceId: "w",
    parentId: "db",
    kind: "row",
    pageType: "document",
    title: "Item",
    role: "editor",
    breadcrumb: [],
    icon: null,
    cover: null,
    locked: false,
    ...more,
  }) as PageDetail;
const section = (id: string, kind = id) => ({ id, kind, title: "", folded: false, ...(kind === "properties" && { items: [] }) }) as PresentationSection;
const tab = (id: string, main: string[], side: string[] = []) => ({
  id,
  name: id,
  main: main.map((name) => section(name)),
  side: side.map((name) => section(name)),
});
const layout = (...tabs: PresentationLayout["tabs"]): PresentationLayout => ({ id: "own", name: "", tabs });

const row = (sections: readonly PresentationSection[]) => <i data-part={sections.map(({ kind }) => kind).join("+")} />;
const parts: LayoutParts = {
  properties: row,
  links: row,
  backlinks: () => <i data-part="backlinks" />,
  comments: () => <i data-part="comments" />,
  files: () => <i data-part="files" />,
  activity: () => <i data-part="activity" />,
};

it("has standard layouts that could be stored as they are", () => {
  for (const standard of [STANDARD_DOCUMENT, STANDARD_SURFACE])
    expect(presentationDocumentSchema.safeParse({ format: 1, layouts: [standard], properties: {} }).success).toBe(true);
});

it("arranges a document and a page that fills the window as they always were", async () => {
  const open = async (more: Partial<PageDetail>) => {
    client.setQueryData(keys.page("p"), page(more));
    await draw(
      <Routes>
        <Route path="/page/:id" element={<PagePage />} />
      </Routes>,
    );
    return order();
  };
  expect(await open({})).toEqual(["properties+links", "text", "backlinks", "activity"]);
  // Pages that are no items have none, nor has a template of them.
  expect(await open({ template: true })).toEqual(["properties+links", "text", "backlinks"]);
  expect(await open({ kind: "page", parentId: null })).toEqual(["text", "backlinks"]);
  expect(await open({ kind: "page", parentId: null, home: true })).toEqual(["text"]);
});

it("keeps the body of a page that fills the window where it is, with and without the details", async () => {
  const frame = (expanded: boolean, more: Partial<PageDetail> = {}) =>
    draw(
      <SurfaceFrame page={page({ pageType: "whiteboard", ...more })} defaultExpanded={expanded} toolbar={<b />}>
        board
      </SurfaceFrame>,
    );
  await frame(false);
  // Nothing of the details is asked for before they are opened.
  expect(order()).toEqual(["text"]);
  const body = place();
  await frame(true);
  expect(order()).toEqual(["properties+links", "backlinks", "comments", "activity", "text"]);
  await frame(true, { kind: "page", parentId: null, title: "Renamed" });
  expect(order()).toEqual(["backlinks", "comments", "text"]);
  expect([place() === body, body.moves]).toEqual([true, 1]);
});

it("keeps what is open in a section when the layout around it changes, and gives it to no other section", async () => {
  let mounted = 0;
  const Part = ({ name }: { name: string }) => {
    const [nth] = useState(() => ++mounted);
    return <i data-part={`${name} ${nth}`} />;
  };
  const named = (sections: readonly PresentationSection[]) => <Part name={sections.map(({ id }) => id).join("+")} />;
  const all: LayoutParts = { properties: named, links: named, view: named, plugin: named, comments: named };
  const view = (id: string) => ({ ...section(id, "view"), databaseId: "db", viewId: id }) as PresentationSection;
  const plugin = (id: string) => ({ ...section(id, "plugin"), pluginId: "jira", name: id, fallback: "" }) as PresentationSection;
  const show = async (...main: PresentationSection[]) => {
    mounted = 0;
    await draw(<LayoutSlots layout={layout({ id: "t", name: "", main, side: [] })} parts={all} text={null} />);
    return order().filter((name) => name !== "text");
  };
  const [properties, links, comments] = [section("properties"), section("links"), section("comments")];
  // Properties and links are one block, whichever is first or missing. Views stand alone, though one part draws them all.
  expect(await show(properties, links, view("A"), view("B"))).toEqual(["properties+links 1", "A 2", "B 3"]);
  expect(await show(links, properties, view("B"), view("A"))).toEqual(["links+properties 1", "B 3", "A 2"]);
  expect(await show(links, comments, view("B"))).toEqual(["links 1", "comments 1", "B 3"]);
  expect(await show(view("B"))).toEqual(["B 3"]);
  // Another view, or another section of a plugin, is another section.
  expect(await show(view("C"), plugin("one"))).toEqual(["C 1", "one 2"]);
  expect(await show(plugin("two"))).toEqual(["two 1"]);
});

it("remembers what was folded in each of two columns with properties", async () => {
  let stored: string | null = JSON.stringify({ left: true });
  vi.stubGlobal("localStorage", { getItem: () => stored, setItem: (_: string, value: string) => void (stored = value) });
  const fold: ReturnType<typeof useFoldedSections>[1][] = [];
  const Column = ({ nth }: { nth: number }) => ((fold[nth] = useFoldedSections("db")[1]), null);
  await draw([<Column key="0" nth={0} />, <Column key="1" nth={1} />]);
  act(() => fold[0]!("left", false));
  act(() => fold[1]!("right", true));
  expect(JSON.parse(stored)).toEqual({ left: false, right: true });
});

it("takes the page of a document from the stored layout, with what one made for properties alone doesn't name", () => {
  const list = (id: string) => ({ ...section(id, "properties"), title: id });
  const stored = (main: PresentationSection[], side: PresentationSection[]) => layout({ id: "t", name: "", main, side });
  const columns = (from: PresentationLayout | null) => {
    const [tab] = documentLayout(from).tabs;
    return [tab!.main, tab!.side].map((sections) => sections.map(({ id, kind }) => (kind === "properties" ? id : `(${kind})`)));
  };
  expect(documentLayout(null)).toBe(STANDARD_DOCUMENT);
  // As version 0.5.0 stored them.
  expect(columns(stored([list("a"), list("b")], []))).toEqual([["a", "b", "(links)", "(text)", "(backlinks)", "(activity)"], []]);
  expect(hasSideColumn(STANDARD_DOCUMENT)).toBe(false);
  expect(columns(stored([list("a")], [list("b")]))).toEqual([["a", "(links)", "(text)", "(backlinks)", "(activity)"], ["b"]]);
  expect(columns(stored([list("a")], [list("b"), section("links")]))).toEqual([
    ["a", "(text)", "(backlinks)", "(activity)"],
    ["b", "(links)"],
  ]);
  // Only the links beside it: what no section lists needs one to stand with.
  expect(columns(stored([], [section("links")]))).toEqual([["properties", "(text)", "(backlinks)", "(activity)"], ["(links)"]]);
  expect(columns(stored([], [list("b")]))).toEqual([["(links)", "(text)", "(backlinks)", "(activity)"], ["b"]]);
  // One that names the text says all of it: what it leaves out isn't on the page.
  expect(columns(stored([section("text"), list("a")], [section("comments")]))).toEqual([["(text)", "a"], ["(comments)"]]);
  // Those whose condition doesn't hold for the row, by their ids.
  const [tab] = documentLayout(stored([list("a"), section("text")], [section("comments"), section("links")]), ["comments"]).tabs;
  expect(tab!.side.map(({ kind }) => kind)).toEqual(["links"]);
});

it("makes columns with a class alone: the side one stays after the main one, and the text where it is", async () => {
  const [plain, side] = [layout(tab("a", ["properties", "links", "text", "backlinks"])), layout(tab("a", ["properties", "text", "backlinks"], ["links"]))];
  const classes = () => shown.having("data-layout")[0]!.attributes["class"];
  const show = (now: PresentationLayout, frame?: (sections: ReactNode) => ReactNode) =>
    draw(<LayoutSlots layout={now} parts={parts} text="text" className="own" frame={frame} />);
  await show(plain);
  const text = place();
  expect(classes()).toBe("own");
  await show(side);
  expect([classes(), order()]).toEqual(["own nt-columns", ["properties", "text", "backlinks", "links"]]);
  expect(shown.having("data-layout-column").map(({ attributes }) => attributes["data-layout-column"])).toEqual(["main", "main", "side"]);
  await show(plain);
  expect([classes(), place() === text, text.moves]).toEqual(["own", true, 1]);
  // Details above a body that fills the window have one column.
  await show(side, (sections) => sections);
  expect(classes()).toBe("own");
  // A tab without a side column, beside one that has it: the main column stays as wide as there.
  const tabs = layout(tab("a", ["text"]), tab("b", ["properties"], ["links"]));
  await draw(<LayoutSlots layout={tabs} tab="a" keepSide parts={parts} text="text" className="own" />);
  expect([classes(), order()]).toEqual(["own nt-columns nt-columns-kept", ["text"]]);
});

it("prints no tab without anything for the paper, and no name where one is left", async () => {
  const log = tab("log", ["files", "activity"]);
  const headings = () => shown.having("data-print-tab").map(({ textContent }) => textContent);
  const show = (now: PresentationLayout, prints?: (section: PresentationSection) => boolean) =>
    draw(<LayoutSlots layout={now} tab="log" parts={parts} text="text" prints={prints} />);
  pool.paper = true;
  await show(layout(tab("report", ["text"]), tab("talk", ["comments"]), log));
  expect(headings()).toEqual(["report", "talk"]);
  await show(layout(tab("report", ["text"]), tab("talk", ["comments"]), log), ({ kind }) => kind !== "comments");
  expect([headings(), order()]).toEqual([[], ["(text)"]]);
});

it("mounts the editor once and leaves it connected in one place, whatever the layout around it becomes", async () => {
  const text = <PageEditor page={page()} opened={0} canEdit />;
  const show = (now: PresentationLayout, open?: string) => draw(<LayoutSlots layout={now} tab={open} parts={parts} text={text} />);
  await show(STANDARD_DOCUMENT);
  const [first, parent] = [place(), place().parentNode];
  const [bug, work] = [tab("bug", ["properties", "text", "comments"], ["links"]), tab("work", ["backlinks"], ["links"])];
  const steps: [PresentationLayout, string | undefined, string[]][] = [
    // Sections change sides, come and go.
    [layout(tab("a", ["backlinks", "properties", "links", "text"])), undefined, ["backlinks", "properties+links", "text"]],
    [layout(tab("a", ["text", "links", "properties", "backlinks"])), undefined, ["text", "links+properties", "backlinks"]],
    [layout(tab("a", ["text"])), undefined, ["text"]],
    // A side column, below the main one; then tabs.
    [layout(bug, work), "bug", ["properties", "text", "comments", "links"]],
    [layout(bug, work), "work", ["backlinks", "(text)", "links"]],
    [layout(bug, work), "gone", ["properties", "text", "comments", "links"]],
    // The text in the side column.
    [layout(tab("a", ["properties"], ["links", "text", "comments"])), undefined, ["properties", "links", "text", "comments"]],
    // A layout that doesn't name the text, as those saved for properties alone; one with a kind that isn't known.
    [layout(tab("a", ["properties"]), work), undefined, ["properties", "text"]],
    [layout(tab("a", ["constructor", "text", "view"])), undefined, ["text"]],
    [layout(tab("a", ["files", "text"])), undefined, ["files", "text"]],
    [STANDARD_DOCUMENT, undefined, ["properties+links", "text", "backlinks", "activity"]],
  ];
  for (const [now, open, expected] of steps) {
    await show(now, open);
    expect(order()).toEqual(expected);
    expect([place() === first, first.parentNode === parent, first.moves]).toEqual([true, true, 1]);
  }
  // On paper, from the tab without the text: all tabs in their order, each under its name, and the text once.
  const third = tab("talk", ["comments"]);
  await show(layout(work, bug, third), "talk");
  expect(order()).toEqual(["comments", "(text)"]);
  pool.paper = true;
  await show(layout(work, bug, third), "talk");
  // Hidden for React all the same: the print rules of index.css show it.
  expect(order()).toEqual(["backlinks", "links", "properties", "(text)", "comments", "links", "comments"]);
  expect(shown.having("data-print-tab").map(({ textContent }) => textContent)).toEqual(["work", "bug", "talk"]);
  pool.paper = false;
  await show(layout(work, bug, third), "talk");
  expect(order()).toEqual(["comments", "(text)"]);
  expect([place() === first, first.parentNode === parent, first.moves]).toEqual([true, true, 1]);
  expect(pool).toMatchObject({ opened: 1, closed: 0 });
  await draw(null);
  expect(pool).toMatchObject({ opened: 1, closed: 1 });
});
