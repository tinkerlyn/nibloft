import { mobileApiPrefix } from "../connection/client";
import type { AccountAsset } from "../connection/assets";
import { ConnectionError } from "../connection/errors";
import { mobileCustomIconList, type MobileCustomIcon } from "../reuse/icons";
import { base64ToBytes } from "../reuse/surface";
import { releaseBlobOwner, type Replica } from "../storage";

/*
 * The server's custom page icons, kept for offline use: the list in the account's device preferences, each image as a
 * replica original owned by `custom-icon:<id>`. Both are the account's own and go with its other device data.
 */

export type CustomIcon = MobileCustomIcon & {
  /** A `file://` URL of the cached image, once it is on this device. */
  uri?: string;
};

export type LibraryRemote = {
  request: <T>(path: string, options?: { signal?: AbortSignal }) => Promise<{ data?: T; notModified?: boolean }>;
  getSmallAsset: (path: string, options?: { signal?: AbortSignal }) => Promise<AccountAsset>;
};

export type LibraryReplica = Pick<
  Replica,
  "read" | "write" | "createStaging" | "appendStaging" | "discardStaging" | "publishBlob" | "originalPath" | "collectBlob"
>;

/** Where the list is saved for offline use. */
export type LibraryList = { write: (json: string) => void };

const ownerPrefix = "custom-icon:";
const owner = (id: string) => ownerPrefix + id;

/** The saved list, or none when there is no valid one. */
export function parseLibrary(json: string | null | undefined): MobileCustomIcon[] | undefined {
  if (!json) return undefined;
  try {
    const parsed = mobileCustomIconList.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data.icons : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchLibrary(remote: LibraryRemote, signal?: AbortSignal): Promise<MobileCustomIcon[]> {
  const result = await remote.request<unknown>(mobileApiPrefix + "/icons", { signal });
  const parsed = !result.notModified && mobileCustomIconList.safeParse(result.data);
  if (!parsed || !parsed.success) throw new ConnectionError("malformed");
  return parsed.data.icons;
}

async function owned(replica: LibraryReplica) {
  const rows = await replica.read<{ hash: string; owner: string }>("SELECT hash, owner FROM replica_blob_owners WHERE owner GLOB ?", [ownerPrefix + "*"]);
  return new Map(rows.map((row) => [row.owner, row.hash]));
}

/** The list with the images already on this device. */
export async function withCachedImages(replica: LibraryReplica, icons: readonly MobileCustomIcon[]): Promise<CustomIcon[]> {
  const cached = await owned(replica);
  return Promise.all(
    icons.map(async (icon) => {
      if (cached.get(owner(icon.id)) !== icon.sha256) return { ...icon };
      const path = await replica.originalPath(icon.sha256);
      return path ? { ...icon, uri: "file://" + encodeURI(path) } : { ...icon };
    }),
  );
}

async function download(replica: LibraryReplica, remote: LibraryRemote, icon: MobileCustomIcon, signal?: AbortSignal) {
  const asset = await remote.getSmallAsset(`${mobileApiPrefix}/icons/image?id=${encodeURIComponent(icon.id)}`, { signal });
  const bytes = asset.contentType.split(";")[0] === icon.mediaType ? base64ToBytes(asset.base64) : null;
  if (!bytes || bytes.length !== icon.size) throw new ConnectionError("malformed");
  signal?.throwIfAborted();
  const stage = await replica.createStaging();
  try {
    await replica.appendStaging(stage, bytes);
    // The replica checks the bytes against the listed digest before keeping them.
    await replica.publishBlob(stage, { hash: icon.sha256, size: icon.size, owner: owner(icon.id) });
  } catch (error) {
    await replica.discardStaging(stage).catch(() => undefined);
    throw error;
  }
}

/**
 * Brings the device copy up to date with the server's list: saves the list, fetches missing or changed images, and
 * lets go of images whose icon was deleted or changed. One image that fails stays missing until the next refresh.
 */
export async function refreshLibrary(replica: LibraryReplica, remote: LibraryRemote, list: LibraryList, signal?: AbortSignal): Promise<CustomIcon[]> {
  const icons = await fetchLibrary(remote, signal);
  signal?.throwIfAborted();
  list.write(JSON.stringify({ icons }));
  const wanted = new Map(icons.map((icon) => [owner(icon.id), icon.sha256]));
  const cached = await owned(replica);
  const stale = [...cached].filter(([key, hash]) => wanted.get(key) !== hash);
  if (stale.length) {
    await replica.write(function* (tx) {
      for (const [key, hash] of stale) yield* releaseBlobOwner(tx, hash, key);
    });
    for (const hash of new Set(stale.map(([, hash]) => hash))) await replica.collectBlob(hash).catch(() => false);
  }
  for (const icon of icons) {
    signal?.throwIfAborted();
    if (cached.get(owner(icon.id)) === icon.sha256) continue;
    await download(replica, remote, icon, signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
    });
  }
  return withCachedImages(replica, icons);
}

/** Image URLs by icon value (`icon:<id>`), for the views that draw page icons. */
export function customIconImages(icons: readonly CustomIcon[]): ReadonlyMap<string, string> {
  return new Map(icons.flatMap((icon) => (icon.uri ? [["icon:" + icon.id, icon.uri] as const] : [])));
}
