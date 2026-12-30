// A checkbox on the page of an item, ticked as in a browser: under the title, in the main and in the side column.
// Below them the page has its activity, as every item has.
import type { DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument, PresentationLayout } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/components/Activity";
import { documentLayout, LayoutSlots } from "../src/components/LayoutSlots";
import { rowKey, type RowData } from "../src/database/hooks";
import { PinnedProperties } from "../src/database/PinnedProperties";
import { keepPresentation } from "../src/database/presentation";
import { useRowPage } from "../src/database/rowPage";
import { RowPropertyList, useRowContents } from "../src/database/RowProperties";
import { activityList } from "../src/lib/screens";
import type { TinyNode } from "./tinyDom";
import { pressMouse, pressSpace } from "./tinyEvents";

const { sent } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  const { tinyEvents } = await import("./tinyEvents");
  tinyEvents(tinyDom());
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  return { sent: [] as { path: string; values: unknown }[] };
});
vi.mock("../src/lib/api", async (original) => {
  const never = () => new Promise(() => {});
  const api = (path: string) => (path.includes("/activity") ? Promise.resolve({ entries: [], next: null, unrecorded: false }) : never());
  return { ...(await original<object>()), api, apiWithSource: never };
});
vi.mock("../src/lib/offline", async (original) => ({
  ...(await original<object>()),
  sendOrQueue: (path: string, { values }: { values: unknown }) => (sent.push({ path, values }), new Promise(() => {})),
}));
vi.mock("../src/plugins/resourceScope", async () => ({
  DatabasePluginWorkspace: (await import("react")).createContext(null),
  usePluginResourceWorkspace: () => null,
}));

const columns = ["pinned", "main", "side"];
const properties = [{ id: "name", type: "title" }, ...columns.map((id) => ({ id, type: "checkbox" }))].map(
  (column, position) => ({ ...column, name: column.id, config: {}, position }) as DatabaseProperty,
);
const list = (id: string) => ({ id: `l ${id}`, kind: "properties", title: "", folded: false, items: [{ propertyId: id, show: "always" }] });
const arranged = {
  format: 1,
  layouts: [
    {
      id: "l",
      name: "",
      header: { icon: "above", cover: true, pinned: ["pinned"] },
      tabs: [{ id: "t", name: "", main: [list("main"), { id: "a", kind: "activity", title: "", folded: false }], side: [list("side")] }],
    } as unknown as PresentationLayout,
  ],
  properties: {},
} as PresentationDocument;

function Item() {
  const row = useRowPage("db", "p");
  const layout = documentLayout(row.layout);
  const contents = useRowContents(row, layout);
  const part = (sections: never) => <RowPropertyList row={row} contents={contents} layout={layout} sections={sections} />;
  const activity = () => <Activity pageId="p" databaseId="db" whole={false} />;
  return (
    <>
      <PinnedProperties row={row} />
      <LayoutSlots layout={layout} parts={{ properties: part as never, activity }} text={null} />
    </>
  );
}

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(async () => {
  sent.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const row = { id: "p", title: "Item", icon: null, values: {} };
  client.setQueryData(rowKey("p"), { row, properties, role: "editor", people: {}, related: {}, rollupTargets: {} } as unknown as RowData);
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await activityList.get();
  await act(async () => {
    keepPresentation(client, "db", { version: 1, document: arranged });
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Item />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  // From here on React draws by itself, at the moments at which it does in a browser.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
});
afterEach(() => root.unmount());

const attribute = (node: TinyNode, name: string): string | undefined =>
  node.attributes[name] ?? (node.parentNode ? attribute(node.parentNode, name) : undefined);
type Box = TinyNode & { checked: boolean };
const box = (place: string, name: string) =>
  shown
    .all()
    .find(
      (node) =>
        node.nodeName === "INPUT" &&
        node.attributes["aria-label"] === name &&
        (place === "title" ? attribute(node, "data-pinned") !== undefined : attribute(node, "data-layout-column") === place),
    ) as Box;

describe.each([
  ["under the title", "title", "pinned"],
  ["in the main column", "main", "main"],
  ["in the side column", "side", "side"],
])("a checkbox %s", (_, place, name) => {
  it.each([
    ["the mouse", pressMouse],
    ["Space", pressSpace],
  ])("is ticked with %s, saved, and taken out again", async (_, press) => {
    await vi.waitFor(() => expect(shown.having("data-activity")[0]?.textContent).toContain("yet."));
    expect(box(place, name).checked).toBe(false);
    await press(box(place, name));
    expect(sent).toEqual([{ path: "/databases/db/rows/p", values: { [name]: true } }]);
    expect(box(place, name).checked).toBe(true);
    await press(box(place, name));
    expect(box(place, name).checked).toBe(false);
    expect(sent.map(({ values }) => values)).toEqual([{ [name]: true }, { [name]: false }]);
  });
});
