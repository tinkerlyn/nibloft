import { t, type PageDetail } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rowKey, type RowData } from "../src/database/hooks";
import { keepPresentation } from "../src/database/presentation";
import { setSpaceFeatures } from "../src/lib/features";
import { refreshGrantAccess } from "../src/lib/live";
import { keys } from "../src/lib/queries";
import { code, featureSections, featureTaskGroups, featureWidgets, preloadPlace, preloadRest, type SectionProps, type SpaceProps } from "../src/lib/screens";
import { SurfaceFrame } from "../src/page-types/SurfaceFrame";
import { HomePage } from "../src/pages/HomePage";
import { PagePage } from "../src/pages/PagePage";
import { activateClient, setEnabledPlugins, type PluginPageSection } from "../src/plugins/registry";
import { TasksPage } from "../src/tasks/TasksPage";
import type { TinyNode } from "./tinyDom";

/*
 * The places a feature has inside the app's own (docs/PLUGINS.md, "Places in the web app"), with a feature that exists only
 * here, "probe": a section in the page of an item, a group in Tasks and a widget on Home. It is on in space A and off in B.
 */

const { server, state } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  type Answer = { resolve: (data: unknown) => void; reject: (error: unknown) => void };
  return {
    server: { asked: [] as string[], answers: new Map<string, Answer>() },
    state: { paper: false, allowed: "allowed" as string, session: "one", lost: false },
  };
});
vi.mock("../src/lib/api", async (original) => {
  const ask = (path: string) => (server.asked.push(path), new Promise((resolve, reject) => server.answers.set(path, { resolve, reject })));
  return { ...(await original<object>()), api: ask, apiWithSource: async (path: string) => ({ data: await ask(path), fromOffline: false }) };
});
vi.mock("../src/lib/print", async (original) => ({ ...(await original<object>()), usePrinting: () => state.paper }));
vi.mock("../src/editor/document-pool", () => ({ acquire: () => ({ doc: {}, provider: {} }), release: () => {} }));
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
vi.mock("../src/lib/client-policy", async (original) => ({
  ...(await original<object>()),
  useWorkspacePolicy() {},
  refreshClientPolicy: async () => {},
  workspacePluginDecision: () => state.allowed,
  pluginPolicy: () => ({ accountId: "me", denied: false }),
  pluginPolicySession: () => state.session,
}));
vi.mock("../src/lib/offline-authorization", async (original) => ({ ...(await original<object>()), hasPageAccessLoss: () => state.lost }));
vi.mock("../src/lib/open-resource", async (original) => ({ ...(await original<object>()), useOpenResource() {} }));
vi.mock("../src/lib/visit", () => ({ useVisit() {} }));
vi.mock("../src/lib/prefetch", () => ({}));
vi.mock("../src/database/Cell", () => ({ Cell: () => null, ReadOnlyCell: () => null }));
vi.mock("../src/components/Backlinks", () => ({ Backlinks: () => null }));
vi.mock("../src/components/Activity", () => ({ Activity: () => null }));
vi.mock("../src/components/Files", () => ({ usePageUploads: () => ({}), Files: () => null }));
vi.mock("../src/comments/CommentsPanel", async () => ({
  CommentDraftsContext: (await import("react")).createContext(null),
  CommentsPanel: () => null,
}));
vi.mock("../src/components/PageFrame", async (original) => ({ ...(await original<object>()), PageTrail: () => null }));
vi.mock("../src/components/IconPicker", () => ({ IconPicker: () => null }));
vi.mock("../src/components/PageCover", () => ({ PageCover: () => null, AddCoverButton: () => null }));
vi.mock("../src/components/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("../src/components/SyncStatus", () => ({ SyncStatus: () => null }));
vi.mock("../src/components/EditedAt", () => ({ EditedAt: () => null }));
vi.mock("../src/components/SidebarLayout", () => ({ MenuButton: () => null }));
vi.mock("../src/dialogs", () => ({}));
vi.mock("../src/places", () => ({}));
for (const page of ["GraphPage", "AccountPage"]) vi.doMock(`../src/pages/${page}`, () => ({ [page]: () => null }));

const space = (id: string, features?: string[]) => ({ id, name: `Space ${id}`, icon: null, kind: "shared", role: "editor", features });
const A = space("a", ["probe"]);
const B = space("b");

/** What of the feature's code was asked for. */
let loaded: string[];
const part = <P extends object>(name: string, Content: (props: P) => ReactNode) =>
  code(async () => {
    loaded.push(name);
    return Content;
  });
let prints = false;

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(() => {
  loaded = [];
  prints = false;
  server.asked.length = 0;
  server.answers.clear();
  Object.assign(state, { paper: false, allowed: "allowed", session: "one", lost: false });
  featureSections.push({
    feature: "probe",
    name: "pulse",
    title: () => "Pulse",
    part: part("section", ({ pageId, databaseId, workspaceId, canEdit }: SectionProps) => (
      <i data-probe={`${pageId} ${databaseId} ${workspaceId} ${canEdit}`} />
    )),
    get prints() {
      return prints;
    },
  });
  featureTaskGroups.push({
    feature: "probe",
    name: "now",
    part: part("group", ({ workspaceId, spaceName }: SpaceProps) => <i data-group={`${workspaceId} ${spaceName}`} />),
  });
  featureWidgets.push({
    feature: "probe",
    name: "week",
    part: part("widget", ({ workspaceId, spaceName }: SpaceProps) => <i data-widget={`${workspaceId} ${spaceName}`} />),
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: () => new Promise(() => {}) } } });
  spaces(A, B);
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(() => root.unmount());
  featureSections.length = featureTaskGroups.length = featureWidgets.length = 0;
  setSpaceFeatures([]);
  setEnabledPlugins([]);
  vi.useRealTimers();
});

const turn = (ms: number) => new Promise((done) => setTimeout(done, ms));
/**
 * Long enough for an answer to be drawn. Twice: after a pause of a busy machine, the first timer can be due before the
 * one by which a query tells of its answer has even been set.
 */
const drawn = async () => {
  await turn(10);
  await turn(0);
};
function spaces(...list: object[]) {
  client.setQueryData(keys.workspaces, list);
  setSpaceFeatures(list as { id: string; features?: string[] }[]);
}
const change = (...list: object[]) =>
  act(async () => {
    spaces(...list);
    await drawn();
  });
const draw = (node: ReactNode, path = "/") =>
  act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {/* Keyed: a router that stays mounted keeps the address it started at. */}
        <MemoryRouter key={path} initialEntries={[path]}>
          {node}
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await drawn();
  });
const all = (attribute: string) => shown.having(attribute).map(({ attributes }) => attributes[attribute]);

const section = (more: object = {}) =>
  ({ id: "s", kind: "plugin", title: "", folded: false, pluginId: "probe", name: "pulse", fallback: "Needs Probe.", ...more }) as PresentationSection;
const arrange = (...main: PresentationSection[]): PresentationDocument => ({
  format: 1,
  layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [...main, { id: "x", kind: "text", title: "", folded: false }], side: [] }] }],
  properties: {},
});
let version = 0;
function item(workspaceId: string, more: Partial<PageDetail> = {}, ...sections: PresentationSection[]) {
  const detail = { id: "p", workspaceId, parentId: "db", kind: "row", pageType: "document", title: "Item", role: "editor", breadcrumb: [] };
  client.setQueryData(keys.page("p"), { ...detail, icon: null, cover: null, locked: false, ...more });
  client.setQueryData(rowKey("p"), {
    row: { id: "p", title: "Item", icon: null, values: {} },
    properties: [{ id: "name", type: "title", name: "name", config: {}, position: 0 }],
    role: "editor",
    people: {},
    related: {},
    rollupTargets: {},
  } as unknown as RowData);
  keepPresentation(client, "db", { version: ++version, document: arrange(...(sections.length ? sections : [section()])) });
}
const itemPage = () =>
  draw(
    <Routes>
      <Route path="/page/:id" element={<PagePage />} />
    </Routes>,
    "/page/p",
  );
/** What stands in the section of the layout: what the feature draws, or what is written in its place. */
const inSection = () => {
  const [found] = shown.having("data-plugin-section");
  return found && (found.all().find((node) => "data-probe" in node.attributes)?.attributes["data-probe"] ?? found.textContent);
};
const answer = (path: string, how: "resolve" | "reject", value: unknown) =>
  act(async () => {
    server.answers.get(path)![how](value);
    await drawn();
  });

describe("a section in the page of an item", () => {
  it("is drawn in a space where the feature is on, with the rights of that page", async () => {
    item("a");
    await itemPage();
    expect(inSection()).toBe("p db a true");
    expect(shown.textContent).toContain("Pulse");
    // Its space is known: nothing is asked of the server.
    expect(server.asked.filter((path) => path.startsWith("/features"))).toEqual([]);
    item("a", { locked: true });
    await act(drawn);
    expect(inSection()).toBe("p db a false");
  });

  it("has only its title and the layout's sentence where the feature is off, and no code of it is loaded", async () => {
    item("b");
    await itemPage();
    expect(inSection()).toBe("PulseNeeds Probe.");
    expect(loaded).toEqual([]);
    item("b", {}, section({ fallback: "", title: "Health" }));
    await act(drawn);
    expect(inSection()).toBe(`Health${t("arrange.pluginOff", { name: "Health" })}`);
    expect(loaded).toEqual([]);
  });

  it("goes when the feature is switched off, without a reload, and comes back", async () => {
    item("a");
    await itemPage();
    expect(inSection()).toBe("p db a true");
    await change(space("a"), B);
    expect(inSection()).toBe("PulseNeeds Probe.");
    await change(A, B);
    expect(inSection()).toBe("p db a true");
  });

  it("asks for the page alone for somebody who isn't in the space, and follows what the server says", async () => {
    spaces();
    item("a");
    await itemPage();
    // Nothing while the answer is on its way, neither the section nor that it isn't there.
    expect(inSection()).toBeUndefined();
    expect(server.asked).toContain("/features/probe/on/p");
    const { ApiError } = await import("../src/lib/api");
    await answer("/features/probe/on/p", "reject", new ApiError(404, "not_found", "Not found."));
    expect(inSection()).toBe("PulseNeeds Probe.");
    expect(loaded).toEqual([]);
    // The event that a switch in the space sends them.
    server.asked.length = 0;
    await act(async () => void refreshGrantAccess(client));
    await answer("/features/probe/on/p", "resolve", { on: true });
    expect(inSection()).toBe("p db a true");
    await act(async () => void refreshGrantAccess(client));
    await answer("/features/probe/on/p", "reject", new ApiError(404, "not_found", "Not found."));
    expect(inSection()).toBe("PulseNeeds Probe.");
  });

  it("isn't drawn for them when the server can't say", async () => {
    spaces();
    item("a");
    await itemPage();
    await answer("/features/probe/on/p", "reject", new Error("down"));
    expect(inSection()).toBe("PulseNeeds Probe.");
    expect(loaded).toEqual([]);
  });

  it("is on the screen only, unless it says that it is printed", async () => {
    const classes = () => shown.having("data-plugin-section")[0]!.attributes.class;
    item("a");
    await itemPage();
    expect(classes()).toContain("print:hidden");
    prints = true;
    item("a", { title: "Again" });
    await act(drawn);
    expect(classes()).not.toContain("print:hidden");
    // Where it is off there is nothing for the paper, whatever it says.
    item("b");
    await act(drawn);
    expect(classes()).toContain("print:hidden");
  });

  it("is also above a body that fills the window, and not on a template", async () => {
    item("a", { pageType: "whiteboard" });
    await draw(
      <SurfaceFrame page={client.getQueryData<PageDetail>(keys.page("p"))!} defaultExpanded toolbar={<b />}>
        board
      </SurfaceFrame>,
    );
    expect(inSection()).toBe("p db a true");
    item("a", { template: true });
    await itemPage();
    expect(shown.having("data-template-banner")).toHaveLength(1);
    expect(shown.having("data-plugin-section")).toEqual([]);
    item("a", { template: true, pageType: "whiteboard" });
    await draw(
      <SurfaceFrame page={client.getQueryData<PageDetail>(keys.page("p"))!} defaultExpanded toolbar={<b />}>
        board
      </SurfaceFrame>,
    );
    expect(shown.having("data-plugin-section")).toEqual([]);
  });

  it("that fails says so in its place, and the page stays", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    featureSections[0]!.part = part("section", () => {
      throw new Error("no");
    });
    item("a");
    await itemPage();
    expect(inSection()).toBe(`Pulse${t("feature.partFailed")}`);
    expect(shown.having("data-text-place")).toHaveLength(1);
    error.mockRestore();
  });

  it("can be a third-party plugin's, where the plugin is on and allowed", async () => {
    const register = (more: Partial<PluginPageSection> = {}) =>
      act(async () => {
        await activateClient({ id: "jira" }, (nibloft) =>
          nibloft.registerPageSection("issues", {
            Section: ({ pageId, workspaceId, canEdit }) => <i data-probe={`${pageId} ${workspaceId} ${canEdit}`} />,
            // A method: it keeps its `this`.
            title(this: PluginPageSection | undefined) {
              return this?.Section ? "Issues" : "lost";
            },
            ...more,
          }),
        );
        setEnabledPlugins(["jira"]);
        await drawn();
      });
    item("b", {}, section({ pluginId: "jira", name: "issues", fallback: "Needs Jira." }));
    await itemPage();
    expect(inSection()).toBe("jiraNeeds Jira.");
    await register();
    expect(inSection()).toBe("p b true");
    expect(shown.textContent).toContain("Issues");
    expect(shown.having("data-plugin-section")[0]!.attributes.class).toContain("print:hidden");
    await act(async () => {
      setEnabledPlugins([]);
      await drawn();
    });
    // None of its code is asked any more, not even for the heading.
    expect(inSection()).toBe("jiraNeeds Jira.");
    // Forbidden in the space by a policy: the same, though the plugin is on.
    state.allowed = "denied";
    const title = vi.fn(() => "Issues");
    await register({ title });
    expect(inSection()).toBe("jiraNeeds Jira.");
    expect(title).not.toHaveBeenCalled();
    expect(loaded).toEqual([]);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("no");
      },
    ],
    ["isn't a function", "Issues"],
    ["gives no text", () => ({})],
  ])("keeps the page when the title of a plugin's section %s", async (_what, title) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    item("b", {}, section({ pluginId: "jira", name: "issues" }));
    await itemPage();
    await act(async () => {
      await activateClient({ id: "jira" }, (nibloft) =>
        nibloft.registerPageSection("issues", { Section: () => <i data-probe="drawn" />, title } as unknown as PluginPageSection),
      );
      setEnabledPlugins(["jira"]);
      await drawn();
    });
    expect(inSection()).toBe("drawn");
    expect(shown.textContent).toContain("jira");
    expect(shown.having("data-text-place")).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("a third-party plugin's section", () => {
  type Sdk = Parameters<Parameters<typeof activateClient>[1]>[0];
  let sdk: Sdk;
  const register = (content: () => ReactNode = () => <i data-probe="drawn" />) =>
    act(async () => {
      // First, as the app does: it belongs to the session that the code is started in.
      setEnabledPlugins(["jira"]);
      await activateClient({ id: "jira" }, (nibloft) => {
        sdk = nibloft;
        nibloft.registerPageSection("issues", { Section: content });
      });
      await drawn();
    });
  const again = (change: () => void) =>
    act(async () => {
      change();
      await drawn();
    });
  beforeEach(() => item("b", {}, section({ pluginId: "jira", name: "issues" })));

  it("goes when the page is lost to this person", async () => {
    await itemPage();
    await register();
    expect(inSection()).toBe("drawn");
    await again(() => {
      state.lost = true;
      setEnabledPlugins(["jira", "other"]);
    });
    expect(inSection()).toBe("jiraNeeds Probe.");
  });

  it("isn't kept for the next account, nor taken from code that the last one started", async () => {
    await itemPage();
    await register();
    const old = sdk;
    await again(() => {
      state.session = "two";
      setEnabledPlugins(["jira"]);
    });
    expect(inSection()).toBe("jiraNeeds Probe.");
    await again(() => old.registerPageSection("issues", { Section: () => <i data-probe="of the last account" /> }));
    expect(inSection()).toBe("jiraNeeds Probe.");
    await register();
    expect(inSection()).toBe("drawn");
  });

  it("that fails says so in its place, and the page stays", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await itemPage();
    await register(() => {
      throw new Error("no");
    });
    expect(inSection()).toBe(`jira${t("feature.partFailed")}`);
    expect(shown.having("data-text-place")).toHaveLength(1);
    error.mockRestore();
  });
});

describe("the Tasks place and Home", () => {
  const tasks = () => draw(<TasksPage />, "/tasks");
  const home = async () => {
    client.setQueryData(["home"], "h");
    const detail = { id: "h", workspaceId: "own", parentId: null, kind: "page", pageType: "document", title: "Home", role: "full", home: true };
    client.setQueryData(keys.page("h"), { ...detail, breadcrumb: [], icon: null, cover: null, locked: false });
    await draw(<HomePage />);
  };

  it.each([
    ["a group in Tasks", tasks, "data-group", "group"],
    ["a widget on Home", home, "data-widget", "widget"],
  ])("have %s for each space where the feature is on, until it is switched off", async (_what, open, attribute, name) => {
    await open();
    expect(all(attribute)).toEqual(["a Space a"]);
    await change(A, space("b", ["probe"]));
    expect(all(attribute)).toEqual(["a Space a", "b Space b"]);
    await change(space("a"), B);
    expect(all(attribute)).toEqual([]);
    expect(loaded).toEqual([name]);
  });

  it.each([
    ["Tasks", tasks],
    ["Home", home],
  ])("have nothing of it in %s where it is off everywhere, and none of its code", async (_place, open) => {
    spaces(B, space("c"));
    await open();
    expect([...all("data-group"), ...all("data-widget"), ...all("data-feature-part")]).toEqual([]);
    expect(loaded).toEqual([]);
  });
});

describe("the code of these parts", () => {
  it("is loaded ahead only for somebody with a space where the feature is on", async () => {
    const ahead = async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      vi.stubGlobal("requestIdleCallback", (run: () => void) => run());
      const stop = preloadRest({ role: "member" });
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 200));
      stop();
      return [...loaded].sort();
    };
    spaces(B);
    for (const place of ["/tasks", "/", "/page/p"]) await preloadPlace(place);
    expect(await ahead()).toEqual([]);
    spaces(A, B);
    expect(await ahead()).toEqual(["group", "section", "widget"]);
  });
});
