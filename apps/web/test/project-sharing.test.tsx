// Sharing one project in the browser: what the share dialog says before, the setting of the column, and what is said after a move.
import { t, type DatabaseProperty, type PageDetail } from "@nibloft/shared";
import type { AccessPreview, AccessSetting, ItemsShared, ProjectAccess, SharedThrough } from "@nibloft/shared/project-sharing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { ShareDialog } from "../src/components/ShareDialog";
import { Toasts } from "../src/components/Toasts";
import { AccessDialog } from "../src/database/ItemAccess";
import { movePage, sayNewReaders } from "../src/database/newReaders";
import { ColumnMenu } from "../src/database/PropertyMenu";
import { OPEN_SHARING, useOpensSharing } from "../src/lib/openSharing";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  Object.assign(Object.getPrototypeOf(document.createElement("div")), { focus() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return {
    asked: [] as [string, unknown?][],
    server: { moved: {} as object, shares: {} as object, setting: undefined as unknown, access: (_body: any): unknown => undefined },
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  useOnline: () => true,
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    asked.push(method === "GET" ? [`GET ${path}`] : [`${method} ${path}`, body]);
    const answer = (value: unknown) => {
      if (value instanceof Error) throw value;
      return value;
    };
    if (path.endsWith("/shares") && method === "GET") return { shares: [], groupShares: [], pendingGuests: [], guestsAllowed: true, ...server.shares };
    if (path.endsWith("/public-link")) return { link: null };
    if (path.endsWith("/move")) return server.moved;
    if (path.endsWith("/access-column")) return answer(method === "GET" ? server.setting : server.access(body));
    return {};
  },
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me", role: "member" } }) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy: () => ({ features: {} }) }));
vi.mock("../src/lib/content-access", async (original) => ({ ...(await original<object>()), captureContentAccess: () => () => true }));
vi.mock("../src/team-workspaces/queries", async (original) => ({
  ...(await original<object>()),
  useGrantDirectory: () => ({ instance: true }),
  useTeamSessionScope: () => "",
}));
vi.mock("../src/lib/queries", async (original) => ({ ...(await original<object>()), useUserDirectory: () => ({ data: [] }), useGroups: () => ({ data: [] }) }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/components/ui", async (original) => ({
  ...(await original<object>()),
  Modal: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title} data-modal>
      {children}
    </section>
  ),
}));

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(() => {
  asked.length = 0;
  Object.assign(server, { shares: {}, setting: new ApiError(404, "not_found", "Not found"), access: () => undefined });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
async function settle() {
  for (let step = 0; step < 8; step += 1) await act(() => new Promise((done) => setTimeout(done, 5)));
}
async function draw(children: ReactNode, entry: string | { pathname: string; state: unknown } = "/") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
type Props = { onChange: (event: unknown) => void; onClick: (event?: unknown) => void; disabled?: boolean; value?: string; state?: unknown };
const elements = (name: string) =>
  shown
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ node, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));
const button = (text: string) => elements("button").find(({ node }) => node.textContent.trim().startsWith(text));
const press = async (text: string) => {
  await act(async () => button(text)!.props.onClick());
  await settle();
};
const puts = () => asked.filter(([line]) => line.startsWith("PUT")).map(([, body]) => body);
const text = () => shown.textContent;

const page = { id: "kiosk", workspaceId: "space", role: "full" } as PageDetail;
const database = { id: "jobs", title: "Jobs", propertyId: "plan", column: "Plan" };
const along = (more: Partial<ItemsShared> = {}): ItemsShared => ({
  follows: true,
  most: "editor",
  database,
  items: 12,
  names: { columns: ["Name", "Status"], options: [{ column: "Status", names: ["Open", "Done"] }] },
  shown: true,
  ...more,
});
/** The roles offered in each choice of the dialog. */
const roles = () =>
  elements("select")
    // Without the one for whom to share with.
    .slice(1)
    .map(({ node }) =>
      node
        .all()
        .filter(({ nodeName }) => nodeName.toLowerCase() === "option")
        .map(({ textContent }) => textContent),
    );
const role = (...names: ("viewer" | "commenter" | "editor" | "full")[]) => names.map((name) => t(`role.page.${name}`));

describe("the share dialog of a project", () => {
  const open = async (shares: object, onClose = () => {}) => {
    server.shares = shares;
    await draw(<ShareDialog page={page} onClose={onClose} />);
  };

  it("says what people get, before anybody is chosen", async () => {
    await open({ itemsShared: [along()] });
    const said = text();
    for (const part of [
      t("projectShare.gives", { title: "Jobs" }),
      t("projectShare.now", { count: 12 }),
      t("projectShare.seesNot"),
      t("projectShare.editors"),
      t("projectShare.onlyAdds"),
      "Status: Open, Done",
    ])
      expect(said).toContain(part);
    expect(said.indexOf(t("projectShare.gives", { title: "Jobs" }))).toBeLessThan(said.indexOf(t("share.invite")));
    expect(roles()[0]).toEqual(role("full", "editor", "commenter", "viewer"));
    expect(said).not.toContain(t("projectShare.hidden"));
  });

  it("says of a guest that they see the items too, where they come along", async () => {
    const help = async (itemsShared: ItemsShared[]) => {
      await open({ itemsShared });
      await press(t("guest.invite"));
      const said = text();
      await act(async () => root.unmount());
      root = createRoot(shown as unknown as Element);
      client.clear();
      return [said.includes(t("guest.inviteHelpProject")), said.includes(t("guest.inviteHelp"))];
    };
    expect(await help([along()])).toEqual([true, false]);
    expect(await help([])).toEqual([false, true]);
  });

  it("offers no role that is more than they have on the items, and nothing to share with without them", async () => {
    const shares = [{ userId: "ada", name: "Ada", email: "ada@example.test", role: "editor", guest: false, inheritedFrom: null }];
    await open({ itemsShared: [along({ most: "commenter" })], shares });
    expect(roles()).toEqual([role("commenter", "viewer"), role("editor", "commenter", "viewer")]);
    expect(text()).toContain(t("projectShare.most", { role: t("role.page.commenter") }));
    await act(async () => root.unmount());
    root = createRoot(shown as unknown as Element);
    client.clear();
    await open({ itemsShared: [{ follows: true, most: null }], shares });
    expect(text()).toContain(t("projectShare.needsItems"));
    expect([button(t("share.invite")), button(t("guest.invite"))]).toEqual([undefined, undefined]);
    // What others gave can still be taken away.
    expect(text()).toContain("Ada");
  });

  it("offers to put the items on the page where they are missing, only to who may", async () => {
    await open({ itemsShared: [along({ shown: false })] });
    expect(text()).toContain(t("projectShare.hidden"));
    expect(button(t("projectShare.show"))).toBeUndefined();
    server.shares = { itemsShared: [along({ shown: false, mayShow: true })] };
    await act(async () => void (await client.invalidateQueries({ queryKey: ["shares"] })));
    await settle();
    await press(t("projectShare.show"));
    expect(asked).toContainEqual(["POST /pages/kiosk/items-section", { databaseId: "jobs" }]);
  });

  it("says that the items stay behind where the setting is off, and leads to it", async () => {
    await open({ itemsShared: [{ follows: false, database }] });
    expect(text()).toContain(t("projectShare.off", { title: "Jobs" }));
    expect(button(t("itemAccess.title"))).toBeUndefined();
    server.shares = { itemsShared: [{ follows: false, database, maySwitch: true }] };
    server.access = () => ({ access: list("Cleo"), confirm: "one" }) satisfies AccessPreview;
    await act(async () => void (await client.invalidateQueries({ queryKey: ["shares"] })));
    await settle();
    await press(t("itemAccess.title"));
    expect(text()).toContain(t("itemAccess.about", { name: "Plan" }));
    expect(text()).toContain("Cleo");
  });

  it("advises to share everything with people who have many projects", async () => {
    const share = { userId: "ada", name: "Ada", email: "a@example.test", role: "viewer", guest: false, inheritedFrom: null };
    await open({
      itemsShared: [along()],
      shares: [
        { ...share, manyProjects: true },
        { ...share, userId: "bo", name: "Bo" },
      ],
    });
    expect(text()).toContain(t("projectShare.many", { names: "Ada", count: 20 }));
  });

  it("looks as before where the server tells of no items", async () => {
    await open({});
    for (const name of ["data-items-along", "data-many-projects", "data-through-project"])
      expect(shown.all().some(({ attributes }) => name in attributes)).toBe(false);
    expect(text()).toContain(t("share.nobody"));
    expect(button(t("guest.invite"))).toBeDefined();
  });

  it("says of an item through which project somebody has it, and leads to where that is changed", async () => {
    const through: SharedThrough = {
      project: { id: "kiosk", title: "Kiosk", mayShare: true },
      shares: [{ userId: "ada", name: "Ada", email: "ada@example.test", role: "editor", guest: true }],
      groupShares: [{ groupId: "team", name: "Team", memberCount: 3, role: "viewer" }],
    };
    const closed = vi.fn();
    await open({ through }, closed);
    expect(text().split(t("projectShare.through", { title: "Kiosk" }))).toHaveLength(3);
    expect(text()).not.toContain(t("share.nobody"));
    // Neither another role nor taking it away: only the one choice for somebody new.
    expect(roles()).toEqual([role("full", "editor", "commenter", "viewer")]);
    const link = elements("a").find(({ node }) => node.textContent === t("projectShare.ofProject", { title: "Kiosk" }))!;
    expect(link.node.attributes.href).toBe("/page/kiosk");
    await act(async () => link.props.onClick({ preventDefault() {}, button: 0 }));
    expect(closed).toHaveBeenCalled();
    server.shares = { others: true };
    await act(async () => void (await client.invalidateQueries({ queryKey: ["shares"] })));
    await settle();
    expect(text()).toContain(t("projectShare.othersMay"));
  });

  it("opens from a link once, for who may share the page", async () => {
    const opened = vi.fn();
    let state: unknown;
    function Page({ may }: { may: boolean }) {
      useOpensSharing("kiosk", may, opened);
      state = useLocation().state;
      return null;
    }
    const entry = { pathname: "/page/kiosk", state: OPEN_SHARING };
    await draw(<Page may={false} />, entry);
    expect(opened).not.toHaveBeenCalled();
    await draw(<Page may />, entry);
    expect([opened.mock.calls.length, state]).toEqual([1, null]);
    await draw(<Page may />, entry);
    expect(opened).toHaveBeenCalledTimes(1);
  });
});

const list = (...people: string[]): ProjectAccess => ({
  projects: people.length
    ? [
        {
          id: "kiosk",
          title: "Kiosk",
          items: 12,
          people: people.map((name) => ({ name, role: "viewer" as const })),
          groups: [{ name: "Team", role: "editor" }],
          invitations: [
            { email: "gina@example.test", role: "commenter" },
            { email: "late@example.test", role: "viewer", ends: true },
          ],
        },
      ]
    : [],
  columns: ["Name", "Status"],
  options: [{ column: "Status", names: ["Open"] }],
  outside: 4,
  fingerprint: people.join(),
});

describe("the setting", () => {
  const plan: DatabaseProperty = { id: "plan", name: "Plan", type: "relation", config: { databaseId: "projects", single: true }, position: 1 };
  const onDelete = vi.fn();
  const menu = async (setting: AccessSetting | Error, prop = plan) => {
    onDelete.mockClear();
    server.setting = setting;
    const data = { id: "jobs", properties: [prop], rows: [], related: {}, people: {} };
    const props = {
      prop,
      data,
      properties: [prop],
      onRename() {},
      onChangeType() {},
      onChangeConfig() {},
      onSetMeaning: async () => {},
      onDelete,
      onClose() {},
    };
    await draw(<ColumnMenu {...(props as unknown as Parameters<typeof ColumnMenu>[0])} anchor={shown as unknown as HTMLElement} />);
  };
  const row = () => button(t("itemAccess.title"));

  it("isn't there where the server has none, and isn't asked for with columns that can't have it", async () => {
    await menu(new ApiError(404, "not_found", "Not found"));
    expect(asked).toContainEqual(["GET /databases/jobs/access-column"]);
    expect([row(), text().includes("Not found")]).toEqual([undefined, false]);
    asked.length = 0;
    for (const prop of [
      { ...plan, type: "text", config: {} },
      { ...plan, config: { databaseId: "jobs", single: true } },
    ] as DatabaseProperty[]) {
      await act(async () => root.unmount());
      root = createRoot(shown as unknown as Element);
      await menu({ propertyId: null, columns: [{ id: "plan" }] }, prop);
    }
    expect(asked).toEqual([]);
    expect(row()).toBeUndefined();
  });

  it("says why a column can't have it, and lets only those change it who may", async () => {
    await menu({ propertyId: null, columns: [{ id: "plan", problem: "one_entry" }] });
    expect([row()!.props.disabled, text().includes(t("itemAccess.needsOneEntry"))]).toEqual([true, true]);
    for (const [setting, state] of [
      [{ propertyId: null, columns: [{ id: "plan", problem: "rights" }] }, [true, true]],
      [{ propertyId: "other", columns: [{ id: "plan" }, { id: "other" }] }, [true, false]],
      [{ propertyId: "plan" }, [true, false]],
      [{ propertyId: "plan", columns: [{ id: "plan" }] }, [false, false]],
      [{ propertyId: null, columns: [{ id: "plan" }] }, [false, false]],
    ] as [AccessSetting, boolean[]][]) {
      client.clear();
      await act(async () => root.unmount());
      root = createRoot(shown as unknown as Element);
      await menu(setting);
      expect([!!row()!.props.disabled, text().includes(t("itemAccess.needsRights"))], JSON.stringify(setting)).toEqual(state);
      expect(row()!.node.textContent).toContain(t(setting.propertyId === "plan" ? "plugins.enabled" : "plugins.disabled"));
    }
    client.clear();
    await act(async () => root.unmount());
    root = createRoot(shown as unknown as Element);
    await menu({ propertyId: null });
    expect(row()).toBeUndefined();
  });

  it("shows who loses the items before the column is deleted", async () => {
    const confirm = vi.fn((_question: string) => true);
    vi.stubGlobal("confirm", confirm);
    server.access = ({ confirm }) => (confirm ? { done: true } : { access: list("Cleo"), confirm: "off" });
    await menu({ propertyId: "plan", columns: [{ id: "plan" }] });
    await press(t("property.delete"));
    expect(confirm.mock.calls[0]![0]).toContain(t("itemAccess.ends"));
    expect(onDelete).not.toHaveBeenCalled();
    expect(text()).toContain(t("itemAccess.lose"));
    expect(text()).toContain("Cleo");
    const last = elements("button").filter(({ node }) => node.textContent.trim() === t("property.delete"));
    await act(async () => last.find(({ node }) => !node.attributes.class?.includes("text-red"))!.props.onClick());
    await settle();
    expect(puts()).toEqual([{ propertyId: null }, { propertyId: null, confirm: "off" }]);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("is switched on only with the list that was seen, and shows it again when somebody was added", async () => {
    let now = ["Cleo"];
    server.access = ({ confirm }) => {
      const preview = { access: list(...now), confirm: now.join() };
      if (!confirm) return preview;
      return confirm === preview.confirm ? { done: true } : new ApiError(409, "access_changed", "Changed", undefined, undefined, preview);
    };
    const closed = vi.fn();
    await draw(<AccessDialog databaseId="jobs" column={plan} change="on" onClose={closed} />);
    for (const part of [
      "Kiosk",
      "Cleo",
      t("adopt.shareGroup", { name: "Team" }),
      "gina@example.test",
      t("itemAccess.invitedEnds", { email: "late@example.test" }),
      "Status: Open",
      t("itemAccess.outside", { count: 4 }),
    ])
      expect(text()).toContain(part);
    now = ["Cleo", "Dora"];
    await press(t("itemAccess.turnOn"));
    expect([closed.mock.calls.length, text().includes("Dora"), text().includes(t("error.accessChanged"))]).toEqual([0, true, true]);
    await act(async () => elements("input")[0]!.props.onChange({ target: { checked: true } }));
    await press(t("itemAccess.turnOn"));
    expect(puts()).toEqual([
      { propertyId: "plan" },
      { propertyId: "plan", confirm: "Cleo" },
      { propertyId: "plan", confirm: "Cleo,Dora", earlierHistory: true },
    ]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("is switched off with the list of who loses what, or the word that they may not see it", async () => {
    server.access = () => ({ access: null, confirm: "off" });
    await draw(<AccessDialog databaseId="jobs" column={plan} change="off" onClose={() => {}} />);
    expect(text()).toContain(t("itemAccess.loseUnseen"));
    expect(button(t("itemAccess.turnOff"))!.props.disabled).toBe(false);
  });
});

it("says how many people see an item that was moved, and shows them its past only when asked", async () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await draw(<Toasts />);
  await act(async () => sayNewReaders("jobs", "lamp", { project: "Kiosk", people: 1 }));
  expect(text()).toContain(t("projectShare.entered", { title: "Kiosk", count: 1 }));
  expect(button(t("history.showEarlier"))).toBeUndefined();
  for (const agreed of [false, true]) {
    confirm.mockReturnValue(agreed);
    await act(async () => sayNewReaders("jobs", "lamp", { project: "Kiosk", people: 3, earlier: true }));
    await press(t("history.showEarlier"));
    expect(puts()).toHaveLength(agreed ? 1 : 0);
  }
  expect(asked).toEqual([["PUT /databases/jobs/rows/lamp/earlier-history", undefined]]);
});

it("says who can open a page that was moved below an item of a shared project, and nothing after any other move", async () => {
  await draw(<Toasts />);
  const said = t("projectShare.enteredPage", { title: "Harbour", count: 2 });
  server.moved = {};
  await act(async () => movePage("note", { parentId: "elsewhere" }));
  expect(text()).not.toContain("Harbour");
  server.moved = { readers: { project: "Harbour", people: 2 } };
  await act(async () => movePage("note", { parentId: "lamp", index: 1 }));
  expect(text()).toContain(said);
  expect(asked.at(-1)).toEqual(["POST /pages/note/move", { parentId: "lamp", index: 1 }]);
});
