// Setting up a tracker in the browser: what the dialog asks and sends, and what there is to say of a setup that stopped.
import { t } from "@nibloft/shared";
import type { PartProgress, TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { useWorkspacePages } from "../src/lib/queries";
import { Progress } from "../src/trackers/Progress";
import { TrackersPage } from "../src/trackers/TrackersPage";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  Object.assign(Object.getPrototypeOf(document.createElement("div")), { focus() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return {
    asked: [] as [string, any?][],
    server: {
      role: "owner",
      setups: [] as unknown[],
      progress: null as unknown,
      access: null as unknown,
      answer: undefined as unknown,
      pages: [] as unknown[],
      link: null as unknown,
      slowLink: undefined as Promise<void> | undefined,
      publicLinks: true,
      trackers: [] as unknown[],
      slow: undefined as Promise<void> | undefined,
    },
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    asked.push(method === "GET" ? [`GET ${path}`] : [`${method} ${path}`, body]);
    if (path === "/workspaces") return { workspaces: [{ id: "a", name: "Web team", role: server.role, kind: "shared", icon: null, position: 1 }] };
    if (path === "/workspaces/a/pages") return (await server.slow, { pages: server.pages });
    if (path.endsWith("/access")) return { access: server.access };
    if (path.endsWith("/public-link")) return (await server.slowLink, { link: server.link });
    if (path.includes("/progress/")) return { progress: server.progress };
    if (method !== "GET") {
      const answer = await server.answer;
      if (answer instanceof Error) throw answer;
      // What is finished isn't in the list any more, as on the server.
      if ((answer as { state?: string })?.state === "finished") server.setups = [];
      return method === "DELETE" ? ((server.setups = []), null) : { setup: answer };
    }
    return path.endsWith("/setups") ? { setups: server.setups } : { trackers: server.trackers };
  },
}));
vi.mock("../src/lib/client-policy", async (original) => ({
  ...(await original<object>()),
  useWorkspacePolicy: () => ({ features: { publicLinks: server.publicLinks } }),
}));
// The frame of a dialog handles the focus, which this DOM doesn't have.
vi.mock("../src/components/ui", async (original) => ({ ...(await original<object>()), Modal: ({ children }: { children: ReactNode }) => children }));

const ROUTE = "/features/product_management";
const setup = (more: Partial<TrackerSetupInfo>): TrackerSetupInfo => ({
  id: "s",
  kind: "new",
  name: "Web",
  state: "finished",
  steps: [
    { name: "databases", state: "done" },
    { name: "views", state: "waiting" },
  ],
  offers: [],
  trackerId: "tracker",
  opens: "items",
  createdAt: "2027-01-01T00:00:00.000Z",
  ...more,
});

let root: Root;
let shown: TinyNode;
let at = "";
function Where() {
  at = useLocation().pathname;
  // As the sidebar does: the pages are read again after a setup.
  useWorkspacePages("a");
  return null;
}
beforeEach(() => {
  asked.length = 0;
  Object.assign(server, {
    role: "owner",
    setups: [],
    progress: null,
    answer: setup({}),
    pages: [],
    link: null,
    slowLink: undefined,
    publicLinks: true,
    trackers: [],
    slow: undefined,
  });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));
async function draw(children: ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          {children}
          <Where />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
type Props = {
  onChange: (event: unknown) => void;
  onClick: () => void;
  onSubmit: (event: unknown) => void;
  type?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
};
const elements = (name: string) =>
  shown
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ node, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));
const press = async (text: string) => {
  await act(async () =>
    elements("button")
      .find(({ node }) => node.textContent === text)!
      .props.onClick(),
  );
  await settle();
};
const inputs = (type?: string) => elements("input").filter(({ props }) => props.type === type);
const type = (index: number, value: string) => act(async () => inputs()[index]!.props.onChange({ target: { value } }));
const submit = async () => {
  await act(async () => elements("form")[0]!.props.onSubmit({ preventDefault() {} }));
  await settle();
};
const sent = () => asked.filter(([line]) => line === `POST ${ROUTE}/spaces/a/setups`).map(([, body]) => body);
const open = async () => {
  await draw(<TrackersPage workspaceId="a" />);
  await press(t("trackerSetup.title"));
};

it("the answers that are there already are enough, and the board opens", async () => {
  await open();
  await submit();
  expect(sent()).toEqual([
    {
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: "new",
      answers: {
        name: "Web team",
        project: { name: "Web team", key: "WT" },
        way: "software",
        estimate: "points",
        sprints: true,
        releases: true,
        roadmap: false,
        parentId: null,
      },
    },
  ]);
  expect(at).toBe("/page/items");
});

it("the key follows the name of the project until somebody writes one, and a key that can't be one isn't sent", async () => {
  await open();
  await type(1, "Website");
  expect(inputs()[2]!.props.value).toBe("WEB");
  await type(2, "shop");
  await type(1, "Mobile app");
  expect(inputs()[2]!.props.value).toBe("SHOP");
  await type(2, "1X");
  expect(shown.textContent).toContain(t("trackerSetup.keyWrong"));
  expect(elements("button").find(({ node }) => node.textContent === t("trackerSetup.start"))!.props.disabled).toBe(true);
});

it("the way of working brings its defaults, and an answer given stays", async () => {
  await open();
  const ticked = () => inputs("checkbox").map(({ props }) => props.checked);
  const way = (value: string) =>
    act(async () =>
      inputs("radio")
        .find(({ props }) => props.value === value)!
        .props.onChange({}),
    );
  await way("general");
  // Without releases there is no roadmap to ask about.
  expect([elements("select")[0]!.props.value, ticked()]).toEqual(["none", [false, false]]);
  await act(async () => inputs("checkbox")[0]!.props.onChange({ target: { checked: true } }));
  await way("product");
  expect([elements("select")[0]!.props.value, ticked()]).toEqual(["sizes", [true, true, false]]);
  await act(async () => inputs("checkbox")[2]!.props.onChange({ target: { checked: true } }));
  await act(async () => inputs("checkbox")[1]!.props.onChange({ target: { checked: false } }));
  await submit();
  expect(sent()[0].answers).toMatchObject({ way: "product", estimate: "sizes", sprints: true, releases: false, roadmap: false });
});

it("says before it starts that a tracker below a public page is public, too", async () => {
  server.pages = [{ id: "team", title: "Team", parentId: null, kind: "page", pageType: "document" }];
  const warns = async (link: object | null) => {
    await act(async () => root.render(null));
    server.link = link;
    await open();
    // The roadmap says so, too.
    await act(async () => inputs("checkbox")[2]!.props.onChange({ target: { checked: true } }));
    expect(shown.textContent).toContain(t("trackerSetup.roadmapHelp"));
    await act(async () => elements("select")[1]!.props.onChange({ target: { value: "team" } }));
    await settle();
    const text = shown.textContent;
    const warned = text.includes(t("trackerSetup.placePublic"));
    expect([text.includes(t("trackerSetup.placeHelp")), text.includes(t("trackerSetup.roadmapHelp"))]).toEqual([!warned, !warned]);
    return warned;
  };
  expect(await warns(null)).toBe(false);
  expect(asked).toContainEqual(["GET /pages/team/public-link"]);
  expect(await warns({ includeSubpages: true, expired: false })).toBe(true);
  expect(await warns({ includeSubpages: false, expired: false })).toBe(false);
  expect(await warns({ includeSubpages: true, expired: true })).toBe(false);
  // Links that the space doesn't allow any more open nothing.
  server.publicLinks = false;
  expect(await warns({ includeSubpages: true, expired: false })).toBe(false);
});

it("doesn't start before it knows whether the place is public", async () => {
  server.pages = [{ id: "team", title: "Team", parentId: null, kind: "page", pageType: "document" }];
  server.link = { includeSubpages: true, expired: false };
  let arrive = () => {};
  server.slowLink = new Promise((done) => (arrive = done));
  await open();
  await type(0, "Web");
  const start = () => elements("button").find(({ node }) => node.textContent === t("trackerSetup.start"))!.props as { disabled?: boolean };
  expect(start().disabled).toBe(false);
  await act(async () => elements("select")[1]!.props.onChange({ target: { value: "team" } }));
  await settle();
  expect(start().disabled).toBe(true);
  arrive();
  await settle();
  expect([start().disabled, shown.textContent.includes(t("trackerSetup.placePublic"))]).toEqual([false, true]);
});

it("each tracker stands under its name", async () => {
  const tracker = (id: string, title: string) => ({
    id,
    title,
    taskList: true,
    parts: [{ part: "items", database: { id, title: "Work items", icon: null }, columns: [] }],
  });
  server.trackers = [tracker("a", "Web"), tracker("b", "Ops")];
  await draw(<TrackersPage workspaceId="a" />);
  expect(elements("h2").map(({ node }) => node.textContent)).toEqual(["Web", "Ops"]);
});

it("sent again after a lost connection it is the same setup, with another answer another one", async () => {
  server.answer = new ApiError(0, "offline", "No connection");
  await open();
  await submit();
  expect(shown.textContent).toContain("No connection");
  await submit();
  await type(0, "Other");
  await submit();
  const ids = sent().map(({ id }) => id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("the page that the setup itself makes is no place to choose while it runs", async () => {
  let answer!: (setup: TrackerSetupInfo) => void;
  server.answer = new Promise((resolve) => (answer = resolve));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TrackersPage workspaceId="a" />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
  await press(t("trackerSetup.title"));
  await submit();
  server.pages = [{ id: "new", title: "Web team", parentId: null, kind: "page", pageType: "document" }];
  await act(async () => void client.invalidateQueries({ queryKey: ["pages", "a"] }));
  await settle();
  expect(shown.textContent).not.toContain(t("trackerSetup.placeTop"));
  await act(async () => answer(setup({})));
  await settle();
});

it("a setup that stopped says where, goes on, and opens the board", async () => {
  const message = "The disk is full.";
  server.setups = [setup({ state: "stopped", failed: { step: "views", message } })];
  await draw(<TrackersPage workspaceId="a" />);
  const text = shown.textContent;
  expect(text).toContain(t("trackerSetup.unfinished", { name: "Web" }));
  expect(text).toContain(t("trackerSetup.stoppedAt", { step: t("trackerSetup.step.views") }));
  expect(text).toContain(message);
  // The list of setups is there before the pages of the sidebar: the card is gone when the answer is acted on.
  let arrive!: () => void;
  server.slow = new Promise((resolve) => (arrive = resolve));
  await press(t("trackerSetup.continue"));
  expect(asked).toContainEqual([`POST ${ROUTE}/setups/s/continue`, undefined]);
  expect(shown.textContent).not.toContain(message);
  arrive();
  await settle();
  expect(at).toBe("/page/items");
});

it("discarding one asks first", async () => {
  server.setups = [setup({ state: "stopped" })];
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await draw(<TrackersPage workspaceId="a" />);
  await press(t("trackerSetup.forget"));
  expect(confirm).toHaveBeenCalledWith(t("trackerSetup.confirmForget", { name: "Web" }));
  expect(asked.some(([line]) => line.startsWith("DELETE"))).toBe(false);
  confirm.mockReturnValue(true);
  await press(t("trackerSetup.forget"));
  expect(asked).toContainEqual([`DELETE ${ROUTE}/setups/s`, undefined]);
  expect(shown.textContent).not.toContain(t("trackerSetup.unfinished", { name: "Web" }));
});

it("offers what this server can do only now, and says nothing of a setup that is at work", async () => {
  server.setups = [setup({ offers: ["sharing"] }), setup({ id: "busy", name: "Busy", state: "running" })];
  // Somebody has a project already.
  const project = { id: "kiosk", title: "Kiosk", items: 3, people: [{ name: "Cleo", role: "viewer" as const }], groups: [], invitations: [] };
  server.access = { projects: [project], columns: ["Name"], options: [], outside: 0, fingerprint: "one" };
  // The list is a part of its own. Loaded here, it is there at once, however busy the computer is.
  await import("../src/trackers/Adopt");
  await draw(<TrackersPage workspaceId="a" />);
  expect(shown.textContent).toContain(t("trackerSetup.offer", { name: "Web" }));
  expect(shown.textContent).not.toContain("Busy");
  expect(shown.textContent).toContain("Cleo");
  await press(t("trackerSetup.offerAccept"));
  expect(asked).toContainEqual([`POST ${ROUTE}/setups/s/continue`, { seen: "one" }]);
  expect(at).toBe("/");
});

it("who isn't an owner is told whom to ask, and asks for no setups", async () => {
  server.role = "editor";
  await draw(<TrackersPage workspaceId="a" />);
  expect(shown.textContent).toContain(t("trackerSetup.inviteOthers"));
  expect(shown.textContent).not.toContain(t("trackerSetup.title"));
  expect(asked.some(([line]) => line.endsWith("/setups"))).toBe(false);
});

it("progress never says 100 % while an item is open", async () => {
  const progress = async (value: Omit<PartProgress, "databaseId"> | null) => {
    server.progress = value && { ...value, databaseId: "items" };
    await draw(<Progress key={JSON.stringify(value)} pageId="p" databaseId="d" workspaceId="a" canEdit />);
    return shown.textContent;
  };
  expect(await progress({ done: 299, started: 1, total: 300, cancelled: 2 })).toContain("99");
  expect(shown.textContent).toContain(t("trackerSetup.progressStarted", { count: 1 }));
  expect(shown.textContent).toContain(t("trackerSetup.progressCancelled", { count: 2 }));
  expect(await progress({ done: 2, started: 0, total: 2, cancelled: 0 })).toContain("100");
  for (const none of [null, { done: 0, started: 0, total: 0, cancelled: 0 }]) expect(await progress(none)).toBe(t("trackerSetup.progressNone"));
});
