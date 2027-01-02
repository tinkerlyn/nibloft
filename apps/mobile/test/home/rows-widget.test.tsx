// What the Home widget with rows of a database offers, by what somebody may do with them.
import { afterEach, expect, it, vi } from "vitest";
import type { ViewWindow } from "../../src/database/model";
import type { DatabaseSchema } from "../../src/database/model/types";
import { DatabaseRowsWidget } from "../../src/home/widgets";
import { tIn } from "../../src/reuse/i18n";
import { property, row, selection } from "../database/fixture";
import { nativeRoot } from "../database/native-tree";

const ui = vi.hoisted(() => ({ window: undefined as unknown, open: vi.fn(), setCells: vi.fn(async () => "id") }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  return {
    Image: native("Image"),
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: native("View"),
  };
});
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("../database/native-tree")).native("Symbol") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return { useAccountPresentation: () => ({ t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null }) };
});
vi.mock("../../src/database/ProjectionAction", async () => ({ ProjectionStatus: (await import("../database/native-tree")).native("Status"), useProjection: () => ({}) }));
vi.mock("../../src/home/useHomeData", () => ({
  useDatabaseWindow: () => ({ model: { setCells: ui.setCells }, selection: { databaseId: "source" }, title: undefined, window: ui.window, failed: false }),
}));
vi.mock("../../src/icons/images", () => ({ useCustomIconImage: () => undefined }));
vi.mock("../../src/shell/context", () => ({ useShell: () => ({ open: ui.open }) }));
vi.mock("../../src/tasks/TasksView", () => ({ TaskLine: () => null, rowPosition: () => undefined, taskLocator: () => undefined }));
vi.mock("../../src/tasks/replica", () => ({ taskToday: () => "2027-01-02" }));

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of close.splice(0)) await end();
});

const done = property("done", "checkbox", "Done");
async function widget(more: Partial<DatabaseSchema>) {
  const schema = { type: "schema", databaseId: selection.databaseId, properties: [done], role: "viewer", database: { title: "Items", icon: null, locked: false }, ...more } as DatabaseSchema;
  const rows = ["mine", "read"].map((id) => ({ row: { ...row(id, null, {}).row, ...(id === "mine" && { role: "editor" as const }) } }));
  ui.window = { info: { schema, views: [], count: 5 }, rows } as unknown as ViewWindow;
  const tree = nativeRoot();
  close.push(tree.unmount);
  await tree.render(
    <DatabaseRowsWidget identity={{ issuer: "https://example.test", instanceId: "a", userId: "me" }} online offline={false} databaseId="source" viewId={null} limit={2} send={vi.fn()} />,
  );
  const pressed = (role: string) => tree.container.all().filter(({ kind, props }) => kind === "Pressable" && props.accessibilityRole === role);
  return { ticks: pressed("checkbox").map(({ props }) => !props.disabled), links: tree.container.all().filter(({ kind }) => kind === "Text").map(({ text }) => text) };
}
const leads = [tIn("en", "common.open"), tIn("en", "widget.more", { count: 3 })];

it("leads to the database, and ticks every row of it, for who edits it", async () => {
  const { ticks, links } = await widget({ role: "editor" });
  expect(ticks).toEqual([true, true]);
  for (const lead of leads) expect(links).toContain(lead);
});

it("ticks the items of their projects, and leads nowhere, for who has a part of it", async () => {
  const part = { accessPropertyId: "project", createIn: ["a"], limits: {} };
  const { ticks, links } = await widget({ part });
  expect(ticks).toEqual([true, false]);
  for (const lead of leads) expect(links).not.toContain(lead);
  expect((await widget({ part: { ...part, limits: { fixed: ["done"] } } })).ticks).toEqual([false, false]);
});
