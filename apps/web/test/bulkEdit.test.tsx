import type { DatabaseData, DatabaseProperty, DatabaseRow } from "@nibloft/shared";
import { t } from "@nibloft/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTHING_PICKED, pick, type Picked, type Spot, bulkColumns, bulkOptions } from "@nibloft/shared/bulk-edit";
import { newBulkChange, resultOf, sendBulkChange } from "../src/database/bulk";
import { SelectBox, useRowSelection } from "../src/database/selection";
import { SelectionBar } from "../src/database/SelectionBar";
import { ApiError } from "../src/lib/api";
import { draw, forget, having } from "./hookedTree";
import { button, change, click, find, findAll, hasButton, must, submit, text, type El, type Item } from "./machineKeysTree";

/* Selecting rows in a view and changing them all at once (apps/server/test/bulk.test.ts tests what the server does). */
type Sent = { operation: string; ids: string[]; values: Record<string, unknown> };
const world = vi.hoisted(() => ({
  sent: [] as unknown[],
  answer: (_body: unknown): unknown => ({}),
  toasts: [] as string[],
  errors: [] as string[],
  automations: undefined as unknown,
  asked: [] as string[],
}));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("react-router-dom", () => ({ Link: "a", useNavigate: () => () => {} }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: async () => {} }),
  useQuery: ({ queryKey, enabled }: { queryKey: string[]; enabled?: boolean }) => {
    if (enabled !== false) world.asked.push(queryKey[0]!);
    if (enabled === false) return { data: undefined };
    return { data: queryKey[0] === "automations" ? world.automations : [{ id: "ann", name: "Ann" }] };
  },
  useQueries: ({ queries }: { queries: { queryKey: string[] }[] }) =>
    queries.map(({ queryKey }) => ({ data: [{ id: `reads-${queryKey[1]}`, name: `Reads ${queryKey[1]}` }] })),
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (_path: string, init?: { body?: unknown }) => {
    world.sent.push(init?.body);
    return world.answer(init?.body);
  },
}));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: ["document"] }) }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }), getSessionUser: () => null }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/components/ui", async (original) => ({
  ...(await original<object>()),
  Modal: ({ title, children }: { title: string; children: unknown }) => <section aria-label={title}>{children as string}</section>,
}));
vi.mock("../src/components/Toasts", () => ({
  toast: ({ text }: { text: string }) => world.toasts.push(text),
  toastError: (e: Error) => world.errors.push(e.message),
}));
vi.mock("../src/plugins/registry", () => ({ useAppPluginsVersion: () => 0, fileCellSources: () => [], usePluginPropertyTypes: () => [] }));
vi.mock("../src/database/Popover", () => ({ Popover: ({ children }: { children: unknown }) => <aside>{children as string}</aside> }));
vi.mock("../src/lib/icons", () => ({ RowGlyph: () => null, pageIcon: () => null, isTypedBody: () => false }));

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}) =>
  ({ id, name: id, type, config, position: 0 }) as DatabaseProperty;
const when = (...isAnyOf: string[]) => ({ propertyId: "Project", isAnyOf });
const option = (id: string, name = id, of?: string) => ({ id, name, color: "gray" as const, group: "todo" as const, ...(of && { when: when(of) }) });
const status = column("State", "status", {
  options: [option("open"), option("done-a", "Done", "a"), option("done-b", "Done", "b"), option("live", "Live", "a")],
});
const project = column("Project", "relation", { databaseId: "projects", single: true } as DatabaseProperty["config"]);
const row = (id: string, of = "a", more: Partial<DatabaseRow> = {}) =>
  ({ id, title: `Row ${id}`, pageType: "document", values: { Project: [of] }, ...more }) as unknown as DatabaseRow;
const rows = (count: number) => Array.from({ length: count }, (_, at) => row(`r${at}`));
const properties = [
  column("Name", "title"),
  project,
  status,
  column("Who", "person", { single: true } as DatabaseProperty["config"]),
  column("Points", "number"),
  column("Accepted", "checkbox"),
  column("Labels", "multi_select"),
];
const database = (more: Partial<DatabaseData> = {}) =>
  ({ id: "items", role: "editor", properties, rows: [], people: {}, related: {}, ...more }) as unknown as DatabaseData;

beforeEach(() => {
  forget();
  Object.assign(world, { sent: [], toasts: [], errors: [], automations: [], asked: [] });
  world.answer = (body) => ({ rows: (body as Sent).ids.map((id) => ({ id, result: "changed" })) });
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
});

describe("selecting", () => {
  const spots = (...ids: string[]) => ids.map((id): Spot => (id.includes(":") ? { id: id.split(":")[1]!, group: id.split(":")[0] } : { id, group: undefined }));
  const shown = () => spots("a", "b", "c", "d", "e");
  const then = (state: Picked, id: string, range = false) => pick(state, { id, group: undefined }, shown, range);
  const ids = ({ selected }: Picked) => [...selected].sort().join("");

  it("takes one row, or with Shift all from the one before, whichever way", () => {
    const b = then(NOTHING_PICKED, "b");
    expect(ids(b)).toBe("b");
    expect(ids(then(b, "d", true))).toBe("bcd");
    expect(ids(then(then(NOTHING_PICKED, "d"), "b", true))).toBe("bcd");
    // What was let go isn't taken back, and a range lets go as well.
    expect(ids(then(then(b, "d", true), "b"))).toBe("cd");
    expect(ids(then(then(then(b, "e", true), "c"), "e", true))).toBe("b");
  });

  it("starts a range at the row alone where the one before is no longer shown, and knows a row in two groups apart", () => {
    expect(ids(pick({ selected: new Set(["x"]), focus: { id: "x" } }, { id: "d", group: undefined }, shown, true))).toBe("dx");
    const grouped = () => spots("one:a", "one:b", "two:a", "two:c");
    const from = pick(NOTHING_PICKED, { id: "a", group: "two" }, grouped, false);
    expect(ids(pick(from, { id: "c", group: "two" }, grouped, true))).toBe("ac");
  });

  it("counts only rows the view has and that can be changed, and begins anew in another view", () => {
    let selection!: ReturnType<typeof useRowSelection>;
    const View = ({ of, has }: { of: string; has: DatabaseRow[] }) => {
      selection = useRowSelection(
        of,
        has,
        ({ role }) => role !== "viewer",
        () => has.map(({ id }) => ({ id })),
      );
      return null;
    };
    const [one, two, three] = rows(3) as [DatabaseRow, DatabaseRow, DatabaseRow];
    draw(<View of="v" has={[one, two, three]} />);
    selection.all();
    draw(<View of="v" has={[one, two, three]} />);
    expect([...selection.ids]).toEqual(["r0", "r1", "r2"]);
    draw(<View of="v" has={[one, { ...three, role: "viewer" }]} />);
    expect([...selection.ids]).toEqual(["r0"]);
    draw(<View of="other" has={[one, two]} />);
    expect(selection.ids.size).toBe(0);
  });

  it("is done with a box that has the row's name, says whether Shift is held, and is left by Enter and Escape", () => {
    const calls: unknown[] = [];
    const box = must(
      draw(<SelectBox title="Fix login" checked={false} onPick={(range) => calls.push(range)} onClear={() => calls.push("clear")} />),
      having("type", "checkbox"),
      "box",
    );
    expect(box.props["aria-label"]).toBe(t("table.selectRow", { title: "Fix login" }));
    box.props.onChange({ nativeEvent: { shiftKey: true } });
    box.props.onChange({ nativeEvent: {} });
    const key = (name: string) => ({
      key: name,
      preventDefault: () => calls.push(`took ${name}`),
      stopPropagation() {},
      currentTarget: { closest: () => ({ querySelector: () => ({ focus: () => calls.push("bar") }) }) },
    });
    for (const name of ["Enter", "Escape", " "]) box.props.onKeyDown(key(name));
    expect(calls).toEqual([true, false, "bar", "took Enter", "clear", "took Escape"]);
  });
});

describe("what is offered", () => {
  it("is every column with one value, those fixed for this person excepted, the status and the person first", () => {
    const names = ({ own, others }: ReturnType<typeof bulkColumns>) => [own, others].map((list) => list.map(({ id }) => id));
    expect(names(bulkColumns({ properties }))).toEqual([
      ["State", "Who"],
      ["Points", "Accepted"],
    ]);
    expect(names(bulkColumns({ properties, limits: { kept: [], fixed: ["State", "Points"] } as DatabaseData["limits"] }))).toEqual([["Who"], ["Accepted"]]);
  });

  it("takes options of one name as one, sent by name, so that each project gets its own", () => {
    const offered = (...of: string[]) =>
      bulkOptions(
        status,
        properties,
        of.map((id) => row(id, id)),
      ).map(({ id, value, without }) => [id, value, without]);
    expect(offered("a", "b")).toEqual([
      ["open", "open", 0],
      ["done-a", "Done", 0],
      ["live", "live", 1],
    ]);
    expect(offered("b")).toEqual([
      ["open", "open", 0],
      ["done-b", "Done", 0],
    ]);
  });
});

describe("sending", () => {
  it("goes request by request with one operation id, and goes on where it stopped", async () => {
    const many = newBulkChange("items", rows(1_100), { State: "open" });
    let broken = true;
    world.answer = (body) => {
      if (world.sent.length === 2 && broken) throw new ApiError(0, "offline", "gone");
      return { rows: (body as Sent).ids.map((id) => ({ id, result: "changed" })) };
    };
    const seen: number[] = [];
    await expect(sendBulkChange(many, (n) => seen.push(n))).rejects.toThrow("gone");
    expect(many.results).toHaveLength(500);
    broken = false;
    await sendBulkChange(many, (n) => seen.push(n));
    expect(seen).toEqual([500, 1_000, 1_100]);
    const sent = world.sent as Sent[];
    expect(new Set(sent.map(({ operation }) => operation)).size).toBe(1);
    expect(sent.map(({ ids }) => [ids[0], ids.length])).toEqual([
      ["r0", 500],
      ["r500", 500],
      ["r500", 500],
      ["r1000", 100],
    ]);
  });

  it("is summed up by what came of it, the rows left as they were by why", () => {
    const sum = resultOf({
      ...newBulkChange("items", rows(5), {}),
      results: [
        { id: "r0", result: "changed" },
        { id: "r1", result: "unchanged" },
        { id: "r2", result: "refused", reason: "page_locked", message: "Locked." },
        { id: "r3", result: "not_found" },
        { id: "r4", result: "refused", reason: "page_locked", message: "Locked." },
      ],
    });
    expect(sum).toEqual({
      changed: 1,
      unchanged: 1,
      refused: [
        {
          why: "Locked.",
          rows: [
            { id: "r2", title: "Row r2" },
            { id: "r4", title: "Row r4" },
          ],
        },
        { why: t("bulk.notFound"), rows: [{ id: "r3", title: "Row r3" }] },
      ],
    });
  });
});

describe("the bar", () => {
  let held: boolean[];
  let cleared: number;
  const bar = (selected: DatabaseRow[], data = database(), all = selected.length) => {
    held = [];
    cleared = 0;
    const selection = {
      rows: selected,
      ids: new Set(),
      spots: () => rows(all).map(({ id }) => ({ id })),
      held: false,
      hold: (on: boolean) => held.push(on),
      pick() {},
      all() {},
      clear: () => cleared++,
    };
    const view = <SelectionBar data={data} actions={{} as never} selection={selection as never} rowHref={({ id }) => `/page/${id}`} onClose={() => {}} />;
    return () => draw(view);
  };
  const open = (items: Item[], name: string) => button(items, name).props.onClick({ currentTarget: { focus() {} } });
  const panel = (items: Item[]) => must(items, having("data-bulk-panel"), "panel");
  const apply = (items: Item[]) => must(items, (el: El) => el.tag === "button" && el.props.type === "submit", "apply");
  const settled = async () => {
    for (let n = 0; n < 5; n++) await Promise.resolve();
  };

  it("sends nothing before a value is chosen and the button for so many rows is pressed", async () => {
    const show = bar(rows(3));
    open(show(), "State");
    expect(apply(show()).props.disabled).toBe(true);
    submit(panel(show()));
    await settled();
    expect(world.sent).toEqual([]);
    click(button(panel(show()).children, "Done"));
    expect(text(apply(show()))).toContain(t("bulk.apply", { count: 3 }));
    expect(world.sent).toEqual([]);
    submit(panel(show()));
    await settled();
    expect(world.sent).toEqual([{ operation: expect.any(String), ids: ["r0", "r1", "r2"], values: { State: "Done" } }]);
    expect(world.toasts).toEqual([t("bulk.changed", { count: 3 })]);
    expect(held).toEqual([true, false]);
    expect(cleared).toBe(0);
  });

  it("empties a cell only when that is asked for", async () => {
    const show = bar(rows(2));
    open(show(), t("bulk.other"));
    open(show(), "Points");
    const field = () => must(panel(show()).children, having("aria-label", "Points"), "field");
    change(field(), "12x");
    expect(apply(show()).props.disabled).toBe(true);
    change(field(), "12,5");
    change(field(), "");
    expect(apply(show()).props.disabled).toBe(true);
    change(must(panel(show()).children, having("type", "checkbox"), "empty"), true);
    submit(panel(show()));
    await settled();
    expect((world.sent as Sent[])[0]!.values).toEqual({ Points: null });
  });

  it("names the rows that were refused and why, and keeps them until they are read", async () => {
    world.answer = () => ({
      rows: [
        { id: "r0", result: "changed" },
        { id: "r1", result: "refused", reason: "page_locked", message: "This page is locked." },
        { id: "r2", result: "not_found" },
      ],
    });
    const show = bar(rows(3));
    open(show(), "State");
    click(button(panel(show()).children, "open"));
    submit(panel(show()));
    await settled();
    const said = text(must(show(), having("data-bulk-result"), "result"));
    for (const part of [t("bulk.changed", { count: 1 }), t("bulk.refused", { count: 2 }), "This page is locked.", "Row r1", t("bulk.notFound"), "Row r2"])
      expect(said).toContain(part);
    expect(said).not.toContain("Row r0");
    expect(world.toasts).toEqual([]);
    expect(held).toEqual([true]);
  });

  it("offers the same change again when the connection breaks", async () => {
    const works = world.answer;
    world.answer = () => {
      throw new ApiError(0, "offline", "No connection.");
    };
    const show = bar(rows(2));
    open(show(), "State");
    click(button(panel(show()).children, "open"));
    submit(panel(show()));
    await settled();
    expect(text(must(show(), having("role", "alert"), "alert"))).toContain("No connection.");
    world.answer = works;
    click(button(show(), t("common.tryAgain")));
    await settled();
    const [first, second] = world.sent as Sent[];
    expect(second).toEqual(first);
    expect(world.toasts).toEqual([t("bulk.changed", { count: 2 })]);
    expect(held.at(-1)).toBe(false);
  });

  it("only says why where the whole change was refused", async () => {
    world.answer = () => {
      throw new ApiError(403, "forbidden", "Not allowed.");
    };
    const show = bar(rows(2));
    open(show(), "State");
    click(button(panel(show()).children, "open"));
    submit(panel(show()));
    await settled();
    expect(world.errors).toEqual(["Not allowed."]);
    expect(hasButton(show(), t("common.tryAgain"))).toBe(false);
    expect(held.at(-1)).toBe(false);
  });

  it("says above 100 rows that automations of this column run for each", () => {
    const watching = (propertyId: string, enabled = true) => ({ enabled, trigger: { type: "property_changed", propertyId, to: null } });
    const note = (count: number, automations: unknown, data = database()) => {
      forget();
      world.automations = automations;
      const show = bar(rows(count), data);
      open(show(), "State");
      return text(panel(show()));
    };
    const [runs, may] = [t("bulk.automations", { count: 101 }), t("bulk.automationsMaybe", { count: 101 })];
    expect(note(101, [watching("State")])).toContain(runs);
    for (const none of [[], [watching("Points")], [watching("State", false)]]) expect(note(101, none)).not.toMatch(new RegExp(`${runs}|${may}`));
    expect(note(100, [watching("State")])).not.toContain(t("bulk.automations", { count: 100 }));
    // Not read yet, or not theirs to read.
    expect(note(101, undefined)).toContain(may);
    world.asked = [];
    expect(note(101, [watching("State")], database({ role: "viewer" }))).toContain(may);
    expect(world.asked).not.toContain("automations");
  });

  it("offers to take all that the view shows, and says what not every row offers", () => {
    const show = bar([row("a"), row("b", "b")], database(), 7);
    expect(hasButton(show(), t("bulk.all", { count: 7 }))).toBe(true);
    expect(hasButton(bar(rows(7))(), t("bulk.all", { count: 7 }))).toBe(false);
    forget();
    open(show(), "State");
    const live = must(panel(show()).children, (el) => el.tag === "button" && text(el).startsWith("Live"), "Live");
    expect(text(live)).toContain(t("bulk.notOffered", { count: 1 }));
    click(live);
    expect(text(panel(show()))).toContain(t("bulk.notOfferedNote", { count: 1 }));
  });

  it("offers somebody with some projects the people who read these, one row of each asked about", () => {
    const show = bar(
      [row("x"), row("y"), row("z", "b")],
      database({ accessPropertyId: "Project", limits: { kept: [], readers: true } as DatabaseData["limits"] }),
    );
    open(show(), "Who");
    expect(findAll(panel(show()).children, (el) => el.tag === "button" && text(el).startsWith("Reads")).map(text)).toEqual(["Reads y", "Reads z"]);
    expect(world.asked).not.toContain("users");
  });

  it("has no copies for whoever can add none, and lets go with Escape", () => {
    expect(hasButton(bar(rows(2))(), t("page.duplicate"))).toBe(true);
    forget();
    const show = bar(rows(2), database({ role: "viewer" }));
    expect(hasButton(show(), t("page.duplicate"))).toBe(false);
    vi.stubGlobal("document", { activeElement: null });
    must(show(), having("data-selection-bar"), "bar").props.onKeyDown({
      key: "Escape",
      currentTarget: { contains: () => true, closest: () => null },
      preventDefault() {},
    });
    expect(cleared).toBe(1);
    expect(find(show(), having("data-bulk-panel"))).toBeUndefined();
  });

  it("gives the focus back to where it was when it goes, or to the first box of the view", () => {
    const focused: string[] = [];
    const element = (name: string, isConnected = true) => ({ isConnected, focus: () => focused.push(name) });
    const view = { contains: () => true, querySelector: () => element("first box") };
    const inBar = {};
    vi.stubGlobal("document", { activeElement: inBar });
    const node = { contains: (one: unknown) => one === inBar, closest: () => view };
    const leaves = [
      (items: Item[]) =>
        must(items, having("data-selection-bar"), "bar").props.onKeyDown({ key: "Escape", target: inBar, currentTarget: node, preventDefault() {} }),
      (items: Item[]) => button(items, t("bulk.clear")).props.onClick({ currentTarget: node }),
    ];
    for (const leave of leaves)
      for (const isConnected of [true, false]) {
        forget();
        const show = bar(rows(2));
        must(show(), having("data-selection-bar"), "bar").props.onFocus({ currentTarget: node, relatedTarget: element("box of a row", isConnected) });
        // From one button of the bar to another.
        must(show(), having("data-selection-bar"), "bar").props.onFocus({ currentTarget: node, relatedTarget: inBar });
        leave(show());
      }
    expect(focused).toEqual(["box of a row", "first box", "box of a row", "first box"]);
  });
});
