import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type AdminPluginInfo, type SpaceFeatureInfo } from "@nibloft/shared";
import { SquareKanban } from "lucide-react";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.browser";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppActions } from "../src/components/appActions";
import { FeatureLinks } from "../src/components/FeatureLinks";
import type { Action } from "../src/lib/actions";
import { setSpaceFeatures } from "../src/lib/features";
import { isPlacePath } from "../src/lib/panes";
import { createIntent } from "../src/lib/prefetch";
import { keys } from "../src/lib/queries";
import { featurePlaces, preloadPlace, preloadRest, spaceFeatures } from "../src/lib/screens";
import { PluginsAdmin } from "../src/pages/PluginsAdmin";
import { WorkspacePage } from "../src/pages/WorkspacePage";
import { placeRoutes } from "../src/routes";

/*
 * Features that are switched on per space (docs/PLUGINS.md), with one that exists only here: "probe", with a place at
 * /workspace/<id>/board. It is on in A, and off in B.
 */

const registered = vi.hoisted(() => [] as (() => Action[])[]);

vi.mock("../src/places", async () => ({
  PageSkeleton: () => <p>grey shapes</p>,
  HomePage: () => null,
  WorkspacePage: () => <p>the settings of the space</p>,
  UnavailablePage: (await import("../src/pages/UnavailablePage")).UnavailablePage,
}));
vi.mock("../src/components/SidebarLayout", () => ({ MenuButton: () => null }));
vi.mock("../src/dialogs", () => ({}));
for (const page of ["GraphPage", "AccountPage"]) vi.doMock(`../src/pages/${page}`, () => ({ [page]: () => null }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", name: "Alice", role: "member" } }), getSessionUser: () => null }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/theme", () => ({ getTheme: () => "system", setTheme: () => {} }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy: () => {} }));
vi.mock("../src/team-workspaces/queries", async (original) => ({
  ...(await original<object>()),
  useTeamSessionScope: () => "",
  useTeamWorkspaces: () => ({ discovery: { data: [], isPending: false }, scope: "" }),
  useGrantDirectory: () => ({ loading: false }),
}));
vi.mock("../src/components/TypedCreation", () => ({ useTypedCreation: () => ({ types: [], dialog: null }), CreationSplit: () => null }));
vi.mock("../src/components/YourStorage", () => ({ YourStorage: () => null }));
vi.mock("../src/pages/HistoryRetentionSettings", () => ({ HistoryRetentionSettings: () => null }));
vi.mock("../src/lib/actions", async (original) => ({ ...(await original<object>()), useRegisterActions: (build: () => Action[]) => registered.push(build) }));

const space = (id: string, features?: string[]) => ({ id, name: `Space ${id}`, icon: null, kind: "shared", role: "owner", position: 0, features });
const A = space("a", ["probe"]);
const B = space("b");
const preload = vi.fn(async () => {});

beforeEach(() => {
  registered.length = 0;
  featurePlaces.push({
    feature: "probe",
    path: "board",
    title: () => "Board",
    icon: SquareKanban,
    part: { loaded: () => undefined, preload },
    Screen: ({ workspaceId }) => <p>the board of {workspaceId}</p>,
  });
  setSpaceFeatures([A, B]);
});
afterEach(() => {
  featurePlaces.length = 0;
  setSpaceFeatures([]);
  preload.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const knows = (...spaces: object[]) => {
  const client = new QueryClient();
  client.setQueryData(keys.workspaces, spaces);
  return client;
};
async function draw(path: string, content: ReactNode, client = knows(A, B)) {
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>{content}</MemoryRouter>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return (await new Response(stream).text()).replaceAll("<!-- -->", "");
}

it("have their place in the spaces where they are on, and nowhere else", async () => {
  const routes = <Routes>{placeRoutes({ role: "member" })}</Routes>;
  await preloadPlace("/");
  expect(await draw("/workspace/a/board", routes)).toContain("the board of a");
  /** The one sentence, and nothing of the feature. */
  const nothing = async (path: string, client?: QueryClient) => {
    const html = await draw(path, routes, client);
    expect(html, path).toContain(t("feature.unavailable").replaceAll("'", "&#x27;"));
    expect(html, path).not.toContain("the board");
    return html;
  };
  const off = await nothing("/workspace/b/board");
  // Somebody who isn't in A, or has a single page of it, isn't told about A at all: the same as where it is off, and as an
  // address that no feature has.
  for (const other of [await nothing("/workspace/a/board", knows(B)), await nothing("/workspace/b/roadmap"), await nothing("/workspace/x/board")])
    expect(other).toBe(off);
  // Until the spaces are known, nothing is said.
  expect(await draw("/workspace/a/board", routes, new QueryClient())).toContain("grey shapes");
  expect(await draw("/workspace/a", routes)).toContain("the settings of the space");
});

it("show in the sidebar under those spaces", async () => {
  expect(await draw("/workspace/a/board", <FeatureLinks workspace={A} />)).toMatch(/aria-current="page"[^>]*href="\/workspace\/a\/board"/);
  expect(await draw("/", <FeatureLinks workspace={B} />)).toBe("");
});

it("are in the command palette once for each of those spaces", async () => {
  const Palette = () => useAppActions({ capture: () => {}, newSpace: () => {}, gallery: () => {} });
  const commands = async (client: QueryClient) => {
    registered.length = 0;
    await draw("/", <Palette />, client);
    return registered[0]!().flatMap((action) => (action.id.startsWith("go:board") ? [[action.id, action.title()]] : []));
  };
  expect(await commands(knows(A, B))).toEqual([["go:board:a", t("palette.goTo", { place: "Board · Space a" })]]);
  expect(await commands(knows(B))).toEqual([]);
});

it("are places that a pane or a tab can show, where they are on or as long as that isn't known", async () => {
  for (const path of ["/workspace/a/board", "/workspace/a/board/?view=1#x", "/workspace/a", "/workspace/b"]) expect(isPlacePath(path), path).toBe(true);
  for (const path of ["/workspace/b/board", "/workspace/a/other", "/workspace/a/board/more"]) expect(isPlacePath(path), path).toBe(false);
  vi.resetModules();
  const fresh = { ...(await import("../src/lib/panes")), ...(await import("../src/lib/screens")) };
  fresh.featurePlaces.push(...featurePlaces);
  expect(fresh.isPlacePath("/workspace/a/board")).toBe(true);
});

it("have their code loaded only for somebody with a space where they are on", async () => {
  const ahead = async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.stubGlobal("requestIdleCallback", (run: () => void) => run());
    const stop = preloadRest({ role: "member" });
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 200));
    stop();
    return preload.mock.calls.length;
  };
  setSpaceFeatures([B]);
  await preloadPlace("/workspace/b/board");
  expect(await ahead()).toBe(0);
  setSpaceFeatures([A, B]);
  await preloadPlace("/workspace/b/board");
  expect(preload).not.toHaveBeenCalled();
  await preloadPlace("/workspace/a/board");
  expect(preload).toHaveBeenCalledTimes(1);
  expect(await ahead()).toBe(2);

  const warm = vi.fn(async () => {});
  for (const id of ["b", "a"]) createIntent(warm, () => true).press(`/workspace/${id}/board`);
  expect(warm.mock.calls).toEqual([["/workspace/a/board"]]);
});

const probe: SpaceFeatureInfo = {
  id: "probe",
  name: "Probe",
  description: "Only for tests",
  enabled: true,
  allowed: true,
  settings: [{ key: "unit", type: "text", label: "Unit" }],
  values: { unit: "points" },
};

it("have a switch in the settings of the space, for its owners, if this server has any", async () => {
  await spaceFeatures.preload();
  const settings = (features: SpaceFeatureInfo[], role = "owner") => {
    const client = knows({ ...A, role });
    client.setQueryData(["space-features", "a", "alice"], features);
    return draw("/workspace/a", <Routes children={<Route path="/workspace/:id" element={<WorkspacePage />} />} />, client);
  };
  const on = await settings([probe]);
  expect(on).toContain(t("workspace.features"));
  expect(/<input[^>]*role="switch"[^>]*>/.exec(on)![0]).toMatch(/aria-label="Probe".*checked=""/);
  expect(on).toContain("Unit");
  expect(await settings([])).not.toContain(t("workspace.features"));
  expect(await settings([probe], "editor")).not.toContain(t("workspace.features"));

  // The settings show while it is on.
  expect(await settings([{ ...probe, enabled: false }])).not.toContain("Unit");
  // What the rules of the team forbid can be switched off, and not on.
  const disabled = async (enabled: boolean) => {
    const html = await settings([{ ...probe, allowed: false, enabled }]);
    expect(html).toContain(t("workspace.featureNotAllowed"));
    return /<input[^>]*role="switch"[^>]*>/.exec(html)![0].includes("disabled");
  };
  expect([await disabled(true), await disabled(false)]).toEqual([false, true]);
});

it("stand in a part of their own in Administration, where there are any", async () => {
  const plugin = (id: string, more: object) =>
    ({
      id,
      name: id,
      description: "",
      version: "1.0.0",
      enabled: true,
      builtin: true,
      settings: [],
      values: {},
      error: null,
      ...more,
    }) as unknown as AdminPluginInfo;
  const page = (...plugins: AdminPluginInfo[]) => {
    const client = new QueryClient();
    client.setQueryData(["admin", "plugins"], { plugins, broken: [] });
    return draw("/admin/plugins", <PluginsAdmin />, client);
  };
  const html = await page(plugin("map", {}), plugin("probe", { space: true }));
  expect(html.indexOf('data-plugin="map"')).toBeLessThan(html.indexOf(t("plugins.spaceFeatures")));
  expect(html.indexOf(t("plugins.spaceFeatures"))).toBeLessThan(html.indexOf('data-plugin="probe"'));
  expect(await page(plugin("map", {}))).not.toContain(t("plugins.spaceFeatures"));
});
