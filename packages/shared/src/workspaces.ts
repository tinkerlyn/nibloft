import { z } from "zod";
import type { AdminPluginInfo } from "./plugins.js";

/**
 * "shared": an ordinary space, which its owners rename, share and delete; the only kind the space lists show.
 * "account": the hidden space of one account, holding its home page, which nobody else can join.
 */
export const WORKSPACE_KINDS = ["shared", "account"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** owner: manages the workspace and its members. editor: full access to every page. */
export const WORKSPACE_ROLES = ["owner", "editor", "commenter", "viewer"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: WorkspaceKind;
  role: WorkspaceRole;
  /** An emoji, or "custom:<id>" for an uploaded image (like a page icon); shared by everyone in the space. */
  icon: string | null;
  /** Ids of the features that are on in it, if any ("Features for spaces" in docs/PLUGINS.md). */
  features?: string[];
}

/** A feature that the owner of a space can switch on there. */
export interface SpaceFeatureInfo extends Pick<AdminPluginInfo, "id" | "name" | "description" | "enabled" | "settings" | "values"> {
  /** False: the policy of who owns the space says no, whatever the switch says. */
  allowed: boolean;
  /** It shows titles of web links that not everybody may see where they come from, to all who can read the item: say so to who connects it. */
  privateLinkTitles?: true;
}

export interface WorkspaceMember {
  userId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
}

export const workspaceNameSchema = z.string().trim().min(1).max(100);
export const createWorkspaceInput = z.object({ name: workspaceNameSchema });
export const updateWorkspaceInput = z
  .object({ name: workspaceNameSchema.optional(), icon: z.string().max(64).nullable().optional() })
  .refine((v) => v.name !== undefined || v.icon !== undefined);
/** The user's own order of their spaces in the sidebar. */
export const reorderWorkspacesInput = z.object({ workspaceIds: z.array(z.string().min(1)).max(1000) });
export const setMemberInput = z.object({ userId: z.string().min(1), role: z.enum(WORKSPACE_ROLES) });
