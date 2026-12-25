/** Keep the native entry out of normal runs and release bundles pending storefront review. */
export function inferenceTestEnabled(development: boolean, optIn: string | undefined) {
  return development && optIn === "1";
}

export function inferenceScope(
  account: string,
  authorization: number,
  page: { id: string; workspaceId: string; role: string; locked?: boolean; tree?: { sharedGrant: string | null } | null } | undefined,
  workspaceRole: string | undefined,
  eligible: boolean,
) {
  if (!eligible || !page || page.locked) return undefined;
  return JSON.stringify([account, authorization, page.id, page.workspaceId, page.role, workspaceRole, page.tree?.sharedGrant]);
}
