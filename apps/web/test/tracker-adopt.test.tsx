// "Use existing databases" in the browser: what the dialog asks the server, what it shows of the answer, and what it starts.
import { t } from "@nibloft/shared";
import type { ProjectAccess } from "@nibloft/shared/project-sharing";
import type { AdoptComparison, AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import type { TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { TrackersPage } from "../src/trackers/TrackersPage";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  Object.assign(Object.getPrototypeOf(document.createElement("div")), { focus() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The moment the dialog waits before it asks the server (300 ms) is short here.
  const later = setTimeout;
  vi.stubGlobal("setTimeout", (run: () => void, ms?: number) => later(run, ms === 300 ? 5 : ms));
  return {
    asked: [] as [string, any?][],
    server: {
      setups: [] as unknown[],
      compare: (_draft: any): unknown => undefined,
      start: (_body: any): unknown => undefined,
      goOn: (_body: any): unknown => undefined,
      access: null as unknown,
    },
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    asked.push(method === "GET" ? [`GET ${path}`] : [`${method} ${path}`, body]);
    const answer = (value: unknown) => {
      if (value instanceof Error) throw value;
      return value;
    };
    if (path === "/workspaces") return { workspaces: [{ id: "a", name: "Team", role: "owner", kind: "shared", icon: null, position: 1 }] };
    if (path === "/workspaces/a/pages") return { pages: [] };
    if (path.endsWith("/adoptable"))
      return {
        databases: [
          { id: "packages", title: "Packages", icon: null },
          { id: "projects", title: "Projects", icon: null },
          { id: "old", title: "Old plans", icon: null, refusal: "locked" },
        ],
        suggested: { items: "packages", projects: "projects" },
      };
    if (path.endsWith("/comparison")) return { comparison: answer(server.compare(body)) };
    if (path.endsWith("/access")) return { access: server.access };
    if (path.endsWith("/continue")) return { setup: answer(server.goOn(body)) };
    if (path.endsWith("/setups")) return method === "POST" ? { setup: answer(server.start(body)) } : { setups: server.setups };
    return { trackers: [] };
  },
}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy: () => ({ features: {} }) }));
vi.mock("../src/components/ui", async (original) => ({ ...(await original<object>()), Modal: ({ children }: { children: ReactNode }) => children }));

const ROUTE = "/features/product_management";
const setup = (more: Partial<TrackerSetupInfo> = {}): TrackerSetupInfo => ({
  id: "s",
  kind: "adopt",
  name: "Workshop",
  state: "finished",
  steps: [{ name: "sharing", state: "open" }],
  offers: [],
  trackerId: "tracker",
  opens: "packages",
  createdAt: "2027-01-01T00:00:00.000Z",
  ...more,
});
const access = (fingerprint: string, person: string): ProjectAccess => ({
  projects: [{ id: "kiosk", title: "Kiosk", items: 3, people: [{ name: person, role: "viewer" }], groups: [], invitations: [] }],
  columns: ["Name", "Status"],
  options: [],
  outside: 0,
  fingerprint,
});

/** What the server makes of a draft, in short: what was chosen, and its own suggestions for the rest. */
function compared(draft: AdoptDraftInput, more: Partial<AdoptComparison> = {}): AdoptComparison {
  const assignee = draft.columns?.items?.["task.assignee"];
  const numbers = draft.numbers ?? { on: false, from: null };
  return {
    name: "Workshop",
    basis: `basis of ${JSON.stringify(draft)}`,
    answers: {
      databases: {
        items: draft.databases.items,
        projects: draft.databases.projects,
        sprints: draft.databases.sprints ?? null,
        releases: draft.databases.releases ?? null,
      },
      columns: { items: { "task.status": "status", ...(assignee && { "task.assignee": assignee }) } },
      statuses: { status: { idea: "backlog", ...draft.statuses?.status } },
      options: draft.options ?? ["done"],
      numbers,
      keys: { kiosk: "KIO", ...draft.keys },
      defaultProject: draft.defaultProject ?? null,
      links: { related: "new", ...draft.links },
      views: draft.views ?? ["board", "mine"],
      templates: false,
      layouts: draft.layouts ?? ["projects"],
      share: null,
    },
    databases: [
      {
        part: "items",
        id: draft.databases.items,
        title: "Packages",
        columns: [
          { meaning: "task.status", choice: "status", fitting: [{ id: "status", name: "State" }], required: true },
          {
            meaning: "task.assignee",
            ...(assignee && { choice: assignee }),
            fitting: [
              { id: "owner", name: "Owner" },
              { id: "helper", name: "Helper" },
            ],
          },
        ],
        statuses: [
          {
            id: "status",
            name: "State",
            options: [{ id: "idea", name: "Idea", now: "todo", category: draft.statuses?.status?.idea ?? "backlog" }],
            missing: ["done"],
          },
        ],
        added: ["Priority"],
        unused: ["Phase"],
        arranged: true,
      },
      {
        part: "projects",
        id: "projects",
        title: "Projects",
        columns: [{ meaning: "number.key", choice: "new", fitting: [] }],
        statuses: [],
        added: [],
        unused: [],
        arranged: false,
      },
    ],
    numbers: {
      sources: [{ id: "nr", name: "Nr" }],
      kept: numbers.from ? 4 : 0,
      refused: numbers.from ? { total: 1, rows: [{ id: "lamp", title: "Lamp", text: "4", problem: "twice" }] } : { total: 0, rows: [] },
      projects: [{ id: "kiosk", title: "Kiosk", key: null }],
      projectCount: 1,
      counts: numbers.on ? [{ id: "kiosk", title: "Kiosk", key: "KIO", highest: 9, next: 12 }] : [],
    },
    items: { total: 9, open: 5, many: false, withoutProject: 2, locked: { total: 0, rows: [] }, inTrash: 0 },
    links: [{ kind: "related", there: false, columns: [{ id: "see", name: "See also", role: "related" }] }],
    views: [{ view: "board" }, { view: "mine" }, { view: "project", there: "Per project" }],
    templates: 2,
    sharing: { possible: false },
    blocked: !assignee,
    ...more,
  };
}

let root: Root;
let shown: TinyNode;
let at = "";
function Where() {
  at = useLocation().pathname;
  return null;
}
beforeEach(() => {
  asked.length = 0;
  Object.assign(server, { setups: [], compare: compared, start: () => setup(), goOn: () => setup(), access: null });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
/** In steps: what follows from an answer is drawn at the end of each. */
async function settle() {
  for (let step = 0; step < 8; step += 1) await act(() => new Promise((done) => setTimeout(done, 10)));
}
async function draw() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <TrackersPage workspaceId="a" />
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
const elements = (name: string, within: TinyNode = shown) =>
  within
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ node, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));
const button = (text: string) => elements("button").find(({ node }) => node.textContent === text)!;
const press = async (text: string) => {
  await act(async () => button(text).props.onClick());
  await settle();
};
const change = async (element: { props: Props }, value: string) => {
  await act(async () => element.props.onChange({ target: { value } }));
  await settle();
};
/** The choice that stands beside a text. */
const choice = (label: string) => elements("select").find(({ node }) => node.parentNode!.textContent.startsWith(label))!;
const tick = async (label: string, checked: boolean) => {
  const found = elements("label").find(({ node }) => node.textContent.startsWith(label))!;
  await act(async () => elements("input", found.node)[0]!.props.onChange({ target: { checked } }));
  await settle();
};
const submit = async () => {
  await act(async () => elements("form")[0]!.props.onSubmit({ preventDefault() {} }));
  await settle();
};
const drafts = () => asked.filter(([line]) => line === `POST ${ROUTE}/spaces/a/comparison`).map(([, body]) => body as AdoptDraftInput);
const sent = () => asked.filter(([line]) => line === `POST ${ROUTE}/spaces/a/setups`).map(([, body]) => body);
const open = async () => {
  await draw();
  await press(t("trackerSetup.title"));
  await act(async () =>
    elements("input")
      .find(({ props }) => props.value === "existing")!
      .props.onChange({}),
  );
  // The dialog's own code is loaded with the first of them.
  await vi.waitFor(async () => (await settle(), expect(drafts()).toHaveLength(1)), { timeout: 4000 });
  await settle();
};

it("shows what the server found, and doesn't start before everything is chosen", async () => {
  await open();
  expect(drafts()).toEqual([{ databases: { items: "packages", projects: "projects", sprints: null, releases: null } }]);
  for (const text of [
    t("adopt.added", { names: "Priority" }),
    t("adopt.unused", { names: "Phase" }),
    t("adopt.several"),
    t("adopt.before", { name: t("status.group.todo") }),
    t("adopt.thereAs", { name: "Per project" }),
    t("adopt.layoutThere", { name: "Packages" }),
    t("adopt.templatesThere"),
    t("adopt.withoutProject", { count: 2 }),
    t("adopt.shareLater"),
    t("adopt.noUndo"),
    `Old plans (${t("adopt.mark.locked")})`,
  ])
    expect(shown.textContent, text).toContain(text);
  expect(shown.textContent).not.toContain("lot");
  expect(button(t("trackerSetup.start")).props.disabled).toBe(true);
  await submit();
  expect(sent()).toEqual([]);

  await change(choice(t("taskList.assignee")), "helper");
  expect(drafts().at(-1)!.columns).toEqual({ items: { "task.assignee": "helper" } });
  expect(button(t("trackerSetup.start")).props.disabled).toBe(false);
  await submit();
  const comparison = compared(drafts().at(-1)!);
  expect(sent()).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), kind: "adopt", answers: { ...comparison.answers, basis: comparison.basis } }]);
  expect(at).toBe("/page/packages");
});

it("each correction is sent along with those before it", async () => {
  await open();
  await change(choice(t("taskList.assignee")), "owner");
  await change(
    elements("select").find(({ node }) => node.parentNode!.textContent.startsWith("Idea"))!,
    "in_progress",
  );
  await tick(t("adopt.addOption", { name: t("status.group.done") }), false);
  await tick(t("adopt.view.mine"), false);
  await change(choice(t("adopt.assign")), "kiosk");
  await change(choice(t("related.title")), "see:related");
  await act(async () =>
    elements("input", elements("label").find(({ node }) => node.textContent.startsWith(t("adopt.numbersOn")))!.node)[0]!.props.onChange({}),
  );
  await settle();
  // The one column with numbers is suggested, and who can't keep theirs is named.
  expect(shown.textContent).toContain(t("adopt.kept", { count: 4 }));
  expect(shown.textContent).toContain(`Lamp: 4 (${t("adopt.refused.twice")})`);
  const key = () => elements("input").find(({ props }) => props.value === "KIO" || props.value === "1K" || props.value === "SHOP")!;
  const before = drafts().length;
  await change(key(), "1k");
  expect(shown.textContent).toContain(t("trackerSetup.keyWrong"));
  expect([drafts().length, button(t("trackerSetup.start")).props.disabled]).toEqual([before, true]);
  await change(key(), "shop");
  expect(drafts().at(-1)).toEqual({
    databases: { items: "packages", projects: "projects", sprints: null, releases: null },
    columns: { items: { "task.assignee": "owner" } },
    statuses: { status: { idea: "in_progress" } },
    options: [],
    views: ["board"],
    defaultProject: "kiosk",
    links: { related: "see:related" },
    numbers: { on: true, from: "nr" },
    keys: { kiosk: "SHOP" },
  });
  // Of another database, none of it says anything.
  await change(choice(t("trackers.items")), "projects");
  expect(drafts().at(-1)).toEqual({ databases: { items: "projects", projects: "projects", sprints: null, releases: null } });
});

it("starts nothing while the answer to a change is still on its way", async () => {
  await open();
  await change(choice(t("taskList.assignee")), "owner");
  let answer = () => {};
  server.compare = (draft) => new Promise((done) => (answer = () => done(compared(draft))));
  await change(choice(t("taskList.assignee")), "helper");
  expect(button(t("trackerSetup.start")).props.disabled).toBe(true);
  await submit();
  expect(sent()).toEqual([]);
  await act(async () => answer());
  await settle();
  expect(button(t("trackerSetup.start")).props.disabled).toBe(false);
});

it("says that something changed meanwhile, and shows the new comparison", async () => {
  await open();
  await change(choice(t("taskList.assignee")), "owner");
  server.start = () => new ApiError(409, "tracker_comparison_changed", t("adopt.changed"));
  server.compare = (draft) => compared(draft, { basis: "another", items: { ...compared(draft).items, open: 2100, many: true, withoutProject: 0 } });
  await submit();
  expect(shown.textContent).toContain(t("adopt.changed"));
  expect(shown.textContent).toContain(t("adopt.many", { count: (2100).toLocaleString() }));
  server.start = () => setup();
  await submit();
  expect(sent().map(({ answers }) => answers.basis === "another")).toEqual([false, true]);
  expect(sent()[1].id).not.toBe(sent()[0].id);
});

it("access through projects is asked for with the list of people, and a list that changed has to be seen again", async () => {
  server.compare = (draft) =>
    compared(draft, {
      sharing: { possible: true, access: access("one", "Cleo") },
      answers: { ...compared(draft).answers, share: draft.share === "one" ? "one" : null },
    });
  await open();
  await change(choice(t("taskList.assignee")), "owner");
  expect(shown.textContent).toContain(`Cleo (${t("role.page.viewer")})`);
  const ticked = () => elements("input", elements("label").find(({ node }) => node.textContent.startsWith(t("adopt.share")))!.node)[0]!.props.checked;
  expect(ticked()).toBe(false);
  await tick(t("adopt.share"), true);
  expect([drafts().at(-1)!.share, ticked()]).toEqual(["one", true]);
  server.compare = (draft) => compared(draft, { sharing: { possible: true, access: access("two", "Dora") } });
  await tick(t("adopt.view.mine"), false);
  expect(ticked()).toBe(false);
  expect(shown.textContent).toContain(t("adopt.shareChanged"));
  expect(shown.textContent).toContain("Dora");
});

it("what a server can do only later is offered with the list, and done with the list that was seen", async () => {
  server.setups = [setup({ offers: ["sharing"] })];
  server.access = access("one", "Cleo");
  server.goOn = () => {
    server.access = access("two", "Dora");
    return setup({ offers: ["sharing"] });
  };
  await draw();
  expect(shown.textContent).toContain(`Cleo (${t("role.page.viewer")})`);
  // Nothing is added by then: the columns are all there.
  expect(shown.textContent).toContain(t("adopt.shareColumnsOnly", { names: "Name and Status" }));
  await press(t("trackerSetup.offerAccept"));
  expect(asked).toContainEqual([`POST ${ROUTE}/setups/s/continue`, { seen: "one" }]);
  expect(shown.textContent).toContain(t("adopt.shareChanged"));
  expect(shown.textContent).toContain("Dora");
  server.goOn = () => ((server.setups = []), setup());
  await press(t("trackerSetup.offerAccept"));
  expect(asked).toContainEqual([`POST ${ROUTE}/setups/s/continue`, { seen: "two" }]);
});

it("shows where the IDs go on, and leaves out a number that stands far apart if they say so", async () => {
  const kiosk = { id: "kiosk", title: "Kiosk", key: "KIO", highest: 20270102, next: 20270103 };
  const stray = { total: 1, rows: [{ id: "roof", title: "Roof", number: 20270102, where: "trash" as const }] };
  server.compare = (draft) => {
    const plain = compared(draft);
    const isLeft = draft.numbers?.leaveOut?.includes("kiosk");
    return { ...plain, numbers: { ...plain.numbers, counts: [{ ...kiosk, ...(isLeft && { highest: 9, next: 10 }), stray }] } };
  };
  await open();
  await act(async () =>
    elements("input", elements("label").find(({ node }) => node.textContent.startsWith(t("adopt.numbersOn")))!.node)[0]!.props.onChange({}),
  );
  await settle();
  expect(shown.textContent).toContain(t("adopt.count", { name: "Kiosk", highest: "KIO-20270102", next: "KIO-20270103" }));
  expect(shown.textContent).toContain(t("adopt.stray", { name: "Kiosk", count: 1 }));
  expect(shown.textContent).toContain(`Roof: 20270102 (${t("adopt.where.trash")})`);
  await tick(t("adopt.strayLeave", { count: 1 }), true);
  expect(drafts().at(-1)!.numbers).toEqual({ on: true, from: "nr", leaveOut: ["kiosk"] });
  expect(shown.textContent).toContain(t("adopt.count", { name: "Kiosk", highest: "KIO-9", next: "KIO-10" }));
  await tick(t("adopt.strayLeave", { count: 1 }), false);
  expect(drafts().at(-1)!.numbers!.leaveOut).toEqual([]);
});

it("names locked items, locked projects, keys that other IDs begin with, and what is in the trash", async () => {
  server.compare = (draft) => {
    const plain = compared(draft);
    const projects: AdoptComparison["numbers"]["projects"] = [
      { id: "kiosk", title: "Kiosk", key: null, problem: "used" },
      { id: "garden", title: "Garden", key: null, locked: true },
    ];
    return {
      ...plain,
      numbers: { ...plain.numbers, projects, projectCount: 2 },
      items: { ...plain.items, locked: { total: 1, rows: [{ id: "signs", title: "Signs" }] }, inTrash: 3 },
    };
  };
  await open();
  expect(shown.textContent).toContain(t("adopt.inTrash", { count: 3 }));
  expect(shown.textContent).toContain(t("adopt.quiet"));
  expect(shown.textContent).toContain(t("adopt.locks"));
  // They are only left out of something if the others get a project.
  expect(shown.textContent).not.toContain("Signs");
  await change(choice(t("adopt.assign")), "kiosk");
  expect(shown.textContent).toContain(t("adopt.lockedItems", { count: 1 }));
  expect(shown.textContent).toContain("Signs");
  await act(async () =>
    elements("input", elements("label").find(({ node }) => node.textContent.startsWith(t("adopt.numbersOn")))!.node)[0]!.props.onChange({}),
  );
  await settle();
  expect(shown.textContent).toContain(t("adopt.keyProblem.used", { key: "KIO" }));
  expect(shown.textContent).toContain(t("adopt.keyLocked"));
});

it("a setup that left locked items says so before it goes to them, and offers them once they are unlocked", async () => {
  const left = { total: 2, rows: [{ id: "signs", title: "Signs" }] };
  server.start = () => setup({ steps: [{ name: "assign", state: "open" }], left });
  await open();
  await change(choice(t("taskList.assignee")), "owner");
  await submit();
  for (const text of [t("adopt.left", { name: "Workshop", count: 2 }), "Signs", t("adopt.andMore", { count: 1 }), t("adopt.leftHow")])
    expect(shown.textContent, text).toContain(text);
  expect(at).toBe("/");
  await press(t("common.open"));
  expect(at).toBe("/page/packages");

  await act(async () => root.unmount());
  root = createRoot(shown as unknown as Element);
  server.setups = [setup({ offers: ["assign"], left })];
  server.goOn = () => ((server.setups = []), setup());
  await draw();
  expect(shown.textContent).toContain(t("adopt.offerLeft", { name: "Workshop", count: 2 }));
  await press(t("adopt.offerLeftAccept"));
  expect(asked).toContainEqual([`POST ${ROUTE}/setups/s/continue`, undefined]);
  expect(shown.textContent).not.toContain(t("adopt.offerLeftAccept"));
});
