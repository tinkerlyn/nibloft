import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../connection/client";
import { ConnectionError, canRetry } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { storageChanged } from "../../policy/member-storage";
import type { SurfaceItemsPage, SurfaceManifest, SurfaceOpResult, SurfaceOpsResponse } from "../../reuse/surface";
import type { AnnotationOutcome, AnnotationReadPage, AnnotationTransport } from "./annotations";
import { ResyncRequired, SurfaceUnavailable, type SurfaceStorageRefusal, type SurfaceTransport } from "./surface";

type Pinned = Awaited<ReturnType<ConnectionClient["pinAccount"]>>;

function surfaceError(error: unknown): never {
  if (error instanceof ConnectionError) {
    if (error.code === "gone" && error.details.serverCode === "resync_required") throw new ResyncRequired("resync_required");
    if (["forbidden", "not_found", "guest_forbidden"].includes(error.details.serverCode ?? "")) throw error;
    if (error.code === "forbidden" || error.code === "locked") throw new SurfaceUnavailable("read_only");
    // The body is stored in a newer version than this app speaks (archive issue 96): never written to.
    if (error.details.status === 409 && error.details.serverCode === "unsupported_surface_version") throw new SurfaceUnavailable("unsupported");
    if (error.code === "throttled") throw new SurfaceUnavailable("throttled", error.details.retryAfterMs);
    if (canRetry(error)) throw new SurfaceUnavailable("offline", error.details.retryAfterMs);
    // A whole-request refusal is a verdict on what was sent only in the server's own words: its body limit
    // (app.ts) or its request validation (invalidSurfaceInput, parseBody). Anything else answering 400 or 413
    // (a proxy's page, another JSON shape, no body) may be passing or may refuse less than the server would.
    const { status, serverCode } = error.details;
    if (status === 413 && serverCode === "payload_too_large") throw new SurfaceUnavailable("too_large");
    if (status === 400 && serverCode === "invalid_input") throw new SurfaceUnavailable("rejected");
    if (status === 400 || status === 413) throw new SurfaceUnavailable("proxy");
  }
  throw error;
}

/** Device-session requests for the mobile surface and annotation routes. */
export function inkTransports(connection: ConnectionClient, identity: AccountIdentity, incarnation: () => Promise<string | undefined>) {
  let pin: Promise<Pinned> | undefined;
  const account = () =>
    (pin ??= connection.pinAccount(identity).catch((error: unknown) => {
      pin = undefined;
      throw error;
    }));
  const raw = async <T>(path: string, options: RequestOptions = {}) =>
    (await account()).request<T>(mobileApiPrefix + path, { maxResponseBytes: 8 * 1024 * 1024, ...options });
  async function request<T>(path: string, options: RequestOptions = {}) {
    try {
      return await raw<T>(path, options);
    } catch (error) {
      surfaceError(error);
    }
  }
  const page = (id: string) => `/surfaces/${encodeURIComponent(id)}`;

  const surfaces: SurfaceTransport = {
    async manifest(pageId, etag, beforeSend) {
      const response = await request<SurfaceManifest>(`${page(pageId)}/manifest`, { ifNoneMatch: etag ?? undefined, beforeSend });
      if (response.notModified) return { notModified: true };
      if (!response.data) throw new ConnectionError("malformed");
      return { notModified: false, manifest: response.data, etag: response.etag ?? null };
    },
    async items(pageId, scopeId, query, beforeSend) {
      const params = new URLSearchParams();
      if (query.next) params.set("next", query.next);
      else if (query.since !== undefined && query.epoch) {
        params.set("since", String(query.since));
        params.set("epoch", `${query.epoch.incarnation}.${query.epoch.generation}`);
      }
      const suffix = params.size ? `?${params}` : "";
      const response = await request<SurfaceItemsPage>(`${page(pageId)}/scopes/${encodeURIComponent(scopeId)}/items${suffix}`, { beforeSend });
      if (response.notModified || !response.data) throw new ConnectionError("malformed");
      return response.data;
    },
    async ops(pageId, operations, beforeSend): Promise<(SurfaceOpResult | SurfaceStorageRefusal)[]> {
      const response = await request<SurfaceOpsResponse>(`${page(pageId)}/ops`, {
        method: "POST",
        body: { operations },
        surfaceAccount: { accountId: identity.userId },
        timeoutMs: 30_000,
        beforeSend,
      });
      if (response.notModified || !response.data) throw new ConnectionError("malformed");
      const results: (SurfaceOpResult | SurfaceStorageRefusal)[] = response.data.results;
      // Figures on screen no longer hold. Strokes that were saved don't ask for them again.
      if (results.some((result) => result.outcome === "rejected" && result.error === "storage_limit")) storageChanged(identity);
      return results;
    },
  };

  const annotations: AnnotationTransport = {
    incarnation,
    async read(pageId, current, query, beforeSend) {
      const params = new URLSearchParams({ pageId, incarnation: current });
      if (query.next) params.set("next", query.next);
      else if (query.since) params.set("since", query.since);
      else if (query.annotationId) params.set("annotationId", query.annotationId);
      let response;
      try {
        response = await raw<AnnotationReadPage>(`/annotations?${params}`, { beforeSend });
      } catch (error) {
        // Read checkpoints are signed for the device session (the server's README), so after signing in again the
        // stored one is refused with 400 invalid_cursor. Start over with a full read, as after a pruned checkpoint.
        if ((query.since || query.next) && error instanceof ConnectionError && error.details.status === 400 && error.details.serverCode === "invalid_cursor")
          return { status: "reset", incarnation: current, reason: "invalid_cursor" };
        surfaceError(error);
      }
      if (response.notModified || !response.data) throw new ConnectionError("malformed");
      return response.data;
    },
    async write(pageId, current, file, commands, beforeSend): Promise<AnnotationOutcome[]> {
      const response = await request<{ incarnation: string; outcomes: AnnotationOutcome[] }>("/annotations/batch", {
        method: "POST",
        body: { pageId, incarnation: current, file, commands },
        timeoutMs: 30_000,
        beforeSend,
      });
      if (response.notModified || !response.data) throw new ConnectionError("malformed");
      return response.data.outcomes;
    },
  };
  return { surfaces, annotations };
}
