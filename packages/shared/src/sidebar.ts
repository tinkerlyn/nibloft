import { z } from "zod";
import { atLeast, type PageKind, type PageRole } from "./pages.js";
import type { WorkspaceSummary } from "./workspaces.js";

/** Items of the sidebar a person may hide (My account › Appearance). The account and administration links always stay. */
export const SIDEBAR_ITEMS = [
  "search",
  "capture",
  "home",
  "reminders",
  "tasks",
  "library",
  "graph",
  "favorites",
  "shared",
  "newSpace",
  "trash",
] as const;
const pluginSidebarItem = z.custom<`plugin:${string}`>((value) => typeof value === "string" && /^plugin:[a-z][a-z0-9_]{1,39}$/.test(value));
const sidebarItem = z.union([z.enum(SIDEBAR_ITEMS), pluginSidebarItem]);
export type SidebarItem = z.infer<typeof sidebarItem>;

export const isSidebarItem = (value: string): value is SidebarItem => sidebarItem.safeParse(value).success;

/** PUT /api/auth/me/sidebar: the items to hide, all others shown. */
export const sidebarInput = z.object({ hidden: z.array(z.union([sidebarItem, z.literal("inbox")])).max(50).transform((items) => items.filter(isSidebarItem)) }).strict();
export type SidebarInput = z.infer<typeof sidebarInput>;

/** Spaces a page can be taken out of, or put into: those where one can add pages. */
export const canOrganise = (ws: WorkspaceSummary | undefined) => ws?.role === "owner" || ws?.role === "editor";

/** The lifecycle entries of the web sidebar's page menu, in display order. */
export function sidebarPageMenuActions({ editable, duplicate, move, imports }: { editable: boolean; duplicate: boolean; move: boolean; imports: boolean }) {
  return [
    "favorite",
    "copy",
    ...(editable && duplicate ? (["duplicate"] as const) : []),
    ...(editable ? (["rename"] as const) : []),
    ...(move ? (["move"] as const) : []),
    ...(editable && imports ? (["import"] as const) : []),
    ...(editable ? (["trash"] as const) : []),
  ] as const;
}

export const canMovePage = (kind: PageKind, role: PageRole | null | undefined) => role === "full" && (kind === "page" || kind === "database");
export const canEditPageTitle = (page: { role: PageRole; locked?: boolean }) => !page.locked && atLeast(page.role, "editor");
