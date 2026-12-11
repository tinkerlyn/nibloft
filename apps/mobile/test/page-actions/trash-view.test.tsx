import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TrashView } from "../../src/page-actions/TrashView";
import type { MobileCatalogTrashPage, MobileCatalogTrashedPage } from "../../src/reuse/contracts";
import { tIn } from "../../src/reuse/i18n";
import type { Translate } from "../../src/sidebar/model";

const hooks = vi.hoisted(() => ({ values: [] as unknown[], next: 0, effects: [] as (() => unknown)[] }));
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
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));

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
