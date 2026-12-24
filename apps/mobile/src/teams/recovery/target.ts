import { record } from "../../connection/errors";
import { mobileCatalogRevisionsSchema, mobileCatalogSnapshotSchema } from "../../reuse/contracts";
import { recoveryUnavailable, type RecoveryClient } from "./client";
import type { InkTarget } from "./journal";

/** A page editor may lack the location revision (moving pages requires full access). */
async function confirmCatalogLocation(api: RecoveryClient, pageId: string, workspaceId: string, incarnation: string, kind: "page" | "database") {
  let cursor: string | null = null;
  // Bound this fallback for unusually large catalogs. A partial read without the page proves nothing.
  for (let page = 0; page < 8; page++) {
    const query = new URLSearchParams({ limit: "200" });
    if (cursor) query.set("cursor", cursor);
    const { data } = await api.send("/catalog/snapshot?" + query, { maxResponseBytes: 512 * 1024 });
    const batch = mobileCatalogSnapshotSchema.parse(data);
    if (batch.watermark.incarnation !== incarnation) break;
    const frame = batch.entries.find((entry) => entry.type === "page" && entry.id === pageId);
    if (frame?.type === "page") {
      if (frame.workspaceId === workspaceId && frame.kind === kind && (frame.role === "editor" || frame.role === "full")) return;
      break;
    }
    cursor = batch.nextCursor;
    if (!cursor) break;
  }
  throw recoveryUnavailable();
}

export async function confirmRecoveryLocation(
  api: RecoveryClient, pageId: string, workspaceId: string, generation: string, kind: "page" | "database",
) {
  const { data } = await api.send("/catalog/revisions", { method: "POST", body: { ids: [pageId] } });
  const { incarnation, pages } = mobileCatalogRevisionsSchema.parse(data);
  const page = pages.find(({ id }) => id === pageId);
  if (incarnation !== generation || !page?.fields.title) throw recoveryUnavailable();
  if (!page.fields.location) await confirmCatalogLocation(api, pageId, workspaceId, incarnation, kind);
  else if (page.fields.location.value.workspaceId !== workspaceId) throw recoveryUnavailable();
}

export async function confirmTarget(api: RecoveryClient, pageId: string, workspaceId: string, target: InkTarget, probeId: string) {
  const { incarnation } = target;
  await confirmRecoveryLocation(api, pageId, workspaceId, incarnation, "page");
  if (target.kind === "surface") {
    const { data: manifest } = await api.send("/surfaces/" + encodeURIComponent(pageId) + "/manifest");
    const { pageId: observed, epoch, actions, scopes, schemaVersion } = record(manifest);
    if (
      observed !== pageId ||
      schemaVersion !== 1 ||
      record(actions).edit !== true ||
      record(epoch).incarnation !== target.incarnation ||
      record(epoch).generation !== target.generation ||
      !Array.isArray(scopes) ||
      !scopes.some((scope: unknown) => record(scope).id === target.scope && record(scope).deletedAt === null)
    )
      throw recoveryUnavailable();
  } else {
    const query = new URLSearchParams({ pageId, incarnation, annotationId: probeId });
    const { data: annotation } = await api.send("/annotations?" + query);
    const { status, file, incarnation: observed, annotation: found } = record(annotation);
    if (status !== "annotation" || observed !== incarnation || found !== null || record(file).id !== target.fileId || record(file).sha256 !== target.sha256)
      throw recoveryUnavailable();
  }
}
