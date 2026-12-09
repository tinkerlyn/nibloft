import { useQuery } from "@tanstack/react-query";
import { t, type PageBody } from "@nibloft/shared";
import { api, isOfflineError, useOnline } from "../lib/api";
import { useFileInfo } from "../lib/reader";
import Reader from "../reader/Reader";
import { fileFailureMessage, isFileBody } from "./fileBody";
import type { SurfaceProps } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import { SurfaceFrame } from "./SurfaceFrame";

export default function FileSurface({ page }: SurfaceProps) {
  const online = useOnline();
  const descriptor = useQuery({ queryKey: ["page", page.id, "body", page.role], queryFn: () => api<PageBody>(`/pages/${page.id}/body`), retry: false });
  const body = descriptor.data && isFileBody(descriptor.data) ? descriptor.data : undefined;
  const canRead = !!body?.actions.includes("download");
  const info = useFileInfo(body?.attachmentId ?? "", canRead);
  const original = canRead && body ? { url: `/api/attachments/${body.attachmentId}`, filename: body.filename } : undefined;
  const offline = !online || isOfflineError(descriptor.error) || isOfflineError(info.error);
  const error = descriptor.error ?? info.error;
  const failureMessage = fileFailureMessage({ offline, error, body });
  const canAnnotate = body?.actions.includes("annotate") && info.data?.permissions.canAnnotate;

  return (
    <SurfaceFrame page={page} original={original} defaultExpanded={!!descriptor.data && !body && page.kind === "row"}>
      {(error && !(offline && info.data)) || (body && !canRead) ? (
        <SurfaceStatus>{t(failureMessage)}</SurfaceStatus>
      ) : descriptor.data && !body ? (
        <UnsupportedSurface />
      ) : info.data && body ? (
        <Reader
          embedded
          info={{
            ...info.data,
            permissions: { ...info.data.permissions, canAnnotate: !!canAnnotate, canEditAll: !!canAnnotate && info.data.permissions.canEditAll },
          }}
        />
      ) : (
        <SurfaceStatus loading={!offline}>{t(offline ? "offline.unavailable" : "common.loading")}</SurfaceStatus>
      )}
    </SurfaceFrame>
  );
}
