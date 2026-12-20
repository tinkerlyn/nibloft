import type { AnnotationColor } from "../../reuse/content";

/** `comment`: kept for text marks (their note); ink rows are stored without it, as before. */
export type StoredAnnotation = { id: string; kind: string; color: AnnotationColor; anchor: unknown; rev: number; page: number; comment?: string | null };

/**
 * The row stored in `file_ink_annotations`, for every writer (the File ink engine and the PDF download): ink exactly as
 * builds before text marks stored it, text marks with their note, so that they can be shown without reading them again.
 * Both writers must produce the same bytes for the same annotation: the download compares rows a foreground read wrote.
 */
export function storedValue({ id, kind, color, anchor, rev, page, comment }: StoredAnnotation) {
  return kind === "ink" ? { id, kind, color, anchor, rev, page } : { id, kind, color, anchor, rev, page, comment: comment ?? null };
}
