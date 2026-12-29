import type { CellValue, DatabaseProperty, DatabaseRow } from "@nibloft/shared";
import { linkedIds, linkedRowOf, LINK_SECTION } from "@nibloft/shared/link-kinds";
import { LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { CellProps } from "../src/database/Cell";
import { rowKey, type RowData } from "../src/database/hooks";
import RelationPicker from "../src/database/RelationPicker";
import { RowLinks } from "../src/database/RowLinks";
import { ApiError } from "../src/lib/api";
import { draw, forget, having } from "./hookedTree";
import { change, click, find, findAll, must, text, type Item } from "./machineKeysTree";

/*
 * The section "Links" and the relation cell's list, against a small server that keeps both sides of a link as the real one
 * does. What the real one refuses, and what it tells whom, is tested there (apps/server/test/link-section.test.ts).
 */
const world = vi.hoisted(() => ({
  qc: null as unknown as import("@tanstack/react-query").QueryClient,
  asked: [] as string[],
  toasts: [] as string[],
  get: (() => undefined) as (path: string) => unknown,
  patch: (() => undefined) as (path: string, body: any) => unknown,
  post: (() => undefined) as (databaseId: string, body: any) => unknown,
}));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    ...(await import("./hookedTree")).reactHooks,
    Suspense: real.Fragment,
    lazy: (load: () => Promise<{ default: (props: object) => import("react").ReactNode }>) => {
      let Loaded: ((props: object) => import("react").ReactNode) | undefined;
      return function Lazy(props: object) {
        if (!Loaded) void load().then((part) => (Loaded = part.default));
        return Loaded ? real.createElement(Loaded, props) : null;
      };
    },
  };
});
vi.mock("react-router-dom", () => ({ Link: ({ to, children }: { to: string; children: unknown }) => <a href={to}>{children as string}</a> }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => world.qc,
  useMutation: (options: object) => ({ mutateAsync: (input: unknown) => new MutationObserver(world.qc, options).mutate(input as never) }),
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const state = world.qc.getQueryState(options.queryKey);
    if (!state) void world.qc.fetchQuery(options as never).catch(() => {});
    return { data: state?.data, isError: state?.status === "error", isFetching: state?.fetchStatus === "fetching", isPlaceholderData: !state?.data };
  },
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string) => (world.asked.push(path), world.get(path)),
  createRow: async (databaseId: string, body: unknown) => world.post(databaseId, body),
}));
vi.mock("../src/lib/offline", async (original) => ({
  ...(await original<object>()),
  sendOrQueue: async (path: string, body: unknown) => world.patch(path, body),
}));
vi.mock("../src/components/Toasts", () => ({ toastError: (error: Error) => void world.toasts.push(error.message) }));
vi.mock("../src/components/ui", () => ({ Select: "select" }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: unknown }) => <aside>{children as string}</aside> }));
vi.mock("../src/lib/icons", () => ({ RowGlyph: () => null, isTypedBody: () => false }));

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  name: id,
  type,
  config,
  position: 0,
});
const link = (role: LinkRole) => column(role, "relation", { databaseId: "db", role, twinPropertyId: LINK_ROLES[role].twin });
const status = column("status", "status", {
  options: [
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "closed", name: "Closed", color: "green", group: "done" },
  ],
});
const numbered = column("key", "unique_id", { prefix: "WEB", numberBy: { relationPropertyId: "project", keyPropertyId: "k" } });
const all = [column("title", "title"), column("project", "relation", { databaseId: "projects" }), numbered, status, ...LINK_SECTION.map(link)];

let properties: DatabaseProperty[];
let rows: Map<string, DatabaseRow>;
let editable: boolean;
/** What the server says no to, by the title of a new row or the id of a linked one. */
let refuses: string | null;
const ids = (row: DatabaseRow, id: string) => (row.values[id] as string[] | null | undefined) ?? [];
const put = (id: string, title: string, values: Record<string, CellValue> = {}) => {
  const row = { id, title, icon: null, pageType: "document", values: {}, keys: { key: `WEB-${rows.size + 1}` } } as unknown as DatabaseRow;
  rows.set(id, row);
  write(row, { key: rows.size, status: "open", ...values });
  return row;
};
function write(row: DatabaseRow, values: Record<string, CellValue>) {
  for (const [id, value] of Object.entries(values)) {
    const role = properties.find((p) => p.id === id)?.config.role;
    const before = role ? ids(row, id) : [];
    row.values = { ...row.values, [id]: value };
    if (!role) continue;
    const after = ids(row, id);
    const { twin } = LINK_ROLES[role];
    for (const [other, has] of [...before.map((one) => [one, false] as const), ...after.map((one) => [one, true] as const)]) {
      const target = rows.get(other)!;
      const rest = ids(target, twin).filter((one) => one !== row.id);
      target.values = { ...target.values, [twin]: has ? [...rest, row.id] : rest };
    }
  }
}
const answer = (id: string) => {
  const row = structuredClone(rows.get(id)!);
  const linked = new Set(linkedIds(properties, row.values));
  const links = { rows: [...rows.values()].filter((one) => linked.has(one.id)).map((one) => linkedRowOf(properties, one)), editable };
  return { row, related: {}, people: {}, links };
};
const refusal = () => new ApiError(400, "link_loop", "That would make a circle.");

let items: Item[];
let here: string;
let locked: boolean;
const data = () => world.qc.getQueryData<RowData>(rowKey(here))!;
const redraw = () => (items = draw(<RowLinks key={here} databaseId="db" data={data()} locked={locked} />));
/** Lets everything on its way arrive, and draws. */
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    redraw();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(100);
  }
  redraw();
};
const visit = async (id: string) => {
  here = id;
  forget();
  const { row, links } = answer(id);
  world.qc = new QueryClient();
  world.qc.setQueryData(rowKey(id), { row, links, properties, role: "editor", people: {}, related: {}, rollupTargets: {} } as unknown as RowData);
  await settle();
};
const press = async (el: { props: Record<string, any> }, event = {}) => {
  el.props.onClick({ currentTarget: { focus() {} }, ...event });
  await settle();
};
const labelled = (label: string) => must(items, (el) => el.tag === "button" && (el.props["aria-label"] ?? text(el).trim()) === label, label);
const dialog = () => find(items, having("data-link-item"));
const field = () => must(items, having("role", "combobox"), "search");
const search = async (words: string) => {
  change(field(), words);
  await settle();
};
const key = async (name: string) => {
  field().props.onKeyDown({ key: name, preventDefault() {}, nativeEvent: {} });
  await settle();
};
const targets = () => findAll(items, having("data-target")).map((el) => el.props["data-target"] as string);
const open = async (role: LinkRole) => {
  await press(labelled("Link item"));
  await press(must(items, having("data-kind", role), role));
};
/** The section as people read it: each kind with its number, and what stands under it. */
const groups = () =>
  Object.fromEntries(
    findAll(items, having("data-link-group")).map((group) => [
      `${group.props["aria-label"]} ${text(must(group.children, having("className", "tabular-nums"), "count"))}`,
      findAll(group.children, having("data-linked")).map((line) => text(must(line.children, (el) => el.tag === "a", "link"))),
    ]),
  );
const said = () => text(must(items, having("aria-live", "polite"), "said"));

beforeEach(() => {
  vi.useFakeTimers();
  properties = all;
  rows = new Map();
  editable = true;
  locked = false;
  refuses = null;
  world.asked = [];
  world.toasts = [];
  world.get = (path) => {
    const url = new URL(path, "http://x");
    if (!url.pathname.endsWith("/rows/search")) return answer(here);
    const q = url.searchParams.get("q")!.toLowerCase();
    const cell = [url.searchParams.get("row"), url.searchParams.get("column")];
    const taken = rows.has(cell[0]!) ? [cell[0], ...ids(rows.get(cell[0]!)!, cell[1]!)] : [];
    const found = [...rows.values()].map((row) => linkedRowOf(properties, row)).filter((row) => !taken.includes(row.id));
    return { rows: found.filter((row) => row.title.toLowerCase().includes(q) || row.key?.toLowerCase().includes(q)), more: false };
  };
  world.patch = (path, { values }) => {
    const id = path.split("/").at(-1)!;
    if (Object.values(values as Record<string, unknown>).some((value) => Array.isArray(value) && value.includes(refuses))) throw refusal();
    write(rows.get(id)!, values);
    return answer(id);
  };
  world.post = (_databaseId, { title, values }) => {
    if (title === refuses) throw refusal();
    const row = put(`new${rows.size}`, title, values);
    return { row: structuredClone(row), page: { id: row.id } };
  };
  put("me", "Login fails");
  put("other", "Search is slow");
  put("third", "Dark theme");
});

it.each([
  ["blockedBy", "Blocked by", "Blocks"],
  ["blocks", "Blocks", "Blocked by"],
  ["duplicates", "Duplicates", "Duplicated by"],
  ["duplicatedBy", "Duplicated by", "Duplicates"],
  ["related", "Related", "Related"],
  ["children", "Sub-items", "Parent"],
  ["parent", "Parent", "Sub-items"],
] as const)("links and shows “%s” from both items, by key and by title", async (role, name, otherName) => {
  const count = (kind: string) => (kind === "Sub-items" ? "0 of 1 done" : "1");
  await visit("me");
  expect(groups()).toEqual({});
  await open(role);
  await search("web-2");
  expect(targets()).toEqual(["other"]);
  await press(must(items, having("data-target", "other"), "other"));
  expect(dialog()).toBeUndefined();
  expect(groups()).toEqual({ [`${name} ${count(name)}`]: ["WEB-2Search is slowOpen"] });
  expect(said()).toBe(`Linked: WEB-2 Search is slow (${role === "children" ? "Sub-item" : name})`);

  await visit("other");
  expect(groups()).toEqual({ [`${otherName} ${count(otherName)}`]: ["WEB-1Login failsOpen"] });
  // And by its title, with the keyboard alone.
  await visit("third");
  await open(role);
  await search("slow");
  await key("Enter");
  expect(Object.values(groups())).toEqual([["WEB-2Search is slowOpen"]]);
});

it("offers neither the item itself nor what it is linked with, and finds nothing twice", async () => {
  await visit("me");
  await open("related");
  expect(targets()).toEqual(["other", "third"]);
  await press(must(items, having("data-target", "third"), "third"));
  await open("related");
  expect(targets()).toEqual(["other"]);
  expect(world.asked.filter((path) => path.includes("/rows/search")).every((path) => path.includes("row=me&column=related"))).toBe(true);
  // Never the database itself.
  expect(world.asked.filter((path) => path === "/databases/db")).toEqual([]);
});

it("doesn't take Enter for what stood there before the search caught up", async () => {
  await visit("me");
  await open("related");
  change(field(), "WEB-3");
  redraw();
  field().props.onKeyDown({ key: "Enter", preventDefault() {}, nativeEvent: {} });
  await settle();
  expect(rows.size).toBe(3);
  expect(ids(rows.get("me")!, "related")).toEqual([]);
  await key("Enter");
  expect(ids(rows.get("me")!, "related")).toEqual(["third"]);
});

it("says why the server refuses a choice, and leaves the links and the dialog as they were", async () => {
  refuses = "other";
  await visit("me");
  await open("blockedBy");
  await press(must(items, having("data-target", "other"), "other"));
  expect(world.toasts).toEqual(["That would make a circle."]);
  expect(dialog()).toBeDefined();
  expect(groups()).toEqual({});
  expect(ids(rows.get("other")!, "blocks")).toEqual([]);
});

it("removes a link with one action, on both items", async () => {
  write(rows.get("me")!, { blockedBy: ["other", "third"], related: ["third"] });
  await visit("me");
  expect(text(must(items, having("data-waiting"), "banner"))).toBe("Waiting on 2 rows not done yet: WEB-2 Search is slow, WEB-3 Dark theme");
  await press(labelled("Remove link: WEB-2 Search is slow (Blocked by)"));
  expect(groups()).toEqual({ "Blocked by 1": ["WEB-3Dark themeOpen"], "Related 1": ["WEB-3Dark themeOpen"] });
  expect(said()).toBe("Link removed: WEB-2 Search is slow (Blocked by)");
  expect(ids(rows.get("other")!, "blocks")).toEqual([]);
  await press(labelled("Remove link: WEB-3 Dark theme (Blocked by)"));
  expect(find(items, having("data-waiting"))).toBeUndefined();
  expect(groups()).toEqual({ "Related 1": ["WEB-3Dark themeOpen"] });
});

it("makes a new item with the same project and links it in one request, which leaves nothing behind when refused", async () => {
  rows.get("me")!.values.project = ["p1"];
  const post = vi.spyOn(world, "post");
  await visit("me");
  await open("blocks");
  await search("Write the docs");
  expect(targets()).toEqual([]);
  refuses = "Write the docs";
  await press(must(items, having("data-new-item"), "new"));
  expect(world.toasts).toEqual(["That would make a circle."]);
  expect(dialog()).toBeDefined();
  expect([rows.size, groups()]).toEqual([3, {}]);

  refuses = null;
  await press(must(items, having("data-new-item"), "new"));
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenLastCalledWith("db", { title: "Write the docs", values: { project: ["p1"], blockedBy: ["me"] } });
  expect(groups()).toEqual({ "Blocks 1": ["WEB-4Write the docsOpen"] });
});

it("puts a new sub-item after the last one", async () => {
  write(rows.get("me")!, { children: ["other"] });
  write(rows.get("other")!, { status: "closed" });
  await visit("me");
  expect(Object.keys(groups())).toEqual(["Sub-items 1 of 1 done"]);
  const post = vi.spyOn(world, "post");
  // From the group itself: the kind is known.
  await press(labelled("Add a sub-item"));
  await search("Next");
  await key("Enter");
  expect(post).toHaveBeenCalledWith("db", { title: "Next", values: { parent: ["me"] }, after: "other" });
  expect(Object.keys(groups())).toEqual(["Sub-items 1 of 2 done"]);
});

it("offers to set the status of a duplicate, and changes nothing unless asked", async () => {
  await visit("me");
  await open("duplicates");
  const choice = () => must(must(items, having("data-closing"), "status").children, (el) => el.tag === "select", "select");
  expect(findAll([choice()], (el) => el.tag === "option").map(text)).toEqual(["Don't change", "Closed"]);
  await press(must(items, having("data-target", "other"), "other"));
  expect(rows.get("me")!.values.status).toBe("open");

  await open("duplicates");
  expect(text(dialog()!)).toContain("Replaces WEB-2 Search is slow");
  change(choice(), "closed");
  await settle();
  await press(must(items, having("data-target", "third"), "third"));
  expect([rows.get("me")!.values.status, ids(rows.get("me")!, "duplicates")]).toEqual(["closed", ["third"]]);
  // Done by now, and no other kind asks.
  await open("duplicates");
  expect(find(items, having("data-closing"))).toBeUndefined();
  await visit("other");
  await open("related");
  expect(find(items, having("data-closing"))).toBeUndefined();
});

it("doesn't ask for the link again when only the status was refused", async () => {
  const patch = world.patch;
  world.patch = (path, body) => {
    if ("status" in body.values) throw refusal();
    return patch(path, body);
  };
  await visit("me");
  await open("duplicates");
  change(
    must(must(items, having("data-closing"), "status").children, (el) => el.tag === "select", "select"),
    "closed",
  );
  await settle();
  await search("Brand new");
  await press(must(items, having("data-new-item"), "new"));
  expect(world.toasts).toEqual(["That would make a circle."]);
  expect(dialog()).toBeUndefined();
  expect(groups()).toEqual({ "Duplicates 1": ["WEB-4Brand newOpen"] });
});

it("shows readers the links, without a way to change them, and nothing at all without links", async () => {
  write(rows.get("me")!, { related: ["other"] });
  const buttons = () => findAll(items, (el) => el.tag === "button").length;
  for (const [mayWrite, isLocked] of [
    [false, false],
    [true, true],
  ] as const) {
    editable = mayWrite;
    locked = isLocked;
    await visit("me");
    expect([groups(), buttons()]).toEqual([{ "Related 1": ["WEB-2Search is slowOpen"] }, 0]);
    await visit("third");
    expect(items).toEqual([]);
  }
});

it("offers the kinds that are switched on, and stays away where there is none", async () => {
  properties = [...all.filter(({ config }) => !config.role), link("related")];
  await visit("me");
  await press(labelled("Link item"));
  expect(findAll(items, having("data-kind")).map((el) => el.props["data-kind"])).toEqual(["related"]);
  properties = all.filter(({ config }) => !config.role);
  await visit("me");
  world.qc.setQueryData<RowData>(rowKey("me"), ({ links: _none, ...rest }: any) => rest);
  await settle();
  expect(items).toEqual([]);
});

it("looks for the rows of a relation cell with the same search, and lists those it has first", async () => {
  const changed: CellValue[] = [];
  let value: string[] = ["other"];
  const related = { other: { title: "Search is slow", icon: null, databaseId: "db", keys: { key: "WEB-2" } } };
  world.qc = new QueryClient();
  forget();
  const cell = async () => {
    for (let i = 0; i < 6; i++) {
      const props = { prop: column("items", "relation", { databaseId: "db" }), value, rowId: "r", databaseId: "notes", related, people: {}, editable: true };
      items = draw(<RelationPicker {...(props as unknown as CellProps)} onChange={(next) => void (changed.push(next), (value = next as string[]))} />);
      await vi.advanceTimersByTimeAsync(100);
    }
    return findAll(items, having("role", "option")).map((el) => `${el.props["aria-selected"] ? "✓ " : ""}${text(el)}`);
  };
  expect(await cell()).toEqual(["✓ WEB-2Search is slow", "WEB-1Login fails", "WEB-3Dark theme"]);
  click(must(items, (el) => el.props.role === "option" && text(el).includes("Dark"), "Dark"));
  expect(changed).toEqual([["other", "third"]]);
  expect(await cell()).toEqual(["✓ WEB-2Search is slow", "WEB-1Login fails", "✓ WEB-3Dark theme"]);
  change(
    must(items, (el) => el.tag === "input", "search"),
    "web-1",
  );
  expect(await cell()).toEqual(["WEB-1Login fails"]);
  expect(world.asked).toEqual(["/databases/db/rows/search?q=&row=r&column=items", "/databases/db/rows/search?q=web-1&row=r&column=items"]);
});
