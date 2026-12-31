import type { DatabaseData, DatabaseProperty, DatabaseViewInfo } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { Cell, type CellProps } from "../src/database/Cell";
import { TableView } from "../src/database/DatabaseTable";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));

function renderCell(type: DatabaseProperty["type"], value: string, variant?: CellProps["variant"]) {
  const prop = { id: type, name: "Contact", type, config: {}, position: 0 };
  return renderToStaticMarkup(<Cell prop={prop} value={value} rowId="row" people={{}} editable onChange={vi.fn()} variant={variant} />);
}

// An inline element ignores overflow. Constrain the value itself, without making the whole cell clickable.
function expectClipped(html: string, tag: "a" | "span") {
  const classes = html.match(new RegExp(`<${tag} [^>]*class="([^"]+)"`))?.[1].split(" ");
  expect(classes).toEqual(expect.arrayContaining(["inline-block", "max-w-full", "truncate"]));
  expect(classes).not.toContain("w-full");
}

const token = "x".repeat(60);
it.each([
  { type: "url", value: `example.org/${token}?id=42`, href: `https://example.org/${token}?id=42` },
  { type: "email", value: `${token}@example.org`, href: `mailto:${token}@example.org` },
  { type: "phone", value: "+31 (20) 123 4567 8901 2345", href: "tel:+3120123456789012345" },
] as const)("keeps the complete $type label and destination inside the column", ({ type, value, href }) => {
  const html = renderCell(type, value);
  expect(html).toContain('role="gridcell"');
  expect(html).toContain('aria-label="Contact"');
  expect(html).toContain('tabindex="0"');
  expect(html).toContain(`href="${href}"`);
  expect(html).toContain(`>${value}</a>`);
  if (type === "url") {
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  } else {
    expect(html).not.toContain("target=");
  }
  expectClipped(html, "a");
  expect(html).toContain(`title="${value}"`);
  expect(html).toMatch(/<a [^>]*focus-visible:outline-2/);
});

it.each([
  { type: "url", value: `javascript:${token}` },
  { type: "phone", value: "extension unavailable".repeat(2) },
] as const)("contains a non-linkable $type without creating a link", ({ type, value }) => {
  const html = renderCell(type, value);
  expect(html).not.toContain("<a ");
  expect(html).toContain(`>${value}</span>`);
  expectClipped(html, "span");
  expect(html).toContain(`title="${value}"`);
});

it("keeps the full address available in the opened row", () => {
  const value = `https://example.org/${token}`;
  const html = renderCell("url", value, "panel");
  expectClipped(html, "a");
  expect(html).toContain(`href="${value}"`);
  expect(html).toContain(`>${value}</a>`);
  expect(html).toContain(`title="${value}"`);
});

it("keeps a button enabled whose steps aren't sent, unless it does nothing", () => {
  const disabled = (button: object) => {
    const prop = { id: "go", name: "Go", type: "button", config: { button }, position: 0 } as DatabaseProperty;
    const cell = <Cell prop={prop} value={null} rowId="row" databaseId="database" people={{}} editable={false} onChange={vi.fn()} />;
    const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><MemoryRouter>{cell}</MemoryRouter></QueryClientProvider>);
    return / disabled=""/.test(html.match(/<button [^>]*data-button-run[^>]*>/)![0]);
  };
  const button = { label: "Finish", color: "blue", steps: [], form: null };
  expect(disabled({ ...button, runs: true })).toBe(false);
  expect(disabled({ ...button, runs: false })).toBe(true);
  expect(disabled(button)).toBe(true);
  expect(disabled({ ...button, steps: [{ type: "open", url: "https://example.org" }] })).toBe(false);
});

it("keeps ordinary text on one line with the full value on hover", () => {
  const text = renderCell("text", token);
  expect(text).toContain("block truncate");
  expect(text).toContain(`title="${token}"`);
  expect(text).toContain(`>${token}</span>`);
  expect(text).not.toContain("<a ");
});

it("shows the key of a row, and before the title of a linked one", () => {
  const cell = (props: Partial<CellProps> & Pick<CellProps, "prop" | "value">) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <Cell rowId="row" people={{}} editable onChange={vi.fn()} {...props} />
      </MemoryRouter>,
    );
  const config = { prefix: "OLD", numberBy: { relationPropertyId: "project", keyPropertyId: "key" } };
  const id: DatabaseProperty = { id: "id", name: "ID", type: "unique_id", config, position: 0 };
  expect(cell({ prop: id, value: 12, shownKey: "WEB-12" })).toContain(">WEB-12</span>");
  expect(cell({ prop: id, value: 12 })).toContain(">12</span>");
  expect(cell({ prop: { ...id, config: { prefix: "OLD" } }, value: 12 })).toContain(">OLD-12</span>");
  const prop: DatabaseProperty = { id: "items", name: "Items", type: "relation", config: { databaseId: "d" }, position: 0 };
  const related = { a: { title: "Login", icon: null, databaseId: "d", keys: { id: "WEB-12" } }, b: { title: "Logout", icon: null, databaseId: "d" } };
  const text = cell({ prop, value: ["a", "b"], related }).replace(/<[^>]+>/g, "");
  expect(text).toBe(" WEB-12 Login Logout");
});

it("lets an unbroken row title wrap", () => {
  const title = renderCell("title", token);
  expect(title).toContain("wrap-anywhere");
  expect(title).not.toContain("truncate");
  expect(title).toContain(`>${token}</span>`);
});

it.each([
  { compact: true, width: 80 },
  { compact: false, width: 360 },
])("keeps the neighbour and row action when the column is $width px wide (compact=$compact)", ({ compact, width }) => {
  const view: DatabaseViewInfo = { id: "v", name: "Table", type: "table", position: 0, config: { columns: [{ propertyId: "url", width }] } };
  const data: DatabaseData = {
    id: "contacts",
    title: "Contacts",
    icon: null,
    role: "viewer",
    locked: false,
    properties: (["title", "url", "text"] as const).map((type, position) => ({ id: type, type, name: type, config: {}, position })),
    views: [view],
    rows: [
      {
        id: "r",
        pageType: "document",
        title: "Example",
        icon: null,
        values: { url: `https://example.org/${token}`, text: "Next column" },
        cover: null,
        coverPosition: 0,
        createdAt: "",
        updatedAt: "",
        createdBy: null,
      },
    ],
    people: {},
    related: {},
    rollupTargets: {},
    templates: [],
    defaultTemplateId: null,
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TableView data={data} rows={data.rows} ctx={data} view={view} compact={compact} rowHref={(row) => `/page/${row.id}`} />
    </MemoryRouter>,
  );
  expect(html.match(new RegExp(`style="width:${width}px"`, "g"))).toHaveLength(2);
  expect(html).toContain('href="/page/r"');
  const urlCell = html.match(/<div [^>]*aria-label="url"[^>]*>.*?<\/div>/)?.[0];
  expect(urlCell).toContain('tabindex="-1"');
  expectClipped(urlCell!, "a");
  expect(html).toContain(">Next column</span>");
});

// Somebody who doesn't get the column that a rollup shows gets neither its id nor the column.
it("shows the result of a rollup without the column it shows", () => {
  const prop: DatabaseProperty = { id: "r", name: "Rollup", type: "rollup", config: { relationPropertyId: "links", rollupFunction: "count_all" }, position: 0 };
  const shown = (value: CellProps["value"]) =>
    renderToStaticMarkup(
      <Cell prop={prop} value={value} rowId="row" people={{}} related={{}} rollupTarget={null} editable onChange={vi.fn()} variant="panel" />,
    );
  expect(shown({ kind: "count", value: 3 })).toContain(">3</div>");
  // A list needs its column to be shown: nothing, and no error.
  expect(shown({ kind: "list", values: ["x"] })).not.toContain("x</");
  expect(shown(null)).toContain('aria-label="Rollup"');
});
