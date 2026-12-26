import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AnnotationColor, AnnotationReferences, FileInfo, ReaderSettings, ReaderSettingsInput } from "@nibloft/shared";
import { api } from "./api";

/**
 * What the PDF reader asks the server, in the main bundle (the reader itself, with PDF.js, loads only when a file is
 * opened): a file's information, the reader settings (also in Account › Reading), the pages that quote a file.
 */

export const readerKeys = {
  info: (id: string) => ["file-info", id] as const,
  annotations: (id: string) => ["annotations", id] as const,
  references: (id: string) => ["annotation-references", id] as const,
  settings: ["reader-settings"] as const,
};

/** The path of the reader for a file, at an annotation or a page (from 0). */
export function readerPath(attachmentId: string, at: { annotationId?: string | null; page?: number | null } = {}) {
  const query = !at.annotationId && at.page ? `?page=${at.page + 1}` : "";
  return `/file/${attachmentId}${query}${at.annotationId ? `#annotation=${at.annotationId}` : ""}`;
}

/** The attachment's id in a file block's address ("/api/attachments/<id>"); null for files elsewhere. */
export const attachmentIdOf = (url: unknown) =>
  typeof url === "string" ? (/^\/api\/attachments\/([A-Za-z0-9-]{1,64})(?:[?#]|$)/.exec(url)?.[1] ?? null) : null;

export const isPdfFile = (f: { mimeType?: string | null; name?: string | null; filename?: string | null }) =>
  f.mimeType === "application/pdf" || /\.pdf$/i.test(f.name ?? f.filename ?? "");

export const fileInfoQuery = (attachmentId: string) =>
  queryOptions({
    queryKey: readerKeys.info(attachmentId),
    queryFn: () => api<FileInfo>(`/attachments/${attachmentId}/info`),
    staleTime: 60_000,
  });

export function useFileInfo(attachmentId: string, enabled = true) {
  return useQuery({
    ...fileInfoQuery(attachmentId),
    enabled: !!attachmentId && enabled,
    retry: (count, error) => count < 2 && !(error instanceof Error && "status" in error && [403, 404].includes((error as { status: number }).status)),
  });
}

export function useReaderSettings() {
  return useQuery({
    queryKey: readerKeys.settings,
    queryFn: async () => (await api<{ settings: ReaderSettings }>("/me/reader-settings")).settings,
    staleTime: 5 * 60_000,
  });
}

/** Changes some reader settings; shown at once, put back if the server refuses. */
export function useSaveReaderSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch: ReaderSettingsInput) => (await api<{ settings: ReaderSettings }>("/me/reader-settings", { method: "PUT", body: patch })).settings,
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: readerKeys.settings });
      const before = qc.getQueryData<ReaderSettings>(readerKeys.settings);
      if (before)
        qc.setQueryData<ReaderSettings>(readerKeys.settings, {
          ...before,
          ...patch,
          colorLabels: { ...before.colorLabels, ...(patch.colorLabels ?? {}) } as ReaderSettings["colorLabels"],
        });
      return { before };
    },
    onError: (_e, _patch, ctx) => ctx?.before && qc.setQueryData(readerKeys.settings, ctx.before),
    onSuccess: (settings) => qc.setQueryData(readerKeys.settings, settings),
  });
}

export function useAnnotationReferences(attachmentId: string, enabled = true) {
  return useQuery({
    queryKey: readerKeys.references(attachmentId),
    queryFn: () => api<AnnotationReferences>(`/attachments/${attachmentId}/references`),
    enabled: !!attachmentId && enabled,
  });
}

/**
 * The palette of annotations: the mark on the page (light and dark mode), and a solid color for dots and bars.
 * Kept in step with `.nt-mark-*` in index.css.
 */
export const ANNOTATION_HEX: Record<AnnotationColor, string> = {
  yellow: "#facc15",
  green: "#4ade80",
  blue: "#60a5fa",
  pink: "#f472b6",
  purple: "#c084fc",
  orange: "#fb923c",
  red: "#f87171",
  gray: "#a3a3a3",
};
