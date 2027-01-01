import type { DatabaseProperty, PageDetail } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection, PresentationState, ShowWhen } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import golden from "../../../packages/shared/test/fixtures/page-arrangement.json";
import { ColumnValues } from "../src/buttons/ColumnValues";
import { ALL_PROPERTIES } from "../src/components/LayoutSlots";
import { useArrangePage } from "../src/database/ArrangeItem";
import { rowKey, type RowData } from "../src/database/hooks";
import { keepPresentation, presentationQuery } from "../src/database/presentation";
import { RowProperties, useRowContents } from "../src/database/RowProperties";
import { useRowPage } from "../src/database/rowPage";
import { webLinkChanges } from "../src/database/WebLinks";
import { keys } from "../src/lib/queries";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/lib/branding", () => ({}));
// A cell is its column's name here: what is tested is which stand where.
vi.mock("../src/database/Cell", () => ({
  Cell: ({ prop, editable }: { prop: DatabaseProperty; editable: boolean }) => <i data-editable={editable || undefined}>{prop.name}</i>,
  ReadOnlyCell: () => null,
}));
vi.mock("../src/plugins/resourceScope", async () => ({
  DatabasePluginWorkspace: (await import("react")).createContext(null),
  usePluginResourceWorkspace: () => null,
}));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));

const column = (id: string, type = "text", config = {}) => ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const options = ["web", "app"].map((id) => ({ id, name: id.toUpperCase(), color: "gray" }));
const properties = [
  column("Title", "title"),
  column("Project", "select", { options }),
  column("Browser"),
  column("Due", "date"),
  column("Notes"),
  column("New"),
];
const web: ShowWhen = { propertyId: "Project", isAnyOf: ["web"] };
const item = (propertyId: string, show: "always" | "filled" | "never" = "always") => ({ propertyId, show });
const section = (id: string, title: string, items: object[], more = {}) => ({ id, kind: "properties", title, folded: false, items, ...more });
const document = (sections: object[], conditions: Record<string, ShowWhen> = {}) =>
  ({
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: sections, side: [] }] }],
    properties: conditions,
  }) as unknown as PresentationDocument;

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient();
});
const page = (values: object, arranged: PresentationDocument | null | undefined, view: "all" | "filled" = "all", columns = properties) => {
  qc.setQueryData(rowKey("r"), {
    row: { id: "r", title: "", icon: null, values },
    properties: columns,
    role: "editor",
    people: {},
    related: {},
    rollupTargets: {},
  } as unknown as RowData);
  if (arranged !== undefined) keepPresentation(qc, "db", { version: 1, document: arranged });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <RowProperties databaseId="db" rowId="r" view={view} />
    </QueryClientProvider>,
  );
};
/** The headings and columns, in order. */
const outline = (html: string) =>
  [...html.matchAll(/<span class="truncate">([^<]*)<\/span><\/button>|<i[^>]*>([^<]*)<\/i>/g)].map(([, title, name]) => (title ? `# ${title}` : name));

it("is one plain list without an arrangement, without anything of one", () => {
  const html = page({ Project: "web" }, null);
  expect(outline(html)).toEqual(["Project", "Browser", "Due", "Notes", "New"]);
  expect(html).not.toMatch(/<section|<h2|data-hidden-properties/);
  // Each line right under the list, as ever.
  expect(html).toMatch(/^<div class="mt-4 space-y-0\.5 border-b [^"]*" aria-label="Properties"><div class="flex items-start gap-2"><div title="Project"/);
  expect(outline(page({ Browser: "x" }, null, "filled"))).toEqual(["Browser"]);
});

it.each(golden.pages)("shows what the iPad shows: $name", ({ document, values, shows, hidden }) => {
  const html = page(
    values,
    document as PresentationDocument | null,
    "all",
    golden.columns.map(({ id, type }) => column(id, type)),
  );
  expect(outline(html)).toEqual(shows);
  expect(html.match(/(\d+) hidden propert/)?.[1]).toBe(hidden.length ? String(hidden.length) : undefined);
});

it("waits for the arrangement, and shows the standard page when it can't be had", () => {
  expect(page({}, undefined)).toBe("");
  const { queryKey } = presentationQuery("db", "r");
  const error = new Error("offline");
  const failed = { status: "error", fetchStatus: "idle", errorUpdateCount: 1, fetchFailureCount: 1, fetchFailureReason: error, error } as const;
  qc.getQueryCache()
    .build(qc, { queryKey: queryKey as readonly unknown[] })
    .setState(failed);
  expect(outline(page({}, undefined))).toEqual(["Project", "Browser", "Due", "Notes", "New"]);
});

it("shows sections with their properties, new columns under “More”, and how many are hidden", () => {
  const arranged = document([
    section("a", "Plan", [item("Due", "filled"), item("Project")]),
    section("b", "Web", [item("Browser")], { when: web }),
    section("c", "Rest", [item("Notes", "never")]),
  ]);
  let html = page({ Project: "web", Due: { start: "2026-01-01" } }, arranged);
  expect(outline(html)).toEqual(["# Plan", "Due", "Project", "# Web", "Browser", "# More", "New"]);
  expect(html).toContain("1 hidden property · ");
  html = page({ Project: "app" }, arranged);
  expect(outline(html)).toEqual(["# Plan", "Project", "# More", "New"]);
  expect(html).toContain("3 hidden properties · ");
  // Not what they are called, until somebody asks for them.
  expect(html).not.toContain("Browser");
});

it("follows a property's condition, also where the page shows only what is filled", () => {
  const arranged = document([section("a", "", [item("Project"), item("Browser"), item("Notes")])], { Browser: web });
  expect(outline(page({ Project: "web" }, arranged))).toEqual(["# Properties", "Project", "Browser", "Notes", "# More", "Due", "New"]);
  expect(outline(page({ Project: "app", Browser: "kept" }, arranged))).toEqual(["# Properties", "Project", "Notes", "# More", "Due", "New"]);
  expect(outline(page({ Project: "web" }, arranged, "filled"))).toEqual(["# Properties", "Project"]);
});

it("has the links of an item in their own section, whatever the arrangement says of their columns", () => {
  const roles = [
    ["blockedBy", "blocks"],
    ["blocks", "blockedBy"],
  ] as const;
  const links = roles.map(([role, twinPropertyId]) => column(`Column ${role}`, "relation", { databaseId: "db", role, twinPropertyId }));
  const other = { id: "o", title: "Search", icon: null, pageType: "document", key: "WEB-2", done: false, holdsUp: true };
  const linked = (values: object, arranged: PresentationDocument | null, editable: boolean, view: "all" | "filled" = "all") => {
    qc.setQueryData(rowKey("r"), {
      row: { id: "r", title: "", icon: null, values },
      properties: [...properties, ...links],
      role: editable ? "editor" : "viewer",
      people: {},
      related: {},
      rollupTargets: {},
      links: { rows: Object.keys(values).length ? [other] : [], editable },
    } as unknown as RowData);
    keepPresentation(qc, "db", { version: 1, document: arranged });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <RowProperties databaseId="db" rowId="r" view={view} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const values = { "Column blockedBy": ["o"] };
  let html = linked(values, null, true);
  expect(outline(html)).toEqual(["Project", "Browser", "Due", "Notes", "New"]);
  expect(html).toMatch(/data-links="true".*data-waiting="true".*Link item.*data-link-group="blockedBy".*WEB-2/);
  // Placed, limited or hidden before the column was a link: that says nothing any more, nor does it count as hidden.
  const arranged = document([section("a", "Plan", [item("Column blockedBy"), item("Due"), item("Column blocks", "never")])], { "Column blockedBy": web });
  html = linked(values, arranged, true);
  expect(outline(html)).toEqual(["# Plan", "Due", "# More", "Project", "Browser", "Notes", "New"]);
  expect(html).toContain('data-link-group="blockedBy"');
  expect(html).not.toMatch(/data-hidden-properties|Column block/);
  // For readers without a way to change them, and only where there are some.
  html = linked(values, null, false, "filled");
  expect(html).toContain('data-link-group="blockedBy"');
  expect(html).not.toMatch(/Link item|Remove link/);
  expect(linked({}, null, false)).not.toContain("data-links");
  expect(linked({}, null, true)).toContain("Link item");
});

it("has the web links of an item in a database without kinds of links, and no section for an item without any", () => {
  const html = (webLinks?: object[]) => {
    const row = { id: "r", title: "", icon: null, values: {} };
    qc.setQueryData(rowKey("r"), { row, properties, role: "viewer", people: {}, related: {}, rollupTargets: {}, webLinks } as unknown as RowData);
    keepPresentation(qc, "db", { version: 1, document: null });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <RowProperties databaseId="db" rowId="r" view="all" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  expect(html([{ id: "w", url: "https://example.com/a", title: "Plan" }])).toMatch(/data-links="true".*data-web-link="w".*Plan/);
  expect(html()).not.toContain("data-links");
  // The same with a page that somebody added.
  qc.setQueryData(["page-links", "r"], {
    links: [{ id: "spec", title: "Spec", icon: null, kind: "page", pageType: "document" }],
    linkedFrom: [],
    canEdit: false,
  });
  expect(html()).toMatch(/data-links="true".*data-page-link="spec".*Spec/);
  qc.removeQueries({ queryKey: ["page-links", "r"] });
});

it("shows the section “Links” with an item's first web link, until its last is removed, and knows when a page has no place for it", async () => {
  const link = { id: "w", url: "https://example.com/a", title: "Plan" };
  vi.stubGlobal("fetch", async (_url: string, { method }: RequestInit) => Response.json(method === "POST" ? { link } : { ok: true }));
  page({}, null);
  const html = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <RowProperties databaseId="db" rowId="r" view="all" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  const web = webLinkChanges(qc, "r");
  expect(html()).not.toContain("data-links");
  await web.add(link.url);
  expect(html()).toMatch(/data-links="true".*data-web-link="w".*Plan/);
  await web.remove("w");
  expect(html()).not.toContain("data-links");
  vi.unstubAllGlobals();

  const Places = ({ kinds, view }: { kinds: string[]; view: "all" | "hidden" }) => {
    const main = kinds.map((kind) => ({ id: kind, kind, title: "", folded: false })) as PresentationSection[];
    const layout = { id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] };
    return String(useRowContents(useRowPage("db", "r", { view }), layout).placesLinks);
  };
  const places = (kinds: string[], view: "all" | "hidden" = "all") =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Places kinds={kinds} view={view} />
      </QueryClientProvider>,
    );
  expect([places(["links", "text"]), places(["text"]), places(["links", "text"], "hidden")]).toEqual(["true", "false", "false"]);
});

it("draws the sections of the page's layout it is given: each property once, and what no section lists with the last one", () => {
  const link = column("Blocked by", "relation", { databaseId: "db", role: "blockedBy", twinPropertyId: "Blocks" });
  const data = {
    row: { id: "r", title: "", icon: null, values: { Project: "app", "Blocked by": ["o"] } },
    properties: [...properties, link],
    role: "viewer",
    people: {},
    related: {},
    rollupTargets: {},
    links: { rows: [{ id: "o", title: "Search", icon: null, pageType: "document", key: "WEB-2", done: false, holdsUp: true }], editable: false },
  };
  const links = { id: "links", kind: "links", title: "", folded: false } as const;
  const [plan, rest] = [section("a", "Plan", [item("Due")]), section("b", "Rest", [item("Notes")])] as PresentationSection[];
  const stored = document([plan!, rest!], { Browser: web });
  /** `side`: what the layout has in its second column. The page draws each column on its own. */
  const drawn = (arranged: PresentationDocument | null, main: PresentationSection[], side: PresentationSection[] = []) => {
    qc.setQueryData(rowKey("r"), data as unknown as RowData);
    keepPresentation(qc, "db", { version: 1, document: arranged });
    const layout = { id: "l", name: "", tabs: [{ id: "t", name: "", main, side }] };
    return [main, side].map((sections) => {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <RowProperties databaseId="db" rowId="r" layout={layout} sections={sections} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return [...html.matchAll(/<span class="truncate">([^<]*)<\/span><\/button>|<i[^>]*>([^<]*)<\/i>|(data-links=)|(1 hidden property)/g)].map(
        ([, title, name, linked, hidden]) => (title ? `# ${title}` : (name ?? (linked ? "links" : hidden))),
      );
    });
  };
  const more = ["# More", "Project", "New", "1 hidden property"];
  // The standard layout, one of the two alone, and the other order.
  expect(drawn(null, [ALL_PROPERTIES, links])).toEqual([["Project", "Browser", "Due", "Notes", "New", "links"], []]);
  expect(drawn(stored, [ALL_PROPERTIES, links])).toEqual([["# Plan", "Due", "# Rest", "Notes", ...more, "links"], []]);
  expect(drawn(stored, [ALL_PROPERTIES])).toEqual([["# Plan", "Due", "# Rest", "Notes", ...more], []]);
  expect(drawn(stored, [links])).toEqual([["links"], []]);
  expect(drawn(stored, [links, ALL_PROPERTIES])).toEqual([["links", "# Plan", "Due", "# Rest", "Notes", ...more], []]);
  // Sections one by one: in one column, also with the links between them, and in two.
  expect(drawn(stored, [rest!, links, plan!])).toEqual([["# Rest", "Notes", "links", "# Plan", "Due", ...more], []]);
  expect(drawn(stored, [plan!, links], [rest!])).toEqual([
    ["# Plan", "Due", "links"],
    ["# Rest", "Notes", ...more],
  ]);
  expect(drawn(stored, [plan!, rest!], [links])).toEqual([["# Plan", "Due", "# Rest", "Notes", ...more], ["links"]]);
});

it("pins properties under the title, in the order chosen, as long as nothing hides them, and counts each once", () => {
  const link = column("Blocked by", "relation", { databaseId: "db", role: "blockedBy", twinPropertyId: "Blocks" });
  const pinned = ["Browser", "Due", "gone", "Notes", "Project", "New", "Blocked by"];
  const [main, side] = [section("a", "Plan", [item("Project"), item("Due", "filled"), item("Notes", "never")]), section("b", "Web", [item("Browser")])];
  const arranged = {
    format: 1,
    layouts: [{ id: "l", name: "", header: { icon: "above", cover: true, pinned }, tabs: [{ id: "t", name: "", main: [main], side: [side] }] }],
    properties: { Browser: web },
  } as unknown as PresentationDocument;
  /** What stands under the title, and in the sections below. */
  const drawn = (values: object, view: "all" | "filled" = "all", document = arranged) => {
    const html = page(values, document, view, [...properties, link]);
    const [, above = "", below = html] =
      html.match(/^(<div role="group" aria-label="Under the title".*?)(<div class="[^"]*" aria-label="Properties">.*)$/) ?? [];
    return [[...above.matchAll(/data-pinned="([^"]*)"/g)].map(([, id]) => id), outline(below), below.match(/(\d+) hidden propert/)?.[1]];
  };
  const due = { Due: { start: "2026-01-01" } };
  expect(drawn({ Project: "web", ...due })).toEqual([
    ["Browser", "Due", "Project", "New"],
    ["# Plan", "Project", "Due", "# Web", "Browser", "# More", "New"],
    "1",
  ]);
  // Its condition isn't met, or it is empty where its section shows it only when filled: neither here nor there.
  expect(drawn({ Project: "app", Browser: "kept" })).toEqual([["Project", "New"], ["# Plan", "Project", "# More", "New"], "3"]);
  // The page itself shows only what has a value.
  expect(drawn({ Project: "web", New: "x" }, "filled")).toEqual([["Project", "New"], ["# Plan", "Project", "# More", "New"], "2"]);
  // A condition on the whole section holds for the header too.
  const whole = structuredClone(arranged);
  Object.assign(whole.layouts[0]!.tabs[0]!.main[0]!, { when: web });
  expect(drawn({ Project: "app" }, "all", whole)[0]).toEqual(["New"]);
  // Without any there is no trace of a header.
  expect(page({ Project: "web" }, document([main]))).not.toContain("data-pinned");
});

it("lets nobody change a pinned property who can't change the row", () => {
  const arranged = document([section("a", "", [item("Project")])]);
  arranged.layouts[0]!.header = { icon: "above", cover: true, pinned: ["Project"] };
  const cells = (role: string, locked = false) => {
    page({ Project: "web" }, arranged);
    qc.setQueryData(rowKey("r"), (data: RowData | undefined) => ({ ...data!, role }) as RowData);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <RowProperties databaseId="db" rowId="r" locked={locked} />
      </QueryClientProvider>,
    );
    return [...html.matchAll(/<i( data-editable="true")?>Project<\/i>/g)].map(([, editable]) => !!editable);
  };
  expect(cells("editor")).toEqual([true, true]);
  expect(cells("editor", true)).toEqual([false, false]);
  expect(cells("viewer")).toEqual([false, false]);
});

it("starts folded where the arrangement says so", () => {
  const html = page({}, document([section("a", "Plan", [item("Due")], { folded: true }), section("b", "Rest", [item("Notes")])]));
  expect(outline(html)).toEqual(["# Plan", "# Rest", "Notes", "# More", "Project", "Browser", "New"]);
  expect(html).toContain('aria-expanded="false"');
});

it("asks in the form of a new row for what its page would show", () => {
  keepPresentation(qc, "db", { version: 1, document: document([], { Browser: web }) });
  const form = (values: Record<string, string>, newRowOf: string | undefined = "db") =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ColumnValues properties={properties} newRowOf={newRowOf} values={values} onChange={() => {}} />
      </QueryClientProvider>,
    );
  const asks = (html: string) => html.includes('aria-label="Browser"');
  expect(asks(form({ Project: "Web" }))).toBe(true);
  expect(asks(form({ Project: "app" }))).toBe(false);
  expect(form({ Project: "app" })).toContain("1 hidden property");
  expect(asks(form({}))).toBe(false);
  // What it will be isn't known here, and what has a text isn't put away.
  expect(asks(form({ Project: '{{= prop("Project")}}' }))).toBe(true);
  expect(asks(form({ Project: "app", Browser: "Firefox" }))).toBe(true);
  // A step that changes an existing row.
  const change = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ColumnValues properties={properties} values={{ Project: "app" }} onChange={() => {}} />
    </QueryClientProvider>,
  );
  expect(asks(change)).toBe(true);
});

it("offers “Customise page” to people who may change the columns of the database, not only the row", () => {
  const Menu = ({ kind }: { kind: "row" | "page" }) => useArrangePage({ id: "r", kind, parentId: "db", role: "owner" } as unknown as PageDetail, () => {}).item;
  const menu = (database: object | null, whole = true, kind: "row" | "page" = "row") => {
    qc = new QueryClient();
    if (whole) keepPresentation(qc, "db", { version: 0, document: null });
    else qc.setQueryData(presentationQuery("db", "r").queryKey, { version: null, document: null } as PresentationState);
    if (database) qc.setQueryData(keys.page("db"), database as PageDetail);
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Menu kind={kind} />
      </QueryClientProvider>,
    );
  };
  expect(menu({ role: "editor", locked: false })).toContain("Customise page");
  expect(menu({ role: "editor", locked: true })).toBe("");
  expect(menu({ role: "commenter", locked: false })).toBe("");
  // Whoever has a part of the database is offered nothing, and isn't asked about.
  expect(menu({ role: "editor", locked: false }, false)).toBe("");
  expect(menu(null, false)).toBe("");
  expect(menu({ role: "editor", locked: false }, true, "page")).toBe("");
});

it("has no views of a database on a row template: no row names one", () => {
  const view = { id: "items", kind: "view", title: "", folded: false, databaseId: "other", viewId: "v" };
  page({}, document([section("s", "", [item("Browser")]), view]));
  const Absent = ({ template }: { template: boolean }) => <>{useRowPage("db", "r", { template }).absent}</>;
  const absent = (template: boolean) =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Absent template={template} />
      </QueryClientProvider>,
    );
  expect([absent(false), absent(true)]).toEqual(["", "items"]);
});
