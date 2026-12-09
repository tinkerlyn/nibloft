import { Suspense } from "react";
import { t, type PageDetail } from "@nibloft/shared";
import { surfaces } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import { SurfaceFrame } from "./SurfaceFrame";

export function TypedPage({ page }: { page: PageDetail }) {
  const Surface = surfaces.get(page.pageType ?? "");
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
