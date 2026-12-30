import { t, type DatabaseData, type PublicLinkInfo } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { PublishedViews } from "../src/components/PublishedViews";
import { DatabaseViews } from "../src/database/DatabaseTable";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));

const row = (id: string, title: string) => ({
  id,
  title,
  pageType: "document",
  icon: null,
  values: { name: title },
  cover: null,
  coverPosition: 0,
  createdAt: "",
  updatedAt: "",
  createdBy: null,
});
const data: DatabaseData = {
  id: "db",
  title: "Roadmap",
  icon: null,
  role: "viewer",
  locked: false,
  properties: [{ id: "name", name: "Name", type: "title", config: {}, position: 0 }],
  views: [{ id: "v", name: "Public", type: "table", config: {}, position: 0 }],
  rows: [row("a", "First"), row("b", "Second"), row("c", "Of another view")],
  people: {},
  related: {},
  rollupTargets: {},
  templates: [],
  defaultTemplateId: null,
};
const render = (d: DatabaseData, actions?: object) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <DatabaseViews data={d} actions={actions as never} rowHref={(r) => `/p/x/${r.id}`} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

it("shows a public view's rows as the server filtered and ordered them", () => {
  const html = render({ ...data, views: [{ ...data.views[0]!, rowIds: ["b", "a", "gone"] }] });
  expect(html.indexOf("Second")).toBeGreaterThan(-1);
  expect(html.indexOf("Second")).toBeLessThan(html.indexOf("First"));
  expect(html).not.toContain("Of another view");
});

it("marks a blocked row in a public table also when it doesn't show the column of the other direction", () => {
  const link = (role: "blockedBy" | "blocks", twinPropertyId: string, position: number) =>
    ({ id: role, name: role, type: "relation", config: { databaseId: "db", role, twinPropertyId }, position }) as DatabaseData["properties"][number];
  const [blockedBy, blocks] = [link("blockedBy", "blocks", 1), link("blocks", "blockedBy", 2)];
  const marks = (more: Partial<DatabaseData>, shown = [blockedBy]) =>
    render({ ...data, properties: [...data.properties, ...shown], ...more }).match(/aria-label="Blocked by [^"]*"/g);
  expect(marks({ blockers: { a: ["b"] } })).toEqual(['aria-label="Blocked by Second"']);
  expect(marks({ blockers: { a: ["b"] } }, [blockedBy, blocks])).toEqual(['aria-label="Blocked by Second"']);
  expect(marks({})).toBeNull();
});

it("renders a database without any published view", () => {
  expect(render({ ...data, views: [], rows: [] })).not.toContain("First");
});

it("marks the views a public link shows, for people signed in", () => {
  expect(render({ ...data, publicViews: ["v"] }, {})).toContain("data-view-public");
  expect(render({ ...data, publicViews: ["other"] }, {})).not.toContain("data-view-public");
  expect(render({ ...data, publicViews: ["v"] })).not.toContain("data-view-public");
});

it("offers to watch a view to people signed in, not on a public page", () => {
  expect(render(data, {})).toContain("data-watch-view");
  expect(render(data)).not.toContain("data-watch-view");
});

it("offers the views to publish, and warns when everything is", () => {
  const link: PublicLinkInfo = {
    token: "x",
    url: "u",
    includeSubpages: true,
    hasPassword: false,
    expiresAt: null,
    expired: false,
    wholeDatabases: false,
    databases: [
      {
        id: "db",
        title: "Roadmap",
        icon: null,
        views: [
          { id: "v", name: "Public view", type: "table", published: true },
          { id: "w", name: "Internal", type: "board", published: false },
        ],
      },
    ],
  };
  const html = (l: PublicLinkInfo) => renderToStaticMarkup(<PublishedViews link={l} pending={false} onChange={vi.fn()} />);
  expect(html(link)).toContain("Public view");
  expect(html(link).match(/type="checkbox"/g)).toHaveLength(2);
  expect(html(link).match(/type="checkbox" checked/g)).toHaveLength(1);
  const whole = html({ ...link, wholeDatabases: true });
  expect(whole).not.toContain("Internal");
  expect(whole).toContain(t("share.wholeDatabasesHelp"));
});
