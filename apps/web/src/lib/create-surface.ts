import { t } from "@nibloft/shared";
import { canonicalJson, type OfflineSurfaceIdentity, type SurfaceCapabilities, type SurfacePageType } from "@nibloft/surface";
import { api, ApiError, apiWithSource, creationError, type CreatedRow } from "./api";
import { randomId } from "./browser";
import type { PageSummary } from "@nibloft/shared";

type Attempt = { key: string; incarnation: string; body: Record<string, unknown> & OfflineSurfaceIdentity };
const attempts = new Map<string, Attempt>();

function storedAttempt(key: string) {
  if (attempts.has(key)) return attempts.get(key);
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) return JSON.parse(saved) as Attempt;
  } catch {
    // When storage is unavailable, the open tab can still retry the identical request.
  }
}

function keepAttempt(key: string, attempt?: Attempt) {
  if (attempt) attempts.set(key, attempt);
  else attempts.delete(key);
  try {
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
    else sessionStorage.removeItem(key);
  } catch {
    // The attempt is also kept in this tab's memory.
  }
}

export async function createSurface(
  accountId: string,
  type: SurfacePageType,
  route: "/pages" | `/databases/${string}/rows`,
  destination: string,
  body: Record<string, unknown>,
  isActive: () => boolean,
): Promise<string> {
  const localKey = `nibloft-surface-create:${JSON.stringify([accountId, route, destination, type])}`;
  let attempt: Attempt | undefined;
  try {
    const session = await apiWithSource<{ user: { id: string } }>("/auth/me");
    if (session.fromOffline) throw new ApiError(0, "offline", "");
    if (session.data.user.id !== accountId || !isActive()) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
    attempt = storedAttempt(localKey);
    if (attempt) {
      const { id, pageType, initialSheetId } = attempt.body;
      const requested = JSON.parse(JSON.stringify({ ...body, id, pageType, initialSheetId }));
      if (canonicalJson(requested) !== canonicalJson(JSON.parse(JSON.stringify(attempt.body)))) attempt = undefined;
    }
    if (!attempt) {
      const { data, fromOffline } = await apiWithSource<{ surfaceSync?: SurfaceCapabilities }>("/capabilities");
      if (fromOffline) throw new ApiError(0, "offline", "");
      const sync = data.surfaceSync;
      if (sync?.schemaVersion !== 1 || !/^[0-9a-f]{32}$/.test(sync.incarnation))
        throw new ApiError(409, "surface_create_unavailable", t("surfaceSync.creationUnavailable"));
      const id = randomId();
      const identity: OfflineSurfaceIdentity = type === "notebook" ? { pageType: type, id, initialSheetId: randomId() } : { pageType: type, id };
      attempt = { key: randomId(), incarnation: sync.incarnation, body: { ...body, ...identity } };
    }
    if (!isActive()) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
    keepAttempt(localKey, attempt);
    const result = await api<{ page: PageSummary } | CreatedRow>(route, {
      method: "POST",
      body: attempt.body,
      idempotencyKey: attempt.key,
      syncIncarnation: attempt.incarnation,
    });
    keepAttempt(localKey);
    if (!isActive()) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
    return "page" in result ? result.page.id : result.row.id;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "stale_epoch") {
      // The server was restored from a backup. An attempt made before may have created the page there: find it by
      // its id rather than create again; otherwise the next try is a new request under the current incarnation.
      if (attempt) {
        const found = await api<{ page: { id: string } }>(`/pages/${encodeURIComponent(attempt.body.id)}`).catch(() => null);
        if (found?.page.id === attempt.body.id && isActive()) {
          keepAttempt(localKey);
          return attempt.body.id;
        }
      }
      keepAttempt(localKey);
    } else if (error.status !== 0 && error.status < 500 && ![401, 403, 404, 429].includes(error.status)) keepAttempt(localKey);
    throw creationError(error);
  }
}
