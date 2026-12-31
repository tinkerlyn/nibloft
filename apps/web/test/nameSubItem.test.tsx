import type { DatabaseData } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TableView } from "../src/database/DatabaseTable";
import { addSubItem } from "../src/database/subItems";
import { TinyNode } from "./tinyDom";

type Added = (rowId: string, parentId: string) => void;
const { menu } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { menu: { added: undefined as Added | undefined } };
});
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false, useIsTouch: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }), getSessionUser: () => null }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));
vi.mock("../src/database/NewRowControl", async () => {
  const { cloneElement } = await import("react");
  type Given = { primary: ReactElement<{ onClick: () => void }>; prefill: () => object; add: (row: object) => void };
  return { NewRowControl: ({ primary, prefill, add }: Given) => cloneElement(primary, { onClick: () => add(prefill()) }) };
});
vi.mock("../src/database/RowMenu", () => ({ RowMenu: ({ onSubItem }: { onSubItem: Added }) => ((menu.added = onSubItem), null) }));

const link = (id: string, role: string, twinPropertyId: string) => ({
  id,
  name: id,
  type: "relation",
  config: { databaseId: "db", role, twinPropertyId },
  position: 1,
});
const row = (id: string, parent: string[] = []) => ({
  id,
  title: id === "new" ? "" : id,
  pageType: "document",
  icon: null,
  values: { parent },
  cover: null,
  coverPosition: 0,
  createdAt: "",
  updatedAt: "",
  createdBy: null,
});
const data = (...rows: ReturnType<typeof row>[]) =>
  ({
    id: "db",
    title: "Roadmap",
    icon: null,
    role: "editor",
    locked: false,
    properties: [
      { id: "name", name: "Name", type: "title", config: {}, position: 0 },
      link("parent", "parent", "children"),
      link("children", "children", "parent"),
    ],
    views: [
      {
        id: "v",
        name: "All",
        type: "table",
        config: {
          columns: [
            { propertyId: "parent", hidden: true },
            { propertyId: "children", hidden: true },
          ],
        },
        position: 0,
      },
    ],
    rows,
    people: {},
    related: {},
    rollupTargets: {},
    templates: [],
    defaultTemplateId: null,
  }) as unknown as DatabaseData;

let root: Root;
let shown: TinyNode;
let focused: TinyNode | null;
const focus = (node: TinyNode) => void (focused = node);
beforeEach(() => {
  focused = null;
  Object.assign(TinyNode.prototype, {
    focus(this: TinyNode) {
      focus(this);
    },
  });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(() => act(() => root.unmount()));

const draw = (now: DatabaseData, rows = now.rows, actions = {}) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TableView data={now} actions={actions as never} rowHref={() => "/"} view={now.views[0]} ctx={{ ...now, me: null } as never} rows={rows} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
/** Calls what React was given for an event, on the row. */
const press = (id: string) => {
  const element = shown.having("data-row-id").find((node) => node.attributes["data-row-id"] === id)!;
  const props = Object.entries(element).find(([key]) => key.startsWith("__reactProps"))![1] as { onContextMenu: (e: object) => void };
  return act(async () => props.onContextMenu({ type: "contextmenu", preventDefault() {}, clientX: 0, clientY: 0, target: { closest: () => null } }));
};
const rowOf = (node: TinyNode | null): string | undefined => node?.attributes["data-row-id"] ?? (node?.parentNode ? rowOf(node.parentNode) : undefined);
const editors = () => shown.all().filter((node) => node.nodeName === "INPUT" && (node as unknown as HTMLInputElement).type === "text");

it("types the title of a sub-item added from the row's menu, once the table has it, and once only", async () => {
  await draw(data(row("a"), row("b")));
  await press("a");
  // Told of before the table is drawn with it.
  await act(async () => menu.added!("new", "a"));
  expect(editors()).toEqual([]);
  await draw(data(row("a"), row("new", ["a"]), row("b")));
  expect([rowOf(focused), editors().length]).toEqual(["new", 1]);
  // Drawn anew, as after a filter: it isn't typed in again.
  await draw(data(row("a"), row("b")));
  await draw(data(row("a"), row("new", ["a"]), row("b")));
  expect(editors()).toEqual([]);
});

it.each([
  ["New row", "addRow"],
  ["Add a row below", "insertRow"],
])("types the title of a row added with “%s”", async (label, action) => {
  // As the table's own action does: the row is there, then whoever asked for it hears of it.
  const mutate = vi.fn((_: unknown, then: { onSuccess: (answer: object) => void }) => added.push(then.onSuccess));
  const added: ((answer: object) => void)[] = [];
  const actions = { [action]: { mutate } };
  await draw(data(row("a")), undefined, actions);
  const button = shown.all().find((node) => node.nodeName === "BUTTON" && (node.textContent.trim() === label || node.attributes["aria-label"] === label))!;
  const { onClick } = Object.entries(button).find(([key]) => key.startsWith("__reactProps"))![1] as { onClick: (e: object) => void };
  await act(async () => onClick({ stopPropagation() {}, preventDefault() {} }));
  expect(mutate).toHaveBeenCalledOnce();
  await act(async () => added[0]!({ row: { id: "new" } }));
  await draw(data(row("a"), row("new")), undefined, actions);
  expect([rowOf(focused), editors().length]).toEqual(["new", 1]);
});

it("types nothing later in one that this view doesn't show", async () => {
  const before = data(row("a"));
  const after = data(row("a"), row("new", ["a"]));
  await draw(before);
  await press("a");
  await act(async () => menu.added!("new", "a"));
  await draw(after, before.rows);
  await draw(after);
  expect([focused, editors()]).toEqual([null, []]);
});

it("says which row it added as soon as it is there, before all is read again", async () => {
  const said: string[] = [];
  const actions = { insertRow: { mutateAsync: async () => ({ row: { id: "new" } }) }, refresh: async () => said.push("read again") };
  const now = data(row("a"));
  await addSubItem(now, actions as never, now.rows[0]!, (id) => said.push(id));
  expect(said).toEqual(["new", "read again"]);
});
