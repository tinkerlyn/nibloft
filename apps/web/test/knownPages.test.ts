import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { DatabaseData, PageDetail, PageSummary, WorkspaceSummary } from "@nibloft/shared";
import { createElement, type FunctionComponent, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageSkeleton, SkeletonLines } from "../src/components/Skeleton";
import { PageLinkView } from "../src/editor/PageLinkView";
import { liveStream } from "../src/lib/live-stream";
import { cachedPageTitle, keys, knownPage, pageQuery, showSavedPage, workspacePagesQuery } from "../src/lib/queries";

vi.mock("../src/lib/offline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/offline")>()),
  useOfflineQueue: () => ({ pending: 0 }),
}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));

const page = (id: string, title: string, more: Partial<PageSummary> = {}): PageSummary => ({
  id,
  title,
  icon: null,
  kind: "page",
  pageType: "document",
  workspaceId: "w1",
  parentId: null,
  position: 0,
  ...more,
});

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData<WorkspaceSummary[]>(keys.workspaces, [{ id: "w1", name: "Space", kind: "account", role: "owner", icon: null }]);
  qc.setQueryData(keys.pages("w1"), [page("root", "Projects"), page("sub", "Plan", { parentId: "root", icon: "🚀" })]);
});
afterEach(() => {
  qc.clear();
  Object.assign(liveStream, { connected: false, since: 0 });
  vi.clearAllMocks();
});

const render = (element: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(MemoryRouter, null, element)));
/** A link in the text of the page "home". */
const link = (pageId: string, title: string | null = null) =>
  render(
    createElement(PageLinkView as unknown as FunctionComponent<{ node: object; extension: object }>, {
      node: { attrs: { pageId, title } },
      extension: { options: { source: "home" } },
    }),
  );
const LINKS = [...keys.page("home"), "links"];

it("shows a page link from the sidebar's lists, and the others from the one answer for the text", () => {
  expect(link("sub")).toMatch(/🚀.* Plan</);
  // A database's row, or a page not shared. The title an older text brings along is not shown.
  expect(link("row", "Old title")).toMatch(/…</);
  qc.setQueryData(
    LINKS,
    new Map([
      ["row", page("row", "Task")],
      ["hidden", null],
    ]),
  );
  expect(link("row", "Old title")).toContain("Task");
  expect(link("hidden", "Old title")).toContain("🔒");
  expect(link("hidden", "Old title")).not.toContain("Old title");
  expect([cachedPageTitle(qc, "row"), cachedPageTitle(qc, "hidden"), cachedPageTitle(qc, "elsewhere")]).toEqual(["Task", null, undefined]);
  // Written a moment ago, and so not in the answer: asked for alone.
  expect(link("new")).toMatch(/…</);
  qc.setQueryData(keys.page("new"), page("new", "Just made"));
  expect(link("new")).toContain("Just made");
  // Taken out of the trash: an earlier refusal doesn't hide it.
  qc.getQueryCache()
    .build(qc, { queryKey: keys.page("sub") })
    .setState({ status: "error", error: new Error("not found") });
  expect(link("sub")).toContain("Plan");
  expect(cachedPageTitle(qc, "sub")).toBe("Plan");
});

it("shows the titles that an older version comes with, and none for a page its reader may not see", () => {
  const old = (title: string | null) =>
    render(
      createElement(PageLinkView as unknown as FunctionComponent<{ node: object; extension: object }>, {
        node: { attrs: { pageId: "row", title } },
        extension: { options: {} },
      }),
    );
  expect(old("As it is called")).toContain("As it is called");
  expect(old(null)).toContain("🔒");
});

it("puts a new title in the links that show it", async () => {
  qc.setQueryData(LINKS, new Map([["row", page("row", "Task")]]));
  await showSavedPage(qc, "row", { title: "Renamed" });
  expect(link("row")).toContain("Renamed");
});

it("waits for the first lists before asking for a linked page", async () => {
  qc.removeQueries({ queryKey: ["pages"] });
  const list = Promise.withResolvers<PageSummary[]>();
  const loading = qc.fetchQuery({ queryKey: keys.pages("w1"), queryFn: () => list.promise });
  expect(link("sub")).toMatch(/…</);
  list.resolve([page("sub", "Plan")]);
  await loading;
  expect(link("sub")).toContain("Plan");
});

it("draws the known title, icon and pages above while the page loads", () => {
  const known = knownPage(qc, "sub")!;
  expect(known).toMatchObject({ title: "Plan", icon: "🚀", editable: true });
  expect(known.breadcrumb.map((above) => above.id)).toEqual(["root"]);
  const html = render(createElement(PageSkeleton, { page: known }));
  expect(html).toMatch(/<h1[^>]*data-known-title[^>]*>Plan<\/h1>/);
  expect(html).toContain('href="/page/root"');
  // Nothing in it can be edited: the role and the lock aren't known yet.
  expect(html).not.toMatch(/<textarea|<input/);

  expect(knownPage(qc, "unknown")).toBeUndefined();
  expect(render(createElement(PageSkeleton, {}))).not.toContain("data-known-title");
});

it("goes on from the lines already shown for a page, instead of bringing them in again", () => {
  expect(render(createElement(SkeletonLines))).not.toContain("--nt-waited");
  const waited = /--nt-waited:([\d.]+)ms/.exec(render(createElement(SkeletonLines, { since: performance.now() - 500 })));
  expect(Number(waited?.[1])).toBeGreaterThanOrEqual(500);
});

it("knows a row from its open database, under it", () => {
  qc.setQueryData(["database", "root"], {
    id: "root",
    role: "viewer",
    rows: [{ id: "row", title: "Task", icon: null, pageType: "document" }],
  } as unknown as DatabaseData);
  const known = knownPage(qc, "row")!;
  expect(known).toMatchObject({ title: "Task", kind: "row", editable: false });
  expect(known.breadcrumb.map((above) => above.title)).toEqual(["Projects"]);
});

it("puts a saved title or icon in the lists that hold the page, and leaves the others alone", async () => {
  qc.setQueryData(keys.pages("w2"), [page("other", "Other", { workspaceId: "w2" })]);
  qc.setQueryData(keys.favorites, [page("sub", "Plan")]);
  const untouched = qc.getQueryData(keys.pages("w2"));
  await showSavedPage(qc, "sub", { title: "Roadmap" });
  expect(qc.getQueryData<PageSummary[]>(keys.pages("w1"))).toMatchObject([{ title: "Projects" }, { title: "Roadmap", icon: "🚀" }]);
  expect(qc.getQueryData<PageSummary[]>(keys.favorites)).toMatchObject([{ title: "Roadmap" }]);
  await showSavedPage(qc, "sub", { icon: null });
  expect(qc.getQueryData<PageSummary[]>(keys.pages("w1"))).toMatchObject([{}, { title: "Roadmap", icon: null }]);
  const list = qc.getQueryData(keys.pages("w1"));
  await showSavedPage(qc, "sub", { fullWidth: true });
  expect(qc.getQueryData(keys.pages("w1"))).toBe(list);
  expect(qc.getQueryData(keys.pages("w2"))).toBe(untouched);
});

it("keeps lists for long only while live events tell about them, and always asks again for a row", () => {
  const stale = (options: object, age: number, data: unknown) => {
    const queryKey = (options as { queryKey: readonly unknown[] }).queryKey;
    qc.setQueryData(queryKey, data, { updatedAt: Date.now() - age });
    return new QueryObserver(qc, options as ConstructorParameters<typeof QueryObserver>[1]).getCurrentResult().isStale;
  };
  const list = workspacePagesQuery("w1");
  expect(stale(list, 60_000, [])).toBe(true);
  expect(stale(list, 5_000, [])).toBe(false);
  liveStream.connected = true;
  expect(stale(list, 60_000, [])).toBe(false);
  expect(stale(list, 301_000, [])).toBe(true);
  // Read before the stream was up: a change in between was told to nobody.
  liveStream.since = Date.now() - 30_000;
  expect(stale(list, 60_000, [])).toBe(true);
  expect(stale(list, 20_000, [])).toBe(false);
  expect(stale(pageQuery("p"), 5_000, { id: "p", kind: "page" } as PageDetail)).toBe(false);
  expect(stale(pageQuery("p"), 11_000, { id: "p", kind: "page" } as PageDetail)).toBe(true);
  expect(stale(pageQuery("r"), 1, { id: "r", kind: "row" } as PageDetail)).toBe(true);
  // Without the stream, nothing would tell that the page is no longer shared.
  liveStream.connected = false;
  expect(stale(pageQuery("p"), 1, { id: "p", kind: "page" } as PageDetail)).toBe(true);
});

it("doesn't let a list on its way bring the title from before the save back, nor take an outdated list for a new one", async () => {
  let server = "Plan";
  const shown: string[] = [];
  const observer = new QueryObserver(qc, {
    queryKey: keys.pages("w1"),
    staleTime: Infinity,
    queryFn: async () => {
      const read = server;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [page("sub", read), page("new", "Added by someone else")];
    },
  });
  const stop = observer.subscribe(({ data }) => void (data && shown.push(data.find((item) => item.id === "sub")!.title)));
  void qc.invalidateQueries({ queryKey: keys.pages("w1") });
  await new Promise((resolve) => setTimeout(resolve, 5));
  server = "Roadmap";
  await showSavedPage(qc, "sub", { title: "Roadmap" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(shown.slice(shown.indexOf("Roadmap"))).not.toContain("Plan");
  // What the cancelled answer was for still arrives.
  expect(qc.getQueryData<PageSummary[]>(keys.pages("w1"))?.map((item) => item.id)).toEqual(["sub", "new"]);
  stop();

  const read = Date.now() - 40_000;
  qc.setQueryData(keys.favorites, [page("sub", "Plan")], { updatedAt: read });
  await showSavedPage(qc, "sub", { title: "Launch" });
  expect(qc.getQueryState(keys.favorites)).toMatchObject({ dataUpdatedAt: read, isInvalidated: false });
  await qc.invalidateQueries({ queryKey: keys.favorites });
  await showSavedPage(qc, "sub", { title: "Launch 2" });
  expect(qc.getQueryState(keys.favorites)).toMatchObject({ isInvalidated: true, data: [{ title: "Launch 2" }] });
});
