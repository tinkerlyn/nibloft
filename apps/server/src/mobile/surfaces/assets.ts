/**
 * The attachment owner is the page or row. Surface schema 1 has no attachment-bearing
 * items. Opaque item payloads are never a source of attachment identities.
 */
export interface SurfaceAssetReferences {
  pageId: string;
  attachmentIds: [] | null;
}

export function surfaceAssetReferences(pageId: string, schemaVersion: number): SurfaceAssetReferences {
  return { pageId, attachmentIds: schemaVersion === 1 ? [] : null };
}
