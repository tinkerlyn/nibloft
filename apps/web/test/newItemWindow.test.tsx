import type { NewItemSettings } from "@nibloft/shared/new-item";
import { beforeEach, expect, it, vi } from "vitest";
import { NewItemDialog } from "../src/components/NewItemDialog";
import { setSpaceFeatures } from "../src/lib/features";
import { openNewItem, useNewItemRequests, type NewItemRequest } from "../src/lib/newItem";
import { keepFiles, rememberUse } from "../src/lib/newItemDraft";
import { draw, forget, having } from "./hookedTree";
import { button, change, click, find, findAll, hasButton, must, text, type El, type Item } from "./machineKeysTree";

/*
 * The window "New item": what is half written stays in the browser, one draft per account, until it is saved or discarded.
 * Which template and fields a project and type get is in packages/shared/test/new-item.test.ts, who may see what in
 * apps/server/test/new-item.test.ts.
 */
const world = vi.hoisted(() => ({
  user: "u1",
  posts: [] as { path: string; body: any }[],
  toasts: [] as string[],
  refuses: null as Error | null,
  settings: null as unknown,
  similar: [] as unknown[],
  closed: 0,
  /** Databases beside "Issues", and the trackers of the space: the id of the work items of each. */
  more: [] as string[],
  trackers: [] as string[],
}));

vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("react-router-dom", () => ({ useLocation: () => ({ key: "here" }), Link: ({ to, children }: { to: string; children: string }) => <a href={to}>{children}</a> }));
vi.mock("@tanstack/react-query", () => ({
  keepPreviousData: undefined,
  useQueryClient: () => ({ getQueriesData: () => [], invalidateQueries: async () => {} }),
  useQuery: ({ queryKey: [, what], enabled = true }: { queryKey: string[]; enabled?: boolean }) => {
    if (!enabled) return {};
    const database = (id: string) => ({ id, title: id, icon: null, workspaceId: "space" });
    if (what === "databases") return { data: ["issues", ...world.more].map(database) };
    if (what === "tracker") return { data: world.trackers.map((id) => ({ parts: [{ part: "items", database: { id } }] })) };
    if (what === "settings") return { data: world.settings };
    if (what === "similar") return { data: world.similar };
    return { data: [] };
  },
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { body }: { body: unknown }) => {
    world.posts.push({ path, body });
    if (world.refuses) throw world.refuses;
    return { row: { id: "r1", title: "Saved", keys: { key: "WEB-3" } } };
  },
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: world.user } }), getSessionUser: () => null }));
vi.mock("../src/lib/queries", () => ({ useRefreshPages: () => async () => {}, useWorkspaces: () => ({ data: [] }) }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/image-upload", () => ({ uploadImage: async () => ({}) }));
vi.mock("../src/lib/icons", () => ({ RowGlyph: () => null }));
vi.mock("../src/plugins/resourceScope", () => ({ DatabasePluginWorkspace: { Provider: ({ children }: { children: string }) => children } }));
vi.mock("../src/components/Toasts", () => ({ toast: ({ text }: { text: string }) => void world.toasts.push(text) }));
vi.mock("../src/components/ui", () => ({
  Button: "button",
  Select: "select",
  CancelButton: "button",
  Modal: ({ children }: { children: string }) => <div>{children}</div>,
  useModalClose: () => () => void world.closed++,
}));
vi.mock("../src/database/Cell", () => ({ Cell: ({ prop, value }: { prop: { id: string }; value: unknown }) => <output data-cell={prop.id}>{JSON.stringify(value)}</output> }));
vi.mock("../src/database/offers", () => ({ offeredIn: () => ({}) }));
vi.mock("../src/database/Popover", () => ({ Popover: "aside" }));
vi.mock("../src/database/RowProperties", () => ({ PropertyLabel: ({ prop }: { prop: { name: string } }) => <span>{prop.name}</span> }));
vi.mock("../src/database/rowSearch", () => ({ useSettled: <T,>(value: T) => value }));
vi.mock("../src/database/PropertySections", () => ({
  PropertySections: ({ sections, children }: { sections: { propertyIds: string[] }[]; children: (id: string) => string }) => (
    <div>{sections.flatMap((section) => section.propertyIds).map(children)}</div>
  ),
  HiddenProperties: () => null,
}));

const column = (id: string, type: string, config: object = {}) => ({ id, name: id, type, config, position: 0 });
const option = (id: string) => ({ id, name: id, color: "gray" });
const SETTINGS = {
  id: "issues",
  title: "Issues",
  icon: null,
  workspaceId: "space",
  properties: [column("name", "title"), column("project", "relation", { databaseId: "projects" }), column("type", "select", { options: [option("task"), option("bug")] }), column("env", "text")],
  presentation: null,
  templates: [
    { id: "t-task", title: "", icon: null, pageType: "document", values: { type: "task" } },
    { id: "t-bug", title: "", icon: null, pageType: "document", values: { type: "bug", env: "Production" } },
  ],
  defaultTemplateId: "t-task",
  related: { web: { title: "Website", icon: null, pageType: "document", databaseId: "projects" } },
  people: {},
  leading: { project: "project", type: "type" },
} as unknown as NewItemSettings;

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
});

let items: Item[];
let request: NewItemRequest;
const redraw = () => (items = draw(<NewItemDialog request={request} onClose={() => {}} />));
/** The window as it is when opened anew: nothing of the last one is left but what the browser keeps. */
const open = (asked: NewItemRequest = {}) => {
  forget();
  request = asked;
  redraw();
};
const titleField = () => must(items, (el) => el.tag === "input" && el.props["aria-label"] === "Title", "title");
const description = () => must(items, (el) => el.tag === "textarea", "description");
const typeSelect = () => must(items, (el) => el.tag === "select" && ["", "task", "bug"].includes(el.props.value) && !!find(el.children, (o) => o.props?.value === "bug"), "type");
const cell = (id: string) => find(items, having("data-cell", id));
const write = (el: El, value: string) => {
  change(el, value);
  redraw();
};
const create = async () => {
  must(items, (el) => el.tag === "form", "form").props.onSubmit({ preventDefault() {} });
  for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done));
  redraw();
};
const draftOf = (user: string) => JSON.parse(stored.get(`nt-new-item:${user}`) ?? "null");

beforeEach(() => {
  stored.clear();
  keepFiles("u1", {});
  Object.assign(world, { user: "u1", posts: [], toasts: [], refuses: null, settings: SETTINGS, similar: [], closed: 0, more: [], trackers: [] });
});

it("keeps what is half written for its account until it is discarded", () => {
  open();
  expect(draftOf("u1")).toBeNull();
  write(titleField(), "Login fails");
  write(description(), "After signing out");
  open();
  expect(titleField().props.value).toBe("Login fails");
  expect(description().props.value).toBe("After signing out");

  world.user = "u2";
  open();
  expect(titleField().props.value).toBe("");

  world.user = "u1";
  open();
  click(button(items, "Discard draft"));
  redraw();
  expect(titleField().props.value).toBe("");
  expect(draftOf("u1")).toBeNull();
});

it("creates with the template of the chosen type, and then the draft is gone", async () => {
  open();
  write(typeSelect(), "bug");
  expect(cell("env") && text(cell("env")!)).toBe('"Production"');
  write(titleField(), "Login fails");
  await create();
  // The template's own cells aren't sent: the server takes them from the template.
  expect(world.posts).toEqual([{ path: "/databases/issues/rows", body: { title: "Login fails", values: { type: "bug" }, templateId: "t-bug" } }]);
  expect(world.toasts).toEqual(["WEB-3 Saved created"]);
  expect(world.closed).toBe(1);
  expect(draftOf("u1")).toBeNull();
});

it("keeps the draft when the server refuses, and says why", async () => {
  open();
  write(titleField(), "Login fails");
  world.refuses = new Error("This database is full.");
  await create();
  expect(text(must(items, having("role", "alert"), "error"))).toBe("This database is full.");
  expect(world.closed).toBe(0);
  expect(draftOf("u1").title).toBe("Login fails");
});

/** The task template makes a notebook; the layout of bugs alone lists files. */
const withNotebook = {
  ...SETTINGS,
  templates: [{ ...SETTINGS.templates[0]!, pageType: "notebook" as const }, SETTINGS.templates[1]!],
  presentation: {
    properties: {},
    layouts: [{ id: "bugs", name: "", when: { propertyId: "type", isAnyOf: ["bug"] }, tabs: [{ id: "t", name: "", main: [{ id: "f", kind: "files", title: "", folded: false }], side: [] }] }],
  },
};
const filesField = () => find(items, having("data-files", "Files"));
const note = () => find(items, (el) => el.tag === "p" && /added to this kind of page/.test(text(el)));

it("says what a page without a text doesn't take, and keeps it for when you switch back", () => {
  world.settings = withNotebook;
  open();
  write(typeSelect(), "bug");
  write(description(), "Steps");
  expect(note()).toBeUndefined();
  write(typeSelect(), "task");
  // Neither the text nor, with the layout of a task, files.
  expect(find(items, (el) => el.tag === "textarea")).toBeUndefined();
  expect(filesField()).toBeUndefined();
  expect(text(note()!)).toMatch(/^Text and files aren’t added/);
  write(typeSelect(), "bug");
  expect(description().props.value).toBe("Steps");
  expect(filesField()).toBeDefined();
});

it("offers files on a page without a text where the layout of that item lists them", () => {
  const [notebook, bug] = withNotebook.templates;
  world.settings = { ...withNotebook, templates: [notebook!, { ...bug!, pageType: "whiteboard" as const }] };
  open();
  write(typeSelect(), "bug");
  expect(filesField()).toBeDefined();
  expect(text(note()!)).toMatch(/^Text isn’t added/);
});

it("does not make an empty item", async () => {
  world.settings = { ...SETTINGS, templates: [], defaultTemplateId: null };
  open();
  await create();
  expect(world.posts).toEqual([]);
  expect(find(items, having("role", "alert"))).toBeDefined();
});

it("keeps project and type for the next one, without holding on to them after it is closed", async () => {
  open({ values: { project: ["web"] } });
  write(typeSelect(), "bug");
  write(titleField(), "First");
  change(must(items, (el) => el.tag === "input" && el.props.type === "checkbox", "another"), true);
  redraw();
  await create();
  expect(world.closed).toBe(0);
  expect(titleField().props.value).toBe("");
  expect(typeSelect().props.value).toBe("bug");
  expect(text(cell("project")!)).toBe('["web"]');
  // Nothing half written: nothing to keep, and nothing to discard.
  expect(draftOf("u1")).toBeNull();
  expect(hasButton(items, "Discard draft")).toBe(false);

  write(titleField(), "Second");
  expect(draftOf("u1").values).toEqual({ project: ["web"], type: "bug" });
});

it("sets aside what was half written when it is opened with something else, and brings it back", async () => {
  open();
  write(titleField(), "Half written");
  open({ databaseId: "issues", title: "From a selection", text: "The words" });
  expect(titleField().props.value).toBe("From a selection");
  expect(description().props.value).toBe("The words");
  await create();
  open();
  expect(titleField().props.value).toBe("Half written");
});

it("names similar items with a link to each", () => {
  world.similar = [{ id: "a", title: "Login button does nothing", icon: null, pageType: "document", key: "WEB-1" }];
  open();
  expect(find(items, having("data-similar"))).toBeUndefined();
  write(titleField(), "Login");
  const links = findAll([must(items, having("data-similar"), "similar")], (el) => el.tag === "a");
  expect(links.map((el) => [el.props.href, text(el)])).toEqual([["/page/a", "WEB-1Login button does nothing"]]);
});

it("opens by Ctrl or Cmd with Shift and Enter, and when another part of the app asks", () => {
  const listeners = new Map<string, (event: unknown) => void>();
  vi.stubGlobal("window", {
    addEventListener: (name: string, listener: (event: unknown) => void) => void listeners.set(name, listener),
    removeEventListener: () => {},
    dispatchEvent: (event: Event) => void listeners.get(event.type)?.(event),
  });
  const asked: NewItemRequest[] = [];
  const Listens = () => {
    useNewItemRequests((request) => asked.push(request));
    return null;
  };
  forget();
  draw(<Listens />);
  const press = (keys: object) => listeners.get("keydown")!({ key: "Enter", shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false, preventDefault() {}, ...keys });
  press({});
  press({ ctrlKey: true, shiftKey: false });
  press({ ctrlKey: true, altKey: true });
  press({ metaKey: true, defaultPrevented: true });
  expect(asked).toEqual([]);
  press({ ctrlKey: true });
  press({ metaKey: true });
  openNewItem({ title: "From a comment" });
  expect(asked).toEqual([{}, {}, { title: "From a comment" }]);
  vi.unstubAllGlobals();
});

it("tells the place it was asked from of the first item made of it, and of no other", async () => {
  const made: string[] = [];
  const from = { title: "Fix the login", onCreated: ({ id }: { id: string }) => void made.push(id) };
  world.user = "teller";
  open(from);
  must(items, (el) => el.tag === "input" && el.props.type === "checkbox", "Create another").props.onChange({ target: { checked: true } });
  redraw();
  await create();
  write(titleField(), "Something else");
  await create();
  expect(world.posts).toHaveLength(2);
  expect(made).toEqual(["r1"]);
});

it("no longer tells the place once what came from it is discarded, nor when it wasn't made", async () => {
  const made: string[] = [];
  const from = { title: "Fix the login", onCreated: ({ id }: { id: string }) => void made.push(id) };
  world.refuses = new Error("no");
  world.user = "discarder";
  open(from);
  await create();
  world.refuses = null;
  click(button(items, "Discard draft"));
  redraw();
  write(titleField(), "Another one");
  await create();
  expect(made).toEqual([]);
});

it("starts afresh from a place that nothing of could be taken over", () => {
  world.user = "starter";
  open();
  write(titleField(), "Half written");
  open({ onCreated: () => {} });
  expect(titleField().props.value).toBe("");
  expect(text(items)).toContain("Your unfinished item is kept and comes back after this one.");
});

it("offers the work items of the space's tracker where no database was used before", () => {
  setSpaceFeatures([{ id: "space", features: ["product_management"] }]);
  const chosen = () => must(items, (el) => el.tag === "select" && ["issues", "bugs", "tasks"].includes(el.props.value), "database").props.value;
  world.more = ["bugs", "tasks"];
  world.trackers = ["bugs"];
  world.user = "first-time";
  open({ title: "From a page", workspaceId: "space" });
  expect(chosen()).toBe("bugs");
  // With several trackers, none of them is "the" tracker.
  world.user = "with-two";
  world.trackers = ["bugs", "tasks"];
  open({ title: "From a page", workspaceId: "space" });
  expect(chosen()).toBe("issues");
  // What was used last comes first.
  world.trackers = ["bugs"];
  world.user = "returning";
  rememberUse("returning", { databaseId: "tasks" });
  open({ title: "From a page", workspaceId: "space" });
  expect(chosen()).toBe("tasks");
  setSpaceFeatures([]);
});
