import { atLeast, type FavoriteView, type FileInfo, type LinkedPages, type PageDetail, type PageRole, type SyncedBlockInfo } from "@nibloft/shared";
import { matchPolicyPrincipal, resolveWorkspacePolicy, waitForAccountPolicy } from "./client-policy";
import {
  accountAuthorization,
  hasAuthorizationSession,
  hasPageAccessLoss,
  hasPageEditLoss,
  isLegacyAuthorization,
  lossGeneration,
  mayServeLegacyAssets,
  mayServeLegacyPageAsset,
  mayUseLegacyPage,
  pageAuthorization,
  recordCachedPageAuthorization,
  recordPageAuthorization,
  workspaceAuthorization,
  wouldTakeAccess,
} from "./offline-authorization";
import { ROW_PATH } from "./offline-journal";

const workspacePath = /^\/workspaces\/([^/?#]+)/;
const pagePath = /^\/pages\/([^/?#]+)(?=[/?#]|$)/;
const filePath = /^\/attachments\/([^/?#]+)/;
export const attachmentInfoPath = /^\/attachments\/([^/?#]+)\/info(?:\?|$)/;
const ATTACHMENT = /^attachment:/;
export const attachmentAccessId = (id: string) => `attachment:${id}`;
const blockPath = /^\/synced-blocks\/([^/?#]+)/;
const databasePath = /^\/databases\/([^/?#]+)/;
const linkedPagesPath = /^\/pages\/[^/?#]+(?:\/comments)?\/links(?:\?|$)/;
const pageDetailPath = /^\/pages\/([^/?#]+)(?:\?|$)/;
const accountData = /^\/(?:me\/reader-settings|home|plugins|users|groups)(?:[/?#]|$)/;
const pageLists = new Set(["/favorites", "/pages/shared"]);
/** Reads that `admitPage` checks, by the account their answer is for and the policy of the page's space. */
export const admitsPage = (path: string) => pageDetailPath.test(path) || attachmentInfoPath.test(path);
const files = new Map<string, { pageId: string; workspaceId: string }>();
let mappedGeneration: string | undefined;

function resetMappings() {
  const generation = lossGeneration();
  if (mappedGeneration === generation) return;
  mappedGeneration = generation;
  files.clear();
}

/** The pages, databases, synced blocks and files a request is for: its answer is void once one of them is lost. */
export function resourcesOf(path: string) {
  const row = ROW_PATH.exec(path);
  return row ? [row[1], row[2]] : [pageFor(path)];
}

/** Whether an answer names one of these resources. */
export function mentions(data: unknown, ids: readonly string[]) {
  if (!ids.length || !data) return false;
  let text: string;
  try {
    text = JSON.stringify(data) ?? "";
  } catch {
    return true;
  }
  return ids.some((id) => text.includes(JSON.stringify(id.replace(ATTACHMENT, ""))));
}

function pageFor(path: string) {
  const file = filePath.exec(path);
  if (file) return attachmentAccessId(file[1]!);
  return ROW_PATH.exec(path)?.[2] ?? pagePath.exec(path)?.[1] ?? databasePath.exec(path)?.[1] ?? blockPath.exec(path)?.[1];
}

export function mayServeOfflineAsset(accountId: string, path: string) {
  // Observe revocation before consulting the metadata kept by this tab.
  const legacy = mayServeLegacyAssets(accountId);
  resetMappings();
  const file = filePath.exec(path)?.[1];
  const scope = file && files.get(file);
  return file && scope && !hasPageAccessLoss(scope.pageId) ? mayServeLegacyPageAsset(accountId, attachmentAccessId(file), scope.workspaceId) : legacy;
}

function mapFile(path: string, data: unknown) {
  const file = attachmentInfoPath.exec(path);
  if (!file) return;
  const info = data as FileInfo;
  if (info?.page?.id && info.workspace?.id) files.set(file[1]!, { pageId: info.page.id, workspaceId: info.workspace.id });
}

/** Apply the current scope before cached metadata can enter the React query cache. */
export function offlineResponse(path: string, data: unknown): { data: unknown } | undefined {
  if (path === "/auth/me" || path === "/setup") return { data };
  resetMappings();
  const page = pageFor(path);
  const file = filePath.exec(path);
  const fileInfo = file && attachmentInfoPath.test(path);
  if (file && !fileInfo) {
    const mapped = files.get(file[1]!);
    if (mapped ? hasPageAccessLoss(mapped.pageId) : !pageAuthorization(page!, false, true)) return;
  }
  const related = data as { page?: PageDetail; block?: SyncedBlockInfo; row?: { id?: string }; database?: { rows?: { id: string }[] } } | null;
  if ([page, related?.page?.id, related?.block?.host?.id, related?.row?.id].some((id) => id && hasPageAccessLoss(id))) return;
  const detail = related?.block ?? related?.page;
  const cachedEdit = fileInfo ? (data as FileInfo | null)?.permissions?.canAnnotate : detail?.role && atLeast(detail.role, "editor") && !detail.locked;
  const links = !!page && linkedPagesPath.test(path);
  if (page && !links && hasPageEditLoss(page) && cachedEdit !== false) return;
  if (Array.isArray(related?.database?.rows)) {
    data = { ...related, database: { ...related.database, rows: related.database.rows.filter(({ id }) => !hasPageAccessLoss(id)) } };
  }
  if (links) {
    // A page lost since keeps its place in the text, without its title or anything else of it.
    const { pages, unavailable, items = {} } = data as LinkedPages;
    const lost = pages.filter(({ id }) => hasPageAccessLoss(id)).map(({ id }) => id);
    if (lost.length)
      data = {
        pages: pages.filter(({ id }) => !lost.includes(id)),
        unavailable: [...unavailable, ...lost],
        items: Object.fromEntries(Object.entries(items).filter(([id]) => !lost.includes(id))),
      } satisfies LinkedPages;
  }
  const legacy = isLegacyAuthorization();
  if (!legacy && accountAuthorization() !== "bounded") return;
  const allowedWorkspace = (id: string) => workspaceAuthorization(id) === (legacy ? "legacy" : "bounded");
  const workspace = workspacePath.exec(path)?.[1];
  if (workspace && !allowedWorkspace(workspace)) return;
  if (workspace && !path.includes("/pages")) return { data };
  // A view is listed while its database may be shown, and one of a linked view while its page may be too.
  if (path === "/favorite-views") {
    const shown = (id: string, workspaceId: string) => !hasPageAccessLoss(id) && (legacy ? mayUseLegacyPage(id, workspaceId) : pageAuthorization(id, false, true));
    const { views = [] } = (data ?? {}) as { views?: FavoriteView[] };
    return { data: { views: views.filter(({ database, page }) => [database, page].every((place) => !place || shown(place.id, place.workspaceId))) } };
  }
  if (workspace || pageLists.has(path)) {
    const list = data as { pages?: { id: string; workspaceId?: string }[] } | null;
    return {
      data: {
        pages:
          list?.pages?.filter(
            ({ id, workspaceId }) =>
              !hasPageAccessLoss(id) && (!!workspace || (legacy ? mayUseLegacyPage(id, workspaceId) : pageAuthorization(id, false, true))),
          ) ?? [],
      },
    };
  }
  if (path === "/workspaces") {
    const list = data as { workspaces?: { id: string }[] } | null;
    return { data: { workspaces: list?.workspaces?.filter(({ id }) => allowedWorkspace(id)) ?? [] } };
  }
  if (accountData.test(path) && (!legacy || path !== "/home")) return { data };
  const scope = data as { page?: { workspaceId?: string }; workspace?: { id?: string } } | null;
  const workspaceId = scope?.page?.workspaceId ?? scope?.workspace?.id;
  if (legacy && mayUseLegacyPage(page ?? related?.page?.id ?? "", workspaceId)) {
    if (page && related?.page?.id === page && workspaceId && related.page.role) {
      const canWrite = atLeast(related.page.role, "editor");
      recordCachedPageAuthorization(page, workspaceId, canWrite && !related.page.locked, canWrite && related.page.locked);
    }
    if (page && workspaceId && fileInfo) {
      recordCachedPageAuthorization(page, workspaceId, cachedEdit === true);
    }
    mapFile(path, data);
    return { data };
  }
  if (page && pageAuthorization(page, false, true, workspaceId)) return { data };
}

/** Whether an answer still counts as it did when it was asked for: for reading, or also for editing. */
type StillCurrent = (editing?: boolean) => boolean;

/**
 * A policy response is paired with live resource access before any local editor is opened. `account`: the one the answer
 * about the page was made for (answeredAccount).
 */
export async function admitPage(
  id: string,
  workspaceId: string,
  editable: boolean,
  stillCurrent: StillCurrent,
  account: string | null,
  refresh = false,
  canUnlock?: boolean,
) {
  await waitForAccountPolicy();
  if (!stillCurrent() || !(await matchPolicyPrincipal(account))) return false;
  await resolveWorkspacePolicy(workspaceId, refresh);
  return stillCurrent(editable) && recordPageAuthorization(id, workspaceId, editable, canUnlock);
}

/** `unseen`: while it holds, nobody opened this (lib/prefetch.ts): it is only admitted where that takes nothing away. */
export async function admitLiveResource(
  path: string,
  data: unknown,
  stillCurrent: StillCurrent,
  readPage: (id: string) => Promise<PageDetail | undefined>,
  account: string | null,
  unseen?: () => boolean,
) {
  if (!hasAuthorizationSession() || !data || typeof data !== "object") return true;
  const requestedPage = pageDetailPath.exec(path)?.[1];
  const page = requestedPage && (data as { page?: PageDetail }).page;
  if (page && page.id === requestedPage && page.workspaceId) {
    const canWrite = atLeast(page.role, "editor");
    if (unseen?.() && wouldTakeAccess(page.id, page.workspaceId, canWrite)) return false;
    return admitPage(page.id, page.workspaceId, canWrite && !page.locked, stillCurrent, account, false, canWrite && page.locked);
  }
  const workspace = workspacePath.exec(path)?.[1];
  if (workspace) {
    await waitForAccountPolicy();
    if (!stillCurrent()) return false;
    await resolveWorkspacePolicy(workspace, workspaceAuthorization(workspace) === "unavailable");
    return stillCurrent() && ["bounded", "legacy", "online"].includes(workspaceAuthorization(workspace));
  }
  const file = attachmentInfoPath.exec(path);
  if (file) {
    const info = data as FileInfo;
    if (!info.page?.id || !info.workspace?.id || info.file?.id !== file[1]) return false;
    const canAnnotate = info.permissions?.canAnnotate === true;
    // Who may comment on the page annotates its files, unless the page is locked.
    const locked = !canAnnotate && atLeast(info.permissions?.role as PageRole | undefined, "commenter");
    if (unseen?.() && wouldTakeAccess(attachmentAccessId(file[1]!), info.workspace.id, canAnnotate || locked)) return false;
    if (!(await admitPage(attachmentAccessId(file[1]!), info.workspace.id, canAnnotate, stillCurrent, account, false, locked))) return false;
    resetMappings();
    mapFile(path, data);
  }
  const block = /^\/synced-blocks\/([^/?#]+)(?:\?|$)/.exec(path);
  if (block) {
    const info = (data as { block?: SyncedBlockInfo }).block;
    if (!info || info.id !== block[1]) return false;
    const detail = await readPage(info.id);
    if (!detail?.workspaceId || !stillCurrent()) return false;
    if (atLeast(info.role, "editor") && !info.locked && (!atLeast(detail.role, "editor") || detail.locked)) return false;
  }
  const row = ROW_PATH.exec(path);
  if (row) {
    const detail = await readPage(row[2]!);
    if (detail?.id !== row[2] || detail?.parentId !== row[1] || !stillCurrent()) return false;
  }
  return stillCurrent();
}
