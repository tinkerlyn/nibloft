import { describe, expect, it } from "vitest";
import { tIn } from "../reuse/i18n";
import type { PageNode, PageTree } from "../sync";
import type { SpaceFrame } from "../sync/types";
import { breadcrumb, buildSidebar, dropPlacement, indexCatalog, insertAtEnd, moveDestinations, type SidebarOptions, type Translate } from "./model";
import { projectSidebarTree } from "./projection";
import { sidebarUpdate } from "./updates";

const space: SpaceFrame = { type: "space", id: "s", order: 0, role: "owner", kind: "shared", name: "Study", icon: null };
const t: Translate = (key, vars) => tIn("en", key, vars);
const tree = (roots: PageNode[]): PageTree => ({ spaces: [{ space, roots }], favorites: [], recents: [], shared: [], sidebar: undefined });
const options = (tree: PageTree, open: ReadonlySet<string> = new Set()): SidebarOptions => ({
  tree,
  t,
  open,
  closed: new Set(),
  guest: false,
  account: "Pat",
  commands: true,
  creatable: ["document"],
});

function node(id: string, parentId: string | null, children: PageNode[] = [], position = 0): PageNode {
  return {
    page: {
      id,
      parentId,
      workspaceId: "s",
      type: "page",
      kind: "page",
      pageType: null,
      title: id,
      icon: null,
      role: "full",
      position,
      tree: { parentId, section: "space", createdAt: 0, spaceRow: null, sharedGrant: null },
    },
    children,
  };
}

describe("sidebar model", () => {
  it("sends full context menus for a space, page, subpage, database and favorited database row", () => {
    const database = node("db", null);
    database.page.kind = "database";
    const record = node("record", "db");
    record.page.kind = "row";
    record.page.tree = null;
    const input = { ...tree([node("doc", null, [node("child", "doc")]), database]), favorites: [record.page] };
    const offline = { id: "importFiles", title: "Import", reason: "Offline" };
    const model = buildSidebar({
      ...options(input, new Set(["page:doc"])),
      sidebarCommands: true,
      rowTypes: ["document"],
      importActions: { spaces: new Map([["s", [offline]]]), pages: new Map([["child", [offline]]]) },
    });
    const rows = sidebarUpdate(undefined, model)!.rows;
    const row = (id: string) => rows.find((item) => item.id === id)!;
    const commands = (id: string) => row(id).actions.map((action) => action.id);
    expect(commands("space:s")).toEqual(["spaceSettings", "spaceNew", "importFiles"]);
    expect(row("space:s").actions).toContainEqual(offline);
    for (const id of ["page:doc", "page:child", "page:db"]) {
      expect(row(id).drag).toBe(true);
      expect(commands(id)).toEqual([
        "open",
        "newTab",
        "side",
        "favorite.add",
        "copy",
        "page.duplicate",
        "rename",
        "move",
        ...(id === "page:child" ? ["importFiles"] : []),
        "page.trash",
        "share",
        "new",
      ]);
      expect(row(id).actions).toContainEqual(expect.objectContaining({ id: "page.trash", destructive: true }));
      expect(row(id).actions.at(-1)?.title).toBe(t(id === "page:db" ? "table.newRow" : "tree.addSubpage"));
    }
    expect(row("page:child").actions).toContainEqual({ ...offline, group: 1 });
    expect(row("favorite:record").drag).toBe(false);
    expect(commands("favorite:record")).toEqual(["open", "newTab", "side", "favorite.remove", "copy", "share"]);
  });

  it("offers supported page and row types only on writable destinations", () => {
    const database = node("db", null);
    database.page.kind = "database";
    const viewer = node("viewer", null);
    viewer.page.role = "viewer";
    const leaf = node("leaf", null);
    leaf.page.pageType = "file";
    const input = tree([node("doc", null), database, viewer, leaf]);
    const destinations = (creatable: string[], rowTypes: string[] = []) =>
      buildSidebar({ ...options(input), sidebarCommands: true, creatable, rowTypes })
        .rows.filter((row) => row.actions.some((action) => action.id === "new"))
        .map((row) => row.id);
    expect(destinations(["document"])).toEqual(["page:doc"]);
    for (const type of ["document", "notebook", "whiteboard", "file"]) {
      expect(destinations([type], [type])).toEqual(["page:doc", "page:db"]);
    }
    expect(destinations([])).toEqual([]);
  });

  it("keeps navigation and separates writable and read-only space and page menus", () => {
    const navigation = ["open", "newTab", "side", "favorite.add", "copy"];
    for (const role of ["owner", "editor", "commenter", "viewer"] as const) {
      const writable = role === "owner" || role === "editor";
      const roots = [node("full", null), node("editor", null), node("viewer", null)];
      roots[1]!.page.role = "editor";
      roots[2]!.page.role = "viewer";
      const input = { ...tree([]), spaces: [{ space: { ...space, role }, roots }] };
      const { rows } = buildSidebar({ ...options(input), sidebarCommands: true });
      const ids = (id: string) => rows.find((row) => row.id === id)!.actions.map((action) => action.id);
      expect(ids("space:s")).toEqual(writable ? ["spaceSettings", "spaceNew"] : ["spaceSettings"]);
      expect(ids("page:full")).toEqual([
        ...navigation,
        ...(writable ? ["page.duplicate", "rename", "move", "page.trash"] : []),
        "share",
        ...(writable ? ["new"] : []),
      ]);
      expect(ids("page:editor")).toEqual([...navigation, ...(writable ? ["page.duplicate", "rename"] : []), "share", ...(writable ? ["new"] : [])]);
      expect(ids("page:viewer")).toEqual([...navigation, ...(writable ? ["page.duplicate"] : []), "share"]);
    }
  });

  it("hides creation for guests, shared and favorite rows and unavailable commands", () => {
    const input = { ...tree([node("doc", null)]), favorites: [node("doc", null).page], shared: [node("shared", null)] };
    const enabled = (overrides: Partial<SidebarOptions>) =>
      buildSidebar({ ...options(input), sidebarCommands: true, ...overrides })
        .rows.filter((row) => row.actions.some(({ id, reason }) => !reason && (id === "new" || id === "spaceNew")))
        .map((row) => row.id);
    expect(enabled({})).toEqual(["space:s", "page:doc"]);
    expect(enabled({ guest: true })).toEqual([]);
    expect(enabled({ commands: false })).toEqual([]);
    expect(enabled({ creatable: [] })).toEqual([]);
  });

  it("collapses a space without forgetting expanded descendants or affecting other spaces", () => {
    const input = tree([node("parent", null, [node("child", "parent")])]);
    input.spaces.push({ space: { ...space, id: "next" }, roots: [] });
    const base = options(input, new Set(["page:parent"]));
    const expanded = buildSidebar(base);
    const folded = buildSidebar({ ...base, closed: new Set(["space:s"]) });
    expect(folded.rows.find((row) => row.id === "space:s")).toMatchObject({ title: "Study", expanded: false });
    expect(folded.rows.find((row) => row.id === "space:next")?.expanded).toBe(true);
    expect(sidebarUpdate(expanded, folded)?.order).toMatchObject({ remove: 2, ids: [] });
    expect(sidebarUpdate(folded, buildSidebar(base))?.order?.ids).toEqual(["page:parent", "page:child"]);
  });

  it("flattens 5,000 expanded pages without recursion and preserves row order and ancestry", () => {
    const total = 5_000;
    const open = new Set<string>();
    let root = node(String(total), String(total - 1));
    for (let i = total - 1; i >= 1; i--) {
      root = node(String(i), i === 1 ? null : String(i - 1), [root]);
      open.add("page:" + i);
    }
    const input = tree([root]);
    const start = performance.now();
    const rows = buildSidebar(options(input, open)).rows.filter(({ kind }) => kind === "page");
    const duration = performance.now() - start;
    expect(rows).toHaveLength(total);
    expect(rows.map(({ depth }) => depth)).toEqual(Array.from({ length: total }, (_, index) => index));
    expect(rows[total - 1]).toMatchObject({ title: "5000", parentRow: "page:4999", expanded: false, pageType: "document" });
    expect(duration).toBeLessThan(1_000);

    const catalog = indexCatalog(input);
    const crumbs = breadcrumb(catalog, catalog.pages.get("5000")!, t);
    expect(crumbs.space).toBe("Study");
    expect(crumbs.ancestors).toHaveLength(total - 1);
    expect(crumbs.ancestors[0]).toEqual({ id: "1", title: "1" });
    expect(buildSidebar(options(input)).rows.filter(({ kind }) => kind === "page")).toHaveLength(1);
  });

  it("computes reorder targets without the dragged row and rejects a drop into its descendants", () => {
    const leaf = node("leaf", "parent");
    const input = tree([node("parent", null, [leaf]), node("middle", null), node("last", null)]);
    const catalog = indexCatalog(input);
    const rows = buildSidebar(options(input, new Set(["page:parent"]))).rows;
    const row = (id: string) => rows.find((row) => row.id === id)!;
    expect(dropPlacement(catalog, "parent", row("page:leaf"), "inside")).toBeUndefined();
    expect(dropPlacement(catalog, "parent", row("page:parent"), "after")).toBeUndefined();
    expect(dropPlacement(catalog, "middle", row("page:last"), "after")).toEqual({ workspaceId: "s", parentId: null, index: 2 });
    expect(dropPlacement(catalog, "last", row("page:leaf"), "inside")).toEqual({ workspaceId: "s", parentId: "leaf" });
    expect(dropPlacement(catalog, "leaf", row("space:s"), "inside")).toEqual({ workspaceId: "s", parentId: null });
    catalog.pages.set("last", { ...catalog.pages.get("last")!, role: "editor" });
    expect(dropPlacement(catalog, "last", row("page:leaf"), "inside")).toBeUndefined();
  });

  it("keeps the fixed navigation, scrolling tree and fixed footer in the web's order", () => {
    const input = tree([node("first", null)]);
    const model = buildSidebar({ ...options(input), hidden: ["capture", "trash"], status: "Offline" });
    expect(model.rows.slice(0, model.bodyStart).map(({ id }) => id)).toEqual(["status", "home", "tasks", "reminders", "library", "graph", "search"]);
    expect(model.rows.slice(model.bodyStart, model.footerStart).map(({ id }) => id)).toEqual(["space:s", "page:first"]);
    expect(model.rows.slice(model.footerStart).map(({ id }) => id)).toEqual(["profile"]);
    expect(model.rows.at(-1)?.actions.map(({ id }) => id)).toEqual(["account", "offline", "newSpace", "logout"]);
  });

  it("groups visible destinations and tools and hides plugin tools for guests", () => {
    const shortcuts = (overrides: Partial<SidebarOptions>) => {
      const model = buildSidebar({ ...options(tree([])), timer: true, ...overrides });
      return model.rows.slice(0, model.bodyStart);
    };
    const destinations = ["home", "tasks", "reminders", "library", "graph"];
    const member = shortcuts({});
    expect(member.filter(({ kind }) => kind === "destination").map(({ id }) => id)).toEqual(destinations);
    expect(member.filter(({ kind }) => kind === "tool").map(({ id }) => id)).toEqual(["search", "capture", "timer"]);
    const guest = shortcuts({ guest: true });
    expect(guest.map(({ id }) => id)).toEqual(["home", "reminders", "search"]);
    expect(guest[0]?.title).toBe(t("sidebar.shared"));
    const tools = ["search", "capture", "plugin:timer"];
    expect(shortcuts({ hidden: tools }).map(({ id }) => id)).toEqual(destinations);
    expect(shortcuts({ hidden: destinations }).map(({ id }) => id)).toEqual(["search", "capture", "timer"]);
    expect(shortcuts({ hidden: [...destinations, ...tools] })).toEqual([]);
  });

  it("ignores the removed shortcut in a legacy catalog and saved options", () => {
    const sidebar: PageTree["sidebar"] = { type: "sidebar", hidden: [], homePageId: "home", inboxPageId: "legacy", captureTargetPageId: null };
    const rows = buildSidebar({ ...options({ ...tree([]), sidebar }), hidden: ["inbox"] }).rows;
    expect(rows.map(({ id }) => id)).not.toContain("inbox");
  });

  it("keeps New Space reachable with no spaces, without exposing it to guests", () => {
    const input = { ...options({ ...tree([]), spaces: [] }), hidden: ["newSpace"] };
    const menu = (guest: boolean) =>
      buildSidebar({ ...input, guest })
        .rows.find(({ id }) => id === "profile")!
        .actions.map(({ id }) => id);
    expect(menu(false)).toContain("newSpace");
    expect(menu(true)).not.toContain("newSpace");
  });

  it("pins the profile and optional Trash shortcut independently of shortcuts and tree height", () => {
    const input = options(tree([]));
    const sidebar = buildSidebar({ ...input, timer: true, avatar: "https://example.test/me" });
    expect(sidebar.rows[sidebar.bodyStart - 1]?.id).toBe("timer");
    expect(sidebar.rows.slice(sidebar.footerStart).map(({ id }) => id)).toEqual(["profile", "trash"]);
    const profile = sidebar.rows[sidebar.footerStart]!;
    expect(profile).toMatchObject({ title: "Pat", icon: "https://example.test/me" });
    expect(profile.actions.map(({ id }) => id)).toEqual(["account", "offline", "newSpace", "logout"]);
    const guest = buildSidebar({ ...input, guest: true });
    expect(guest.rows.slice(guest.footerStart).map(({ id }) => id)).toEqual(["profile"]);
    expect(guest.rows[guest.footerStart]?.actions.map(({ id }) => id)).toEqual(["account", "offline", "logout"]);
    const hidden = buildSidebar({ ...input, timer: true, avatar: profile.icon!, hidden: ["newSpace"] });
    expect(sidebarUpdate(sidebar, hidden)).toBeUndefined();
    const noTrash = buildSidebar({ ...input, hidden: ["newSpace"], trash: false });
    expect(noTrash.rows.slice(noTrash.footerStart).map(({ id }) => id)).toEqual(["profile"]);
    expect(noTrash.rows[noTrash.footerStart]?.actions.map(({ id }) => id)).toContain("newSpace");
  });

  it("keeps the profile footer personal even with shortcuts hidden and an offline warning", () => {
    const input = {
      ...options(tree([])),
      avatar: "data:image/png;base64,avatar",
      status: "Offline",
      version: "1.2",
      hidden: ["home", "search", "tasks", "capture", "reminders", "library", "graph"],
    };
    const model = buildSidebar(input);
    const profile = model.rows[model.footerStart]!;
    expect(profile).toMatchObject({ title: "Pat", icon: input.avatar, note: "v1.2" });
    expect(profile.actions.map(({ id }) => id)).toEqual(["account", "offline", "newSpace", "logout"]);
    expect(model.rows.slice(0, model.bodyStart).map(({ id }) => id)).toEqual(["status"]);
  });

  it("offers navigation on destinations and readable rows without granting move rights or making tools into tabs", () => {
    const db = node("db", null);
    db.page.kind = "database";
    const row = node("row", "db");
    row.page.kind = "row";
    row.page.role = "viewer";
    const input = { ...tree([db]), favorites: [row.page], shared: [node("shared", null)] };
    const { rows } = buildSidebar({ ...options(input), sidebarCommands: true, timer: true, status: "Offline" });
    for (const id of ["page:db", "favorite:row", "page:shared", "home", "tasks", "library", "graph", "reminders", "trash", "status"]) {
      expect(
        rows
          .find((row) => row.id === id)
          ?.actions.slice(0, 3)
          .map((action) => action.title),
      ).toEqual(["Open", "Open in New Tab", "Open on the Side"]);
    }
    for (const id of ["favorite:row", "page:shared"]) expect(rows.find((row) => row.id === id)?.drag).toBe(false);
    for (const id of ["timer", "capture", "search", "profile", "space:s"]) {
      expect(rows.find((row) => row.id === id)?.actions.some((action) => action.id === "side")).toBe(false);
    }
  });

  it("keeps space settings and only enables the creation menu for a writable space with supported commands and types", () => {
    const actions = (overrides: Partial<SidebarOptions>) =>
      buildSidebar({ ...options(tree([])), ...overrides }).rows.find(({ id }) => id === "space:s")!.actions;
    expect(actions({})).toContainEqual({ id: "spaceSettings", title: t("workspace.settings") });
    expect(actions({})).toContainEqual({ id: "spaceNew", title: t("page.new") });
    expect(actions({ commands: false }).find(({ id }) => id === "spaceNew")?.reason).toBeTruthy();
    expect(actions({ creatable: [] }).some(({ id }) => id === "spaceNew")).toBe(false);
    const readOnly = { ...tree([]), spaces: [{ space: { ...space, role: "viewer" as const }, roots: [] }] };
    expect(actions({ tree: readOnly }).some(({ id }) => id === "spaceNew")).toBe(false);
  });

  it("omits member destinations and New space for guests", () => {
    const rows = buildSidebar({ ...options(tree([])), guest: true }).rows.map(({ id }) => id);
    for (const id of ["capture", "tasks", "library", "graph", "newSpace"]) expect(rows).not.toContain(id);
    expect(rows).toContain("home");
  });

  it("shows No pages in empty spaces and marks drop targets only in editable spaces", () => {
    const viewer: SpaceFrame = { ...space, id: "viewer", role: "viewer" };
    const edit: SpaceFrame = { ...space, id: "edit", role: "editor" };
    const writablePage = node("writable", null);
    const viewerPage = node("readable", null);
    const sharedPage = node("shared", null);
    const input = {
      ...tree([]),
      spaces: [
        { space, roots: [writablePage] },
        { space: viewer, roots: [viewerPage] },
        { space: edit, roots: [] },
      ],
      shared: [sharedPage],
      favorites: [writablePage.page],
    };
    const rows = buildSidebar(options(input)).rows;
    expect(rows.find(({ id }) => id === "space:edit:empty")).toMatchObject({ kind: "empty", title: t("tree.empty"), parentRow: "space:edit" });
    expect(rows.filter(({ drop }) => drop).map(({ id }) => id)).toEqual(["space:s", "page:writable", "space:edit"]);
  });

  it("filters Move to destinations and appends after the last actual sibling", () => {
    const child = node("child", "source");
    const source = node("source", "parent", [child]);
    const parent = node("parent", null, [source, node("peer", "parent")]);
    const target = node("target", null);
    const catalog = indexCatalog(tree([parent, target]));
    expect(moveDestinations(catalog, source.page, "", t).map(({ id }) => id)).toEqual(["root:s", "target", "peer"]);
    expect(moveDestinations(catalog, source.page, "CHILD", t)).toEqual([]);
    expect(insertAtEnd(catalog, source.page, { workspaceId: "s", parentId: "parent" })).toEqual({ workspaceId: "s", parentId: "parent", index: 1 });
    expect(insertAtEnd(catalog, source.page, { workspaceId: "s", parentId: "parent", index: 0 }).index).toBe(0);
  });

  it("offers a full-access share only writable destinations in its own space", () => {
    const shared = (id: string, role: PageNode["page"]["role"]): PageNode => ({
      ...node(id, null),
      page: { ...node(id, null).page, workspaceId: "unlisted", role },
    });
    const source = shared("source", "full");
    const parent = shared("parent", "editor");
    const viewer = shared("viewer", "viewer");
    const catalog = indexCatalog({ ...tree([node("other-space-page", null)]), shared: [source, parent, viewer] });
    expect(moveDestinations(catalog, source.page, "", t).map(({ id, placement }) => ({ id, placement }))).toEqual([
      { id: "parent", placement: { workspaceId: "unlisted", parentId: "parent" } },
    ]);
  });

  it("keeps both roots when an out-of-order cross-space projection would create a cycle", () => {
    const a = node("a", "b");
    const b = node("b", "a");
    b.page = { ...b.page, workspaceId: "other" };
    const input = {
      ...tree([a]),
      spaces: [
        { space, roots: [a] },
        { space: { ...space, id: "other" }, roots: [b] },
      ],
    };
    expect(projectSidebarTree(input)).toBe(input);
  });

  it("sends a rename as one changed row and never includes selection or the unchanged order", () => {
    const first = buildSidebar(options(tree([node("a", null), node("b", null)])));
    const changed = node("a", null);
    changed.page.title = "Renamed";
    const renamed = buildSidebar(options(tree([changed, node("b", null)])));
    expect(sidebarUpdate(first, first)).toBeUndefined();
    expect(sidebarUpdate(first, buildSidebar(options(tree([node("a", null), node("b", null)]))))).toBeUndefined();
    const update = sidebarUpdate(first, renamed);
    expect(update?.order).toBeUndefined();
    expect(update?.rows.map(({ id, title }) => [id, title])).toEqual([["page:a", "Renamed"]]);
    expect(update?.rows[0]).not.toHaveProperty("selected");
    const withStatus = buildSidebar({ ...options(tree([changed, node("b", null)])), status: "1 unsent" });
    expect(sidebarUpdate(first, withStatus)?.order).toMatchObject({ ids: ["status"], start: 0, remove: 0 });
  });
});

describe("places of features", () => {
  const other: SpaceFrame = { ...space, id: "o", name: "Other" };
  const two: PageTree = { ...tree([node("doc", null)]), spaces: [{ space, roots: [node("doc", null)] }, { space: other, roots: [] }] };
  const on = (id: string, feature = "product_management") => ({ supported: true, members: new Set(["s", "o"]), spaces: new Map([[id, { id, features: [{ id: feature, name: "" }] }]]) });
  const ids = (more: Partial<SidebarOptions>) => buildSidebar({ ...options(two), ...more }).rows.flatMap(({ id }) => (/^(space|page|place):/.test(id) ? [id] : []));

  it("stand first under the space where the feature is on", () => {
    expect(ids({ features: on("s") })).toEqual(["space:s", "place:s/trackers", "page:doc", "space:o", "space:o:empty"]);
    expect(ids({ features: on("o") })).toEqual(["space:s", "page:doc", "space:o", "place:o/trackers", "space:o:empty"]);
    const row = buildSidebar({ ...options(two), features: on("s") }).rows.find(({ id }) => id.startsWith("place:"))!;
    expect(row).toMatchObject({ kind: "destination", title: "Trackers", parentRow: "space:s", target: { type: "destination", id: "place:s/trackers" } });
    // Nothing that is done to pages is offered for it.
    expect(row.actions.map(({ id }) => id)).toEqual(["open", "newTab", "side"]);
  });

  it("aren't there where it is off, for a feature this app doesn't know, or in a folded space", () => {
    const without = ids({});
    expect(without.some((id) => id.startsWith("place:"))).toBe(false);
    expect(ids({ features: on("s", "something_new") })).toEqual(without);
    expect(ids({ features: on("s"), closed: new Set(["space:s"]) })).toEqual(["space:s", "space:o", "space:o:empty"]);
  });
});
