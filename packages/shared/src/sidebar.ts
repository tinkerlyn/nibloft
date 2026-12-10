import { z } from "zod";
import type { WorkspaceSummary } from "./workspaces.js";

/** Items of the sidebar a person may hide (My account › Appearance). The account and administration links always stay. */
export const SIDEBAR_ITEMS = ["search", "capture", "home", "reminders", "tasks", "library", "graph", "favorites", "shared", "newSpace", "trash"] as const;
const pluginSidebarItem = z.custom<`plugin:${string}`>((value) => typeof value === "string" && /^plugin:[a-z][a-z0-9_]{1,39}$/.test(value));
const sidebarItem = z.union([z.enum(SIDEBAR_ITEMS), pluginSidebarItem]);
export type SidebarItem = z.infer<typeof sidebarItem>;

export const isSidebarItem = (value: string): value is SidebarItem => sidebarItem.safeParse(value).success;

/** PUT /api/auth/me/sidebar: the items to hide, all others shown. */
export const sidebarInput = z.object({ hidden: z.array(sidebarItem).max(50) }).strict();
export type SidebarInput = z.infer<typeof sidebarInput>;

/** Spaces a page can be taken out of, or put into: those where one can add pages. */
export const canOrganise = (ws: WorkspaceSummary | undefined) => ws?.role === "owner" || ws?.role === "editor";
