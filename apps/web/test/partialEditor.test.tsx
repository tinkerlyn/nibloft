import type { DatabaseData, DatabaseProperty, DatabaseRow, NewRowValues, RowTemplate } from "@nibloft/shared";
import { t } from "@nibloft/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Cell } from "../src/database/Cell";
import { NewRowControl } from "../src/database/NewRowControl";
import RelationPicker from "../src/database/RelationPicker";
import { RowMenu } from "../src/database/RowMenu";
import { CellLimitsContext, mayAddTo, mayMakeRows, placed, templatesFor } from "../src/database/rowRights";
import { addSubItem } from "../src/database/subItems";
import { TemplatesMenu } from "../src/database/TemplatesMenu";
import { draw, forget, having } from "./hookedTree";
import { button, find, findAll, hasButton, must, text } from "./machineKeysTree";

/*
 * What somebody can do who may change some rows of a database, and add others in some projects only: nothing is offered that the
 * server would refuse (apps/server/test/project-leaks-writes.test.ts tests what it does).
 */
const world = vi.hoisted(() => ({ asked: [] as [string, unknown?][], answers: {} as Record<string, unknown>, enabled: [] as string[] }));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("react-router-dom", () => ({ Link: "a", useNavigate: () => () => {} }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: async () => {}, setQueriesData() {}, setQueryData() {}, getQueryData: () => undefined }),
  useQuery: ({ queryKey, enabled }: { queryKey: string[]; enabled?: boolean }) => {
    const [name] = queryKey;
    if (enabled !== false) world.enabled.push(name!);
    return { data: enabled === false ? undefined : world.answers[name!], isError: false, isFetching: false, isPlaceholderData: false };
  },
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, init?: { body?: unknown }) => (world.asked.push([path, init?.body]), { row: { id: "made" } }),
}));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }), getSessionUser: () => null }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/components/Toasts", () => ({ toastError: () => {} }));
vi.mock("../src/components/PageMenu", () => ({ toElement: () => ({}) }));
vi.mock("../src/components/TypedCreation", () => ({
  CreationSplit: ({ primary }: { primary: unknown }) => primary,
  useTypedCreation: () => ({ types: [], choose() {}, dialog: null }),
}));
vi.mock("../src/plugins/registry", () => ({ useAppPluginsVersion: () => 0, fileCellSources: () => [], usePluginPropertyTypes: () => [] }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: unknown }) => <aside>{children as string}</aside> }));
vi.mock("../src/lib/icons", () => ({ RowGlyph: () => null, pageIcon: () => null, isTypedBody: () => false }));

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}) =>
  ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const row = (id: string, project: string[], more: Partial<DatabaseRow> = {}) =>
  ({
    id,
    title: id,
    icon: null,
    pageType: "document",
    values: { Project: project },
    createdBy: null,
    createdAt: "2026-12-31",
    updatedAt: "2026-12-31",
    ...more,
  }) as unknown as DatabaseRow;
const template = (id: string, project?: string) => ({ id, title: id, icon: null, ...(project && { project }) }) as RowTemplate;
/** A tracker that somebody may read all of, with the right to add items in the projects given. */
const tracker = (createIn: string[], more: Partial<DatabaseData> = {}): DatabaseData =>
  ({
    id: "items",
    role: "viewer",
    properties: [
      column("Name", "title"),
      column("Project", "relation", { databaseId: "projects" }),
      column("Parent", "relation", { databaseId: "items", role: "parent", twinPropertyId: "Children" }),
      column("Children", "relation", { databaseId: "items", role: "children", twinPropertyId: "Parent" }),
    ],
    createIn,
    accessPropertyId: "Project",
    limits: { kept: ["Project"], readers: true },
    rows: [],
    templates: [template("Bug", "a"), template("Other bug", "b"), template("Anywhere")],
    defaultTemplateId: "Bug",
    people: {},
    related: { a: { title: "Website", icon: null }, b: { title: "Shop", icon: null } },
    rollupTargets: {},
    ...more,
  }) as unknown as DatabaseData;
const limited = (limits: DatabaseData["limits"]) => ((CellLimitsContext as unknown as { _currentValue: unknown })._currentValue = limits);

let confirmed: string[];
let agrees: boolean;
beforeEach(() => {
  forget();
  limited(undefined);
  world.asked = [];
  world.answers = {};
  world.enabled = [];
  confirmed = [];
  agrees = true;
  vi.stubGlobal("confirm", (question: string) => (confirmed.push(question), agrees));
  vi.stubGlobal("document", new EventTarget());
});

describe("a new row", () => {
  const values = (row: Partial<NewRowValues>) => ({ values: {}, links: {}, ...row });

  it("goes into the project it is named with, or the only one there is", () => {
    const [one, two] = [tracker(["a"]), tracker(["a", "b"])];
    expect(placed(one, values({ values: { State: "todo" } }))).toEqual(values({ values: { State: "todo", Project: ["a"] } }));
    expect(placed(two, values({}))).toBe("ask");
    // By a view's filter, by its id or its title, or as a cell.
    expect(placed(two, values({ links: { Project: ["b"], Sprint: ["s"] } }))).toEqual({ values: { Project: ["b"] }, links: { Sprint: ["s"] } });
    expect(placed(two, values({ links: { Project: ["shop"] } }))).toEqual(values({ values: { Project: ["b"] } }));
    expect(placed(two, values({ values: { Project: ["b"] } }))).toEqual(values({ values: { Project: ["b"] } }));
    // Not into one of others, nor into two.
    for (const named of [["c"], ["Unknown"], ["a", "b"]]) expect(placed(two, values({ links: { Project: named } })), named.join()).toBeNull();
    expect(placed(one, values({ links: { Project: ["b"] } }))).toBeNull();
    // Whoever may change the whole database adds them as ever.
    const free = values({ links: { Project: ["c"] } });
    expect(placed(tracker([], { role: "editor", createIn: undefined, accessPropertyId: undefined }), free)).toBe(free);
  });

  it("can be added by whoever has a project for it, and beside a row of one", () => {
    expect([tracker(["a"]), tracker([]), tracker([], { role: "editor" })].map(mayMakeRows)).toEqual([true, false, true]);
    const data = tracker(["a"]);
    expect([row("x", ["a"]), row("y", ["b"]), row("z", [])].map((item) => mayAddTo(data, item))).toEqual([true, false, false]);
  });

  const control = (data: DatabaseData, prefill: Partial<NewRowValues>, add: (row: NewRowValues) => void) =>
    draw(<NewRowControl data={data} prefill={() => values(prefill)} add={add} primary={<button>{"New"}</button>} />);

  /** As a browser does: the button is there, then it is clicked. */
  const press = (items: ReturnType<typeof draw>) => {
    const { props } = button(items, "New");
    props.ref({});
    props.onClick();
  };

  it("asks for the project where none is named, among those they can choose", () => {
    const add = vi.fn();
    const data = tracker(["a", "b"]);
    press(control(data, { values: { State: "todo" } }, add));
    expect(add).not.toHaveBeenCalled();
    const asking = control(data, { values: { State: "todo" } }, add);
    const choices = findAll(asking, having("role", "menuitem"));
    expect(choices.map(text)).toEqual(["Website", "Shop"]);
    expect(text(asking)).toContain(t("table.newRowIn", { name: "Project" }));
    choices[1]!.props.onClick();
    expect(add.mock.calls).toEqual([[values({ values: { State: "todo", Project: ["b"] } })]]);
    expect(find(control(data, {}, add), having("role", "menuitem"))).toBeUndefined();
  });

  it("asks nothing where the project is known, and offers none where it isn't theirs", () => {
    const add = vi.fn();
    press(control(tracker(["a"]), {}, add));
    expect(add).toHaveBeenCalledWith(values({ values: { Project: ["a"] } }));
    expect(control(tracker(["a"]), { links: { Project: ["b"] } }, add)).toEqual([]);
  });

  it("is a sub-item in the project of its parent", async () => {
    const mutateAsync = vi.fn(async () => ({ row: { id: "made" } }));
    const actions = { insertRow: { mutateAsync }, refresh: async () => {} } as never;
    const parent = row("p", ["b"]);
    await addSubItem(tracker(["a", "b"], { rows: [parent] }), actions, parent);
    await addSubItem(tracker([], { rows: [parent], role: "editor", createIn: undefined, accessPropertyId: undefined }), actions, parent);
    expect(mutateAsync.mock.calls).toEqual([[{ values: { Parent: ["p"], Project: ["b"] }, after: "p" }], [{ values: { Parent: ["p"] }, after: "p" }]]);
  });
});

describe("templates", () => {
  const menu = (data: DatabaseData, newRow?: () => NewRowValues) =>
    draw(<TemplatesMenu data={data} anchor={{} as HTMLElement} onClose={() => {}} newRow={newRow} />);

  it("are those of their projects, to start a row with and nothing else", async () => {
    const data = tracker(["a"]);
    expect(templatesFor(data).map(({ id }) => id)).toEqual(["Bug"]);
    const items = menu(data, () => ({ values: { State: "todo" }, links: { Project: ["a"] } }));
    expect(findAll(items, (el) => el.tag === "button").map(text)).toEqual(["📄Bug"]);
    must(items, having("title", t("template.useNow")), "Bug").props.onClick();
    expect(world.asked).toEqual([["/databases/items/rows", { values: { State: "todo", Project: ["a"] }, links: {}, templateId: "Bug" }]]);
  });

  it("are all there for whoever may change the database", () => {
    const items = menu(tracker([], { role: "editor", createIn: undefined, accessPropertyId: undefined }));
    expect(findAll(items, having("data-template")).length).toBe(3);
    for (const label of [t("template.edit"), t("template.delete"), t("template.new"), t("template.blankRow")])
      expect(hasButton(items, label), label).toBe(true);
  });
});

describe("the menu of a row", () => {
  const deleted = vi.fn();
  const menu = (data: DatabaseData, rows: DatabaseRow[]) =>
    draw(
      <RowMenu
        data={data}
        rows={rows}
        anchor={{ x: 0, y: 0 }}
        actions={{ deleteRows: { mutate: deleted } } as never}
        editable
        rowHref={({ id }) => id}
        onClose={() => {}}
      />,
    );
  const labels = [t("subItems.add"), t("page.duplicate"), t("page.trash")];
  const offered = (items: ReturnType<typeof draw>) =>
    labels.filter((label) => findAll(items, having("role", "menuitem")).some((el) => text(el).includes(label)));
  const trash = (items: ReturnType<typeof draw>) =>
    must(items, (el) => el.props.role === "menuitem" && text(el).includes(t("page.trash")), "trash").props.onClick();
  beforeEach(() => deleted.mockClear());

  it("copies a row and gives it a sub-item only in a project of theirs", () => {
    const data = tracker(["a"]);
    expect(offered(menu(data, [row("x", ["a"], { role: "editor" })]))).toEqual(labels);
    forget();
    expect(offered(menu(data, [row("y", ["b"], { role: "editor" })]))).toEqual([t("page.trash")]);
  });

  it("asks before a row goes where they can't bring it back from", () => {
    const data = tracker(["a"]);
    const mine = row("x", ["a"], { role: "editor" });
    agrees = false;
    trash(menu(data, [mine]));
    expect(confirmed).toEqual([t("table.confirmTrashForGood", { count: 1 })]);
    expect(deleted).not.toHaveBeenCalled();
    agrees = true;
    trash(menu(data, [mine]));
    expect(deleted).toHaveBeenCalledWith(["x"]);
    // With full access to it, and for whoever may change the database, as ever.
    confirmed = [];
    trash(menu(data, [row("x", ["a"], { role: "full" })]));
    trash(menu(tracker([], { role: "editor", createIn: undefined, limits: undefined }), [row("x", ["a"])]));
    expect(confirmed).toEqual([]);
    expect(deleted).toHaveBeenCalledTimes(3);
  });
});

describe("cells", () => {
  const cell = (prop: DatabaseProperty, value: unknown, onChange = vi.fn()) =>
    draw(<Cell prop={prop} value={value as never} rowId="x" databaseId="items" people={{}} editable onChange={onChange} />);

  it("that they can't write aren't opened", () => {
    const box = () => must(cell(column("Done", "checkbox"), false), having("type", "checkbox"), "box").props.disabled;
    expect(box()).toBe(false);
    limited({ fixed: ["Done"] });
    expect(box()).toBe(true);
    limited({ fixed: ["Other"] });
    expect(box()).toBe(false);
  });

  const options = (one: boolean, onChange: (value: unknown) => void) => {
    const project = column("Project", "relation", { databaseId: "projects", ...(one && { single: true }) });
    const related = { a: { title: "Website", icon: null }, b: { title: "Shop", icon: null } } as never;
    const items = draw(
      <RelationPicker prop={project} value={["a"]} rowId="x" databaseId="items" people={{}} related={related} editable onChange={onChange as never} />,
    );
    return Object.fromEntries(findAll(items, having("role", "option")).map((el) => [text(el), el]));
  };

  it("that keep their entries let none be taken out", () => {
    const onChange = vi.fn();
    limited({ kept: ["Project"] });
    const kept = options(false, onChange).Website!;
    expect(kept.props.disabled).toBe(true);
    kept.props.onClick();
    expect(onChange).not.toHaveBeenCalled();
    limited({ kept: ["Other"] });
    const free = options(false, onChange).Website!;
    expect(free.props.disabled).toBe(false);
    free.props.onClick();
    expect(onChange).toHaveBeenCalledWith({ remove: ["a"] });
  });

  it("offer the people who can read the row, where only they can be named", () => {
    world.answers["row-people"] = [{ id: "u1", name: "Ada" }];
    world.answers.users = [
      { id: "u1", name: "Ada" },
      { id: "u2", name: "Bob" },
    ];
    const names = () => {
      const lead = column("Lead", "person");
      const items = cell(lead, null);
      const opened = find(items, (el) => el.props.tabIndex === 0 && !!el.props.onClick);
      opened!.props.onClick();
      return ["Ada", "Bob"].filter((name) => hasButton(cell(lead, null), name));
    };
    expect(names()).toEqual(["Ada", "Bob"]);
    expect(world.enabled).not.toContain("row-people");
    forget();
    limited({ readers: true });
    world.enabled = [];
    expect(names()).toEqual(["Ada"]);
    expect(world.enabled).not.toContain("users");
  });
});
