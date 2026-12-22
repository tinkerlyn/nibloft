/** Callers supply SQL expressions from their own queries. */
export const localTeamSharesOnlySql = (workspace: string, user: string) => `EXISTS (
  SELECT 1 FROM workspace_ownership wo
  LEFT JOIN team_access_revocations revoked ON revoked.team_id = wo.team_id AND revoked.user_id = ${user}
  WHERE wo.workspace_id = ${workspace} AND (wo.team_grants_only = 1 OR revoked.user_id IS NOT NULL)
)`;

/** A foreign ancestor cannot open a grant-restricted workspace or restore revoked access. */
export const inheritedTeamShareAllowedSql = (target: string, source: string, user: string, localOnly: string) =>
  `(${target} = ${source} OR (NOT ${localOnly} AND NOT ${localTeamSharesOnlySql(target, user)}))`;
