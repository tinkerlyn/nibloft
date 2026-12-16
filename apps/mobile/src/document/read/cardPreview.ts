import type { ImageProfile } from "../../../modules/connection-keychain";
import { connection, requestCardImage } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import type { DownloadQueue } from "../../downloads/queue";
import type { CardPreview } from "./model";

type Queue = Pick<DownloadQueue, "getSnapshot" | "canPreview">;

export type PreviewTarget = string | { cover: string; current: () => Promise<boolean> };

/** A mounted reader can keep a copy after unpinning. Drop its one-shot consent on that transition. */
export function previewPolicy(queue: Queue, pageId: string) {
  const { pins, catalog, settings } = queue.getSnapshot();
  const spaceId = catalog.get(pageId)?.workspaceId;
  return JSON.stringify([
    settings.wifiOnly,
    pins.some((pin) => pin.kind === "page" && pin.id === pageId),
    pins.some((pin) => pin.kind === "space" && pin.id === spaceId),
  ]);
}

/** A tap grants one request for this document version or cover. */
export function cardPreviews(queue: Queue, identity: AccountIdentity, pageId: string, target: PreviewTarget) {
  const key = accountKey(identity);
  const policy = previewPolicy(queue, pageId);
  const version = typeof target === "string" ? target : null;
  const online = () =>
    connection
      .getSnapshot()
      .accounts.some((entry) => accountKey(entry.identity) === key && entry.state === "online" && !entry.recoveryPending && !entry.deletionIntent);
  return {
    scope: JSON.stringify([key, pageId, policy, typeof target === "string" ? target : { cover: target.cover }]),
    async load(preview: CardPreview, signal: AbortSignal, profile: ImageProfile) {
      const active = () => !signal.aborted && online() && previewPolicy(queue, pageId) === policy;
      const readable = async () =>
        active() && (typeof target === "string" || (await target.current())) && (await queue.canPreview(pageId, version)) && active();
      if (!(await readable())) return;
      const image = await requestCardImage(identity.issuer, preview, queue.getSnapshot().settings.wifiOnly, signal, profile);
      if (await readable()) return image;
    },
  };
}
