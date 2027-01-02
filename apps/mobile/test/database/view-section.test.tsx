import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { DatabaseModel } from "../../src/database/model";
import type { SectionShown } from "../../src/database/model/sectionViews";
import { ViewSection } from "../../src/database/page/ViewSection";
import type { DatabaseViewInfo } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import type { ViewSection as Section } from "../../src/reuse/presentation";
import { nativeRoot } from "./native-tree";

/** What the section says and asks for. The rows of the view are in `section-views.test.ts`. */

const ui = vi.hoisted(() => ({ model: undefined as unknown, failed: false, copy: { message: "common.loading" } }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  return {
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: native("View"),
    useWindowDimensions: () => ({ width: 1194, fontScale: 1 }),
  };
});
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("./native-tree")).native("Menu") }));
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("./native-tree")).native("Symbol") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return { useAccountPresentation: () => ({ t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null }) };
});
vi.mock("../../src/library/DiscoveryViews", async () => ({ DiscoveryText: (await import("./native-tree")).native("Text") }));
vi.mock("../../src/database/DatabasePage", async () => ({ DatabaseView: (await import("./native-tree")).native("Database") }));
vi.mock("../../src/database/PropertySections", async () => {
  const { native } = await import("./native-tree");
  const Heading = native("Heading");
  return { SectionHeading: (props: { title: string }) => <Heading {...props}>{props.title}</Heading> };
});
vi.mock("../../src/database/ProjectionAction", async () => {
  const { native } = await import("./native-tree");
  const Status = native("Status");
  return { ProjectionStatus: Status, useProjection: () => ui.copy };
});
vi.mock("../../src/database/useDatabase", () => ({ useDatabase: () => ({ model: ui.model, failed: ui.failed }) }));

const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => void Object.assign(ui, { model: undefined, failed: false, copy: { message: "common.loading" } }));
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

const t = (key: Parameters<typeof tIn>[1]) => tIn("en", key);
const board: DatabaseViewInfo = { id: "v", name: "Board", type: "board", position: 0, config: {} };
const known: SectionShown = { title: "Items", view: board, made: false, columnGone: false, watermark: "1", unsent: false };
const section: Section = { id: "s", kind: "view", title: "", folded: false, databaseId: "items", viewId: "v", within: "project" };

async function mount(first: SectionShown | undefined, answer: () => Promise<boolean> = async () => true) {
  let receive: (shown: SectionShown | undefined) => void = () => undefined;
  const observed: unknown[] = [];
  const ask = vi.fn<(...given: unknown[]) => Promise<boolean>>(answer);
  ui.model = {
    sectionViews: {
      observe(...[databaseId, viewId, at, listener]: [string, string, object, typeof receive]) {
        observed.push([databaseId, viewId, at]);
        receive = listener;
        listener(first);
        return () => undefined;
      },
      ask,
    },
  } as unknown as DatabaseModel;
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const rows = { rowTypes: ["document", "file"], open: vi.fn(), inspect: vi.fn(), canEdit: () => true };
  const base = { section, folded: false, online: true, waits: false, title: "Known by the sidebar", partial: false };
  const show = (given: Partial<typeof base> = {}) =>
    tree.render(
      <ViewSection
        identity={{ issuer: "https://example.test", instanceId: "a", userId: "me" }}
        {...{ host: "projects", pageId: "web", onFold: vi.fn(), weekStartsOn: 1, rows, send: vi.fn(), onEditing: () => () => undefined }}
        {...{ ...base, ...given }}
      />,
    );
  const all = () => tree.container.all();
  return {
    all,
    ask,
    observed,
    rows,
    show,
    give: (shown: SectionShown | undefined) => act(async () => receive(shown)),
    heading: () => all().find(({ kind }) => kind === "Heading")?.text,
    database: () => all().find(({ kind }) => kind === "Database")?.props,
    says: () => all().flatMap(({ kind, props, text }) => (kind === "Status" ? [props.message as string] : kind === "Text" ? [text] : [])),
  };
}

it("is the view of the copy, filtered to the page, and its rows open and are changed where they belong", async () => {
  const s = await mount(known);
  await s.show();
  expect(s.observed).toEqual([["items", "v", { page: "web", within: "project" }]]);
  expect(s.ask).not.toHaveBeenCalled();
  expect(s.heading()).toBe("Items");
  const props = s.database()!;
  expect(props).toMatchObject({ databaseId: "items", viewId: "v", rowTypes: ["document"], section: { at: { page: "web", within: "project", view: undefined } } });
  props.openRow("menu");
  props.openRow("sub", "other");
  props.inspectRow("menu");
  expect(s.rows.open.mock.calls).toEqual([["items", "menu"], ["other", "sub"]]);
  expect(s.rows.inspect).toHaveBeenCalledWith("items", "menu");
  await act(async () => s.all().find(({ props }) => props.accessibilityLabel === t("linkedView.openOriginal"))!.props.onPress());
  expect(s.rows.open).toHaveBeenLastCalledWith("items");
});

it("leads to the database where that is a place of theirs, and not where they have a part of it", async () => {
  const s = await mount(known);
  const link = () => s.all().filter(({ props }) => props.accessibilityLabel === t("linkedView.openOriginal")).length;
  await s.show();
  expect(link()).toBe(1);
  await s.show({ partial: true });
  expect([link(), s.heading()]).toEqual([0, "Items"]);
  expect(s.database()).toBeDefined();
});

it("is headed by its own title, and by what the sidebar knows until the copy is there", async () => {
  const s = await mount(undefined);
  await s.show();
  expect(s.heading()).toBe("Known by the sidebar");
  await s.show({ section: { ...section, title: "Work" } });
  expect(s.heading()).toBe("Work");
});

it("loads and asks nothing while it is folded, or while what is above it isn't there", async () => {
  const s = await mount({ ...known, view: undefined, made: true });
  await s.show({ folded: true });
  await s.show({ waits: true });
  expect([s.observed, s.ask.mock.calls]).toEqual([[], []]);
  await s.show();
  expect(s.ask).toHaveBeenCalledOnce();
});

it.each([
  ["a deleted view", { ...known, view: null }, "view.sectionGone"],
  ["a column that is gone", { ...known, columnGone: true }, "view.sectionColumnGone"],
] as const)("says so for %s", async (_what, shown, key) => {
  const s = await mount(shown);
  await s.show();
  expect([s.says(), s.database()]).toEqual([[t(key)], undefined]);
});

it("asks for a view made for it, again when the copy got something new or the connection is back, and not for a page of this iPad alone", async () => {
  const made = { ...known, made: true };
  const s = await mount({ ...made, view: undefined, unsent: true });
  await s.show();
  expect(s.ask).not.toHaveBeenCalled();
  await s.give({ ...made, view: undefined });
  expect(s.ask.mock.lastCall!.slice(0, 3)).toEqual(["items", "v", { host: "projects", page: "web", section: "s" }]);
  await s.give(made);
  expect(s.database()).toMatchObject({ section: { at: { view: board } } });
  expect(s.ask).toHaveBeenCalledTimes(1);
  await s.give({ ...made, watermark: "2" });
  expect(s.ask).toHaveBeenCalledTimes(2);
  await s.show({ online: false });
  expect(s.database()).toBeDefined();
  await s.show();
  expect(s.ask).toHaveBeenCalledTimes(3);
});

it("is nothing at all for who can't open the database any more", async () => {
  const s = await mount({ ...known, view: undefined, made: true }, async () => false);
  await s.show();
  await vi.waitFor(() => act(async () => expect(s.all().map(({ kind }) => kind)).not.toContain("Heading")));
});

it("says that it needs a connection, that it couldn't be loaded, and tries again by itself", async () => {
  let fail = true;
  const s = await mount({ ...known, view: undefined, made: true }, async () => {
    if (fail) throw new ConnectionError("offline");
    return true;
  });
  await s.show({ online: false });
  expect(s.says()).toEqual(["mobileView.sectionNeedsConnection"]);
  vi.useFakeTimers();
  await s.show();
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(s.says()).toEqual(["mobileDatabase.loadFailed"]);
  expect(s.ask).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(s.ask).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(3_900));
  expect(s.ask).toHaveBeenCalledTimes(2);
  fail = false;
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(s.ask).toHaveBeenCalledTimes(3);
});

it("stops trying by itself after a few failures, until it is opened again or there is something new", async () => {
  const made = { ...known, view: undefined, made: true };
  const s = await mount(made, async () => {
    throw new ConnectionError("api_error", { status: 500 });
  });
  vi.useFakeTimers();
  /** In steps, as each try is drawn before the next one is due. */
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 12; i++) await act(async () => vi.advanceTimersByTimeAsync(5_000));
  };
  await s.show();
  await pass(2);
  expect(s.ask).toHaveBeenCalledTimes(6);
  await pass(10);
  expect(s.ask).toHaveBeenCalledTimes(6);
  // Once for each reason, not another round.
  await s.give({ ...made, watermark: "2" });
  await pass(10);
  expect(s.ask).toHaveBeenCalledTimes(7);
  await s.show({ folded: true });
  await s.show();
  await pass(2);
  expect(s.ask).toHaveBeenCalledTimes(13);
});

it("asks no sooner than the server wants, whatever else happens", async () => {
  const made = { ...known, view: undefined, made: true };
  let answer: () => Promise<boolean> = async () => {
    throw new ConnectionError("throttled", { status: 429, retryAfterMs: 30_000 });
  };
  const s = await mount(made, () => answer());
  vi.useFakeTimers();
  await s.show();
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  await s.give({ ...made, watermark: "2" });
  await s.show({ online: false });
  await s.show();
  await act(async () => vi.advanceTimersByTimeAsync(19_900));
  expect(s.ask).toHaveBeenCalledTimes(1);
  answer = async () => true;
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(s.ask).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(3_600_000));
  expect(s.ask).toHaveBeenCalledTimes(2);
});

it("says what the loading of the copy says until it is there", async () => {
  ui.copy = { message: "mobileDatabase.loadFailed" };
  const s = await mount(undefined);
  await s.show();
  expect(s.says()).toEqual(["mobileDatabase.loadFailed"]);
});
