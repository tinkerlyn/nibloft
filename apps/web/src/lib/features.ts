/**
 * Which features are on in which space ("Features for spaces" in docs/PLUGINS.md), as the list of spaces last said
 * (`useWorkspaces`). For code outside React: a component reads `features` of the space itself, and is drawn again with it.
 */
let on: ReadonlyMap<string, readonly string[]> | undefined;

export function setSpaceFeatures(spaces: readonly { id: string; features?: string[] }[]) {
  on = new Map(spaces.map(({ id, features = [] }) => [id, features]));
}

/** Undefined: not known yet. */
export const featureOn = (feature: string, workspaceId: string): boolean | undefined => on && !!on.get(workspaceId)?.includes(feature);

export const featureOnAnywhere = (feature: string) => !!on && [...on.values()].some((features) => features.includes(feature));
