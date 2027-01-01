import { t, type DatabaseProperty, type PropertyConfig } from "@nibloft/shared";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { PropertyMenu } from "../src/database/PropertyMenu";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({}));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/database/hooks", () => ({ useDatabase: () => ({ data: undefined }) }));

afterEach(() => vi.unstubAllGlobals());

/** The menu as people see it, and its elements: these tests run without a browser. */
function menu(type: DatabaseProperty["type"], config: PropertyConfig = {}, others: DatabaseProperty[] = [], inTracker?: string[]) {
  const prop: DatabaseProperty = { id: "p", name: "Assignee", type, config, position: 1 };
  const calls = { onChangeType: vi.fn(), onDelete: vi.fn() };
  const properties = [prop, ...others];
  const data = { id: "db", properties, rows: [], related: {}, people: {} };
  const props = { prop, properties, data, inTracker, onRename: vi.fn(), onChangeConfig: vi.fn(), onSetMeaning: vi.fn(async () => {}), ...calls };
  let tree: ReactNode;
  function Menu() {
    return (tree = PropertyMenu(props as unknown as Parameters<typeof PropertyMenu>[0]));
  }
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Menu)));
  const all = (node: ReactNode): ReactElement<Record<string, unknown>>[] =>
    Array.isArray(node)
      ? node.flatMap(all)
      : node && typeof node === "object" && "props" in node
        ? [node as never, ...all((node.props as { children?: ReactNode }).children)]
        : [];
  return { html, elements: all(tree), ...calls };
}

it("offers one entry only for people and relations, not for a kind of link or other columns", () => {
  for (const [type, config] of [["person"], ["relation", { databaseId: "d" }]] as [DatabaseProperty["type"], PropertyConfig?][])
    expect(menu(type, config).html).toMatch(/type="checkbox"[^>]*\/>[^<]+/);
  const label = /One entry only|Une seule entrée/;
  expect(menu("person").html).toMatch(label);
  expect(menu("person", { single: true }).html).toMatch(/type="checkbox"[^>]* checked=""/);
  expect(menu("relation", { databaseId: "d", role: "parent" }).html).not.toMatch(label);
  expect(menu("text").html).not.toMatch(label);
});

it("says what ends, and which feature uses the column, before its type changes or it is deleted", () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const asked = (config: PropertyConfig) => {
    confirm.mockClear();
    const { elements, onChangeType, onDelete } = menu("person", config);
    const select = elements.find(({ type }) => type === "select")!;
    (select.props.onChange as (e: unknown) => void)({ target: { value: "text" } });
    const remove = elements.filter(({ type, props }) => type === "button" && String(props.className).includes("text-red")).at(-1)!;
    (remove.props.onClick as () => void)();
    expect([onChangeType, onDelete].some((fn) => fn.mock.calls.length)).toBe(false);
    return confirm.mock.calls.map(([question]: unknown[]) => String(question).split("\n\n").length);
  };
  expect(asked({})).toEqual([1, 1]);
  expect(asked({ single: true })).toEqual([2, 1]);
  expect(asked({ single: true, meaning: ["task.assignee"] })).toEqual([3, 2]);
  for (const [question] of confirm.mock.calls as unknown[][]) expect(question).toContain(t("taskList.ends.assignee"));
});

it("names the tracker that uses the column before it goes, and no tracker where there is none to tell of", () => {
  const confirm = vi.fn((_question: string) => false);
  vi.stubGlobal("confirm", confirm);
  const asked = (inTracker?: string[]) => {
    confirm.mockClear();
    const { elements } = menu("number", { meaning: ["tracker.estimate"] }, [], inTracker);
    (elements.find(({ type }) => type === "select")!.props.onChange as (e: unknown) => void)({ target: { value: "text" } });
    (elements.filter(({ type, props }) => type === "button" && String(props.className).includes("text-red")).at(-1)!.props.onClick as () => void)();
    return confirm.mock.calls.map(([question]) => question.split("\n\n").slice(1));
  };
  const used = t("trackers.ends", { name: "Web", meaning: t("tracker.estimate") });
  expect(asked([used])).toEqual([[used], [used]]);
  expect(asked([])).toEqual([[], []]);
  const unknown = t("property.usedBy", { features: t("property.usedBy.tracker") });
  expect(asked()).toEqual([[unknown], [unknown]]);
});

it("offers numbers per project for an ID column, and says that they pause before its relation goes", () => {
  const numberBy = { relationPropertyId: "p", keyPropertyId: "key" };
  expect(menu("unique_id").html).toMatch(/Number per|Numéroter par/);
  expect(menu("unique_id", { prefix: "TASK" }).html).toContain('value="TASK"');
  // The prefix of the whole column says nothing while projects give theirs.
  expect(menu("unique_id", { prefix: "TASK", numberBy }).html).not.toContain('value="TASK"');
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const id: DatabaseProperty = { id: "id", name: "ID", type: "unique_id", config: { numberBy }, position: 2 };
  const { elements, onDelete } = menu("relation", { databaseId: "d", single: true }, [id]);
  const remove = elements.filter(({ type, props }) => type === "button" && String(props.className).includes("text-red")).at(-1)!;
  (remove.props.onClick as () => void)();
  expect(String((confirm.mock.calls as unknown[][])[0]![0]).split("\n\n")).toHaveLength(2);
  expect(onDelete).not.toHaveBeenCalled();
});

it("says how many options are limited by a column before it is deleted, or gets a type that can't limit them", () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const when = { propertyId: "p", isAnyOf: ["a"] };
  const option = (id: string, limit?: { propertyId: string; isAnyOf: string[] }) => ({ id, name: id, color: "gray" as const, ...(limit && { when: limit }) });
  const area = (...options: object[]) => ({ id: "area", name: "Area", type: "select", config: { options }, position: 2 }) as DatabaseProperty;
  const asked = (others: DatabaseProperty[], act: "delete" | "text" | "status") => {
    const { elements } = menu("select", { options: [option("a")] }, others);
    if (act === "delete")
      (elements.filter(({ type, props }) => type === "button" && String(props.className).includes("text-red")).at(-1)!.props.onClick as () => void)();
    else (elements.find(({ type }) => type === "select")!.props.onChange as (e: object) => void)({ target: { value: act } });
    return String((confirm.mock.calls as unknown[][]).at(-1)![0]).split("\n\n");
  };
  const limited = [area(option("x", when), option("y", when), option("z"), option("other", { ...when, propertyId: "else" }))];
  expect(asked(limited, "delete")).toEqual([expect.any(String), expect.stringMatching(/^2 options /)]);
  expect(asked(limited, "text")).toEqual([expect.any(String), expect.stringMatching(/^2 options /)]);
  // The options and what depends on them stay.
  expect(asked(limited, "status")).toHaveLength(1);
  expect(asked([area(option("x", when))], "delete")[1]).toMatch(/^1 option /);
  expect(asked([area(option("z"))], "delete")).toHaveLength(1);
});
