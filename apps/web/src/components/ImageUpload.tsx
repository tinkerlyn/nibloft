import { useEffect, useState, useSyncExternalStore } from "react";
import { t } from "@nibloft/shared";
import { createImageUpload, type ImageUploadState, type SendImage } from "../lib/image-upload";
import { subscribeToSessionChange } from "../lib/session-change";

export function useImageUpload(send: SendImage) {
  const [images] = useState(createImageUpload);
  useEffect(() => subscribeToSessionChange(images.reset), [images]);
  const state = useSyncExternalStore(images.subscribe, images.getState, images.getState);
  const upload = (file: File) => images.upload(file, send);
  return { ...state, upload, retry: async () => state.refused && upload(state.refused) };
}

/** Why the last image wasn't added, and a button to try again when storage refused it. */
export function ImageUploadError({ busy, error, refused, retry }: ImageUploadState & { retry: () => Promise<unknown> }) {
  if (!error) return null;
  return (
    <div className="mt-1 text-sm text-red-600 dark:text-red-400">
      <p role="alert">{error instanceof Error ? error.message : String(error)}</p>
      {refused && (
        <button type="button" className="min-h-8 underline disabled:opacity-50" disabled={busy} onClick={() => void retry()}>
          {t("surfaceSync.retry")}
        </button>
      )}
    </div>
  );
}
