import { beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { button, buttonStarting, entries, flat, growsWithText, mount, resetUi, t, tap, tree, ui, visibleButtons } from "./discovery-harness";
import { GraphScreen } from "../../src/graph/GraphScreen";
import { LibraryScreen } from "../../src/library/LibraryScreen";
import type { DiscoveryPage, DiscoveryReplica, GraphLink } from "../../src/library/replica";

beforeEach(resetUi);

const page = (id: string, title: string, extra: Partial<DiscoveryPage> = {}): DiscoveryPage => ({
  id,
  title,
  icon: null,
  parentId: null,
  workspaceId: "study",
  kind: "page",
  pageType: "document",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
  createdByName: "Ada",
  updatedByName: "Ada",
  workspaceName: "Study",
  workspaceKind: "shared",
  downloaded: 1,
  ...extra,
});
const pages = [
  page("algebra", "Algebra", { updatedAt: "2026-12-12T10:00:00.000Z" }),
  page("calculus", "Calculus", { parentId: "algebra", createdAt: "2026-11-01T10:00:00.000Z", downloaded: 0 }),
  page("books", "Books", { kind: "database", pageType: null, workspaceId: "home", workspaceName: "Home" }),
  page("zebra", "Zebra", { createdByName: null, workspaceId: "home", workspaceName: "Home" }),
  page("blank", "   ", { workspaceId: "home", workspaceName: "Home" }),
];

function source(
  list: readonly DiscoveryPage[],
  {
    metadata = true,
    links = [] as GraphLink[],
    serverLinks = true,
    status = "ready" as "ready" | "updating" | "unavailable",
    notice = undefined as "updating" | "failed" | undefined,
  } = {},
) {
  const graphLinks = vi.fn(async (id: string, offset: number, children: boolean) => {
    const rows = links.filter((link) => (link.source === id || link.target === id) && (children || link.kind !== "child"));
    return { status: "ready", rows: rows.slice(offset, offset + 8), next: rows.length > offset + 8 ? offset + 8 : null, linkNotice: notice };
  });
  const replica = {
    subscribe: () => () => {},
    subscribeCatalog: () => () => {},
    catalog: async () => (status === "ready" ? { status, pages: [...list], metadata } : { status, pages: [] }),
    graphLinks,
    supportsServerLinks: () => serverLinks,
    retryLinks: vi.fn(),
  };
  return { replica: replica as unknown as DiscoveryReplica, graphLinks, retry: replica.retryLinks };
}

const widths = [320, 375, 768, 1024];
const sizes = [
  { scale: 1, name: "default" },
  { scale: 3.571, name: "largest accessibility" },
] as const;
const languages = ["en", "fr", "de"] as const;

const sheet = () => ui.sheet.mock.lastCall!;
async function choose(view: ReturnType<typeof mount>, label: string, option: string) {
  await act(async () => button(label).onPress!());
  const [config, done] = sheet();
  expect(config.options.at(-1)).toBe(t("common.cancel"));
  expect(config.cancelButtonIndex).toBe(config.options.length - 1);
  expect(config.title).toBe(label);
  expect(config.userInterfaceStyle).toBe(ui.scheme);
  done(config.options.indexOf(option));
  await view.refresh();
}
const resize = async (view: ReturnType<typeof mount>, width: number) => {
  await act(async () => entries("list")[0]!.props.onLayout!({ nativeEvent: { layout: { width } } }));
  await view.refresh();
};
const type = async (view: ReturnType<typeof mount>, text: string) => {
  await act(async () => entries("field")[0]!.props.onInput!({ nativeEvent: { text } }));
  await view.refresh();
};

it.each(["light", "dark"] as const)("lists every library row with a spoken title, kind, place, author and date in %s mode", async (scheme) => {
  ui.scheme = scheme;
  const open = vi.fn();
  const view = mount();
  await view.render(<LibraryScreen source={source(pages).replica} open={open} />);
  expect(tree()).toEqual([
    "header: All pages",
    "text: 5 pages and databases",
    "search: Search by title",
    "button: Kind = Pages and databases",
    "button: Space = All spaces",
    "button: Sort = Last edited",
    "button: Algebra, Document, Study, Created by Ada, Dec 12, 2026",
    "button: Calculus, Document, Study / Algebra, Created by Ada, Dec 10, 2026, Not downloaded",
    "button: Books, Database, Home, Created by Ada, Dec 10, 2026",
    "button: Zebra, Document, Home, Created by —, Dec 10, 2026",
    "button: Untitled, Document, Home, Created by Ada, Dec 10, 2026",
  ]);
  const colorsUsed = entries("text").map(({ props }) => flat(props.style).color);
  expect(new Set(colorsUsed).size).toBe(2);
  expect(entries("button").every(({ props }) => !props.accessibilityState?.selected)).toBe(true);
  buttonStarting("Calculus,")!.onPress!();
  expect(open).toHaveBeenCalledExactlyOnceWith("calculus");
  expect(growsWithText()).toEqual([]);
});

it("uses a different text colour in dark mode than in light mode", async () => {
  const view = mount();
  const replica = source(pages).replica;
  await view.render(<LibraryScreen source={replica} open={vi.fn()} />);
  const light = entries("text").map(({ props }) => flat(props.style).color);
  ui.scheme = "dark";
  await view.render(<LibraryScreen source={replica} open={vi.fn()} />);
  const dark = entries("text").map(({ props }) => flat(props.style).color);
  expect(light).toHaveLength(dark.length);
  expect(light.every((color, index) => color !== dark[index])).toBe(true);
});

const rows = () =>
  visibleButtons()
    .filter(({ props }) => !props.accessibilityValue)
    .map(({ props }) => props.accessibilityLabel!);

it("labels every sort and filter control, shows its current value, and orders and filters the rows", async () => {
  const view = mount();
  await view.render(<LibraryScreen source={source(pages).replica} open={vi.fn()} />);
  await act(async () => button("Sort").onPress!());
  expect(sheet()[0].options).toEqual(["Last edited", "Title", "Newest first", "Cancel"]);
  await choose(view, "Sort", "Title");
  expect(button("Sort").accessibilityValue).toEqual({ text: "Title" });
  expect(rows().map((label) => label.split(",")[0])).toEqual(["Algebra", "Books", "Calculus", "Untitled", "Zebra"]);
  await choose(view, "Sort", "Newest first");
  expect(rows().at(-1)).toBe("Calculus, Document, Study / Algebra, Created by Ada, Nov 1, 2026, Not downloaded");
  await choose(view, "Kind", "Databases");
  expect(rows()).toEqual(["Books, Database, Home, Created by Ada, Dec 1, 2026"]);
  await choose(view, "Kind", "Pages");
  expect(rows().some((label) => label.startsWith("Books"))).toBe(false);
  await choose(view, "Space", "Study");
  expect(rows().map((label) => label.split(",")[0])).toEqual(["Algebra", "Calculus"]);
  expect(button("Space").accessibilityValue).toEqual({ text: "Study" });
  await type(view, "zzz");
  expect(tree().slice(-1)).toEqual(["text: No page found."]);
  expect(growsWithText()).toEqual([]);
});

it("offers no 'Last edited' sort and no author until the catalog carries them, and hides Space for one space", async () => {
  const view = mount();
  await view.render(<LibraryScreen source={source([page("a", "Alpha"), page("b", "Beta")], { metadata: false }).replica} open={vi.fn()} />);
  expect(
    tree()
      .filter((line) => line.startsWith("button: "))
      .map((line) => line.replace(/ = .*/, "")),
  ).toEqual(["button: Kind", "button: Sort", "button: Alpha, Document, Study", "button: Beta, Document, Study"]);
  expect(button("Sort").accessibilityValue).toEqual({ text: "Title" });
  await act(async () => button("Sort").onPress!());
  expect(sheet()[0].options).toEqual(["Title", "Newest first", "Cancel"]);
});

it("says why the list is empty: no source, loading, updating, unavailable, a failed read and no match", async () => {
  const failing = { ...source(pages).replica, catalog: async () => Promise.reject(new Error("read")) } as unknown as DiscoveryReplica;
  const never = { ...source(pages).replica, catalog: () => new Promise(() => {}) } as unknown as DiscoveryReplica;
  const view = mount();
  for (const [replica, message] of [
    [undefined, "Not available yet"],
    [never, "Loading…"],
    [source([], { status: "updating" }).replica, "Search is updating"],
    [source([], { status: "unavailable" }).replica, "Not available yet"],
    [failing, "Couldn’t load this list. Try again."],
    [source([]).replica, "No page found."],
  ] as const) {
    await view.render(<LibraryScreen source={replica} open={vi.fn()} />);
    expect(rows()).toEqual([]);
    expect(tree().slice(-1)).toEqual(["text: " + message]);
  }
});

it("keeps the author in its own column only when the window is wide enough for the text size", async () => {
  const view = mount();
  await view.render(<LibraryScreen source={source(pages).replica} open={vi.fn()} />);
  await resize(view, 1024);
  expect(rows()[0]).toBe("Algebra, Document, Created by Ada, Study, Dec 12, 2026");
  expect(entries("text").some(({ props }) => props.children === "Ada")).toBe(true);
  await resize(view, 375);
  expect(rows()[0]).toBe("Algebra, Document, Study, Created by Ada, Dec 12, 2026");
  expect(entries("text").some(({ props }) => props.children === "Ada")).toBe(false);
  ui.scale = 3.571;
  await resize(view, 1024);
  expect(rows()[0]).toBe("Algebra, Document, Study, Created by Ada, Dec 12, 2026");
});

it.each(languages.flatMap((locale) => sizes.flatMap(({ scale, name }) => widths.map((width) => ({ locale, scale, name, width })))))(
  "Library at $width points, $name text size, $locale: every control and row is labelled, at least 44 points and free to grow",
  async ({ locale, scale, width }) => {
    ui.locale = locale;
    ui.scale = scale;
    const view = mount();
    await view.render(<LibraryScreen source={source(pages).replica} open={vi.fn()} />);
    await resize(view, width);
    expect(growsWithText()).toEqual([]);
    const headings = entries("text").filter(({ props }) => props.accessibilityRole === "header");
    expect(headings.map(({ props }) => props.children)).toEqual([t("library.title")]);
    expect(entries("field")[0]!.props.prompt).toBe(t("library.search"));
    expect(flat(entries("field")[0]!.props.style).minHeight).toBe(Math.max(44, 28 * scale));
    const controls = visibleButtons().filter(({ props }) => props.accessibilityValue);
    expect(controls.map(({ props }) => [props.accessibilityLabel, props.accessibilityValue!.text])).toEqual([
      [t("library.kind"), t("library.allKinds")],
      [t("library.space"), t("library.allSpaces")],
      [t("library.sort"), t("library.sortUpdated")],
    ]);
    expect(rows()).toHaveLength(pages.length);
    for (const label of [...rows(), ...controls.flatMap(({ props }) => [props.accessibilityLabel!, props.accessibilityValue!.text])]) {
      expect(label).toMatch(/\S/);
      expect(label).not.toMatch(/^[a-z]+\.[a-zA-Z.]+$/);
    }
    expect(new Set(rows()).size).toBe(rows().length);
    expect(rows().map((label) => label.split(", ")[0])).toEqual(["Algebra", "Calculus", "Books", "Zebra", t("common.untitled")]);
    expect(rows()[1]).toContain(t("mobileSidebar.notDownloaded"));
    expect(rows()[2]).toContain(t("common.database"));
    // Controls and details wrap onto further lines instead of overflowing a narrow window.
    expect(entries("view").some(({ props }) => flat(props.style).flexWrap === "wrap")).toBe(true);
    for (const { props } of visibleButtons()) expect(flat(props.style).maxWidth ?? "100%").toBe("100%");
  },
);

const link = (source: string, target: string, kind: GraphLink["kind"] = "link"): GraphLink => ({ source, target, kind });
const edges = [link("algebra", "calculus", "child"), link("algebra", "books"), link("zebra", "algebra"), link("blank", "algebra")];
const graphSource = (options = {}) => source(pages, { links: edges, ...options });

it.each(["light", "dark"] as const)("Graph lists every page as a node row and marks the focused one in %s mode", async (scheme) => {
  ui.scheme = scheme;
  const open = vi.fn();
  const { replica } = graphSource();
  const view = mount();
  await view.render(<GraphScreen source={replica} open={open} />);
  expect(tree()).toEqual([
    "header: Graph",
    "search: Search by title",
    "header: Algebra",
    "button: Subpages (selected)",
    "button: Open page",
    "button: Pages (selected)",
    "button: Connections",
    "header: Pages",
    "button: Algebra, Document (selected)",
    "button: Books, Database",
    "button: Calculus, Document, Not downloaded",
    "button: Untitled, Document",
    "button: Zebra, Document",
  ]);
  await tap(view, "Open page");
  expect(open).toHaveBeenCalledExactlyOnceWith("algebra");
  expect(growsWithText()).toEqual([]);
});

it("Graph hides the drawing from VoiceOver and gives every edge a labelled row in the Connections list", async () => {
  const { replica, graphLinks } = graphSource();
  const view = mount();
  await view.render(<GraphScreen source={replica} open={vi.fn()} />);
  const canvas = entries("view").find(({ props }) => props.accessibilityElementsHidden)!;
  expect(canvas.props.importantForAccessibility).toBe("no-hide-descendants");
  await act(async () => canvas.props.onLayout!({ nativeEvent: { layout: { width: 300 } } }));
  await view.refresh();
  const drawn = entries("button").filter(({ hidden }) => hidden);
  expect(drawn).toHaveLength(4);
  for (const { props } of drawn) expect([props.accessible, (props as { focusable?: boolean }).focusable]).toEqual([false, false]);
  expect(
    tree()
      .filter((line) => line.startsWith("button: "))
      .every((line) => !line.includes("undefined")),
  ).toBe(true);
  await tap(view, "Connections");
  expect(button("Connections").accessibilityState?.selected).toBe(true);
  expect(button("Pages").accessibilityState?.selected).toBe(false);
  const connections = tree().filter((line) => /^button: (Calculus|Books|Zebra|Untitled)/.test(line));
  expect(connections).toEqual([
    "button: Calculus, Document, Subpage, Not downloaded",
    "button: Books, Database, Linked from this page",
    "button: Zebra, Document, Links to this page",
    "button: Untitled, Document, Links to this page",
  ]);
  expect(connections).toHaveLength(edges.length);
  expect(new Set(connections).size).toBe(edges.length);
  // The order is the data's order, so it stays put when the list is shown again.
  await tap(view, "Pages");
  await tap(view, "Connections");
  expect(tree().filter((line) => /^button: (Calculus|Books|Zebra|Untitled)/.test(line))).toEqual(connections);
  expect(graphLinks).toHaveBeenLastCalledWith("algebra", 0, true, expect.anything());
  expect(tree().includes("header: Pages")).toBe(false);
  expect(canvas.props.accessibilityElementsHidden).toBe(true);
});

it("Graph refocuses on a chosen page, names its connections, and hides the subpage connections on request", async () => {
  const { replica, graphLinks } = graphSource();
  const view = mount();
  await view.render(<GraphScreen source={replica} open={vi.fn()} />);
  await tap(view, "Connections");
  await tap(view, "Subpages");
  expect(button("Subpages").accessibilityState?.selected).toBe(false);
  expect(graphLinks).toHaveBeenLastCalledWith("algebra", 0, false, expect.anything());
  expect(tree().filter((line) => /^button: (Calculus|Books|Zebra|Untitled)/.test(line))).toEqual([
    "button: Books, Database, Linked from this page",
    "button: Zebra, Document, Links to this page",
    "button: Untitled, Document, Links to this page",
  ]);
  await tap(view, "Pages");
  await act(async () => buttonStarting("Books,")!.onPress!());
  await view.refresh();
  expect(tree()).toContain("header: Books");
  expect(tree()).toContain("button: Books, Database (selected)");
  expect(tree().filter((line) => line.endsWith("(selected)"))).toEqual(["button: Pages (selected)", "button: Books, Database (selected)"]);
  expect(graphLinks).toHaveBeenLastCalledWith("books", 0, false, expect.anything());
  await tap(view, "Connections");
  expect(tree().filter((line) => line.includes("Linked from") || line.includes("Links to"))).toEqual(["button: Algebra, Document, Links to this page"]);
  // The search field narrows the nodes, and the arrow keys of a hardware keyboard move the focus.
  await act(async () => entries("field")[0]!.props.onCommand!({ nativeEvent: { command: "previous" } }));
  await view.refresh();
  expect(tree()).toContain("header: Algebra");
  await act(async () => entries("field")[0]!.props.onInput!({ nativeEvent: { text: "zeb" } }));
  await view.refresh();
  expect(tree()).toContain("header: Zebra");
});

it("Graph pages through more than eight connections without losing its place or order", async () => {
  const many = Array.from({ length: 10 }, (_, index) => page("p" + index, "Note " + String(index).padStart(2, "0")));
  const list = [page("hub", "Hub"), ...many];
  const { replica, graphLinks } = source(list, { links: many.map(({ id }) => link("hub", id)) });
  const view = mount();
  await view.render(<GraphScreen source={replica} open={vi.fn()} />);
  // The paging buttons belong to the connections, not to the list of pages.
  expect(visibleButtonLabels()).not.toContain("More connections");
  await tap(view, "Connections");
  const shown = () => tree().filter((line) => line.startsWith("button: Note"));
  expect(shown().map((line) => line.split(",")[0])).toEqual(many.slice(0, 8).map((_, index) => "button: Note 0" + index));
  expect(visibleButtonLabels()).toContain("More connections");
  expect(visibleButtonLabels()).not.toContain("Previous connections");
  // "More connections" comes after the connections it loads, not before them.
  const lines = tree();
  expect(lines.findIndex((line) => line.startsWith("button: More connections"))).toBeGreaterThan(lines.findLastIndex((line) => line.startsWith("button: Note")));
  await tap(view, "More connections");
  expect(graphLinks).toHaveBeenLastCalledWith("hub", 8, true, expect.anything());
  expect(shown().map((line) => line.split(",")[0])).toEqual(["button: Note 08", "button: Note 09"]);
  expect(visibleButtonLabels()).toContain("Previous connections");
  expect(visibleButtonLabels()).not.toContain("More connections");
  await tap(view, "Previous connections");
  expect(shown()).toHaveLength(8);
});
const visibleButtonLabels = () => visibleButtons().map(({ props }) => props.accessibilityLabel);

it("Graph explains an empty, unavailable, updating or failed state in words, with Retry when links failed", async () => {
  const view = mount();
  const withSource = async (replica: DiscoveryReplica | undefined) => view.render(<GraphScreen source={replica} open={vi.fn()} />);
  await withSource(undefined);
  expect(tree()).toEqual(["header: Graph", "search: Search by title", "text: Not available yet"]);
  await withSource(source([]).replica);
  expect(tree().slice(-1)).toEqual(["text: No page found."]);
  const failed = graphSource({ notice: "failed" });
  await withSource(failed.replica);
  expect(tree()).toContain("text: " + t("mobileDiscovery.linksFailed"));
  await tap(view, t("mobileDiscovery.retryLinks"));
  expect(failed.retry).toHaveBeenCalledOnce();
  await withSource(graphSource({ notice: "updating" }).replica);
  expect(tree()).toContain("text: " + t("mobileDiscovery.updatingLinks"));
  await withSource(graphSource({ serverLinks: false }).replica);
  expect(tree()).toContain("text: " + t("mobileDiscovery.linksUnavailable"));
  await tap(view, "Connections");
  expect(tree().filter((line) => line.startsWith("button: ")).length).toBeGreaterThan(4);
});

it.each(languages.flatMap((locale) => sizes.flatMap(({ scale, name }) => widths.map((width) => ({ locale, scale, name, width })))))(
  "Graph at $width points, $name text size, $locale: both lists are labelled, at least 44 points and free to grow",
  async ({ locale, scale, width }) => {
    ui.locale = locale;
    ui.scale = scale;
    ui.width = width;
    const view = mount();
    await view.render(<GraphScreen source={graphSource().replica} open={vi.fn()} />);
    expect(growsWithText()).toEqual([]);
    const controls = [t("graph.children"), t("mobileDiscovery.openPage"), t("mobileDiscovery.nodes"), t("mobileDiscovery.links")];
    expect(visibleButtonLabels().slice(0, 4)).toEqual(controls);
    expect(
      visibleButtons()
        .slice(0, 4)
        .map(({ props }) => !!props.accessibilityState?.selected),
    ).toEqual([true, false, true, false]);
    expect(
      entries("text")
        .filter(({ props }) => props.accessibilityRole === "header")
        .map(({ props }) => props.children),
    ).toEqual([t("graph.title"), "Algebra", t("mobileDiscovery.nodes")]);
    const nodes = visibleButtonLabels().slice(4) as string[];
    expect(nodes.map((label) => label.split(", ")[0])).toEqual(["Algebra", "Books", "Calculus", t("common.untitled"), "Zebra"]);
    expect(new Set(nodes).size).toBe(nodes.length);
    await tap(view, t("mobileDiscovery.links"));
    const links = visibleButtonLabels().slice(4) as string[];
    expect(links).toHaveLength(edges.length);
    expect(new Set(links).size).toBe(edges.length);
    for (const label of links)
      expect(label).toMatch(
        new RegExp(["mobileDiscovery.child", "mobileDiscovery.incoming", "mobileDiscovery.outgoing"].map((key) => t(key as never)).join("|")),
      );
    expect(growsWithText()).toEqual([]);
    for (const label of [...controls, ...nodes, ...links]) expect(label).not.toMatch(/^[a-z]+\.[a-zA-Z.]+$/);
  },
);
