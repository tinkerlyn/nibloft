import { atLeast, canEditPageTitle, t, type DatabaseProperty, type PageDetail, type PageRole } from "@nibloft/shared";
import { verifyDraftAccess } from "../lib/draft-access";
import { hasAuthorizationSession } from "../lib/offline-authorization";
import { ApiError, beginApiOperation } from "../lib/api";

export interface FileCellDestination {
  databaseId: string;
  propertyId: string;
}

async function live<T>(path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const onError = beginApiOperation(path, "GET");
  const response = await fetch(`/api${path}?upload-access=1`, { credentials: "same-origin", cache: "no-store", redirect: "error", signal });
  if (response.headers.has("x-nibloft-offline")) throw new ApiError(0, "offline", t("offline.unavailable"));
  const body = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok) throw onError(response.status, body, response.headers.get("retry-after"));
  return body as T;
}

export async function uploadAuthority(owner: string, pageId: string, cell: FileCellDestination | undefined, signal: AbortSignal) {
  const probe = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  async function checkAccount() {
    const session = await live<{ user?: { id: string } }>("/auth/me", probe);
    if (session?.user?.id !== owner) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
  }
  await checkAccount();
  if (hasAuthorizationSession()) await verifyDraftAccess(owner, pageId, true, probe);

  const id = encodeURIComponent(pageId);
  const detail = await live<{ page?: PageDetail }>(`/pages/${id}`, probe);
  const page = detail?.page;
  const forbidden = () => new ApiError(403, "forbidden", t("error.forbidden"));
  if (page?.id !== pageId || !page.workspaceId || page.locked !== false || !canEditPageTitle(page)) throw forbidden();

  if (cell) {
    // The row may be shared directly and the database lock only protects its schema.
    if (page.kind !== "row" || page.parentId !== cell.databaseId) throw forbidden();
    const row = await live<{ row?: { id: string }; role: PageRole; properties?: DatabaseProperty[] }>(
      `/databases/${encodeURIComponent(cell.databaseId)}/rows/${id}`,
      probe,
    );
    if (row?.row?.id !== pageId || !atLeast(row.role, "editor") || !row.properties?.some((prop) => prop.id === cell.propertyId && prop.type === "file"))
      throw forbidden();
  }

  // The discovery identity distinguishes a replacement server at the same origin. Older servers
  // can still accept normal uploads, with a session-only fallback if they refuse one.
  const instance = await live<{ instanceId?: string }>("/mobile/discovery", AbortSignal.any([signal, AbortSignal.timeout(2_000)])).catch(() => null);
  // The access and instance reads can outlive a session changed outside this tab.
  await checkAccount();
  const instanceId = typeof instance?.instanceId === "string" && /^[a-f0-9]{32}$/.test(instance.instanceId) ? instance.instanceId : null;
  return { instanceId, workspaceId: page.workspaceId };
}
