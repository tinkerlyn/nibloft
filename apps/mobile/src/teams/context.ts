import type { Team } from "./client";
import type { TeamContext } from "./discovery";

/** A display filter over a catalog. Workspace roles and access always come from the catalog. */
export function teamWorkspaceFilter(context: TeamContext, teams: readonly Team[] = []) {
  if (context === "all") return () => true;
  const personal = context === "personal";
  const ids = new Set(personal ? teams.flatMap(({ workspaceIds }) => workspaceIds) : teams.find(({ id }) => context === `team:${id}`)?.workspaceIds);
  return (id: string) => (personal ? !ids.has(id) : ids.has(id));
}
