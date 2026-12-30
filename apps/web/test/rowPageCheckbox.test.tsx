// A checkbox on the page of an item, ticked as in a browser: on a page as it comes, and on one that is arranged.
import type { DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rowKey, type RowData } from "../src/database/hooks";
import { keepPresentation } from "../src/database/presentation";
import { RowProperties } from "../src/database/RowProperties";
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
  return { ...(await original<object>()), api: never, apiWithSource: never };
});
vi.mock("../src/lib/offline", async (original) => ({
  ...(await original<object>()),
  sendOrQueue: (path: string, { values }: { values: unknown }) => (sent.push({ path, values }), new Promise(() => {})),
}));
vi.mock("../src/plugins/resourceScope", async () => ({
  DatabasePluginWorkspace: (await import("react")).createContext(null),
  usePluginResourceWorkspace: () => null,
}));

const properties = [{ id: "name", type: "title" }, { id: "box", type: "checkbox" }].map(
  (column, position) => ({ ...column, name: column.id, config: {}, position }) as DatabaseProperty,
);
const section = { id: "s", kind: "properties", title: "", folded: false, items: [{ propertyId: "box", show: "always" }] };
const arranged = {
  format: 1,
  layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section], side: [] }] }],
  properties: {},
} as unknown as PresentationDocument;

let root: Root;
let shown: TinyNode;
let client: QueryClient;
async function open(layout: PresentationDocument | null) {
  sent.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const row = { id: "p", title: "Item", icon: null, values: {} };
  client.setQueryData(rowKey("p"), { row, properties, role: "editor", people: {}, related: {}, rollupTargets: {} } as unknown as RowData);
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => {
    keepPresentation(client, "db", { version: 1, document: layout });
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RowProperties databaseId="db" rowId="p" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  // From here on React draws by itself, at the moments at which it does in a browser.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
}
afterEach(() => root.unmount());

const box = () => shown.all().find((node) => node.nodeName === "INPUT" && node.attributes["aria-label"] === "box") as TinyNode & { checked: boolean };

describe.each([
  ["a page as it comes", null],
  ["an arranged page", arranged],
])("a checkbox on %s", (_, layout) => {
  it.each([
    ["the mouse", pressMouse],
    ["Space", pressSpace],
  ])("is ticked with %s, saved, and taken out again", async (_, press) => {
    await open(layout);
    expect(box().checked).toBe(false);
    await press(box());
    expect(sent).toEqual([{ path: "/databases/db/rows/p", values: { box: true } }]);
    expect(box().checked).toBe(true);
    await press(box());
    expect(box().checked).toBe(false);
    expect(sent.map(({ values }) => values)).toEqual([{ box: true }, { box: false }]);
  });
});
