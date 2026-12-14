import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TrashView } from "../../src/page-actions/TrashView";
import type { MobileCatalogTrashPage, MobileCatalogTrashedPage } from "../../src/reuse/contracts";
import { tIn } from "../../src/reuse/i18n";
import type { Translate } from "../../src/sidebar/model";

const hooks = vi.hoisted(() => ({ values: [] as unknown[], next: 0, effects: [] as (() => unknown)[], alert: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.next++;
    return [
      index in hooks.values ? hooks.values[index] : initial,
      (value: unknown) => {
        hooks.values[index] = value;
      },
    ];
  },
  useEffect: (effect: () => unknown) => {
    hooks.effects.push(effect);
  },
}));
vi.mock("react-native", () => ({
  Alert: { alert: hooks.alert },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol" }));
vi.mock("../../src/design/feedback", () => ({ EmptyState: "EmptyState" }));

const t: Translate = (key, vars) => tIn("en", key, vars);
const trashed = (id: string, title: string): MobileCatalogTrashedPage => ({
  id,
  title,
  workspaceId: "space",
  deletedAt: "2026-12-11T00:00:00.000Z",
  icon: null,
  pageType: null,
});
const firstPage = trashed("a", "Read me");
const secondPage = trashed("b", "Later");
const props: Parameters<typeof TrashView>[0] = {
  stamp: "1",
  trash: { pages: [firstPage], more: true },
  pending: [],
  restoring: new Set(),
  spaces: new Map([["space", { name: "Study" }]]),
  scheme: "light",
  locale: "en",
  t,
  online: true,
  load: async () => {
    throw new Error("Offline");
  },
  restore: vi.fn(),
};

function elements(node: ReactNode): { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string; onPress?: () => unknown }[] {
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node.props, ...Children.toArray(node.props.children).flatMap(elements)];
}

beforeEach(() => {
  hooks.next = 0;
  hooks.values = [];
  hooks.effects = [];
});

it("names the page in each Restore control", () => {
  const view = TrashView({ ...props, trash: { pages: [firstPage, secondPage], more: false } });
  expect(elements(view).map(({ accessibilityLabel }) => accessibilityLabel)).toEqual(expect.arrayContaining(["Restore “Read me”", "Restore “Later”"]));
});

it("reports a failed next Trash page as a Trash loading error", async () => {
  const showMore = elements(TrashView(props)).find(({ accessibilityLabel }) => accessibilityLabel === "Show more trashed pages");
  await showMore?.onPress?.();
  await vi.waitFor(() => expect(hooks.values[2]).toBe(true));
  hooks.next = 0;
  const alert = elements(TrashView(props)).find(({ accessibilityRole }) => accessibilityRole === "alert");
  expect(alert?.children).toBe("Couldn't load more pages from Trash.");
});

it("keeps loaded rows visible and reloads their extent when the catalog changes", async () => {
  const firstCursor = { stream: "trash", generation: "0".repeat(32), position: "page2" } as const;
  const old: MobileCatalogTrashPage = { pages: [firstPage, secondPage], cursor: null };
  hooks.values = [{ page: old, stamp: "1" }];
  const first = trashed("c", "Latest");
  const load = vi.fn(async (cursor: MobileCatalogTrashPage["cursor"]) =>
    cursor ? { pages: [secondPage], cursor: null } : { pages: [first], cursor: firstCursor },
  );
  const view = TrashView({ ...props, stamp: "2", load });
  expect(elements(view).map(({ accessibilityLabel }) => accessibilityLabel)).toContain("Restore “Later”");
  for (const effect of hooks.effects) effect();
  await vi.waitFor(() => expect(hooks.values[0]).toMatchObject({ page: { pages: [first, secondPage] }, stamp: "2" }));
});

it.each(["light", "dark"] as const)("names the page and files in the destructive confirmation in %s mode", (scheme) => {
  const deletePermanently = vi.fn();
  const view = TrashView({ ...props, scheme, deletePermanently });
  const button = elements(view).find(({ accessibilityLabel }) => accessibilityLabel === "Permanently delete “Read me”");
  expect(button?.accessibilityRole).toBe("button");
  button?.onPress?.();
  expect(deletePermanently).not.toHaveBeenCalled();
  expect(hooks.alert).toHaveBeenLastCalledWith(
    "Delete permanently",
    "Permanently delete “Read me”, including nested pages, database rows, and their files? This cannot be undone.",
    [expect.objectContaining({ style: "cancel" }), expect.objectContaining({ style: "destructive", onPress: expect.any(Function) })],
  );
  hooks.alert.mock.lastCall?.[2][1].onPress();
  expect(deletePermanently).toHaveBeenCalledExactlyOnceWith(firstPage);
});

it("keeps a pending delete visible and suppresses both destructive and restore controls", () => {
  const view = TrashView({ ...props, trash: { pages: [], more: false }, deleting: [firstPage], deletePermanently: vi.fn() });
  const contents = elements(view);
  expect(contents.some(({ children }) => Children.toArray(children).includes("Read me"))).toBe(true);
  expect(contents.some(({ children }) => children === t("mobilePageActions.sendingDelete"))).toBe(true);
  expect(contents.some(({ accessibilityRole }) => accessibilityRole === "button")).toBe(false);
});

it("hides controls for unadvertised permanent delete and hides receipt-confirmed rows even in stale remote pages", () => {
  expect(elements(TrashView(props)).some(({ accessibilityLabel }) => accessibilityLabel?.startsWith("Permanently"))).toBe(false);
  hooks.next = 0;
  hooks.values = [{ page: { pages: [firstPage], cursor: null }, stamp: "1" }];
  const contents = elements(TrashView({ ...props, deleted: [firstPage.id], deletePermanently: vi.fn() }));
  expect(contents.some(({ children }) => Children.toArray(children).includes("Read me"))).toBe(false);
});

it("names the offline timing and irreversibility before offering a cancellable delete", () => {
  const confirm = vi.fn();
  const cancel = vi.fn();
  const offline = { ...props, online: false, deletePermanently: confirm };
  elements(TrashView(offline))
    .find(({ accessibilityLabel }) => accessibilityLabel === "Permanently delete “Read me”")
    ?.onPress?.();
  expect(hooks.alert.mock.lastCall?.[1]).toBe(
    "When this iPad reconnects, it will permanently delete “Read me”, including nested pages, database rows, and their files. This cannot be undone.",
  );
  expect(confirm).not.toHaveBeenCalled();
  hooks.next = 0;
  const queued = elements(TrashView({ ...offline, deleting: [firstPage], cancellable: [firstPage.id], cancelDelete: cancel }));
  queued.find(({ accessibilityLabel }) => accessibilityLabel === "Cancel deleting “Read me”")?.onPress?.();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(firstPage.id);
  hooks.next = 0;
  const sent = elements(TrashView({ ...offline, deleting: [firstPage], cancelDelete: cancel }));
  expect(sent.some(({ accessibilityLabel }) => accessibilityLabel?.startsWith("Cancel deleting"))).toBe(false);
  expect(sent.some(({ children }) => children === t("mobilePageActions.sendingDelete"))).toBe(true);
});

it.each([
  ["sent", "mobilePageActions.deleteAlreadySent"],
  ["unavailable", "mobilePageActions.deleteCancelUnavailable"],
  ["cancelled", null],
] as const)("reports the actual delete cancellation result (%s)", async (result, message) => {
  hooks.alert.mockClear();
  const pending = elements(TrashView({
    ...props, deleting: [firstPage], cancellable: [firstPage.id], cancelDelete: async () => result,
  }));
  await pending.find(({ accessibilityLabel }) => accessibilityLabel === "Cancel deleting “Read me”")?.onPress?.();
  if (message) expect(hooks.alert).toHaveBeenCalledExactlyOnceWith(t(message));
  else expect(hooks.alert).not.toHaveBeenCalled();
});
