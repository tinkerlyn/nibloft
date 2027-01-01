import {
  writtenCell,
  type CellInput,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type PageLinkEntry,
  type PageLinks,
  type WebLink,
} from "@nibloft/shared";
import { linkedIds, linkedRowOf, LINK_SECTION } from "@nibloft/shared/link-kinds";
import { LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Cell, type CellProps } from "../src/database/Cell";
import { rowKey, type RowData } from "../src/database/hooks";
import RelationPicker from "../src/database/RelationPicker";
import { RowLinks } from "../src/database/RowLinks";
import { ApiError } from "../src/lib/api";
import { dialogs } from "../src/lib/screens";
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
  online: true,
  get: (() => undefined) as (path: string, options?: { method?: string; body?: any }) => unknown,
  patch: (() => undefined) as (path: string, body: any) => unknown,
  post: (() => undefined) as (databaseId: string, body: any) => unknown,
}));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    ...(await import("./hookedTree")).reactHooks,
    Suspense: real.Fragment,
    // As without a connection: what is loaded when it is first drawn takes the page with it.
    lazy: () => () => {
      throw new TypeError("Failed to fetch dynamically imported module");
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
  api: async (path: string, options?: object) => (world.asked.push(path), world.get(path, options)),
  useOnline: () => world.online,
  createRow: async (databaseId: string, body: unknown) => world.post(databaseId, body),
}));
vi.mock("../src/lib/offline", async (original) => ({
  ...(await original<object>()),
  sendOrQueue: async (path: string, body: unknown) => world.patch(path, body),
}));
vi.mock("../src/components/Toasts", () => ({
  toast: ({ text }: { text: string }) => void world.toasts.push(text),
  toastError: (error: Error) => void world.toasts.push(error.message),
}));
vi.mock("../src/dialogs", async () => ({
  LinkItem: (await import("../src/database/LinkItem")).LinkItem,
  WebLinkName: (await import("../src/database/WebLinkForms")).WebLinkName,
}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null }));
vi.mock("../src/components/ui", () => ({
  Select: "select",
  Button: "button",
  CancelButton: ({ onClose, label }: { onClose: () => void; label: string }) => <button onClick={onClose}>{label}</button>,
  Modal: ({ title, children }: { title: string; children: unknown }) => <section aria-label={title}>{children as string}</section>,
}));
// What the feature's form does: trackers/PullRequests.tsx (pullRequests.test.tsx).
vi.mock("../src/components/FeatureParts", () => ({
  FeatureContent: ({ of, props }: { of: { name: string }; props: { onAdd: (url: string) => void } }) => (
    <button data-feature={of.name} onClick={() => props.onAdd("https://github.com/acme/website/pull/41")}>
      Form
    </button>
  ),
}));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: unknown }) => <aside>{children as string}</aside> }));
vi.mock("../src/lib/icons", () => ({ PageGlyph: () => null, RowGlyph: () => null, isTypedBody: () => false }));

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
    { id: "dropped", name: "Dropped", color: "gray", group: "cancelled" },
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
function write(row: DatabaseRow, values: Record<string, CellInput>) {
  for (const [id, value] of Object.entries(values)) {
    const role = properties.find((p) => p.id === id)?.config.role;
    const before = role ? ids(row, id) : [];
    row.values = { ...row.values, [id]: writtenCell(row.values[id], value) };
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
let template: boolean;
let pulls: boolean;
const data = () => world.qc.getQueryData<RowData>(rowKey(here))!;
const redraw = () => (items = draw(<RowLinks key={here} databaseId="db" data={data()} locked={locked} template={template} pulls={pulls} />));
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
  world.qc.setQueryData(rowKey(id), { row, links, properties, role: editable ? "editor" : "viewer", people: {}, related: {}, rollupTargets: {} } as unknown as RowData);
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
const hit = (name: string, repeat = false) => field().props.onKeyDown({ key: name, repeat, preventDefault() {}, nativeEvent: {} });
const key = async (name: string) => {
  hit(name);
  await settle();
};
/** What Enter would take: a row, "new", or nothing. */
const marked = () => {
  const option = find(items, (el) => el.props.role === "option" && el.props["aria-selected"]);
  expect(field().props["aria-activedescendant"]).toBe(option?.props.id);
  return option && (option.props["data-target"] ?? "new");
};
const newItem = () => find(items, having("data-new-item"));
/** What the dialog says where Enter leaves an item of the typed key where it is. */
const held = () => {
  const line = find(items, having("data-held"));
  return line && text(line);
};
const HELD = "Choose the item from the list to link it.";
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
  vi.stubGlobal("window", new EventTarget());
  properties = all;
  rows = new Map();
  editable = true;
  locked = false;
  template = pulls = false;
  world.online = true;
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
    if (Object.values(values as Record<string, unknown>).some((value) => JSON.stringify(value).includes(`"${refuses}"`))) throw refusal();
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
  await key("ArrowDown");
  if (marked() !== "other") await key("ArrowUp");
  expect(marked()).toBe("other");
  await key("Enter");
  expect(Object.values(groups())).toEqual([["WEB-2Search is slowOpen"]]);
});

it("counts sub-items that are done, and leaves cancelled ones out", async () => {
  put("a", "One", { parent: ["me"], status: "closed" });
  put("b", "Two", { parent: ["me"], status: "closed" });
  put("c", "Three", { parent: ["me"], status: "dropped" });
  put("d", "Four", { parent: ["me"] });
  await visit("me");
  expect(Object.keys(groups())).toEqual(["Sub-items 2 of 3 done"]);
  const line = (id: string) => must(items, having("data-linked", id), id).children;
  const struck = (id: string) => findAll(line(id), (el) => /line-through/.test(el.props.className ?? "")).map(text);
  expect([struck("a"), struck("c"), struck("d")]).toEqual([["One"], ["Three"], []]);
  expect(["a", "c", "d"].map((id) => must(line(id), having("role", "img"), "mark").props["aria-label"])).toEqual(["Done", "Cancelled", "Not done"]);
  // With nothing but cancelled ones there is no share to tell: how many there are.
  put("e", "Five", { parent: ["other"], status: "dropped" });
  await visit("other");
  expect(Object.keys(groups())).toEqual(["Sub-items 1"]);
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

/** Types and presses Enter at once, before the search has begun. */
const rush = async (words: string) => {
  change(field(), words);
  redraw();
  hit("Enter");
  redraw();
  await settle();
};

it("acts on an Enter that came before the search had answered, but not on a row nobody has seen marked", async () => {
  await visit("me");
  await open("related");
  // A key says which one it is.
  await rush("web-3");
  expect([dialog(), ids(rows.get("me")!, "related")]).toEqual([undefined, ["third"]]);
  // A part of a title doesn't: what it finds is marked, and takes an Enter of its own.
  await open("related");
  await rush("slow");
  expect([marked(), rows.size, ids(rows.get("me")!, "related")]).toEqual(["other", 3, ["third"]]);
  hit("Enter", true);
  await settle();
  expect(ids(rows.get("me")!, "related")).toEqual(["third"]);
  await key("Enter");
  expect(ids(rows.get("me")!, "related")).toEqual(["third", "other"]);
  // The key of an item linked already is no title either.
  await open("related");
  await rush("WEB-3");
  expect([!!dialog(), marked(), rows.size]).toEqual([true, undefined, 3]);
  // Nothing found: a new one.
  await rush("Write the docs");
  expect([dialog(), rows.size, [...rows.values()].at(-1)!.title]).toEqual([undefined, 4, "Write the docs"]);
});

it("forgets such an Enter when somebody types on", async () => {
  await visit("me");
  await open("related");
  change(field(), "Wri");
  redraw();
  hit("Enter");
  redraw();
  await search("Write the docs");
  expect([!!dialog(), rows.size]).toEqual([true, 3]);
});

/** The kinds in which an item linked with this one leaves another. */
const moving = [
  ["children", "Search is slower"],
  ["duplicatedBy", "Search is slower"],
] as const;
it.each(moving)("never takes an item from another one with Enter alone: %s", async (role, title) => {
  write(rows.get("third")!, { [role]: ["other"] });
  const stays = () => expect(ids(rows.get("third")!, role)).toEqual(["other"]);
  await visit("me");
  await open(role);
  // Nothing typed, nothing marked.
  expect([targets(), marked()]).toEqual([["other", "third"], undefined]);
  await key("Enter");
  expect([!!dialog(), held()]).toEqual([true, undefined]);
  // Its key names an item, not a new one: it is found, and waits to be chosen.
  await search("web-2");
  expect([targets(), marked(), held()]).toEqual([["other"], undefined, HELD]);
  await key("Enter");
  await rush("WEB-2");
  expect([!!dialog(), rows.size, held()]).toEqual([true, 3, HELD]);
  stays();
  // A title makes a new item, whatever it finds, and however fast Enter comes.
  await search("slow");
  expect([targets(), marked(), held()]).toEqual([["other"], "new", undefined]);
  await key("Enter");
  expect([rows.size, [...rows.values()].at(-1)!.title]).toEqual([4, "slow"]);
  await open(role);
  await rush(title.slice(0, -1));
  expect([dialog(), rows.size]).toEqual([undefined, 5]);
  stays();
  // Chosen with the arrow keys it moves, and the dialog has said so.
  await open(role);
  await search("web-2");
  expect(text(dialog()!)).toContain("moves here");
  await key("ArrowDown");
  expect([marked(), held()]).toEqual(["other", undefined]);
  await key("Enter");
  expect(ids(rows.get("me")!, role)).toEqual(["new3", "new4", "other"]);
});

it("says nothing of the list where Enter takes the item of the typed key", async () => {
  await visit("me");
  await open("related");
  await search("web-2");
  expect([marked(), held()]).toEqual(["other", undefined]);
});

it("makes a new sub-item of a title and Enter from “Add a sub-item”, also when an item has such a title", async () => {
  write(rows.get("me")!, { children: ["third"] });
  await visit("me");
  await press(labelled("Add a sub-item"));
  await key("Enter");
  expect([!!dialog(), rows.size]).toEqual([true, 3]);
  await rush("Search is slow");
  expect([dialog(), rows.size, ids(rows.get("me")!, "children")]).toEqual([undefined, 4, ["third", "new3"]]);
  expect(ids(rows.get("other")!, "parent")).toEqual([]);
});

it("keeps what the arrow keys went to, whatever else is found meanwhile, and scrolls to it", async () => {
  await visit("me");
  await open("related");
  const option = must(items, having("data-target", "other"), "other");
  expect(marked()).toBeUndefined();
  await key("ArrowUp");
  expect(marked()).toBe("new");
  await key("ArrowDown");
  expect(marked()).toBe("other");
  // As newer browsers do: an effect that hands this on takes the page away when the dialog closes.
  const scrolled = vi.fn(async () => {});
  must(items, having("data-target", "other"), "other").props.ref.current = { scrollIntoView: scrolled };
  await key("ArrowDown");
  expect([marked(), scrolled.mock.calls.length]).toEqual(["third", 1]);
  // The pointer marks nothing.
  expect(option.props.onMouseMove ?? option.props.onMouseEnter).toBeUndefined();
});

it("keeps “New item” out of the rows that scroll", async () => {
  await visit("me");
  await open("related");
  const scrolling = must(items, (el) => /overflow-y-auto/.test(el.props.className ?? ""), "rows");
  expect(findAll(scrolling.children, having("data-target")).length).toBe(2);
  expect([!!find(scrolling.children, having("data-new-item")), !!newItem()]).toEqual([false, true]);
});

it("links a row template with rows, and offers no new item there", async () => {
  template = true;
  await visit("me");
  await open("children");
  expect(newItem()).toBeUndefined();
  await rush("Something new");
  expect([!!dialog(), rows.size]).toEqual([true, 3]);
  await search("web-2");
  await key("ArrowDown");
  await key("Enter");
  expect(ids(rows.get("me")!, "children")).toEqual(["other"]);
});

it("offers no new item without a connection, and says one thing when the rows aren't kept here", async () => {
  world.online = false;
  await visit("me");
  await open("related");
  expect([targets(), newItem()]).toEqual([["other", "third"], undefined]);
  world.get = () => {
    throw new ApiError(0, "offline", "Offline");
  };
  await search("Brand new");
  const messages = findAll(dialog()!.children, (el) => el.tag === "p").map(text);
  expect([messages, newItem()]).toEqual([["Related database unavailable."], undefined]);
  await key("Enter");
  expect(rows.size).toBe(3);
});

it("leaves the page as it is when the dialog can't be loaded, says so, and loads it when tried again", async () => {
  write(rows.get("me")!, { children: ["other"] });
  await visit("me");
  const before = groups();
  const loaded = vi.spyOn(dialogs, "loaded").mockReturnValue(undefined);
  const get = vi.spyOn(dialogs, "get").mockRejectedValue(new TypeError("Failed to fetch dynamically imported module"));
  const notice = () => find(items, having("data-load-failed"));
  for (const button of ["Link item", "Add a sub-item"]) {
    await press(labelled(button));
    expect([notice() && text(notice()!), groups(), dialog()]).toEqual(["Check the connection and try again.CloseTry again", before, undefined]);
    await press(labelled("Close"));
    expect(notice()).toBeUndefined();
    expect(labelled("Link item").props["aria-expanded"]).toBe(false);
  }
  await press(labelled("Link item"));
  loaded.mockRestore();
  get.mockRestore();
  await press(labelled("Try again"));
  expect([notice(), dialog()]).toEqual([undefined, expect.anything()]);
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
  expect(text(must(items, having("data-waiting"), "banner"))).toBe("Waiting on 2 items not done yet: WEB-2 Search is slow, WEB-3 Dark theme");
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
  expect(marked()).toBe("new");
  await key("Enter");
  expect(post).toHaveBeenCalledWith("db", { title: "Next", values: { parent: ["me"] }, after: "other" });
  expect(Object.keys(groups())).toEqual(["Sub-items 1 of 2 done"]);
});

it("offers to set the status of a duplicate, and changes nothing unless asked", async () => {
  await visit("me");
  await open("duplicates");
  const choice = () => must(must(items, having("data-closing"), "status").children, (el) => el.tag === "select", "select");
  expect(findAll([choice()], (el) => el.tag === "option").map(text)).toEqual(["Don't change", "Closed", "Dropped"]);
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
  expect(findAll(items, having("data-kind")).map((el) => el.props["data-kind"])).toEqual(["related", "page", "web"]);
  properties = all.filter(({ config }) => !config.role);
  await visit("me");
  world.qc.setQueryData<RowData>(rowKey("me"), ({ links: _none, ...rest }: any) => rest);
  await settle();
  expect(items).toEqual([]);
});

it("looks for the rows of a relation cell with the same search, and lists those it has first", async () => {
  const changed: CellInput[] = [];
  let value: string[] = ["other"];
  const related = { other: { title: "Search is slow", icon: null, databaseId: "db", keys: { key: "WEB-2" } } };
  world.qc = new QueryClient();
  forget();
  const cell = async () => {
    for (let i = 0; i < 6; i++) {
      const props = { prop: column("items", "relation", { databaseId: "db" }), value, rowId: "r", databaseId: "notes", related, people: {}, editable: true };
      items = draw(
        <RelationPicker {...(props as unknown as CellProps)} onChange={(next) => void (changed.push(next), (value = writtenCell(value, next) as string[]))} />,
      );
      await vi.advanceTimersByTimeAsync(100);
    }
    return findAll(items, having("role", "option")).map((el) => `${el.props["aria-selected"] ? "✓ " : ""}${text(el)}`);
  };
  expect(await cell()).toEqual(["✓ WEB-2Search is slow", "WEB-1Login fails", "WEB-3Dark theme"]);
  click(must(items, (el) => el.props.role === "option" && text(el).includes("Dark"), "Dark"));
  expect(changed).toEqual([{ add: ["third"] }]);
  expect(await cell()).toEqual(["✓ WEB-2Search is slow", "WEB-1Login fails", "✓ WEB-3Dark theme"]);
  click(must(items, (el) => el.props.role === "option" && text(el).includes("Dark"), "Dark"));
  expect(changed.at(-1)).toEqual({ remove: ["third"] });
  expect(await cell()).toEqual(["✓ WEB-2Search is slow", "WEB-1Login fails", "WEB-3Dark theme"]);
  change(
    must(items, (el) => el.tag === "input", "search"),
    "web-1",
  );
  expect(await cell()).toEqual(["WEB-1Login fails"]);
  expect(world.asked).toEqual(["/databases/db/rows/search?q=&row=r&column=items", "/databases/db/rows/search?q=web-1&row=r&column=items"]);
});

it("opens the list of a relation cell without loading anything first", async () => {
  world.qc = new QueryClient();
  forget();
  const related = { other: { title: "Search is slow", icon: null, databaseId: "db", keys: { key: "WEB-2" } } };
  const props = {
    prop: column("items", "relation", { databaseId: "db" }),
    value: ["other"],
    rowId: "r",
    databaseId: "notes",
    related,
    people: {},
    editable: true,
  };
  const cell = () => (items = draw(<Cell {...(props as unknown as CellProps)} onChange={() => {}} />));
  cell();
  must(items, having("role", "gridcell"), "cell").props.onClick();
  cell();
  expect(findAll(items, having("role", "option")).map(text)).toEqual(["WEB-2Search is slow"]);
});

describe("web links", () => {
  const SITE = "https://www.example.com/pulls/41#top";
  let web: WebLink[];
  /** What the server was asked to change. */
  let sent: unknown[];
  let role: "editor" | "viewer";
  let kinds: boolean;

  beforeEach(() => {
    web = [];
    sent = [];
    role = "editor";
    kinds = true;
    const row = world.get;
    world.get = (path, { method, body } = {}) => {
      const [, , id] = path.split("/").slice(1);
      if (!path.includes("/web-links")) return path.includes("/rows/search") ? row(path) : whole();
      sent.push([method, path, body]);
      const link = path.split("/")[4];
      if (method === "POST") {
        if (web.some(({ url }) => url === body.url)) throw new ApiError(409, "link_exists", "This address is already linked here.");
        web = [...web, { id: `w${web.length + 1}`, url: body.url, title: null }];
        return { link: web.at(-1) };
      }
      expect(id).toBe("web-links");
      web = web.flatMap((one) => (one.id !== link ? [one] : method === "DELETE" ? [] : [{ ...one, title: body.title || null }]));
      return method === "DELETE" ? { ok: true } : { link: web.find((one) => one.id === link) };
    };
  });
  const whole = () => {
    const { row, links } = answer(here);
    return {
      row,
      properties,
      role,
      people: {},
      related: {},
      rollupTargets: {},
      ...(kinds && { links }),
      ...(web.length && { webLinks: structuredClone(web) }),
    };
  };
  const show = async () => {
    here = "me";
    forget();
    world.qc = new QueryClient();
    world.qc.setQueryDefaults(rowKey(here), { queryFn: async () => whole() });
    world.qc.setQueryData(rowKey(here), whole() as unknown as RowData);
    await settle();
  };
  const lines = () => findAll(items, having("data-web-link")).map((line) => text(must(line.children, (el) => el.tag === "a", "link")));
  const input = () => must(items, (el) => el.tag === "input", "field");
  const send = async (words: string) => {
    change(input(), words);
    redraw();
    must(items, (el) => el.tag === "form", "form").props.onSubmit({ preventDefault() {} });
    await settle();
  };
  const buttons = () => findAll(items, (el) => el.tag === "button").map((el) => (el.props["aria-label"] as string | undefined) ?? text(el).trim());
  const add = async (address: string) => {
    await press(labelled("Link item"));
    await press(must(items, having("data-kind", "web"), "Web link"));
    await send(address);
  };

  it("are added by their address, which shows until there is a title, and open in a new tab", async () => {
    await show();
    await add(SITE);
    expect(sent).toEqual([["POST", "/pages/me/web-links", { url: SITE }]]);
    expect([dialog(), lines(), said()]).toEqual([undefined, ["example.com/pulls/41#top"], "Linked: example.com/pulls/41#top (Web link)"]);
    web[0]!.title = "Fix the login";
    await show();
    expect(lines()).toEqual(["Fix the loginexample.com"]);
    const line = must(items, having("data-web-link"), "line");
    expect(must(line.children, (el) => el.tag === "a", "link").props).toMatchObject({ href: SITE, target: "_blank", rel: "noopener noreferrer", title: SITE });
  });

  it("take an address without https, and say in the dialog what can't be one or is there already", async () => {
    await show();
    await add("example.com/a");
    expect(web[0]!.url).toBe("https://example.com/a");
    const alert = () => text(must(items, having("role", "alert"), "alert"));
    for (const bad of ["javascript:alert(1)", "mailto:a@example.com", "/page/1", "two words"]) {
      await add(bad);
      expect(alert(), bad).toBe("This address can't be used for a link.");
      forget();
      await show();
    }
    expect(sent).toHaveLength(1);
    await add("https://example.com/a");
    expect([!!dialog(), alert(), lines()]).toEqual([true, "This address is already linked here.", ["example.com/a"]]);
  });

  it("are renamed, get their own title back with an empty name, and are removed", async () => {
    web = [{ id: "w1", url: SITE, title: "Fix the login" }];
    await show();
    await press(labelled("Rename: Fix the login"));
    expect(input().props.value).toBe("Fix the login");
    await send("  The fix ");
    expect([sent.at(-1), lines()]).toEqual([["PATCH", "/pages/me/web-links/w1", { title: "The fix" }], ["The fixexample.com"]]);
    await press(labelled("Rename: The fix"));
    await send("");
    expect(sent.at(-1)).toEqual(["PATCH", "/pages/me/web-links/w1", { title: "" }]);
    await press(labelled("Remove link: example.com/pulls/41#top (Web link)"));
    expect([sent.at(-1), lines()]).toEqual([["DELETE", "/pages/me/web-links/w1", undefined], []]);
  });

  it("show the state that a provider knows, and since when if that is over a day old", async () => {
    const state = { provider: "github", kind: "pull", state: "merged", label: "PR #41 · merged", tone: "purple" as const };
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    web = [
      { id: "w1", url: SITE, title: "Fix the login", state: { ...state, at: at(23) } },
      { id: "w2", url: "https://example.com/pulls/42", title: null, state: { ...state, label: "PR #42 · open", tone: "green", at: at(25) } },
      { id: "w3", url: "https://example.com/a", title: "Plain" },
    ];
    role = "viewer";
    await show();
    expect(lines()).toEqual(["Fix the loginPR #41 · mergedexample.com", "example.com/pulls/42PR #42 · open", "Plainexample.com"]);
    const marks = findAll(items, having("data-web-link-state"));
    expect(marks.map(({ props }) => props.title)).toEqual([undefined, expect.stringMatching(/^State as of .*\d{4}/)]);
    expect(marks.map((mark) => must(mark.children, having("aria-hidden"), "colour").props.className)).toEqual([
      expect.stringContaining("bg-purple-500"),
      expect.stringContaining("bg-green-500"),
    ]);
    // A long state leaves half of the line to the title, and the host makes room for one on a phone, but never without one.
    for (const mark of marks) {
      expect(mark.props.className).toContain("max-w-[50%]");
      expect(must(mark.children, (el) => el.tag === "span" && !el.props["aria-hidden"], "label").props.className).toContain("truncate");
    }
    const hosts = findAll(items, (el) => el.tag === "span" && text(el) === "example.com");
    expect(hosts.map(({ props }) => String(props.className).includes("max-sm:hidden"))).toEqual([true, false]);
  });

  it("are read again after each change, for what others did meanwhile", async () => {
    web = [{ id: "w1", url: SITE, title: "Fix the login" }];
    const stale = () => world.qc.getQueryState(rowKey(here))!.isInvalidated;
    await show();
    await add("https://example.com/a");
    expect(stale()).toBe(true);
    await show();
    await press(labelled("Rename: Fix the login"));
    expect(stale()).toBe(false);
    await send("The fix");
    expect(stale()).toBe(true);
    await show();
    await press(labelled("Remove link: The fix (Web link)"));
    expect(stale()).toBe(true);
  });

  it("stay when removing one is refused, which is said", async () => {
    web = [{ id: "w1", url: SITE, title: "Fix the login" }];
    await show();
    const server = world.get;
    world.get = (path, options) => {
      if (options?.method === "DELETE") throw new ApiError(423, "locked", "This page is locked.");
      return server(path, options);
    };
    world.toasts.length = 0;
    await press(labelled("Remove link: Fix the login (Web link)"));
    expect([world.toasts, lines(), said()]).toEqual([["This page is locked."], ["Fix the loginexample.com"], ""]);
    expect(world.qc.getQueryState(rowKey(here))!.isInvalidated).toBe(true);
  });

  it("are shown without controls to who only reads, and on a locked item", async () => {
    web = [{ id: "w1", url: SITE, title: "Fix the login" }];
    editable = false;
    role = "viewer";
    await show();
    expect([lines(), buttons()]).toEqual([["Fix the loginexample.com"], []]);
    editable = true;
    role = "editor";
    locked = true;
    await show();
    expect([lines(), buttons()]).toEqual([["Fix the loginexample.com"], []]);
  });

  it("show in a database without kinds of links as well, and aren't offered for a template", async () => {
    kinds = false;
    await show();
    web = [{ id: "w1", url: SITE, title: "Fix the login" }];
    await show();
    expect([lines(), buttons()[0]]).toEqual([["Fix the loginexample.com"], "Add link"]);
    kinds = true;
    web = [];
    template = true;
    await show();
    await press(labelled("Link item"));
    expect(find(items, having("data-kind", "web"))).toBeUndefined();
  });

  it("can be one of the last pull requests, where product management is on and never in a template", async () => {
    const offered = async () => {
      await show();
      await press(labelled("Link item"));
      return !!find(items, having("data-kind", "pull"));
    };
    expect(await offered()).toBe(false);
    pulls = true;
    expect(await offered()).toBe(true);
    await press(must(items, having("data-kind", "pull"), "Pull request"));
    await press(must(items, having("data-feature", "link-pull-request"), "form"));
    await settle();
    expect(sent).toEqual([["POST", "/pages/me/web-links", { url: "https://github.com/acme/website/pull/41" }]]);
    web = [];
    template = true;
    expect(await offered()).toBe(false);
    [template, role, editable] = [false, "viewer", false];
    await show();
    expect(buttons()).not.toContain("Link item");
  });

  it("can be added by somebody who may edit the item but none of the links to others", async () => {
    editable = false;
    await show();
    await press(labelled("Add link"));
    await press(must(items, having("data-kind", "web"), "Web link"));
    await send(SITE);
    expect(lines()).toEqual(["example.com/pulls/41#top"]);
  });
});

describe("pages linked", () => {
  const spec = { id: "spec", title: "Specification", icon: null, kind: "page", pageType: "document" } as PageLinkEntry;
  const ticket = {
    id: "other-item",
    title: "Older ticket",
    icon: null,
    kind: "row",
    pageType: "document",
    item: { databaseId: "bugs", key: "BUG-7" },
  } as PageLinkEntry;
  let pages: PageLinks;
  let sent: unknown[];

  beforeEach(() => {
    pages = { links: [], linkedFrom: [], canEdit: true };
    sent = [];
    const rowsOnly = world.get;
    world.get = (path, { method, body } = {}) => {
      if (path.startsWith("/search?"))
        return { results: [spec, ticket, { ...spec, id: "me" }, { ...spec, id: "f", file: { attachmentId: "x" } }].map((one) => ({ ...one, path: [] })) };
      if (!path.includes("/page-links")) return path.includes("/rows/search") ? rowsOnly(path) : whole();
      if (!method) return structuredClone(pages);
      sent.push([method, path, body]);
      if (method === "DELETE") {
        pages.links = pages.links.filter(({ id }) => id !== path.split("/")[4]);
        return { ok: true };
      }
      const link = body.pageId === "spec" ? spec : ticket;
      pages.links = [...pages.links, link];
      return { link };
    };
  });
  const whole = () => {
    const { row, links } = answer(here);
    return { row, links, properties, role: "editor", people: {}, related: {}, rollupTargets: {} };
  };
  const show = async () => {
    here = "me";
    forget();
    world.qc = new QueryClient();
    world.qc.setQueryDefaults(rowKey(here), { queryFn: async () => whole() });
    world.qc.setQueryData(rowKey(here), whole() as unknown as RowData);
    await settle();
  };
  const lines = () => findAll(items, having("data-page-link")).map((line) => text(must(line.children, (el) => el.tag === "a", "link")));
  const button = (label: string) => must(items, (el) => el.tag === "button" && (el.props["aria-label"] ?? text(el).trim()) === label, label);

  it("are found by the search, added, listed with their key, and removed", async () => {
    await show();
    await press(button("Link item"));
    await press(must(items, having("data-kind", "page"), "Page"));
    expect(field().props["aria-label"]).toBe("Search for a page…");
    await search("spec");
    // Neither the item itself nor a file.
    expect(targets()).toEqual(["spec", "other-item"]);
    await key("Enter");
    expect(sent).toEqual([["POST", "/pages/me/page-links", { pageId: "spec" }]]);
    expect([dialog(), lines(), said()]).toEqual([undefined, ["Specification"], "Linked: Specification (Page)"]);

    await press(button("Link item"));
    await press(must(items, having("data-kind", "page"), "Page"));
    await search("o");
    expect(targets()).toEqual(["other-item"]);
    await key("Enter");
    expect(lines()).toEqual(["Specification", "BUG-7Older ticket"]);

    await press(button("Remove link: BUG-7 Older ticket (Page)"));
    expect([sent.at(-1), lines(), said()]).toEqual([
      ["DELETE", "/pages/me/page-links/other-item", undefined],
      ["Specification"],
      "Link removed: BUG-7 Older ticket (Page)",
    ]);
  });

  it("are shown without controls on a locked item", async () => {
    pages.links = [spec];
    locked = true;
    await show();
    expect([lines(), findAll(items, (el) => el.tag === "button").length]).toEqual([["Specification"], 0]);
  });
});
