import type { DatabaseData, DatabaseProperty, PropertyType, SelectOption, ViewConfig } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offeredInDraft } from "../src/buttons/draft-columns";
import { Cell, type CellProps } from "../src/database/Cell";
import { AdvancedFilterEditor } from "../src/database/Filters";
import { OptionPicker } from "../src/database/OptionPicker";
import { PropertyMenu } from "../src/database/PropertyMenu";

/** Options offered for some rows only. Without a browser: state is kept here, so that a picker can be asked with a text in it. */
const state = vi.hoisted(() => ({ query: "" }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    useState: (initial: unknown) => react.useState(initial === "" ? state.query : initial),
  };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => ({ id: "me" }), useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [], useAppPluginsVersion: () => 0, propertyCell: () => undefined }));

const option = (id: string, name: string, project?: string, group?: SelectOption["group"]): SelectOption => ({
  id,
  name,
  color: "gray",
  ...(group && { group }),
  ...(project && { when: { propertyId: "project", isAnyOf: [project] } }),
});
const column = (id: string, type: PropertyType, config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  name: id[0]!.toUpperCase() + id.slice(1),
  type,
  config,
  position: 0,
});
const project = column("project", "relation", { databaseId: "projects", single: true });
const status = column("status", "status", {
  options: [
    option("idea", "Idea", "web", "todo"),
    option("draft", "Draft", "app", "todo"),
    option("open", "Open", undefined, "todo"),
    option("web-done", "Done", "web", "done"),
    option("app-done", "Done", "app", "done"),
    option("lost", "Lost", "deleted", "done"),
  ],
});
const area = column("area", "select", { options: [option("a", "A"), option("b", "B")] });
const properties = [column("name", "title"), project, status, area];
const related = Object.fromEntries(["App", "Web"].map((title) => [title.toLowerCase(), { title, icon: null, databaseId: "projects" }]));
const data = { id: "items", properties, rows: [], views: [], people: {}, related, rollupTargets: {}, templates: [], role: "editor" } as unknown as DatabaseData;
const inProject = (id?: string) =>
  ({ properties, related, people: {}, values: id ? { project: [id] } : {} }) as unknown as Parameters<typeof OptionPicker>[0]["row"];

beforeEach(() => {
  state.query = "";
  vi.stubGlobal("document", { documentElement: { style: {} } });
});
afterEach(() => vi.unstubAllGlobals());

const html = (node: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .map((one) => one.trim())
    .filter(Boolean);
const elements = (node: ReactNode): ReactElement<Record<string, unknown>>[] =>
  Array.isArray(node) ? node.flatMap(elements) : isValidElement<{ children?: ReactNode }>(node) ? [node as never, ...elements(node.props.children)] : [];

/** A picker with this text in its field: what it says, and its buttons and field to use. */
function picker(props: Partial<Parameters<typeof OptionPicker>[0]>, query = "") {
  state.query = query;
  const onChange = vi.fn();
  let options = (props.prop ?? status).config.options!;
  const onOptions = vi.fn(
    async (change: Parameters<NonNullable<Parameters<typeof OptionPicker>[0]["onOptions"]>>[0]) => void (options = change(options) as SelectOption[]),
  );
  let tree: ReactNode;
  function Picker() {
    return (tree = OptionPicker({ prop: status, selected: [], multi: false, onChange, onOptions, ...props }));
  }
  const said = text(html(<Picker />));
  return {
    said,
    onChange,
    options: () => options,
    press: async (at: number) => {
      const buttons = elements(tree).filter(({ type }) => type === "button");
      await (buttons.at(at)!.props.onClick as () => unknown)();
      await new Promise((done) => setTimeout(done));
    },
    enter: () =>
      (elements(tree).find(({ type }) => type === "input")!.props.onKeyDown as (event: object) => Promise<void>)({ key: "Enter", preventDefault() {} }),
  };
}

describe("the picker of a row", () => {
  it("offers what its project does, and all without conditions", () => {
    expect(picker({ row: inProject("app") }).said).toEqual(["To do", "Draft", "Open", "Done", "Done"]);
    expect(picker({ row: inProject("web") }).said).toEqual(["To do", "Idea", "Open", "Done", "Done"]);
    expect(picker({ row: inProject() }).said).toEqual(["To do", "Open"]);
    expect(picker({ prop: area, row: inProject("app") }).said).toEqual(["A", "B"]);
    expect(picker({}).said).toHaveLength(8);
  });

  it("keeps a value that isn't offered there, chosen and marked", () => {
    expect(picker({ row: inProject("app"), selected: ["idea"] }).said).toEqual(["To do", "Idea", "not offered for App", "Draft", "Open", "Done", "Done"]);
    expect(picker({ row: inProject(), selected: ["idea"] }).said).toContain("not offered here");
  });

  it("says when nothing is offered", () => {
    const only = column("only", "select", { options: [option("x", "X", "web")] });
    expect(picker({ prop: only, row: inProject("app") }).said).toEqual(["No options are offered for App."]);
  });

  it("makes an option for the row's project, or for all with one click", async () => {
    let made = picker({ row: inProject("app") }, "Review");
    expect(made.said).toEqual(["Create “Review” for App", "Create “Review” for all"]);
    await made.enter();
    expect(made.options().at(-1)).toMatchObject({ name: "Review", when: { propertyId: "project", isAnyOf: ["app"] } });
    expect(made.onChange).toHaveBeenCalledWith([made.options().at(-1)!.id]);
    made = picker({ row: inProject("app") }, "Review");
    await made.press(-1);
    expect(made.options().at(-1)).not.toHaveProperty("when");
    // Without conditions, or without a project: as ever.
    for (const props of [{ prop: area, row: inProject("app") }, { row: inProject() }]) {
      made = picker(props, "Review");
      expect(made.said).toEqual(["Create “Review”"]);
      await made.enter();
      expect(made.options().at(-1)).not.toHaveProperty("when");
    }
  });

  it("offers an option of another project here too, instead of making a second one", async () => {
    const offered = picker({ row: inProject("app") }, "idea");
    expect(offered.said).toEqual(["Offer “Idea” to App too", "Create “idea” for App"]);
    await offered.enter();
    expect(offered.options().find(({ id }) => id === "idea")!.when).toEqual({ propertyId: "project", isAnyOf: ["web", "app"] });
    expect(offered.onChange).toHaveBeenCalledWith(["idea"]);
    // The one of this project is meant by a name that both have.
    const own = picker({ row: inProject("app") }, "done");
    await own.enter();
    expect(own.onChange).toHaveBeenCalledWith(["app-done"]);
  });
});

it("a row's page marks a value that isn't offered there, a table doesn't", () => {
  const cell = (variant: CellProps["variant"], id: string, value = "idea") =>
    text(
      html(
        <Cell
          prop={status}
          value={value}
          rowId="r"
          people={{}}
          related={related as never}
          editable={false}
          onChange={() => {}}
          variant={variant}
          properties={properties}
          rowValues={{ project: [id] }}
        />,
      ),
    );
  expect(cell("panel", "app")).toEqual(["Idea", "not offered for App"]);
  expect(cell("panel", "web")).toEqual(["Idea"]);
  expect(cell("table", "app")).toEqual(["Idea"]);
});

it("the filter menu and the form for new rows list what the picker does", () => {
  const filter = (rowIds: string[] | null, value = "") => {
    const config: ViewConfig = {
      simpleFilters: rowIds ? [{ propertyId: "project", operator: "contains", rowIds }] : [],
      filters: [{ propertyId: "status", operator: "is", value }],
    };
    const markup = html(<AdvancedFilterEditor data={data} config={config} onChange={() => {}} onDeleteAll={() => {}} />);
    return [...markup.matchAll(/<option value="([\w-]+)"[^>]*>([^<]*)<\/option>/g)]
      .filter(([, id]) => status.config.options!.some((one) => one.id === id))
      .map(([, , name]) => name);
  };
  const draft = (id?: string) => offeredInDraft(status, properties, id ? { project: id } : {}).map(({ name }) => name);
  for (const id of ["app", "web"]) {
    const chosen = picker({ row: inProject(id) }).said.slice(1, 4);
    expect(filter([id])).toEqual(chosen);
    expect(draft(id)).toEqual(chosen);
  }
  // Of several projects or none in particular: all, those of one name told apart.
  expect(filter(null)).toEqual(["Idea", "Draft", "Open", "Done (Web)", "Done (App)", "Lost"]);
  // One that is filtered on already stays.
  expect(filter(["app"], "idea")).toEqual(["Idea", "Draft", "Open", "Done"]);
  expect(draft()).toEqual(["Open"]);
  // What a text of a form will be isn't known: any is offered.
  expect(offeredInDraft(status, properties, { project: "{{ row.Project }}" })).toHaveLength(6);
});

describe("the options in the settings of a column", () => {
  function menu(prop: DatabaseProperty) {
    const onChangeConfig = vi.fn();
    const props = { prop, properties, data, onChangeConfig, onRename() {}, onChangeType() {}, onSetMeaning: async () => {}, onDelete() {} };
    return { onChangeConfig, markup: html(<PropertyMenu {...props} />) };
  }

  it("say what each is offered for, those of one name side by side", () => {
    const { markup } = menu(status);
    expect([...markup.matchAll(/aria-label="([^"]*Offered for[^"]*)"/g)].map(([, label]) => label)).toEqual([
      "Idea: Offered for: Web",
      "Draft: Offered for: App",
      "Open: Offered for: all",
      "Done: Offered for: Web",
      "Done: Offered for: App",
      "Lost: Offered for: No project",
    ]);
    expect(markup).toMatch(/<option value="project" selected="">Project<\/option>/);
  });

  it("say nothing of it until a column is chosen", () => {
    const { markup } = menu(area);
    expect(markup).not.toContain("Offered for");
    expect(markup).toContain("All options in every row");
    // Its own options, a text and a title decide nothing.
    expect(markup).not.toMatch(/<option value="(area|name)"/);
  });
});
