import { queryOptions } from "@tanstack/react-query";
import type { FileBody, MessageKey, PageBody, PageDetail } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";

export const pageBodyQuery = ({ id, role }: Pick<PageDetail, "id" | "role">) =>
  queryOptions({ queryKey: ["page", id, "body", role], queryFn: () => api<PageBody>(`/pages/${id}/body`), retry: false });

export function isFileBody(body: PageBody): body is FileBody {
  return body.pageType === "file" && body.schemaVersion === 1 && "attachmentId" in body && body.revision === 1;
}

/** What a File page says when its PDF can't be shown. */
export function fileFailureMessage({ offline, error, body }: { offline: boolean; error: unknown; body?: FileBody }): MessageKey {
  if (offline) return "offline.unavailable";
  if (error instanceof ApiError && [403, 404].includes(error.status)) return "reader.notFound";
  // The server has the page but not its original (a missing object, a broken body mapping).
  if ((body && !body.actions.includes("download")) || (error instanceof ApiError && error.code === "file_body_unavailable"))
    return "pageType.originalUnavailable";
  return "reader.loadFailed";
}
