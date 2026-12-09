import type { PDFPageProxy } from "pdfjs-dist";
import { useEffect, useState } from "react";
import { t } from "@nibloft/shared";
import { asRotation, type Rotation } from "./geometry";
import type { PageSize } from "./layout";
import { CSS_UNITS, openPdf, type PDFDocumentProxy } from "./pdf";

export interface LoadedPdf {
  doc: PDFDocumentProxy;
  sizes: PageSize[];
  rotations: Rotation[];
}

export function usePdfDocument(url: string) {
  const [loaded, setLoaded] = useState<LoadedPdf | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    setLoaded(null);
    setError(null);
    setProgress(0);
    const task = openPdf(url);
    let alive = true;
    let passwordProtected = false;
    task.onProgress = ({ loaded: done, total }: { loaded: number; total: number }) => {
      if (alive && total) setProgress(done / total);
    };
    task.onPassword = () => {
      passwordProtected = true;
      if (alive) setError(t("reader.passwordProtected"));
      void task.destroy();
    };
    void task.promise
      .then(async (doc) => {
        // Use the first sheet as a placeholder until the view has measured individual pages.
        const first = await doc.getPage(1);
        const vp = first.getViewport({ scale: CSS_UNITS });
        const size = { width: vp.width, height: vp.height };
        if (alive)
          setLoaded({
            doc,
            sizes: Array.from({ length: doc.numPages }, () => size),
            rotations: Array.from({ length: doc.numPages }, () => asRotation(first.rotate)),
          });
      })
      .catch((e: unknown) => {
        if (alive && !passwordProtected) setError(t(e instanceof Error && e.name === "InvalidPDFException" ? "reader.invalidPdf" : "reader.loadFailed"));
      });
    return () => {
      alive = false;
      void task.destroy();
    };
  }, [url]);

  return { loaded, error, progress };
}

export function usePdfPageMetrics(loaded: LoadedPdf, getPage: (index: number) => Promise<PDFPageProxy>) {
  const { doc } = loaded;
  // The real size of every page, measured after the first is shown (a long file opens at once).
  const [sizes, setSizes] = useState(loaded.sizes);
  const [rotations, setRotations] = useState(loaded.rotations);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const n = doc.numPages;
      for (let start = 0; start < n && alive; start += 40) {
        const batch = await Promise.all(
          Array.from({ length: Math.min(40, n - start) }, (_, k) =>
            getPage(start + k).then((p) => ({ vp: p.getViewport({ scale: CSS_UNITS }), rotate: asRotation(p.rotate) })),
          ),
        );
        if (!alive) return;
        setSizes((s) => {
          const next = s.slice();
          let changed = false;
          batch.forEach(({ vp }, k) => {
            const old = next[start + k]!;
            if (Math.abs(old.width - vp.width) > 0.01 || Math.abs(old.height - vp.height) > 0.01) {
              next[start + k] = { width: vp.width, height: vp.height };
              changed = true;
            }
          });
          return changed ? next : s;
        });
        setRotations((r) => {
          const next = r.slice();
          let changed = false;
          batch.forEach(({ rotate }, k) => {
            if (next[start + k] !== rotate) ((next[start + k] = rotate), (changed = true));
          });
          return changed ? next : r;
        });
      }
    })().catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [doc, getPage]);

  return { sizes, rotations };
}
