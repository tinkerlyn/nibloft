import { mobileApiPrefix } from "../connection/client";
import type { AccountAsset } from "../connection/assets";
import { ConnectionError } from "../connection/errors";
import { mobileCustomIconList, type MobileCustomIcon, type MobileCustomIconList } from "../reuse/icons";
import { base64ToBytes } from "../reuse/surface";
import { releaseBlobOwner, type Replica } from "../storage";

/*
 * The server's custom page icons, kept for offline use: the list in the account's device preferences, each image as a
 * replica original owned by `custom-icon:<id>`. Both are the account's own and go with its other device data. Images
 * are fetched one at a time when something needs to draw them (see sync.ts), never the whole library at once.
 */

export type CustomIcon = MobileCustomIcon & {
  /** A `file://` URL of the cached image, once it is on this device. */
  uri?: string;
};

/** The list as this device keeps it: only icons it can draw, newest first. */
export type SavedLibrary = { icons: MobileCustomIcon[]; truncated: boolean };

export type LibraryRemote = {
  request: <T>(path: string, options?: { signal?: AbortSignal }) => Promise<{ data?: T; notModified?: boolean }>;
  getSmallAsset: (path: string, options?: { signal?: AbortSignal; singleAttempt?: boolean }) => Promise<AccountAsset>;
};

export type LibraryReplica = Pick<
  Replica,
  "read" | "write" | "createStaging" | "appendStaging" | "discardStaging" | "publishBlob" | "originalPath" | "collectBlob"
>;

const ownerPrefix = "custom-icon:";
const owner = (id: string) => ownerPrefix + id;

function available(list: MobileCustomIconList): MobileCustomIcon[] {
  return list.icons.filter((icon): icon is MobileCustomIcon => !("unavailable" in icon));
}

/** The saved list, or none when there is no valid one. */
export function parseLibrary(json: string | null | undefined): SavedLibrary | undefined {
  if (!json) return undefined;
  try {
    const parsed = mobileCustomIconList.safeParse(JSON.parse(json));
    return parsed.success ? { icons: available(parsed.data), truncated: parsed.data.truncated } : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchLibrary(remote: LibraryRemote, signal?: AbortSignal): Promise<MobileCustomIconList> {
  const result = await remote.request<unknown>(mobileApiPrefix + "/icons", { signal });
  const parsed = !result.notModified && mobileCustomIconList.safeParse(result.data);
  if (!parsed || !parsed.success) throw new ConnectionError("malformed");
  return parsed.data;
}

/**
 * The list to keep from the server's answer. An icon whose file the server could not read this time keeps the copy
 * this device already knew, so its cached image stays; one this device never knew is left out until it can be read.
 */
export function resolveLibrary(fetched: MobileCustomIconList, previous: readonly MobileCustomIcon[] = []): SavedLibrary {
  const known = new Map(previous.map((icon) => [icon.id, icon]));
  const icons = fetched.icons.flatMap((icon) => {
    if (!("unavailable" in icon)) return [icon];
    const before = known.get(icon.id);
    return before ? [{ ...before, name: icon.name }] : [];
  });
  return { icons, truncated: fetched.truncated };
}

async function owned(replica: LibraryReplica) {
  const rows = await replica.read<{ hash: string; owner: string }>("SELECT hash, owner FROM replica_blob_owners WHERE owner GLOB ?", [ownerPrefix + "*"]);
  return new Map(rows.map((row) => [row.owner, row.hash]));
}

/**
 * Lets go of images whose icon was deleted or changed on the server. When the server's list stops short of the whole
 * library, an icon missing from it may only be older than the list reaches: its image is kept.
 */
export async function releaseStale(replica: LibraryReplica, library: SavedLibrary, signal?: AbortSignal) {
  const wanted = new Map(library.icons.map((icon) => [owner(icon.id), icon.sha256]));
  const cached = await owned(replica);
  const stale = [...cached].filter(([key, hash]) => (library.truncated ? wanted.has(key) : true) && wanted.get(key) !== hash);
  if (!stale.length || signal?.aborted) return;
  await replica.write(function* (tx) {
    for (const [key, hash] of stale) yield* releaseBlobOwner(tx, hash, key);
  });
  for (const hash of new Set(stale.map(([, hash]) => hash))) await replica.collectBlob(hash).catch(() => false);
}

const fileUrl = (path: string) => "file://" + encodeURI(path);

/** The list with the images already on this device. */
export async function withCachedImages(replica: LibraryReplica, icons: readonly MobileCustomIcon[]): Promise<CustomIcon[]> {
  const cached = await owned(replica);
  return Promise.all(
    icons.map(async (icon) => {
      if (cached.get(owner(icon.id)) !== icon.sha256) return { ...icon };
      const path = await replica.originalPath(icon.sha256);
      return path ? { ...icon, uri: fileUrl(path) } : { ...icon };
    }),
  );
}

/**
 * Fetches one icon's image into the replica and returns its `file://` URL. One attempt only: the caller decides when
 * to try again, and stops at the server's first "too many requests".
 */
export async function downloadIcon(replica: LibraryReplica, remote: LibraryRemote, icon: MobileCustomIcon, signal?: AbortSignal): Promise<string> {
  const asset = await remote.getSmallAsset(`${mobileApiPrefix}/icons/image?id=${encodeURIComponent(icon.id)}`, { signal, singleAttempt: true });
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
  const path = await replica.originalPath(icon.sha256);
  if (!path) throw new ConnectionError("malformed");
  return fileUrl(path);
}

/** Image URLs by icon value (`icon:<id>`), for the views that draw page icons. */
export function customIconImages(icons: readonly CustomIcon[]): ReadonlyMap<string, string> {
  return new Map(icons.flatMap((icon) => (icon.uri ? [["icon:" + icon.id, icon.uri] as const] : [])));
}
