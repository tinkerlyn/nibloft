import type { DiscoveryPage } from "./replica";

const sharedWithMe = "\0shared-with-me";

/** Pages may have a workspace ID without a grant to read that workspace's name. */
export function groupLibrarySpaces<T extends Pick<DiscoveryPage, "workspaceId" | "workspaceKind">>(
  pages: readonly T[],
): (Omit<T, "workspaceId"> & { workspaceId: string })[] {
  return pages.map((page) => (page.workspaceKind === null ? { ...page, workspaceId: sharedWithMe } : page));
}
