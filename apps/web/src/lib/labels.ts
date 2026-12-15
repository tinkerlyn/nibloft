import { t, type PageRole, type WorkspaceRole } from "@nibloft/shared";

export const pageRoleLabel = (role: PageRole) =>
  ({ full: t("role.page.full"), editor: t("role.page.editor"), commenter: t("role.page.commenter"), viewer: t("role.page.viewer") })[role];

export const workspaceRoleLabel = (role: WorkspaceRole) =>
  ({ owner: t("role.workspace.owner"), editor: t("role.workspace.editor"), commenter: t("role.workspace.commenter"), viewer: t("role.workspace.viewer") })[role];
