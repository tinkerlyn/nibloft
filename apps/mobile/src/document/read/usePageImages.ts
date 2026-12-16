import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAccountPreferences } from "../../account/preferences/AccountProvider";
import { cardPreviews, previewPolicy, type PreviewTarget } from "./cardPreview";
import type { Readiness } from "../../downloads/model";
import type { DownloadQueue } from "../../downloads/queue";
import { imageAttachments, type ReadBlock } from "./model";

type Paths = ReadonlyMap<string, string | null>;
const empty: Paths = new Map();

/** Resolve verified files locally. A new account, page or body must never inherit the previous paths. */
export function usePageImages(queue: DownloadQueue | undefined, pageId: string | undefined, readiness: Readiness, blocks?: readonly ReadBlock[]): Paths {
  const ids = useMemo(() => (blocks ? [...imageAttachments(blocks)] : []), [blocks]);
  const [images, setImages] = useState<{ queue: DownloadQueue; pageId: string; ids: string[]; paths: Paths }>();
  useEffect(() => {
    if (!queue || !pageId || !ids.length) return;
    let current = true;
    void Promise.all(ids.map(async (id) => [id, await queue.readAsset(pageId, id).catch(() => null)] as const)).then((entries) => {
      if (current) setImages({ queue, pageId, ids, paths: new Map(entries) });
    });
    return () => {
      current = false;
    };
  }, [queue, pageId, ids, readiness]);
  return images && images.queue === queue && images.pageId === pageId && images.ids === ids ? images.paths : empty;
}

const emptySubscribe = () => () => {};

export function useCardPreviews(queue: DownloadQueue | undefined, pageId: string | undefined, target: PreviewTarget | undefined) {
  const { account } = useAccountPreferences();
  const policy = useSyncExternalStore(queue?.subscribe ?? emptySubscribe, () =>
    queue && pageId && target && queue.previewAvailable(pageId, typeof target === "string" ? target : null) ? previewPolicy(queue, pageId) : undefined,
  );
  return useMemo(
    () =>
      policy && account?.state === "online" && !account.recoveryPending && !account.deletionIntent && queue && pageId && target
        ? cardPreviews(queue, account.identity, pageId, target)
        : undefined,
    [policy, account, queue, pageId, target],
  );
}
