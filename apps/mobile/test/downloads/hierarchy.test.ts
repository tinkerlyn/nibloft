import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { downloadHierarchy, pinState, visibleDownloads } from "../../src/downloads/hierarchy";
import { downloadView, emptyView, planDownloads, type PlanningInput } from "../../src/downloads/model";
import { CATALOGUES, LOCALES, tIn } from "../../src/reuse/i18n";
import type { PageNode, PageTree } from "../../src/sync";
import type { PageFrame } from "../../src/sync/types";
import { catalog, fixture, generation, now, page, space } from "./fixtures";

const t = tIn.bind(null, "en");
const special = { type: "sidebar", hidden: [], homePageId: "home-id", inboxPageId: "inbox-id", captureTargetPageId: null } satisfies PageTree["sidebar"];
const node = (id: string, children: PageNode[] = []): PageNode => ({ page: page(id), children });
const frames = (pages: PageFrame[], spaces = [space()]) => ({
  catalog: new Map(pages.map((page) => [page.id, page])),
  catalogSpaces: new Map(spaces.map((space) => [space.id, space])),
});

it("uses actual shortcut IDs, drops stale parents, spaces and references, and never offers the account workspace", () => {
  const hidden = { ...space("private"), kind: "account" as const };
  const doc = node("doc");
  const shared = { page: page("shared", "outside"), children: [] };
  const home = page("home-id", "private");
  const inbox = page("inbox-id", "private");
  const favorite = page("fav", "outside");
  const tree: PageTree = {
    sidebar: special,
    spaces: [
      { space: hidden, roots: [] },
      { space: space(), roots: [node("revoked", [doc])] },
      { space: space("lost"), roots: [node("secret")] },
    ],
    shared: [shared],
    unlisted: [home, inbox, page("loose", "outside")],
    favorites: [doc.page, favorite, page("revoked"), shared.page, home],
    recents: [inbox, favorite, page("lost-row")],
  };
  const grants = frames([home, inbox, doc.page, favorite, shared.page, page("loose", "outside")], [hidden, space()]);
  const hierarchy = (guest: boolean) => downloadHierarchy({ tree, rows: [] }, grants, guest, t);
  const keys = (guest: boolean) => visibleDownloads(hierarchy(guest).roots, new Set(), "", "en").map(({ node }) => node.key);
  expect(keys(false)).toEqual([
    "page:home-id",
    "page:inbox-id",
    "favorites",
    "page:fav",
    "space:w",
    "page:doc",
    "shared",
    "page:shared",
    "other",
    "page:loose",
  ]);
  expect(hierarchy(false).nodes.get("page:home-id")).toMatchObject({ title: "Home", target: { kind: "page", id: "home-id" } });
  expect(keys(true)).toEqual(["favorites", "page:fav", "shared", "page:shared", "other", "page:loose"]);
  grants.catalog.delete("home-id");
  grants.catalog.delete("inbox-id");
  expect(keys(false)).not.toContain("page:home-id");
  expect(keys(false)).not.toContain("page:inbox-id");
  grants.catalog.clear();
  grants.catalogSpaces.clear();
  expect(keys(false)).toEqual([]);
});

it("fences an unlisted database and its rows but keeps an independently shared database selectable", () => {
  const home = page("home-id", "private");
  const personal = { ...page("Personal", "private"), parentId: home.id, kind: "database" as const };
  const shared = { ...page("Shared", "outside"), kind: "database" as const };
  const rows = [personal, shared].map(({ id, workspaceId }) => ({
    ...page(id + " row", workspaceId),
    kind: "row" as const,
    parentId: id,
    after: null,
    retentionOnly: 1,
  }));
  const tree: PageTree = {
    sidebar: special,
    spaces: [],
    shared: [{ page: shared, children: [] }],
    unlisted: [home, personal],
    favorites: [personal],
    recents: [personal],
  };
  const grants = frames([home, personal, shared], []);
  const keys = (guest?: boolean) => [...downloadHierarchy({ tree, rows }, grants, guest, t).nodes.keys()].filter((key) => key.startsWith("page:"));
  expect(keys()).toContain("page:Personal row");
  expect(keys(true)).toEqual(["page:Shared", "page:Shared row"]);
  grants.catalog.delete(home.id);
  expect(keys()).toEqual(["page:Shared", "page:Shared row"]);
});

it("keeps a moved favorite at its current database while the queue and old projection lag behind", () => {
  const a = { ...page("old", "A"), kind: "database" as const };
  const c = { ...page("new", "C"), kind: "database" as const };
  const old = { ...page("row", "A"), kind: "row" as const, parentId: a.id };
  const moved = { ...old, workspaceId: "C", parentId: c.id };
  const spaces = [space("A"), space("C")];
  const tree = { sidebar: special, spaces: spaces.map((space) => ({ space, roots: [] })), shared: [], favorites: [moved], unlisted: [a, c], recents: [moved] };
  const rows = [old, moved].map((row) => ({ ...row, after: null, retentionOnly: 1 }));
  const view = { ...emptyView, ...frames([a, c, old], spaces), pins: [{ kind: "space" as const, id: "A" }] };
  const { nodes } = downloadHierarchy({ tree, rows }, view, false, t);
  expect(nodes.get("page:old")?.children).toEqual([]);
  expect(nodes.get("page:new")?.children).toMatchObject([{ page: { workspaceId: "C" }, target: undefined }]);
  expect(pinState(view, nodes)({ kind: "page", id: moved.id })).toMatchObject({ space: undefined, direct: false });
  view.catalog.set(moved.id, moved);
  expect(downloadHierarchy({ tree, rows }, view, false, t).nodes.get("page:row")?.target).toEqual({ kind: "page", id: moved.id });
});

it("finds a deep match without recursion, keeps ancestor context, and detaches cyclic unlisted targets once", () => {
  const pages = Array.from({ length: 12000 }, (_, i) => page("note-" + i));
  const root = pages.reduceRight<PageNode[]>((children, page) => [{ page, children }], []);
  const cycle = [
    { ...page("a"), parentId: "b" },
    { ...page("b"), parentId: "a" },
    { ...page("c"), parentId: "missing" },
  ];
  const tree: PageTree = { spaces: [{ space: space(), roots: root }], shared: [], favorites: [], recents: [], sidebar: special, unlisted: cycle };
  const { roots } = downloadHierarchy({ tree, rows: [] }, frames([...pages, ...cycle]), false, t);
  const search = visibleDownloads(roots, new Set(), " NOTE-11999 ", "en");
  expect(search).toHaveLength(12001);
  expect(search.at(-1)).toMatchObject({ depth: 12000, node: { key: "page:note-11999" } });
  expect(visibleDownloads(roots, new Set(["page:a"]), "", "en").map(({ node }) => node.key)).toEqual(["space:w", "page:note-0", "page:a", "page:b", "page:c"]);
  expect(visibleDownloads(roots, new Set(["space:w"]), "", "en")).toHaveLength(1);
});

it("distinguishes a dependency, reader, draft, projection-only row and direct pin from space coverage", () => {
  const db = { ...page("db"), kind: "database" as const };
  const row = { ...page("row"), kind: "row" as const, parentId: db.id, after: null, retentionOnly: 1 };
  const dependency = page("dependency", "away");
  const input: PlanningInput = {
    now,
    generation,
    catalog: new Map([page("parent"), dependency, page("draft"), db, row].map((p) => [p.id, p])),
    pins: [
      { kind: "space", id: "w" },
      { kind: "page", id: "parent" },
    ],
    readers: new Map([["row", "load"]]),
    visits: new Map(),
    dirty: new Set(["draft"]),
    stored: new Map(),
  };
  const plan = planDownloads(input);
  plan.required.add("dependency");
  plan.selected.add("dependency");
  const view = downloadView(input, plan, { ...emptyView, catalogSpaces: new Map([["w", space()]]) }, []);
  const tree = {
    spaces: [{ space: { ...space(), name: "Renamed" }, roots: [node("parent"), node("draft"), { page: db, children: [] }] }],
    shared: [{ page: dependency, children: [] }],
    favorites: [],
    recents: [],
    sidebar: special,
  };
  const pins = pinState(view, downloadHierarchy({ tree, rows: [row] }, view, false, t).nodes);
  expect(pins({ kind: "page", id: "parent" })).toMatchObject({ direct: true, space: { id: "w", name: "Renamed" } });
  expect(pins({ kind: "page", id: "dependency" })).toMatchObject({ direct: false, dependency: true, space: undefined });
  expect(pins({ kind: "page", id: "draft" })).toMatchObject({ direct: false, protectedWork: true, space: { id: "w" } });
  expect(pins({ kind: "page", id: "row" })).toMatchObject({ direct: false, temporary: true, space: undefined });
});

it.each(LOCALES)("provides translated selection and retention labels in %s", (locale) => {
  const keys = Object.keys(CATALOGUES.en).filter((key) => key.startsWith("mobileDownloads."));
  for (const key of keys) expect(Object.hasOwn(CATALOGUES[locale], key), key).toBe(true);
  expect(tIn(locale, "mobileDownloads.included", { title: "Study" })).toContain("Study");
});

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

it("observes only current unscoped source rows, reorders on moves and invalidates revoked rows before publishing again", async () => {
  const path = makeTestTempDir("nibloft-download-tree-");
  cleanup.push(() => removeTestTempDir(path));
  const f = await fixture(path);
  cleanup.push(f.close);
  const info = { parentId: null, section: "space" as const, createdAt: 0, spaceRow: null, sharedGrant: null };
  const db = { ...page("db"), kind: "database" as const, tree: info, position: 2 };
  const first = { ...page("first"), tree: info, position: 1 };
  const last = { ...page("last"), tree: info, position: 3 };
  const spaces = [space(), { ...space("a"), order: 1 }];
  await catalog(f.replica, [...spaces, last, db, first]);
  await f.replica.write(function* (tx) {
    for (const key of ["direct", "linked", "stale", "scoped"]) {
      yield* tx.run(
        { table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, session, generation, state, owner_page, row_scope) VALUES (?, 'db', ?, ?, '{}', ?, ?)",
        [key, key === "stale" ? "obsolete" : "session", generation, key === "linked" ? "host" : null, key === "scoped" ? "scope" : null],
      );
      for (const [id, after] of [
        ["z", null],
        ["b", "z"],
      ] as const) {
        yield* tx.run(
          { table: "database_frames" },
          "INSERT INTO database_frames(selection, key, kind, subject, predecessor, source, body, bytes) VALUES (?, ?, 'row', ?, ?, 'db', ?, 40)",
          [key, id, key + id, after && key + after, JSON.stringify({ row: { title: key + id, pageType: "document" } })],
        );
      }
    }
  });
  await f.queue.settled();
  const source = f.queue.settingsSource();
  const notice = vi.fn(() => source.getSnapshot());
  cleanup.push(source.subscribe(notice));
  async function keys() {
    await f.queue.settled();
    await vi.waitFor(() => expect(typeof source.getSnapshot()).toBe("object"));
    const local = source.getSnapshot();
    if (typeof local === "string") throw new Error(local);
    const { roots } = downloadHierarchy(local, f.queue.getSnapshot(), false, t);
    return visibleDownloads(roots, new Set(["page:db"]), "", "en").map(({ node }) => node.key);
  }
  expect(await keys()).toEqual(["space:w", "page:first", "page:db", "page:directz", "page:directb", "page:last", "space:a"]);
  expect(f.calls).toEqual({ bodies: [], manifests: [], chunks: [], changes: [] });
  f.network("offline");
  await f.queue.pin({ kind: "page", id: "directz" }, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().catalog.get("directz")?.retentionOnly).toBe(1);
  notice.mockClear();
  await f.replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE subject = 'directz'"));
  expect(notice.mock.results[0]?.value).toBe("loading");
  expect(await keys()).not.toContain("page:directz");
  await catalog(f.replica, [...spaces, last, { ...db, workspaceId: "a" }, first], "2");
  expect((await keys()).slice(0, 5)).toEqual(["space:w", "page:first", "page:last", "space:a", "page:db"]);
  await catalog(f.replica, [...spaces, last, first], "3");
  expect(await keys()).toEqual(["space:w", "page:first", "page:last", "space:a"]);
});

it("does not revive a missing shortcut or its descendants from a stale queue catalog", () => {
  const home = page("home-id", "personal");
  const child = { ...page("child", "personal"), parentId: home.id };
  const leaf = { ...page("leaf", "personal"), parentId: child.id };
  const shared = page("shared", "outside");
  const tree = { sidebar: special, spaces: [], favorites: [], recents: [], unlisted: [child, leaf], shared: [{ page: shared, children: [] }] };
  const grants = frames([home, child, leaf, shared], []);
  const { nodes } = downloadHierarchy({ tree, rows: [] }, grants, undefined, t);
  expect([...nodes.keys()].filter((key) => key.startsWith("page:"))).toEqual(["page:shared"]);
});
