import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { told } from "../../../server/test/activity-text";
import type { DatabaseModel } from "../../src/database/model";
import { ActivitySection } from "../../src/database/page/ActivitySection";
import type { ActivityCell, ActivityEntry, ActivityValue } from "../../src/reuse/activity";
import { tIn, type Locale } from "../../src/reuse/i18n";
import { nativeRoot } from "./native-tree";

/** What an entry says and how it is drawn. What is asked and kept is in `row-activity.test.ts`. */

const ui = vi.hoisted(() => ({ locale: "en" }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  return {
    AccessibilityInfo: { sendAccessibilityEvent: vi.fn() },
    ActionSheetIOS: {},
    ActivityIndicator: native("ActivityIndicator"),
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: native("View"),
    useWindowDimensions: () => ({ width: 1194, fontScale: 1 }),
  };
});
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("./native-tree")).native("Symbol") }));
vi.mock("../../modules/popover", async () => ({ NativeSegmented: (await import("./native-tree")).native("Segmented") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return { useAccountPresentation: () => ({ t: tIn.bind(null, ui.locale as Locale), locale: ui.locale, scheme: "light", dateOrder: null }) };
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
  ui.locale = "en";
});

async function draw(entries: ActivityEntry[]) {
  const model = {
    activity: {
      supported: () => true,
      now: () => 0,
      load: async () => ({ entries, next: null, unrecorded: false, readAt: 0 }),
      observe: (_selection: unknown, _row: string, receive: (seen: object) => void) => (receive({ basis: "1" }), () => {}),
    },
  } as unknown as DatabaseModel;
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const section = { title: "", folded: false, onFold: vi.fn(), whole: true, waits: false, online: true, open: vi.fn() };
  await tree.render(<ActivitySection {...section} model={model} selection={{ databaseId: "d" }} rowId="one" />);
  await vi.waitFor(() => act(async () => expect(tree.container.all().filter(({ kind }) => kind === "ActivityIndicator")).toEqual([])));
  const all = tree.container.all();
  // The rows of the list: a sign, and the words beside it.
  const rows = all.filter(({ kind, childNodes }) => kind === "View" && childNodes.length === 2 && (childNodes[0] as (typeof all)[number]).props?.["aria-hidden"]);
  return { all, rows: rows.map(({ childNodes }) => childNodes as unknown as typeof all) };
}

const at = "2025-03-04T10:42:00.000Z";
const person = { id: "ada", name: "Ada Lind", avatarUrl: null };
const option = (name: string): ActivityValue => ({ type: "option", option: { name, color: "blue" } });
const item = (title: string, key: string | null = null): ActivityValue => ({ type: "row", id: title, title, icon: null, pageType: "document", key });
const cell = (name: string, change: ActivityCell["change"], more: Partial<ActivityCell> = {}): ActivityCell => ({ propertyId: name, name, type: "select", change, ...more });
const value = (before: ActivityValue[], after: ActivityValue[]) => ({ type: "value" as const, before, after });
const list = (removed: ActivityValue[], added: ActivityValue[], moreRemoved = 0, moreAdded = 0) => ({ type: "list" as const, removed, added, moreRemoved, moreAdded });
let next = 0;
const change = (cells: ActivityCell[], more: Partial<Extract<ActivityEntry, { type: "change" }>> = {}): ActivityEntry => ({
  id: String(next++), at, person, type: "change", kind: "row.changed", source: "web", via: null, cells, ...more,
});
const entries: ActivityEntry[] = [
  change([], { kind: "row.created" }),
  change([], { kind: "row.created", source: "form", person: null }),
  change([], { kind: "row.trashed" }),
  change([cell("Status", value([option("Open")], [option("Closed")]))]),
  change([cell("Status", value([option("Open")], []))], { source: "automation", via: { type: "automation", name: "Tidy up" } }),
  change([cell("Done", value([{ type: "checkbox", checked: false }], [{ type: "checkbox", checked: true }]), { type: "checkbox" })], { source: "ipad" }),
  change([cell("Who", list([{ type: "person", name: null }], [{ type: "person", name: "Boris" }]), { type: "person" })], { source: "api", via: { type: "token", name: "Helper" } }),
  change([cell("Project", list([], [item("One"), item("Two"), { type: "row", id: null }], 0, 3), { type: "relation" })]),
  change([cell("Files", list([{ type: "file", name: "a.pdf" }], []), { type: "file" })], { source: "github", person: null, via: { type: "github", name: null } }),
  change([cell("Note", { type: "some" }, { type: "text" })], { source: "unknown", person: null }),
  change([cell("Status", value([], [option("Open")])), cell("Old", value([{ type: "text", text: "x" }], []), { column: "deleted", type: null, propertyId: null })]),
  { id: "text", at, person, type: "text", agent: "Helper", restored: false },
  { id: "reply", at, person: null, type: "comment", threadId: "t", reply: true, text: "Looks good" },
];

/** Without what makes room around an option. */
const said = (text: string) => text.replace(/\u00a0(Open|Closed)\u00a0/g, "$1").replaceAll("\u00a0", " ");

it("is the sentence the web says, with the lines below it, and when it was", async () => {
  const { rows } = await draw(entries);
  expect(rows).toHaveLength(entries.length);
  const texts = rows.map(([, words]) => words!.all().filter(({ kind, parentNode }) => kind === "Text" && parentNode!.kind === "View").map(({ text }) => said(text)));
  const time = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(at));
  expect(texts.map(([first]) => first!.replace(/ · [^·]*$/, ""))).toEqual(entries.map((entry) => told(entry).split("\n")[0]));
  expect(texts.map(([, ...below]) => below)).toEqual(entries.map((entry) => told(entry).split("\n").slice(1).map((line) => line.trim())));
  for (const [first] of texts) expect(first!.replace(/\s/g, " ")).toContain(time.replace(/\s/g, " ").slice(0, 11));
});

it("has the initials of a person, and a sign for what else did it", async () => {
  const { rows } = await draw(entries);
  expect(rows.map(([sign]) => sign!.text || sign!.all().find(({ kind }) => kind === "Symbol")!.props.name)).toEqual([
    "AL", "square.and.pencil", "AL", "AL", "arrow.triangle.branch", "AL", "AL", "AL", "gearshape", "gearshape", "AL", "AL", "bubble.left",
  ]);
});

it("writes numbers and dates as the reader does, and cuts a long text", async () => {
  ui.locale = "de";
  const { all } = await draw([
    change([cell("Preis", value([], [{ type: "number", number: 1234.5 }]), { type: "currency", format: { currency: "EUR", decimals: 2 } })]),
    change([cell("Wann", value([], [{ type: "date", start: "2026-12-01", end: "2026-12-04" }]), { type: "date" })]),
    change([cell("Notiz", value([], [{ type: "text", text: "x".repeat(300) }]), { type: "text" })]),
  ]);
  const texts = all.filter(({ kind }) => kind === "Text").map(({ text }) => text.replaceAll("\u00a0", " "));
  expect(texts).toContain("1.234,50 €");
  expect(texts.some((text) => /1\. Dez\.? 2026 → 4\. Dez\.? 2026/.test(text))).toBe(true);
  expect(texts).toContain(`${"x".repeat(160)}…`);
  expect(texts).toContain(tIn("de", "itemActivity.title"));
});
