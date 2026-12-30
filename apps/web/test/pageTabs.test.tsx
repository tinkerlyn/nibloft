import type { PresentationLayout } from "@nibloft/shared/presentation";
import { beforeEach, expect, it, vi } from "vitest";
import { usePageTabs, type PageTabs } from "../src/components/PageTabs";
import { draw, forget } from "./hookedTree";

const address = vi.hoisted(() => ({ key: "first", hash: "", search: "" }));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("react-router-dom", () => ({
  useLocation: () => ({ ...address, state: null }),
  useSearchParams: () => [new URLSearchParams(address.search)],
  useNavigate:
    () =>
    ({ search }: { search: string }) =>
      void Object.assign(address, { key: `${address.key}+`, search }),
}));

const text = { id: "text", kind: "text" as const, title: "", folded: false };
const other = (kind: "comments" | "links") => ({ id: kind, kind, title: "", folded: false });
/** The tabs with their names; "*" is the one with the text, "-" one with nothing to show for the row. */
const layout = (id: string, ...names: string[]): PresentationLayout => ({
  id,
  name: "",
  tabs: names.map((name, at) => ({
    id: `${id}${at}`,
    name: name.replace(/[*-]/, ""),
    main: name.startsWith("*") ? [text] : name.startsWith("-") ? [other("links")] : [other("comments")],
    side: [],
  })),
});
const bug = layout("bug", "Report", "*Work", "Discussion");
const feature = layout("feature", "*Text", "Discussion", "Plan");

let tabs: PageTabs;
const page = { current: null };
function Page({ layout }: { layout: PresentationLayout }) {
  tabs = usePageTabs({ layout, shows: ({ kind }) => kind !== "links", ready: true, databaseId: null, page });
  return null;
}
const show = (layout: PresentationLayout) => {
  // Once more as the router does, which has taken the new address.
  for (let times = 0; times < 2; times++) draw(<Page layout={layout} />);
  return tabs.tab.name;
};
beforeEach(() => {
  forget();
  Object.assign(address, { key: "first", hash: "", search: "" });
  vi.stubGlobal("document", { activeElement: null });
});

it("keeps the open tab by its name when the item gets the layout of another type, and opens the text where there is none", () => {
  expect(show(bug)).toBe("Report");
  tabs.choose(bug.tabs[2]!);
  expect(show(bug)).toBe("Discussion");
  expect(show(feature)).toBe("Discussion");
  expect(tabs.tab.id).toBe("feature1");
  expect(address.search).toBe("?tab=feature1");
  tabs.choose(feature.tabs[2]!);
  expect(show(feature)).toBe("Plan");
  // Not the first tab, nor the third: the one with the text.
  expect(show(bug)).toBe("Work");
  expect(show(feature)).toBe("Text");
});

it("doesn't take a tab for the same that only has the same id, or that has nothing to show for the item", () => {
  show(bug);
  tabs.choose(bug.tabs[2]!);
  show(bug);
  const sameIds = { ...feature, tabs: feature.tabs.map((tab, at) => ({ ...tab, id: bug.tabs[at]!.id, name: `Other ${at}` })) };
  expect(show(sameIds)).toBe("Other 0");
  expect(show(bug)).toBe("Work");
  tabs.choose(bug.tabs[2]!);
  show(bug);
  expect(show(layout("empty", "First", "*Text", "-Discussion"))).toBe("Text");
});

it("still knows a tab that was renamed in the same layout", () => {
  show(bug);
  tabs.choose(bug.tabs[2]!);
  show(bug);
  expect(show({ ...bug, tabs: bug.tabs.map((tab, at) => (at === 2 ? { ...tab, name: "Comments" } : tab)) })).toBe("Comments");
});
