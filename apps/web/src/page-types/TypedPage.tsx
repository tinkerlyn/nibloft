import { Suspense, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { t, type PageDetail } from "@nibloft/shared";
import { pageBodyQuery } from "./fileBody";
import { surfaces } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import { SurfaceFrame } from "./SurfaceFrame";

export function TypedPage({ page }: { page: PageDetail }) {
  const Surface = surfaces.get(page.pageType ?? "");
  const qc = useQueryClient();
  const file = page.pageType === "file";
  // Asked for while the code of the reader is on its way. The others read their body themselves (surface/sync).
  useEffect(() => {
    if (file) void qc.prefetchQuery(pageBodyQuery({ id: page.id, role: page.role }));
  }, [qc, file, page.id, page.role]);
  return Surface ? (
    <Suspense
      fallback={
        <SurfaceFrame page={page}>
          <SurfaceStatus loading>{t("common.loading")}</SurfaceStatus>
        </SurfaceFrame>
      }
    >
      <Surface page={page} />
    </Suspense>
  ) : (
    <SurfaceFrame page={page} defaultExpanded={page.kind === "row"}>
      <UnsupportedSurface />
    </SurfaceFrame>
  );
}
