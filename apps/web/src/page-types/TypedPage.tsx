import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PageDetail } from "@nibloft/shared";
import { useCode } from "../lib/screens";
import { pageBodyQuery } from "./fileBody";
import { Opening, WaitContext, type Wait } from "./Opening";
import { surfaces, type SurfaceCode } from "./registry";
import { UnsupportedSurface } from "./SurfaceStatus";
import { SurfaceFrame } from "./SurfaceFrame";

export function TypedPage({ page }: { page: PageDetail }) {
  const code = surfaces.get(page.pageType ?? "");
  const qc = useQueryClient();
  const file = page.pageType === "file";
  // Asked for while the code of the reader is on its way. The others read their body themselves (surface/sync).
  useEffect(() => {
    if (file) void qc.prefetchQuery(pageBodyQuery({ id: page.id, role: page.role }));
  }, [qc, file, page.id, page.role]);
  const [wait] = useState<Wait>(() => ({ since: performance.now() }));
  return code ? (
    <WaitContext.Provider value={wait}>
      <KnownSurface code={code} page={page} />
    </WaitContext.Provider>
  ) : (
    <SurfaceFrame page={page} defaultExpanded={page.kind === "row"}>
      <UnsupportedSurface />
    </SurfaceFrame>
  );
}

function KnownSurface({ code, page }: { code: SurfaceCode; page: PageDetail }) {
  const Surface = useCode(code)?.default;
  return Surface ? (
    <Surface page={page} />
  ) : (
    <SurfaceFrame page={page}>
      <Opening type={page.pageType} />
    </SurfaceFrame>
  );
}
