import { expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import type { DatabaseProperty } from "../../src/reuse/database";

let catalog: unknown = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => catalog }));
vi.mock("../../src/database/cells/core/Cell", () => ({ Cell: "CoreCell" }));
vi.mock("../../src/database/cells/advanced/AdvancedCellEditor", () => ({ AdvancedCellEditor: "AdvancedCellEditor" }));
vi.mock("../../src/database/cells/core/useCellDraftEditor", () => ({ useCellDraftEditor: vi.fn() }));
vi.mock("../../src/database/cells/popover/PopoverCellEditor", () => ({ PopoverCellEditor: "PopoverCellEditor" }));
vi.mock("../../modules/popover", () => ({ NativeCheckbox: "Checkbox", NativePopoverAnchor: "PopoverAnchor", NativeMenuButton: "MenuButton" }));
vi.mock("../../src/plugins/rating/RatingCell", () => ({ RatingCell: "RatingCell" }));
vi.mock("../../src/plugins/fallback/PluginCell", () => ({ PluginCell: "PluginCell" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));

const { Cell } = await import("../../src/database/cells");
const rating: DatabaseProperty = { id: "r", name: "Rating", type: "plugin", config: { plugin: { id: "rating", type: "stars" } }, position: 0 };
const base = { prop: rating, value: "3", format: {} as never, rowTitle: "Row", rowId: "row_1", commit: async () => undefined };

function render(extra: Record<string, unknown> = {}) {
  const outer = Cell({ ...base, ...extra } as never);
  const inner = typeof outer.type === "function" ? outer.type(outer.props) : outer;
  return inner as { type: string; props: Record<string, unknown> };
}

it("offers a commit only when the plugin is confirmed enabled and the row is writable", () => {
  catalog = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
  expect(render().props.commit).toBeTypeOf("function");
  expect(render({ writeReason: "mobileDatabase.readOnly" }).props.commit).toBeUndefined();
});

it("uses the fallback for a disabled, unconfirmed, or unknown plugin", () => {
  catalog = undefined;
  expect(render().type).toBe("PluginCell");
  catalog = [{ id: "rating", name: "Ratings", enabled: false, blocks: [] }];
  expect(render().type).toBe("PluginCell");
  catalog = [{ id: "other", name: "Other", enabled: true, blocks: [] }];
  const prop = { ...rating, config: { plugin: { id: "other", type: "stars" } } };
  expect(render({ prop })).toMatchObject({ type: "PluginCell", props: { plugin: "Other", value: "3" } });
});

it("a projected (marked) rating is never rendered as editable stars", () => {
  catalog = [{ id: "rating", name: "Ratings", enabled: true, blocks: [] }];
  expect(render({ mark: { source: "server", partial: "different-result", stale: true } })).toMatchObject({
    type: "PluginCell",
    props: { row: expect.stringContaining("Row, ") },
  });
});

it("renders an advanced value through the same formatter and action surface as a core value", () => {
  const prop = { id: "d", name: "Observed", type: "date", config: {}, position: 0 };
  const value = { start: "2026-03-28", end: "2026-03-29" };
  const onEdit = vi.fn();
  expect(render({ prop, value, onEdit })).toMatchObject({ type: "CoreCell", props: { prop, value, onEdit } });
});
