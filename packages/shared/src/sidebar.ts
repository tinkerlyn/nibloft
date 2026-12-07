import { z } from "zod";

/** Items of the sidebar a person may hide (My account › Appearance). The account and administration links always stay. */
export const SIDEBAR_ITEMS = ["search", "capture", "home", "reminders", "tasks", "library", "graph", "favorites", "shared", "newSpace", "trash"] as const;
export type SidebarItem = (typeof SIDEBAR_ITEMS)[number];

/** PUT /api/auth/me/sidebar: the items to hide, all others shown. */
export const sidebarInput = z.object({ hidden: z.array(z.enum(SIDEBAR_ITEMS)).max(SIDEBAR_ITEMS.length) }).strict();
export type SidebarInput = z.infer<typeof sidebarInput>;
