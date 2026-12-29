// Options that are offered for some projects only, over a replica and without a connection: what the pickers, the filter
// menu, boards and new rows offer is what `@nibloft/shared` says for the same data, as on the web.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { optionContent } from "../../src/database/cells/popover/content";
import { offerMark, offersIn, optionActions, optionsToChoose, toldApart, type OfferRow } from "../../src/database/offers";
import type { OfferNames } from "../../src/database/model/types";
import { offeredOptions, offersOfView, tIn, type DatabaseProperty, type MobileDatabaseFrame, type SelectOption } from "../../src/reuse/database";
import type { ShowWhen } from "../../src/reuse/presentation";
import { readOutbox } from "../../src/sync/outbox";
import type { PageFrame } from "../../src/sync/types";
import { device, fakeProjection, follow, opened, property, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const t = tIn.bind(null, "en");
const by = (propertyId: string, ...isAnyOf: string[]): ShowWhen => ({ propertyId, isAnyOf });
const option = (id: string, when?: ShowWhen, group?: SelectOption["group"], name = id): SelectOption => ({
  id,
  name,
  color: "gray",
  ...(group && { group }),
  ...(when && { when }),
});
const project = property("project", "relation", "Project", { databaseId: target.databaseId, single: true });
const status = property("status", "status", "Status", {
  options: [
    option("live", by("project", "web"), "done", "Done"),
    option("idea", by("project", "web"), "todo", "Idea"),
    option("draft", by("project", "app"), "todo", "Draft"),
    option("open", undefined, "todo", "Open"),
    option("shipped", by("project", "app"), "done", "Done"),
  ],
});
const labels = property("labels", "multi_select", "Labels", {
  options: [option("bug"), option("ios", by("project", "app")), option("seo", by("project", "web")), option("lost", by("project", "gone"))],
});
const area = property("area", "select", "Area", { options: [option("plain"), option("other")] });
const urgent = property("urgent", "checkbox", "Urgent");
const title = property("title", "title", "Name");
const columns = [title, project, status, labels, area, urgent];
const related = (id: string, name: string): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: target.databaseId,
  raw: { id, title: name, values: {} },
  label: { title: name, databaseId: target.databaseId, icon: null },
});
const names = { related: { app: { title: "App", icon: null }, web: { title: "Web", icon: null } }, people: {} } as unknown as OfferNames;
const page = (id: string): PageFrame => ({
  type: "page",
  id,
  title: id,
  kind: "database",
  role: "full",
  icon: null,
  pageType: null,
  parentId: null,
  workspaceId: "workspace",
  position: 0,
  tree: null,
  locked: false,
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const board = (config = {}): MobileDatabaseFrame => ({
  type: "view",
  view: { id: "board", type: "board", name: "Board", position: 0, config: { groupBy: "status", ...config } },
});
async function tracker(rows: MobileDatabaseFrame[] = [], { properties = columns, view = board() } = {}) {
  const projection = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: properties.map((entry, position) => ({ ...entry, position })), role: "full" },
    view,
    { type: "relatedSchema", databaseId: target.databaseId, properties: [] },
    related("app", "App"),
    related("web", "Web"),
    ...rows,
  ]);
  const local = await device(projection.transport, undefined, {
    catalog: [page(selection.databaseId), page(target.databaseId)],
    propertyCommands: true,
    viewCommands: true,
  });
  cleanup.push(local.close);
  await follow(local.model);
  const view_ = local.model.openView(selection);
  cleanup.push(async () => view_.close());
  const read = async () => (await view_.read(0, 100))!;
  return {
    ...local,
    projection,
    view: view_,
    read,
    /** A row as the pickers get it. */
    async item(id: string) {
      const window = await read();
      const found = window.rows.find(({ row }) => row.id === id)!;
      const schema = window.info.schema.properties;
      const offers = (prop: string) =>
        offersIn(
          schema.find((entry) => entry.id === prop)!,
          schema,
          found.row.values,
          window,
        );
      return {
        values: found.row.values,
        schema,
        offers,
        prop: (prop: string) => schema.find((entry) => entry.id === prop)!,
        picker(prop: string, query = "") {
          const column = schema.find((entry) => entry.id === prop)!;
          return optionContent(
            column,
            [found.row.values[prop]].flat().filter((id) => typeof id === "string"),
            "light",
            t,
            true,
            offers(prop),
            query,
          );
        },
      };
    },
    commands: async () => (await local.replica.readSnapshot((tx) => readOutbox(tx))).map(({ command }) => command),
    last: async () => (await local.replica.readSnapshot((tx) => readOutbox(tx))).at(-1)!,
  };
}
type Listed = ReturnType<typeof optionContent>;
const shown = ({ sections }: Listed) =>
  sections.flatMap(({ items }) => items.map(({ id, selected, hint }) => [selected ? "✓" : "", id, hint].filter(Boolean).join(" ")));
const board_ = async (w: Awaited<ReturnType<typeof tracker>>) => (await w.read()).info.groups.map(({ key }) => key);

describe("a picker", () => {
  it.each([[{ project: ["app"] }], [{ project: ["web"] }], [{ project: ["app", "web"] }], [{}]])(
    "offers of each column what the shared rule offers: %j",
    async (values) => {
      const w = await tracker([row("item", null, values)]);
      const item = await w.item("item");
      for (const prop of [status, labels, area]) {
        const expected = offeredOptions(prop, { properties: columns, values }).map(({ id }) => id);
        expect(shown(item.picker(prop.id)).sort(), prop.id).toEqual([...expected].sort());
      }
    },
  );

  it("keeps what is there and marks it, one offered label beside one that isn't", async () => {
    const w = await tracker([row("item", null, { project: ["app"], status: "idea", labels: ["ios", "seo"] })]);
    const item = await w.item("item");
    expect(shown(item.picker("status"))).toEqual(["✓ idea not offered for App", "draft", "open", "shipped"]);
    expect(shown(item.picker("labels"))).toEqual(["bug", "✓ ios", "✓ seo not offered for App"]);
    expect(offerMark(item.prop("labels"), item.offers("labels"), t)).toBe("not offered for App");
    // Without a project there is no name to say.
    expect(offerMark(status, { properties: columns, values: { status: "idea" }, ...names }, t)).toBe("not offered here");
    expect(offerMark(status, { properties: columns, values: { project: ["app"], status: "draft" }, ...names }, t)).toBeUndefined();
  });

  it("says when nothing is offered, and for what", async () => {
    const only = { ...area, config: { options: [option("ui", by("project", "app"))] } };
    const w = await tracker([row("web", null, { project: ["web"] }), row("none", "web", {})], { properties: [title, project, only] });
    expect((await w.item("web")).picker("area").message).toBe("No options are offered for Web.");
    expect((await w.item("none")).picker("area").message).toBe("No options are offered here.");
  });

  it("is as it was in a column without conditions, and in every column of a database without any", async () => {
    const w = await tracker([row("item", null, { project: ["app"], area: "plain" })]);
    const item = await w.item("item");
    expect(item.offers("area")).toBeUndefined();
    const content = item.picker("area", "x");
    expect(content).toEqual(optionContent(area, ["plain"], "light", t, true));
    expect(content).toMatchObject({ filtersLocally: true, create: "Create “%@”" });
    expect(content).not.toHaveProperty("actions");
    const plain = await tracker([row("item", null, {})], { properties: [title, project, area] });
    const window = await plain.read();
    expect(window.info).not.toHaveProperty("offerNames");
    expect(await plain.commands()).toEqual([]);
  });

  it("offers the new project's options at once when an item's project changes without a connection", async () => {
    const w = await tracker([row("item", null, { project: ["web"], status: "idea", labels: ["bug", "seo"] })]);
    expect(shown((await w.item("item")).picker("status"))).toEqual(["✓ idea", "open", "live"]);
    await w.model.setCells(selection, "item", { project: ["app"] });
    const item = await w.item("item");
    expect(item.values.status).toBe("idea");
    expect(shown(item.picker("status"))).toEqual(["✓ idea not offered for App", "draft", "open", "shipped"]);
    // An edit of another cell, or of the labels themselves, takes nothing away.
    await w.model.setCells(selection, "item", { urgent: true, labels: ["bug", "seo", "ios"] });
    expect((await w.item("item")).values).toMatchObject({ status: "idea", labels: ["bug", "seo", "ios"], urgent: true });
    expect((await w.commands()).some(({ payload }) => "values" in payload && Object.hasOwn(payload.values ?? {}, "status"))).toBe(false);
  });
});

describe("a name typed in a picker", () => {
  const app: OfferRow = { properties: columns, values: { project: ["app"] }, ...names };
  const typed = (prop: DatabaseProperty, text: string, row = app) => optionActions(prop, [], row, text, t);

  it("makes an option for this item's project first, and for all with one tap", () => {
    expect(typed(labels, " New ").actions).toEqual([
      { id: "createFor", title: "Create “New” for App", option: { kind: "create", when: by("project", "app") } },
      { id: "create", title: "Create “New” for all", option: { kind: "create" } },
    ]);
    // Of no project: there is nothing to limit it to.
    expect(typed(labels, "New", { ...app, values: {} }).actions).toEqual([{ id: "create", title: "Create “New”", option: { kind: "create" } }]);
  });

  it("offers one of that name that is there for another project, rather than a second one", () => {
    expect(typed(labels, "SEO").actions).toEqual([
      { id: "offer", title: "Offer “seo” to App too", option: { kind: "offer", id: "seo", when: by("project", "app") } },
      { id: "createFor", title: "Create “SEO” for App", option: { kind: "create", when: by("project", "app") } },
    ]);
    expect(typed(labels, "seo", { ...app, values: {} }).actions.map(({ title }) => title)).toEqual(["Offer “seo” for all"]);
  });

  it("means the option offered here where two have the name", () => {
    expect(typed(status, "done")).toMatchObject({ exact: { id: "shipped" }, actions: [] });
    expect(typed(status, "done", { ...app, values: { project: ["web"] } })).toMatchObject({ exact: { id: "live" } });
    expect(typed(labels, "  ")).toEqual({ actions: [] });
  });

  it("is kept for App without a connection, and one of Web is offered for App too", async () => {
    const w = await tracker([row("item", null, { project: ["app"] })]);
    const { prop } = await w.item("item");
    const id = await w.model.addOption(selection, prop("labels"), "New", randomUUID, { kind: "create", when: by("project", "app") });
    expect(shown((await w.item("item")).picker("labels"))).toEqual(["bug", "ios", id]);
    const again = await w.item("item");
    await w.model.addOption(selection, again.prop("labels"), "seo", randomUUID, { kind: "offer", id: "seo", when: by("project", "app") });
    const after = await w.item("item");
    expect(after.prop("labels").config.options!.find((entry) => entry.id === "seo")!.when).toEqual(by("project", "web", "app"));
    expect(after.prop("labels").config.options!.find((entry) => entry.id === id)!.when).toEqual(by("project", "app"));
    expect(shown(after.picker("labels"))).toEqual(["bug", "ios", "seo", id]);
  });
});

describe("a board", () => {
  const rows = [row("a", null, { project: ["app"], status: "draft" }), row("b", "a", { project: ["web"], status: "live" })];
  const filtered = (...ids: string[]) => board({ filters: [{ propertyId: "project", operator: "contains", rowIds: ids }] });

  it("filtered to one project has its columns, over all projects all of them", async () => {
    expect(await board_(await tracker(rows, { view: filtered("app") }))).toEqual(["draft", "open", "shipped", ""]);
    expect(await board_(await tracker(rows))).toEqual(["idea", "draft", "open", "live", "shipped", ""]);
    // A title says nothing about which row is meant.
    const byTitle = board({ filters: [{ propertyId: "project", operator: "contains", value: "App" }] });
    expect(await board_(await tracker(rows, { view: byTitle }))).toEqual(["idea", "draft", "open", "live", "shipped", ""]);
  });

  it("keeps a column as long as a card is in it", async () => {
    const w = await tracker([...rows, row("c", "b", { project: ["app"], status: "idea" })], { view: filtered("app") });
    expect(await board_(w)).toEqual(["idea", "draft", "open", "shipped", ""]);
    await w.model.setCells(selection, "c", { status: "draft" });
    expect(await board_(w)).toEqual(["draft", "open", "shipped", ""]);
  });

  it("says of two columns of one name what they are for", async () => {
    const { info } = await (await tracker(rows)).read();
    const prop = info.schema.properties.find(({ id }) => id === "status")!;
    expect([...toldApart(prop.config.options!, info.schema.properties, info.offerNames, t)]).toEqual([
      ["live", "Web"],
      ["shipped", "App"],
    ]);
  });
});

it("gives the filter menu what it needs to offer what the view can hold", async () => {
  const w = await tracker([row("a", null, { project: ["app"] })]);
  const options = (await w.view.editorOptions())!;
  const offered = (config: Parameters<typeof offersOfView>[1]) =>
    offeredOptions(status, offersOfView({ properties: columns, ...options.offers! }, config)).map(({ id }) => id);
  expect(offered({ filters: [{ propertyId: "project", operator: "contains", rowIds: ["app"] }] })).toEqual(["draft", "open", "shipped"]);
  expect(offered({})).toHaveLength(5);
});

describe("a new item", () => {
  const create = async (w: Awaited<ReturnType<typeof tracker>>, values = {}) => {
    const id = randomUUID();
    await w.model.createRow(selection, { id, title: "New", values });
    return id;
  };

  it("starts with the first status that its project offers, which the server is left to give", async () => {
    const w = await tracker();
    const app = await create(w, { project: ["app"] });
    expect((await w.item(app)).values.status).toBe("draft");
    expect((await w.last()).command.payload).toMatchObject({ values: { project: ["app"] } });
    expect((await w.last()).command.payload).not.toHaveProperty("values.status");
    const none = await create(w);
    expect((await w.item(none)).values.status).toBe("open");
    // A board's column, a template or a person goes first, offered or not.
    const chosen = await create(w, { project: ["app"], status: "idea" });
    expect((await w.item(chosen)).values.status).toBe("idea");
  });

  it("follows the project while nobody chose a status, and keeps one that somebody did", async () => {
    const w = await tracker();
    const id = await create(w);
    await w.model.setCells(selection, id, { project: ["app"] });
    // "Open" is offered in every project: nothing has to change.
    expect((await w.item(id)).values.status).toBe("open");
    const other = await create(w, { project: ["app"] });
    await w.model.setCells(selection, other, { project: ["web"] });
    expect((await w.item(other)).values.status).toBe("idea");
    await w.model.setCells(selection, other, { project: ["app"] });
    expect((await w.item(other)).values.status).toBe("draft");
    await w.model.setCells(selection, other, { status: "shipped" });
    await w.model.setCells(selection, other, { project: ["web"] });
    const item = await w.item(other);
    expect(item.values.status).toBe("shipped");
    expect(offerMark(item.prop("status"), item.offers("status"), t)).toBe("not offered for Web");
    // Taking it off is a choice too.
    await w.model.setCells(selection, other, { status: null });
    await w.model.setCells(selection, other, { project: ["app"] });
    expect((await w.item(other)).values.status ?? null).toBeNull();
  });

  it("starts without one where no option has a condition, as ever", async () => {
    const plain = { ...status, config: { options: [option("todo", undefined, "todo"), option("done", undefined, "done")] } };
    const w = await tracker([], { properties: [title, project, plain] });
    const id = await create(w, { project: ["app"] });
    expect((await w.item(id)).values.status ?? null).toBeNull();
    expect((await w.last()).effect).not.toHaveProperty("startingStatus");
  });
});

it("never lists an option whose name isn't known here, except where it is chosen", () => {
  const hidden = { ...labels, config: { options: [...labels.config.options!, { ...option("secret"), name: undefined as unknown as string }] } };
  const at = { properties: columns, values: {}, ...names };
  expect(optionsToChoose(hidden, [], at).map(({ id }) => id)).toEqual(["bug"]);
  expect(optionsToChoose(hidden, ["secret"], at).map(({ id }) => id)).toEqual(["bug", "secret"]);
});
