import type { DatabaseProperty, PublicLayout, PublicSection } from "@nibloft/shared";
import { setLocaleResolver } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicItem, type PublicRow } from "../src/pages/PublicItem";

// Drawn without effects: what a visitor sees first, and what goes on paper.
const at = await vi.hoisted(async () => {
  (await import("./tinyDom")).tinyDom();
  return { paper: false };
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/lib/print", async (original) => ({ ...(await original<object>()), usePrinting: () => at.paper }));

beforeEach(() => {
  setLocaleResolver(() => "en");
  at.paper = false;
});

const ids = ["steps", "due", "owner"];
const row = {
  properties: ids.map((id, position) => ({ id, name: `Name of ${id}`, type: "text", config: {}, position }) as DatabaseProperty),
  values: Object.fromEntries(ids.map((id) => [id, `value of ${id}`])),
  related: {},
  rollupTargets: {},
} as PublicRow;
const list = (id: string, title: string, propertyIds: string[], folded = false): PublicSection =>
  ({ kind: "properties", id, title, folded, headed: true, propertyIds }) as PublicSection;
const text: PublicSection = { kind: "text" };
const tab = (name: string, main: PublicSection[], side: PublicSection[] = []) => ({ name, main, side });
const show = (tabs: PublicLayout["tabs"], header: Partial<PublicLayout["header"]> = {}, address = "/p/token") =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={[address]}>
      <PublicItem
        rowId="row"
        token="token"
        arrangement={{ header: { icon: "above", pinned: [], ...header }, tabs }}
        row={row}
        icon={<i>ICON</i>}
        title="The item"
        text={<p>THE TEXT</p>}
        page={{ current: null }}
      />
    </MemoryRouter>,
  );
/** What can be read, in its order. What is hidden is in brackets. */
const words = (html: string) =>
  html
    .replace(/<div[^>]* hidden=""[^>]*data-text-place[^>]*><p>THE TEXT<\/p><\/div>/, "(the text)")
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter(Boolean);

it("has the header, the tabs and the sections that the server says, and no bar for one tab", () => {
  const report = tab("Report", [list("a", "Steps", ["steps"]), text], [list("b", "Planning", ["due"])]);
  const more = tab("", [list("c", "", ["owner"])]);
  const both = show([report, more], { icon: "beside", pinned: ["owner"] });
  // An unnamed tab has its number among those that a visitor gets.
  const above = ["ICON", "The item", "Name of owner", "value of owner", "Report", "Tab 2"];
  const sections = ["Steps", "Name of steps", "value of steps", "THE TEXT", "Planning", "Name of due", "value of due"];
  expect(words(both)).toEqual([...above, ...sections]);
  expect(both).toContain('role="tablist"');
  expect(both).toContain("nt-columns-kept");
  // By its address, the second one.
  expect(words(show([report, more], {}, "/p/token?tab=2"))).toEqual([
    "ICON",
    "The item",
    "Report",
    "Tab 2",
    "Properties",
    "Name of owner",
    "value of owner",
    "(the text)",
  ]);

  const alone = show([{ ...report, name: "" }], { icon: "none" });
  expect(alone).not.toMatch(/role="tab|ICON|Report/);
  expect(alone).toContain("nt-columns");
});

it("prints all tabs under their names, folded sections too, and the text once", () => {
  const tabs = [tab("Facts", [list("a", "Folded", ["steps"], true)]), tab("Words", [text], [list("b", "Beside", ["due"])])];
  expect(words(show(tabs))).not.toContain("value of steps");
  at.paper = true;
  const paper = words(show(tabs)).slice(4);
  expect(paper).toEqual(["Facts", "Folded", "Name of steps", "value of steps", "Words", "(the text)", "Beside", "Name of due", "value of due"]);
});
