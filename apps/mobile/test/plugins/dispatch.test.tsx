import { expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import type { DatabaseProperty } from "../../src/reuse/database";

let catalog: unknown = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => catalog }));
vi.mock("../../src/database/cells/core/Cell", () => ({ Cell: "Cell" }));
vi.mock("../../src/plugins/rating/RatingCell", () => ({ RatingCell: "RatingCell" }));
vi.mock("../../src/plugins/fallback/PluginCell", () => ({ PluginCell: "PluginCell" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));

const { DatabaseCell } = await import("../../src/plugins/DatabaseCell");
const rating: DatabaseProperty = { id: "r", name: "Rating", type: "plugin", config: { plugin: { id: "rating", type: "stars" } }, position: 0 };
const base = { prop: rating, value: "3", format: {} as never, rowTitle: "Row", rowId: "row_1", commit: async () => undefined };

function render(extra: Record<string, unknown> = {}) {
  // DatabaseCell → PluginDatabaseCell (function component) → leaf element.
  const outer = DatabaseCell({ ...base, ...extra } as never) as { type: (p: unknown) => unknown; props: unknown };
  return outer.type(outer.props) as { type: string; props: Record<string, unknown> };
}

it("offers a commit only when the plugin is confirmed enabled and the row is writable", () => {
  catalog = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
  expect(render().props.commit).toBeTypeOf("function");
  expect(render({ writeReason: "mobileDatabase.readOnly" }).props.commit).toBeUndefined();
  catalog = undefined;
  expect(render().props.commit).toBeUndefined();
  catalog = [{ id: "rating", name: "Ratings", enabled: false, blocks: [] }];
  expect(render().type).toBe("PluginCell");
});

it("a projected (marked) rating is never rendered as editable stars", () => {
  catalog = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
  expect(render({ mark: "rollup" }).type).toBe("PluginCell");
});
