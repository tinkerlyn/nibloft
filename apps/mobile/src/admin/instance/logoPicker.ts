import { connectionKeychain } from "../../../modules/connection-keychain";
import type { AccountAssetFile } from "../../connection/assets";
import { ConnectionError } from "../../connection/errors";
import { AVATAR_TYPES } from "../../reuse/account";

const logoTypes = [...AVATAR_TYPES, "image/svg+xml"];
const logoMaxBytes = 1024 * 1024;

// Use the same native document picker and memory-only upload format as the profile avatar.
export async function pickLogo(): Promise<AccountAssetFile | undefined> {
  const file = await connectionKeychain.pickAccountFile(logoTypes);
  if (!file) return;
  if ("error" in file) throw new ConnectionError(file.error);
  const bytes = (file.base64.length / 4) * 3 - (file.base64.endsWith("==") ? 2 : file.base64.endsWith("=") ? 1 : 0);
  if (bytes > logoMaxBytes) throw new ConnectionError("request_too_large");
  if (!logoTypes.includes(file.contentType)) throw new ConnectionError("api_error", { serverCode: "bad_image" });
  return file;
}
