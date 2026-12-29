import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LOCALES, setLocaleResolver, t, type Locale } from "@nibloft/shared";
import { renderToReadableStream } from "react-dom/server.browser";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Action } from "../src/lib/actions";
import { moduleOn, setModulesOff } from "../src/lib/modules";
import { isPlacePath } from "../src/lib/panes";
import { createIntent } from "../src/lib/prefetch";
import { graphQuery } from "../src/lib/queries";
import { notionImport, preloadPlace, preloadRest } from "../src/lib/screens";
import { useAppActions } from "../src/components/appActions";
import { steps } from "../src/components/OnboardingTour";
import { CalendarBlockView } from "../src/database/CalendarBlockView";
import { dbKey } from "../src/database/hooks";
import { AccountPage } from "../src/pages/AccountPage";
import { placeRoutes } from "../src/routes";

/** The parts of the app that were asked for. */
const loaded = vi.hoisted(() => [] as string[]);
const registered = vi.hoisted(() => [] as (() => Action[])[]);

vi.mock("../src/places", () => ({ PageSkeleton: () => null }));
vi.mock("../src/dialogs", () => (loaded.push("dialogs"), {}));
vi.mock("../src/pages/GraphPage", () => (loaded.push("graph"), { GraphPage: () => <p>the graph</p> }));
vi.mock("../src/pages/AdminPage", () => (loaded.push("admin"), { AdminPage: () => null }));
vi.mock("../src/pages/SetupAssistant", () => ({ SetupAssistantPage: () => null }));
vi.mock("../src/components/NotionImport", () => (loaded.push("notion"), { NotionImport: () => <p>the Notion import</p> }));
vi.mock("../src/components/FileImport", () => ({ FileImportSection: () => <p>the file import</p> }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", name: "Alice", role: "member" } }), getSessionUser: () => null }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/theme", () => ({ getTheme: () => "system", setTheme: () => {} }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/components/UpdateNotice", () => ({ useVersion: () => null }));
vi.mock("../src/components/ConnectedServices", () => ({ useConnectedServices: () => ({ data: [], isPending: false }), ConnectedServices: () => null }));
vi.mock("../src/team-workspaces/queries", () => ({ useTeamWorkspaces: () => ({ discovery: { data: [], isPending: false }, scope: "" }) }));
vi.mock("../src/components/TypedCreation", () => ({ useTypedCreation: () => ({ types: [], dialog: null }), CreationSplit: () => null }));
vi.mock("../src/lib/offline", async (original) => ({ ...(await original<object>()), useOfflineQueue: () => ({ pending: 0, locked: 0 }) }));
vi.mock("../src/plugins/registry", async (original) => ({
  ...(await original<object>()),
  usePlugins: () => ({ data: [], isPending: false }),
  useAppPluginsVersion: () => 0,
}));
vi.mock("../src/lib/actions", async (original) => ({ ...(await original<object>()), useRegisterActions: (build: () => Action[]) => registered.push(build) }));

const GRAPH = ["core_graph", "/api/pages/graph", "/graph"];
beforeEach(() => void (loaded.length = registered.length = 0));
afterEach(() => {
  setModulesOff([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function draw(path: string, content: ReactNode, client = new QueryClient()) {
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>{content}</MemoryRouter>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return new Response(stream).text();
}

it("are on until the server says otherwise, each by its id and by the places it takes along", () => {
  for (const name of ["core_graph", "/graph", "/"]) expect(moduleOn(name)).toBe(true);
  setModulesOff(GRAPH);
  for (const name of ["core_graph", "/graph", "/graph/", "/Graph", "/graph?space=a#b"]) expect(moduleOn(name), name).toBe(false);
  for (const name of ["core_notion_import", "/graphs", "/", "/page/graph"]) expect(moduleOn(name), name).toBe(true);
  expect(isPlacePath("/graph")).toBe(false);
  expect(isPlacePath("/tasks")).toBe(true);
});

it("are read from the page before anything is drawn", async () => {
  vi.stubGlobal("document", { querySelector: () => ({ content: GRAPH.join(" ") }) });
  vi.resetModules();
  const fresh = await import("../src/lib/modules");
  expect(fresh.moduleOn("/graph")).toBe(false);
});

it("don't load the code of a place that is off, neither ahead nor when its address is opened", async () => {
  const routes = <Routes>{placeRoutes({ role: "member" })}</Routes>;
  setModulesOff(GRAPH);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubGlobal("requestIdleCallback", (run: () => void) => run());
  const stop = preloadRest({ role: "admin" });
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(loaded).toEqual(["dialogs", "admin"]));
  stop();
  await preloadPlace("/graph");
  expect(await draw("/graph", routes)).not.toContain("the graph");
  expect(loaded).toEqual(["dialogs", "admin"]);

  setModulesOff([]);
  expect(await draw("/graph", routes)).toContain("the graph");
  expect(loaded).toEqual(["dialogs", "admin", "graph"]);
});

it("load nothing when a link to them is pointed at", () => {
  const warm = vi.fn(async () => {});
  const press = () => createIntent(warm, () => true).press("/graph");
  setModulesOff(GRAPH);
  press();
  expect(warm).not.toHaveBeenCalled();
  setModulesOff([]);
  press();
  expect(warm).toHaveBeenCalledWith("/graph");
});

it("leave a window that is open too, once the server no longer finds what is theirs", async () => {
  const plugins = ["plugins", "alice"];
  const read = async (status: number) => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "x", message: "x" }, { status }));
    const client = new QueryClient();
    client.setQueryData(plugins, []);
    await expect(client.fetchQuery(graphQuery)).rejects.toMatchObject({ status });
    return client.getQueryState(plugins)?.isInvalidated;
  };
  expect(await read(404)).toBe(true);
  expect(await read(500)).toBe(false);
});

it("take their command out of the palette", async () => {
  const Palette = () => useAppActions({ capture: () => {}, newSpace: () => {}, gallery: () => {} });
  vi.stubGlobal("window", {});
  await draw("/", <Palette />);
  const commands = () =>
    registered[0]!()
      .filter((action) => !action.when || action.when())
      .map((action) => action.id);
  expect(commands()).toContain("go:graph");
  setModulesOff(GRAPH);
  expect(commands()).not.toContain("go:graph");
  expect(commands()).toContain("go:library");
  // Those that had a condition of their own keep it.
  expect(commands()).not.toContain("go:admin");
});

it("leave the graph out of the welcome tour, in every language", async () => {
  const more = (graph: boolean) => steps(false, true, graph).find((step) => step.id === "more")!;
  expect(await draw("/", more(true).art())).toContain(t("tour.art.graph"));
  expect(more(true).text).toBeUndefined();
  expect(await draw("/", more(false).art())).not.toContain(t("tour.art.graph"));
  let locale: Locale = "en";
  setLocaleResolver(() => locale);
  for (locale of LOCALES) {
    expect(t("tour.more.body"), locale).toMatch(/gra(ph|fo)/i);
    expect(more(false).text, locale).toMatch(/widget/i);
    expect(more(false).text, locale).not.toMatch(/gra(ph|fo)/i);
  }
  setLocaleResolver(() => "en");
});

it("take the Notion import out of the import settings, and its code with it", async () => {
  const account = (
    <Routes>
      <Route path="/account/:section" element={<AccountPage />} />
    </Routes>
  );
  // A part that is drawn looks for its code, and asks for it once on screen.
  const drawn = vi.spyOn(notionImport, "loaded");
  setModulesOff(["core_notion_import", "/api/import/notion"]);
  const without = await draw("/account/import", account);
  expect(without).toContain("the file import");
  expect(without).not.toContain("Notion");
  expect(drawn).not.toHaveBeenCalled();
  expect(loaded).toEqual([]);

  setModulesOff([]);
  await draw("/account/import", account);
  expect(drawn).toHaveBeenCalled();
  await notionImport.preload();
  expect(await draw("/account/import", account)).toContain("the Notion import");
  expect(loaded).toEqual(["notion"]);
});

it("take the subscription out of calendar blocks, which stay as they are", async () => {
  vi.stubGlobal("document", { visibilityState: "visible" });
  const client = new QueryClient();
  client.setQueryData(dbKey("db"), { id: "db", title: "Dates", role: "viewer", properties: [], rows: [], views: [] });
  const props = {
    node: { attrs: { id: "cal", mode: "month", sources: [{ databaseId: "db", propertyId: null, color: "green" }] } },
    editor: { isEditable: false },
    extension: { options: { publicToken: null, pageId: "page" } },
  } as unknown as ComponentProps<typeof CalendarBlockView>;
  const block = () => draw("/page/page", <CalendarBlockView {...props} />, client);
  expect(await block()).toContain(t("calendarBlock.subscribe"));
  setModulesOff(["core_calendar_feeds", "/api/calendar-feeds", "/api/ical"]);
  const off = await block();
  expect(off).not.toContain(t("calendarBlock.subscribe"));
  expect(off).toContain("Dates");
});
