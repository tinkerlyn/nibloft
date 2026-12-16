import { AVATAR_MAX_BYTES, AVATAR_TYPES, nameSchema, type PublicUser } from "../../reuse/account";
import { connectionKeychain } from "../../../modules/connection-keychain";
import type { AccountAssetFile } from "../../connection/assets";
import type { ConnectionClient, RequestResult } from "../../connection/client";
import { ConnectionError, record } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { observeProfile } from "./current";

export type Profile = Pick<PublicUser, "id" | "name" | "email" | "avatarUrl" | "role">;
type Remote = ReturnType<ConnectionClient["forAccount"]>;

function profileFrom(result: RequestResult<unknown>, identity: AccountIdentity): Profile {
  const user = record(result.notModified ? undefined : record(result.data).user);
  const { id, name, email, avatarUrl, role } = user;
  if (
    id !== identity.userId ||
    typeof name !== "string" ||
    typeof email !== "string" ||
    (avatarUrl !== null && typeof avatarUrl !== "string") ||
    (role !== "admin" && role !== "member" && role !== "guest")
  )
    throw new ConnectionError("malformed");
  return { id: identity.userId, name, email, avatarUrl, role };
}

export function profileApi(remote: Remote, identity: AccountIdentity) {
  const observe = (request: () => Promise<RequestResult<unknown>>, signal?: AbortSignal) =>
    observeProfile(identity, async () => profileFrom(await request(), identity), signal);
  return {
    read: (signal?: AbortSignal) => observe(() => remote.request("/api/auth/me", { signal }), signal),
    saveName: (name: string, signal?: AbortSignal) =>
      observe(() => remote.request("/api/auth/me", { method: "PATCH", body: { name: nameSchema.parse(name) }, signal }), signal),
    avatar: async (url: string, signal?: AbortSignal) => {
      const expected = `/api/users/${encodeURIComponent(identity.userId)}/avatar`;
      // Use the server's cache key only. The bearer goes to the account's own avatar endpoint.
      const [path, query] = url.split("?");
      if (path !== expected) throw new ConnectionError("malformed");
      const suffix = query && /^v=[a-zA-Z0-9._-]+$/.test(query) ? `?${query}` : "";
      const asset = await remote.getSmallAsset(expected + suffix, { signal });
      if (!(AVATAR_TYPES as readonly string[]).includes(asset.contentType)) throw new ConnectionError("malformed");
      return `data:${asset.contentType};base64,${asset.base64}`;
    },
    uploadAvatar: (file: AccountAssetFile, signal?: AbortSignal) => observe(() => remote.postSmallAsset("/api/auth/me/avatar", { file }, { signal }), signal),
    removeAvatar: (signal?: AbortSignal) => observe(() => remote.request("/api/auth/me/avatar", { method: "DELETE", signal }), signal),
  };
}

export async function pickAvatar() {
  const file = await connectionKeychain.pickAccountFile(AVATAR_TYPES);
  if (!file) return;
  if ("error" in file) throw new ConnectionError(file.error);
  const size = (file.base64.length / 4) * 3 - (file.base64.endsWith("==") ? 2 : file.base64.endsWith("=") ? 1 : 0);
  if (size > AVATAR_MAX_BYTES) throw new ConnectionError("request_too_large");
  if (!(AVATAR_TYPES as readonly string[]).includes(file.contentType)) throw new ConnectionError("api_error", { serverCode: "bad_image" });
  return file;
}
