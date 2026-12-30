// The section "Activity" of an item: when it asks for its list, what it shows at first, and when it reads again.
import type { ActivityEntry, ActivityPage } from "@nibloft/shared/activity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Activity } from "../src/components/Activity";
import { activityList } from "../src/lib/screens";
import { refreshGrantAccess } from "../src/lib/live";
import type { TinyNode } from "./tinyDom";

const { asked, answer, seen } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const seen: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(call: (entries: { isIntersecting: boolean }[]) => void) {
        seen.push(call);
      }
      observe() {}
      disconnect() {}
    },
  );
  return { asked: [] as string[], answer: { of: (_: string): unknown => ({}) }, seen };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string) => {
    if (path.includes("/activity")) asked.push(path);
    return answer.of(path);
  },
}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), refreshClientPolicy: async () => {} }));

const entry = (n: number): ActivityEntry => ({
  type: "change",
  id: `e${n}`,
  at: "2026-12-30T10:42:00.000Z",
  person: { id: "u", name: "Anna", avatarUrl: null },
  kind: "row.changed",
  source: "ipad",
  via: null,
  cells: [{ propertyId: "p", name: "Estimate", type: "number", change: { type: "value", before: [], after: [{ type: "number", number: n }] } }],
});
const page = (from: number, count: number, next: string | null = null, unrecorded = false): ActivityPage => ({
  entries: Array.from({ length: count }, (_, i) => entry(from + i)),
  next,
  unrecorded,
});

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(() => {
  asked.length = seen.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));
const draw = async (whole: boolean, waits = false) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Activity pageId="row" databaseId="db" whole={whole} waits={waits} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
};
const look = async () => {
  await act(async () => seen.forEach((call) => call([{ isIntersecting: true }])));
  await activityList.get();
  await vi.waitFor(async () => {
    await settle();
    expect(shown.having("data-activity-entry").length + shown.textContent.indexOf("yet.")).not.toBe(-1);
  });
};
const lines = () => shown.having("data-activity-entry").map((node) => node.textContent);
const propsOf = (node: TinyNode) => Object.entries(node).find(([key]) => key.startsWith("__reactProps"))![1] as Record<string, (event?: unknown) => void>;
const press = async (label: string) => {
  const button = shown.all().find((node) => node.tagName === "BUTTON" && node.textContent === label)!;
  await act(async () => propsOf(button).onClick!());
  await settle();
};
const has = (label: string) => shown.textContent.includes(label);

it("asks for nothing before its place is about to be seen, then shows the newest five of a page with a text", async () => {
  answer.of = () => page(1, 7);
  await draw(false);
  expect([asked, has("Activity")]).toEqual([[], true]);
  await look();
  expect(asked).toEqual(["/pages/row/activity?filter=all"]);
  expect(lines()).toHaveLength(5);
  expect(lines()[0]).toMatch(/^AAnna set Estimate to 1 ·\u00a0on the iPad · /);
  expect(shown.all().filter((node) => node.tagName === "INPUT")).toEqual([]);
  await press("Show more");
  expect([lines().length, asked.length, has("Show more"), has("Show older")]).toEqual([7, 1, false, false]);
  expect(shown.all().filter((node) => node.tagName === "INPUT")).toHaveLength(3);
});

it("doesn't look where it stands before the text is there, which moves it down", async () => {
  answer.of = () => page(1, 1);
  await draw(false, true);
  expect([seen.length, asked, has("Activity")]).toEqual([0, [], true]);
  await draw(false);
  expect([seen.length, asked]).toEqual([1, []]);
  await look();
  expect(asked).toHaveLength(1);
});

it("isn't printed", async () => {
  answer.of = () => page(1, 1);
  await draw(true);
  expect(propsOf(shown.having("data-activity")[0]!).className).toMatch(/(^| )print:hidden( |$)/);
});

it("shows all it has in a tab of its own, older ones when asked, and what isn't on record at the end alone", async () => {
  answer.of = (path) => (path.includes("cursor=c1") ? page(51, 3, null, true) : page(1, 50, "c1"));
  await draw(true);
  await look();
  expect([lines().length, has("There is no record")]).toEqual([50, false]);
  await press("Show older");
  expect([asked.at(-1), lines().length, has("Show older"), has("There is no record")]).toEqual(["/pages/row/activity?filter=all&cursor=c1", 53, false, true]);
});

it("asks for the kind chosen, and says when there is none", async () => {
  answer.of = (path) => (path.includes("filter=comments") ? page(0, 0) : page(1, 2));
  await draw(true);
  await look();
  const comments = shown.all().find((node) => node.tagName === "INPUT" && propsOf(node).value === ("comments" as unknown))!;
  await act(async () => propsOf(comments).onChange!());
  await settle();
  expect([asked.at(-1), lines(), has("No comments yet.")]).toEqual(["/pages/row/activity?filter=comments", [], true]);
});

it("keeps nothing that was read before somebody's access changed", async () => {
  answer.of = () => page(1, 2);
  await draw(true);
  await look();
  answer.of = (path) => (path.includes("/activity") ? page(9, 1) : {});
  await act(async () => void refreshGrantAccess(client));
  await settle();
  expect(lines()).toEqual([expect.stringContaining("Estimate to 9")]);
});
