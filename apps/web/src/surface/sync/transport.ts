import { mayUseDraft, verifyDraftAccess } from "../../lib/draft-access";
import { hasAuthorizationSession } from "../../lib/offline-authorization";
import type { SurfaceItemsPage, SurfaceOperation, SurfaceOpsResponse } from "@nibloft/surface";
import type { Manifest } from "./model";

export class SurfaceHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

export interface SurfaceTransport {
  verify(accountId: string, signal: AbortSignal): Promise<void>;
  manifest(etag: string | undefined, signal: AbortSignal): Promise<{ data: Manifest | null; etag?: string }>;
  items(id: string, query: URLSearchParams, signal: AbortSignal): Promise<SurfaceItemsPage>;
  send(operations: SurfaceOperation[], signal: AbortSignal): Promise<SurfaceOpsResponse>;
}

export function httpSurfaceTransport(pageId: string, token?: string): SurfaceTransport {
  const page = encodeURIComponent(pageId);
  const path = token === undefined ? `/api/pages/${page}/surface` : `/api/public/${encodeURIComponent(token)}/pages/${page}/surface`;

  let verifiedAccount: string | undefined;

  async function request(url: string, signal: AbortSignal, init?: RequestInit) {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    });
    if (response.headers.has("x-nibloft-offline")) throw new SurfaceHttpError(0, "offline");
    if (response.ok || response.status === 304) return response;
    const body: Record<string, unknown> = await response.json().catch(() => ({}));
    const retry = response.headers.get("retry-after");
    const retryAfter = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now())) : undefined;
    throw new SurfaceHttpError(response.status, typeof body.error === "string" ? body.error : "request_error", body, retryAfter);
  }

  return {
    async verify(accountId, signal) {
      const { user } = (await (await request("/api/auth/me", signal)).json()) as { user?: { id: string } };
      if (user?.id !== accountId) throw new SurfaceHttpError(401, "unauthorized");
      verifiedAccount = accountId;
    },
    async manifest(etag, signal) {
      const answer = await request(path, signal, { headers: etag ? { "If-None-Match": etag } : undefined });
      return { data: answer.status === 304 ? null : await answer.json(), etag: answer.headers.get("etag") ?? etag };
    },
    async items(id, query, signal) {
      return (await request(`${path}/scopes/${encodeURIComponent(id)}/items?${query}`, signal)).json();
    },
    async send(operations, signal) {
      if (token !== undefined) throw new SurfaceHttpError(403, "forbidden");
      if (hasAuthorizationSession()) {
        if (!verifiedAccount || !mayUseDraft(pageId)) throw new SurfaceHttpError(0, "offline_access_locked");
        try {
          await verifyDraftAccess(verifiedAccount, pageId, true, signal);
        } catch {
          throw new SurfaceHttpError(0, "offline_access_locked");
        }
        if (!mayUseDraft(pageId)) throw new SurfaceHttpError(0, "offline_access_locked");
      }
      return (
        await request(`${path}/ops`, signal, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operations }),
        })
      ).json();
    },
  };
}
