import { ICON_MAX_BYTES, t, type CustomIcon } from "@nibloft/shared";
import { ApiError } from "./api";
import { uploadImage } from "./image-upload";

/** Adds an image to this server's icons. `retry` when the person tries again after a refusal. */
export async function uploadCustomIcon(file: File, retry = false): Promise<CustomIcon> {
  if (file.size > ICON_MAX_BYTES) throw new ApiError(413, "too_large", t("error.iconTooLarge"));
  const { icon } = await uploadImage<{ icon?: CustomIcon }>("/icons", file, retry);
  if (!icon?.id) throw new ApiError(502, "internal", t("error.internal"));
  return icon;
}
