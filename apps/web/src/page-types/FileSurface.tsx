import { useQuery } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { isOfflineError, useOnline } from "../lib/api";
import { useFileInfo } from "../lib/reader";
import Reader from "../reader/Reader";
import { fileFailureMessage, isFileBody, pageBodyQuery } from "./fileBody";
import { Opening, quietSkeletons } from "./Opening";
import type { SurfaceProps } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";
import { SurfaceFrame } from "./SurfaceFrame";

export default function FileSurface({ page }: SurfaceProps) {
  const online = useOnline();
  const descriptor = useQuery(pageBodyQuery(page));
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
      ) : (
        <Opening type="file" ready={offline || !!(info.data && body)}>
          {info.data && body ? (
            <div className="contents" style={quietSkeletons}>
              <Reader
                embedded
                info={{
                  ...info.data,
                  permissions: { ...info.data.permissions, canAnnotate: !!canAnnotate, canEditAll: !!canAnnotate && info.data.permissions.canEditAll },
                }}
              />
            </div>
          ) : (
            <SurfaceStatus>{t("offline.unavailable")}</SurfaceStatus>
          )}
        </Opening>
      )}
    </SurfaceFrame>
  );
}
