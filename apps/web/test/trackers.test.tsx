// The trackers of a space, in its settings: what is missing is said in one line, and another column repairs it.
import { t, type DatabaseProperty, type SpaceFeatureInfo } from "@nibloft/shared";
import type { TrackerDatabaseInfo, TrackerInfo } from "@nibloft/shared/trackers";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { setSpaceFeatures } from "../src/lib/features";
import { SpaceFeatures } from "../src/components/SpaceFeatures";
import { ColumnUse } from "../src/trackers/ColumnUse";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { asked: [] as [string, unknown?][], server: { trackers: [] as unknown[], database: null as unknown, refuse: undefined as unknown } };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    asked.push(method === "GET" ? [`GET ${path}`] : [`${method} ${path}`, body]);
    if (path === "/databases")
      return {
        databases: ["items", "projects", "sprints", "other"].map((id) => ({ id, title: `The ${id}`, icon: null, workspaceId: id === "other" ? "b" : "a" })),
      };
    if (path.endsWith("/github")) return { connections: [] };
    if (server.refuse) {
      const error = server.refuse;
      server.refuse = undefined;
      throw error;
    }
    return path.includes("/databases/") ? { tracker: server.database } : { trackers: server.trackers };
  },
}));

const tracker = (sprint: TrackerInfo["parts"][number]["columns"][number]): TrackerInfo => ({
  id: "one",
  title: "The items",
  taskList: true,
  parts: [
    {
      part: "items",
      database: { id: "items", title: "The items", icon: null },
      columns: [sprint, { meaning: "tracker.estimate", pause: { part: "items", meaning: "tracker.estimate", reason: "none" }, fitting: [] }],
    },
    { part: "projects", database: { id: "projects", title: "The projects", icon: null }, columns: [] },
    { part: "sprints", pause: { part: "sprints", reason: "trashed", name: "The sprints" }, columns: [] },
    { part: "initiatives", columns: [] },
    { part: "releases", columns: [] },
  ],
});
const fitting = [{ id: "next", name: "Next sprint" }];
const broken = tracker({ meaning: "tracker.sprint", pause: { part: "items", meaning: "tracker.sprint", reason: "deleted", name: "Sprint" }, fitting });
const feature = {
  id: "product_management",
  name: "Product management",
  description: "",
  enabled: true,
  allowed: true,
  settings: [],
  values: {},
} as SpaceFeatureInfo;

// Its code is there, as it is the second time the settings are open.
beforeAll(() => import("../src/trackers/Trackers"));

let root: Root;
let drawn = 0;
let shown: TinyNode;
beforeEach(() => {
  asked.length = 0;
  Object.assign(server, { trackers: [broken], database: null, refuse: undefined });
  setSpaceFeatures([]);
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));
async function draw(children: ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider key={drawn++} client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const settings = (more: Partial<SpaceFeatureInfo> = {}) => draw(<SpaceFeatures workspaceId="a" features={[{ ...feature, ...more }]} />);
type Props = { onChange: (event: unknown) => void; onClick: () => void; children?: ReactNode; id?: string; value?: string };
const elements = (name: string) =>
  shown
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ node, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));
const button = (text: string) => elements("button").find(({ node }) => node.textContent === text)!;

it("says what is missing and what rests, and choosing a column repairs it", async () => {
  await settings();
  const text = shown.textContent;
  expect(text).toContain("The column “Sprint” was deleted. Choose another. Sprints are paused until then.");
  expect(text).toContain("“The sprints” is in the trash.");
  // An estimate that nobody chose is no fault, and parts that the tracker doesn't have aren't mentioned.
  expect(text).not.toContain(t("trackers.pause.none"));
  expect(text).not.toContain(t("trackers.releases"));
  server.trackers = [tracker({ meaning: "tracker.sprint", column: fitting[0], fitting })];
  const select = elements("select").find(({ props }) => props.id === "one-items-tracker.sprint")!;
  await act(async () => select.props.onChange({ target: { value: "next" } }));
  await settle();
  expect(asked).toContainEqual(["PUT /features/product_management/trackers/one/columns", { part: "items", meaning: "tracker.sprint", propertyId: "next" }]);
  expect(shown.textContent).not.toContain("was deleted");
});

it("asks before rows with several entries lose some", async () => {
  await settings();
  server.refuse = new ApiError(409, "several_entries", "“Next sprint” has more than one entry in 1 row.", undefined, undefined, { total: 1, rows: [] });
  const select = elements("select").find(({ props }) => props.id === "one-items-tracker.sprint")!;
  await act(async () => select.props.onChange({ target: { value: "next" } }));
  await settle();
  expect(shown.textContent).toContain("more than one entry");
  await act(async () => button(t("property.oneEntryKeepFirst")).props.onClick());
  await settle();
  expect(asked).toContainEqual([
    "PUT /features/product_management/trackers/one/columns",
    { part: "items", meaning: "tracker.sprint", propertyId: "next", keep: "first" },
  ]);
});

it("removing says that only the entry goes, and does nothing without a yes", async () => {
  await settings();
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await act(async () => button(t("common.remove")).props.onClick());
  expect(confirm).toHaveBeenCalledWith(t("trackers.confirmRemove", { name: "The items" }));
  expect(asked.some(([line]) => line.startsWith("DELETE"))).toBe(false);
  confirm.mockReturnValue(true);
  server.trackers = [];
  await act(async () => button(t("common.remove")).props.onClick());
  await settle();
  expect(asked).toContainEqual(["DELETE /features/product_management/trackers/one", undefined]);
  expect(shown.textContent).toContain(t("trackers.empty"));
});

it("asks for nothing while the feature is off or not allowed", async () => {
  for (const off of [{ enabled: false }, { allowed: false }]) {
    await settings(off);
    expect([asked, shown.textContent.includes(t("trackers.title"))]).toEqual([[], false]);
  }
});

it("the settings of a column offer what its type allows, and say what ends without it", async () => {
  const ends: string[][] = [];
  const save = vi.fn(async () => ({}));
  const column = { id: "p", name: "Points", type: "number", config: {}, position: 1 } as DatabaseProperty;
  const open = (prop = column) => draw(<ColumnUse databaseId="items" prop={prop} onSetMeaning={save} onEnds={(told) => ends.push(told)} />);
  // "Not found", as where the feature is off: in no tracker.
  server.refuse = new ApiError(404, "not_found", "Not found");
  await open();
  expect([asked, shown.textContent, ends]).toEqual([[["GET /features/product_management/databases/items"]], "", [[]]]);
  // Anything else says nothing about it.
  ends.length = 0;
  server.refuse = new ApiError(500, "internal", "No");
  await open();
  expect(ends).toEqual([]);

  const points = { id: "p", name: "Points" };
  const taken = { id: "q", name: "Quarter" };
  server.database = {
    part: "items",
    title: "Web",
    columns: [
      { meaning: "tracker.estimate", fitting: [points] },
      { meaning: "tracker.type", column: taken, fitting: [points, taken] },
      { meaning: "tracker.sprint", fitting: [] },
    ],
  } satisfies TrackerDatabaseInfo;
  await open();
  expect(shown.textContent).toBe(
    [t("trackers.useAs", { name: "Web" }), t("tracker.estimate"), `${t("tracker.type")} (${t("trackers.usedBy", { name: "Quarter" })})`].join(""),
  );
  await act(async () => elements("input")[0]!.props.onChange({ target: { checked: true } }));
  expect(save).toHaveBeenCalledWith({ meaning: ["tracker.estimate"] });
  server.database = { part: "items", title: "Web", columns: [{ meaning: "tracker.estimate", column: points, fitting: [points] }] };
  await open({ ...column, config: { meaning: ["tracker.estimate"] } });
  expect(ends.at(-1)).toEqual([t("trackers.ends", { name: "Web", meaning: t("tracker.estimate") })]);
});
