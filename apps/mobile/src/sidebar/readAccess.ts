import type { DownloadFrame } from "../downloads/model";
import type { PageTree } from "../sync/view";

// The account workspace has no space frame. Its actual shortcut grants permit
// reading these pages offline, without establishing a signed member role.
export function shortcutGrants(sidebar: PageTree["sidebar"], pages: ReadonlyMap<string, DownloadFrame>, guest?: boolean, current = pages) {
  function granted(id?: string | null) {
    const page = id && pages.get(id);
    return !guest && page && !page.retentionOnly && current.get(page.id)?.workspaceId === page.workspaceId ? page : undefined;
  }
  return { home: granted(sidebar?.homePageId), inbox: granted(sidebar?.inboxPageId) };
}
