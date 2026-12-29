// The popover of a cell whose options are for some rows only: what it is given, and what it does with what comes back.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import type { PopoverConfiguration, PopoverEvent } from "../../modules/popover";
import { PopoverCellEditor } from "../../src/database/cells/popover/PopoverCellEditor";
import type { CellValue, DatabaseProperty } from "../../src/reuse/database";
import { property } from "./fixture";
import { nativeRoot } from "./native-tree";

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn() },
    AppState: { addEventListener: () => ({ remove() {} }) },
    FlatList: native("FlatList"),
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Switch: native("Switch"),
    Text: native("Text"),
    TextInput: native("TextInput"),
    useWindowDimensions: () => ({ width: 1194, fontScale: 1 }),
    View: native("View"),
  };
});
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("./native-tree")).native("Symbol") }));
vi.mock("../../modules/popover", async () => ({ NativePopoverAnchor: (await import("./native-tree")).native("Popover") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPreferences: () => ({ account: { id: "me", name: "Me" } }), useAccountPresentation: () => presentation };
});
vi.mock("../../src/sync/native", () => ({ nativePageId: vi.fn() }));

const by = (...isAnyOf: string[]) => ({ propertyId: "project", isAnyOf });
const option = (id: string, when?: ReturnType<typeof by>) => ({ id, name: id, color: "gray" as const, ...(when && { when }) });
const project = property("project", "relation", "Project", { databaseId: "projects" });
const options = [option("bug"), option("ios", by("app")), option("seo", by("web"))];
const labels = property("labels", "multi_select", "Labels", { options });
const names = { related: { app: { title: "App", icon: null }, web: { title: "Web", icon: null } }, people: {} };

let tree: ReturnType<typeof nativeRoot>;
beforeEach(() => {
  tree = nativeRoot();
});
afterEach(async () => {
  await tree.unmount();
  vi.unstubAllGlobals();
});

async function popover(prop: DatabaseProperty, value: CellValue, of: string) {
  const commit = vi.fn(async (_value: CellValue) => {});
  const createOption = vi.fn(async () => "made");
  const cancel = vi.fn();
  const render = (of: string, now = prop, cell = value) =>
    tree.render(
      <PopoverCellEditor
        {...{ prop: now, value: cell, commit, createOption, cancel }}
        format={names as never}
        offers={{ properties: [project, now], values: { project: [of], [prop.id]: cell } }}
      />,
    );
  await render(of);
  const anchor = () => tree.container.all().find(({ kind }) => kind === "Popover")!;
  const list = () => (JSON.parse(anchor().props.configuration) as Extract<PopoverConfiguration, { kind: "list" }>).list;
  return {
    commit,
    createOption,
    cancel,
    anchor,
    render,
    list,
    ids: () => list().sections.flatMap(({ items }) => items.map(({ id, hint }) => (hint ? `${id}: ${hint}` : id))),
    send: (nativeEvent: PopoverEvent) => act(async () => anchor().props.onPopoverEvent({ nativeEvent })),
  };
}

it("offers what the item's project offers, follows the project while it is open, and drops nothing", async () => {
  const p = await popover(labels, ["ios", "seo"], "app");
  expect(p.ids()).toEqual(["bug", "ios", "seo: not offered for App"]);
  await p.render("web");
  expect(p.ids()).toEqual(["bug", "ios: not offered for Web", "seo"]);
  await p.send({ type: "select", id: "bug", selected: true });
  expect(p.commit).toHaveBeenLastCalledWith(["ios", "seo", "bug"], undefined);
});

it("makes a typed option for the project, or for all, and takes one of another project along", async () => {
  const p = await popover(labels, ["bug"], "app");
  await p.send({ type: "query", text: "new" });
  expect(p.list().actions).toEqual([
    { id: "createFor", title: "Create “new” for App" },
    { id: "create", title: "Create “new” for all" },
  ]);
  await p.send({ type: "action", id: "createFor", text: "new" });
  expect(p.createOption).toHaveBeenLastCalledWith("new", { kind: "create", when: by("app") });
  expect(p.commit).toHaveBeenLastCalledWith(["bug", "made"], undefined);
  await p.send({ type: "action", id: "create", text: "other" });
  expect(p.createOption).toHaveBeenLastCalledWith("other", { kind: "create" });
  // Typed on after the list was shown: it says what the text means by now.
  await p.send({ type: "action", id: "createFor", text: "seo" });
  expect(p.createOption).toHaveBeenLastCalledWith("seo", { kind: "create", when: by("app") });
  await p.send({ type: "action", id: "offer", text: "SEO" });
  expect(p.createOption).toHaveBeenLastCalledWith("SEO", { kind: "offer", id: "seo", when: by("app") });
  const made = p.createOption.mock.calls.length;
  await p.send({ type: "action", id: "createFor", text: "ios" });
  expect(p.createOption).toHaveBeenCalledTimes(made);
});

it("stays open with the typed text and a choice that is being saved when changes of others arrive", async () => {
  const p = await popover(labels, ["bug"], "app");
  await p.send({ type: "query", text: "new" });
  let saved = () => {};
  p.commit.mockImplementationOnce(() => new Promise<void>((done) => (saved = done)));
  await p.send({ type: "select", id: "ios", selected: true });
  const typed = p.list().actions;
  const opened = p.anchor();
  const later = { ...labels, config: { options: [...options, option("crash"), option("shop", by("web"))] } };
  await p.render("app", later, ["bug"]);
  expect(p.anchor()).toBe(opened);
  expect(p.list().actions).toEqual(typed);
  const chosen = () => p.list().sections.flatMap(({ items }) => items.filter(({ selected }) => selected).map(({ id }) => id));
  await p.send({ type: "query", text: "" });
  expect(p.ids()).toEqual(["bug", "ios", "crash"]);
  expect(chosen()).toEqual(["bug", "ios"]);
  await act(async () => saved());
  await p.render("app", later, ["bug", "ios"]);
  expect(chosen()).toEqual(["bug", "ios"]);
  expect(p.commit).toHaveBeenCalledTimes(1);
  expect(p.cancel).not.toHaveBeenCalled();
});

it("is given the same as ever in a column without conditions", async () => {
  const p = await popover(property("labels", "multi_select", "Labels", { options: options.map(({ id }) => option(id)) }), ["seo"], "app");
  expect(p.ids()).toEqual(["bug", "ios", "seo"]);
  expect(p.list()).toMatchObject({ filtersLocally: true, create: "Create “%@”" });
  expect(p.list()).not.toHaveProperty("actions");
});
