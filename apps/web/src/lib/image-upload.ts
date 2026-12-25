import { t } from "@nibloft/shared";
import { ApiError, beginApiOperation, checkStorageRetry } from "./api";
import { sessionChanging, sessionStamp } from "./session-change";

/**
 * Sends an image that belongs to an account or to the whole server rather than to a space: an icon, a profile picture,
 * the logo. `retry` when the person tries again after a refusal: their own policy is then read first.
 */
export async function uploadImage<T>(path: string, file: File, retry = false): Promise<T> {
  const stamp = sessionStamp();
  // Neither the image nor the answer about it belongs to an account that signed in meanwhile.
  const sameSession = () => {
    if (sessionChanging() || sessionStamp() !== stamp) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
  };
  sameSession();
  if (retry) await checkStorageRetry();
  sameSession();

  const onError = beginApiOperation(path, "POST");
  const form = new FormData();
  form.append("file", file, file.name);
  const response = await fetch(`/api${path}`, { method: "POST", body: form, credentials: "same-origin" }).catch(() => {
    throw new ApiError(0, "offline", t("offline.unavailable"));
  });
  const data = await response.json().catch(() => null);
  sameSession();
  if (!response.ok) throw onError(response.status, data, response.headers.get("retry-after"));
  if (!data) throw new ApiError(502, "internal", t("error.internal"));
  return data as T;
}

export interface ImageUploadState {
  busy: boolean;
  error: unknown;
  /** The image that storage refused, kept to try it again without choosing it once more. */
  refused: File | null;
}

const IDLE: ImageUploadState = { busy: false, error: null, refused: null };

export type SendImage = (file: File, retry: boolean) => Promise<void>;

/** One image at a time. A refused one is kept until the person sends it again or chooses another. */
export function createImageUpload() {
  let state = IDLE;
  let stamp = sessionStamp();
  const listeners = new Set<() => void>();
  const set = (next: ImageUploadState) => {
    state = next;
    listeners.forEach((listen) => listen());
  };

  async function upload(file: File, send: SendImage) {
    // A file picker can stay open while the session changes: what was chosen then isn't for the next account.
    if (state.busy || sessionStamp() !== stamp) return;
    const { refused } = state;
    const started = stamp;
    set({ busy: true, error: null, refused });
    try {
      await send(file, !!refused);
      if (started === stamp) set(IDLE);
    } catch (error) {
      // A retry that couldn't reach the server leaves the image refused.
      const keep = error instanceof ApiError && (error.code === "storage_limit" || (!!refused && error.code === "offline"));
      if (started === stamp) set({ busy: false, error, refused: keep ? file : null });
    }
  }

  return {
    getState: () => state,
    subscribe(listen: () => void) {
      listeners.add(listen);
      return () => {
        listeners.delete(listen);
      };
    },
    upload,
    /** The session changed: an image kept here belongs to the account that chose it. */
    reset() {
      stamp = sessionStamp();
      set(IDLE);
    },
  };
}
