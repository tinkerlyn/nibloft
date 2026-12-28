import { t, type SearchResult } from "@nibloft/shared";
import type { KeyMatch } from "@nibloft/shared/row-keys";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SearchDialog } from "../src/components/SearchDialog";
import { ApiError } from "../src/lib/api";
import { ItemPage } from "../src/pages/ItemPage";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/plugins/registry", () => ({ useAppPluginsVersion: () => 0, usePluginPropertyTypes: () => [] }));
// A redirect happens in an effect, which a static rendering doesn't run: show where it leads.
vi.mock("react-router-dom", async (original) => ({
  ...(await original<typeof import("react-router-dom")>()),
  Navigate: ({ to, replace }: { to: string; replace?: boolean }) => <p data-redirect={to} data-replace={replace} />,
}));

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  client.setQueryData(["workspaces"], []);
});

const render = (address: string, element: React.ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[address]}>{element}</MemoryRouter>
    </QueryClientProvider>,
  );
const open = (key: string) =>
  render(
    `/item/${key}`,
    <Routes>
      <Route path="/item/:key" element={<ItemPage />} />
    </Routes>,
  );
const match = (id: string, more: Partial<KeyMatch> = {}): KeyMatch => ({
  id,
  databaseId: `db-${id}`,
  databaseTitle: "Tracker",
  workspaceId: "w",
  title: `Title ${id}`,
  icon: null,
  path: ["Work", "Tracker"],
  key: "WEB-12",
  shown: "WEB-12",
  current: true,
  ...more,
});
const answer = (key: string, matches: KeyMatch[]) => client.setQueryData(["item-by-key", key], { matches });
const refuse = (key: string, error: Error) =>
  client.prefetchQuery({ queryKey: ["item-by-key", key], queryFn: () => Promise.reject(error), retry: false });

describe("/item/:key", () => {
  it("goes on to the item when one has the key, in place of this address", () => {
    answer("web-12", [match("one")]);
    expect(open("web-12")).toContain('<p data-redirect="/page/one" data-replace="true">');
  });

  it("offers the choice between several, with what tells them apart", () => {
    answer("WEB-12", [match("one"), match("two", { shown: "APP-3", current: false, databaseTitle: null, path: [] })]);
    const html = open("WEB-12");
    expect(html).not.toContain("data-redirect");
    expect(html).toContain(t("page.severalKeys", { key: "WEB-12" }));
    expect(html).toContain('href="/page/one"');
    expect(html).toContain('href="/page/two"');
    for (const text of ["Title one", "Title two", "WEB-12", "APP-3", "Work / Tracker"]) expect(html).toContain(text);
  });

  it("says page not found when there is none for this person", async () => {
    await refuse("WEB-99", new ApiError(404, "not_found", "Not found"));
    const html = open("WEB-99").replaceAll("&#x27;", "'");
    expect(html).toContain(t("page.notFound"));
    expect(html).toContain(t("page.notFoundHelp"));
  });

  it("shows another failure as one, with a way to try again", async () => {
    await refuse("WEB-1", new ApiError(500, "error", "Something broke"));
    const html = open("WEB-1");
    expect(html).toContain("Something broke");
    expect(html).toContain(t("surfaceSync.retry"));
    expect(html).not.toContain(t("page.notFound"));
  });
});

describe("the command palette", () => {
  it("shows the key of an item found by it, first", () => {
    const result = (id: string, more: Partial<SearchResult> = {}): SearchResult => ({
      id,
      title: `Title ${id}`,
      icon: null,
      kind: "row",
      pageType: null,
      path: [],
      snippet: "",
      ...more,
    });
    client.setQueryData(["search", "web-12", {}], { results: [result("item", { key: "WEB-12" }), result("note")] });
    client.setQueryData(["search", "saved"], { searches: [] });
    const html = render("/", <SearchDialog onClose={() => {}} initial={{ query: "web-12" }} />);
    expect(html.match(/data-result-key="true"[^>]*>([^<]*)</g)).toHaveLength(1);
    expect(html).toMatch(/data-result-key="true"[^>]*>WEB-12<\/span> (<!-- -->)?Title item/);
    expect(html.indexOf("Title item")).toBeLessThan(html.indexOf("Title note"));
  });
});
