import { useEffect, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { record } from "../connection/errors";
import { coverCreditSchema, coverSchema } from "../reuse/covers";
import { colors, radius, space, type Scheme } from "../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../downloads/context";
import type { Translate } from "../sidebar/model";
import type { SyncEngine } from "../sync";
import { coverGradients } from "./covers";

export function CoverPreview({ engine, pageId, online, scheme, t }: { engine: SyncEngine; pageId: string; online: boolean; scheme: Scheme; t: Translate }) {
  const [cover, setCover] = useState<{ pageId: string; value: string; author?: string }>();
  const [pending, setPending] = useState<{ pageId: string; uri?: string }>();
  const [asset, setAsset] = useState<{ id: string; path: string }>();
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  useEffect(() => {
    let current = true;
    let version = 0;
    function refresh() {
      const reading = ++version;
      void Promise.all([engine.readLocalFields(pageId), engine.readSidebarRevision(pageId), engine.pendingCover(pageId)])
        .then(([fields, observation, draft]) => {
          if (!current || reading !== version) return;
          setPending(draft ? { pageId, ...draft } : undefined);
          const candidate = "cover" in fields ? fields.cover : observation?.target.fields.cover?.value;
          const value = record(candidate);
          const parsed = coverSchema.safeParse(value.cover);
          const credit = coverCreditSchema.safeParse(value.coverCredit).data;
          setCover(parsed.success && parsed.data ? { pageId, value: parsed.data, author: credit?.author } : undefined);
        })
        .catch(() => undefined);
    }
    const unsubscribe = engine.subscribeSidebar(refresh, true);
    refresh();
    return () => {
      current = false;
      unsubscribe();
    };
  }, [engine, pageId]);

  const value = cover?.pageId === pageId ? cover.value : undefined;
  const attachmentId = value?.startsWith("/api/attachments/") ? value.slice(17) : undefined;
  useEffect(() => {
    if (!attachmentId || !queue) return;
    let active = true;
    void queue
      .readAsset(pageId, attachmentId)
      .then((path) => {
        if (active) setAsset(path ? { id: attachmentId, path } : undefined);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [pageId, attachmentId, queue, readiness]);
  if (pending?.pageId === pageId) {
    return (
      <View style={[styles.banner, { backgroundColor: colors.fillSecondary[scheme] }]}>
        {!!pending.uri && <Image accessible={false} source={{ uri: pending.uri }} style={StyleSheet.absoluteFill} resizeMode="cover" />}
        <Text accessibilityLiveRegion="polite" style={[styles.credit, { backgroundColor: colors.background[scheme], color: colors.labelPrimary[scheme] }]}>
          {t("sync.pending", { count: 1 })}
        </Text>
      </View>
    );
  }
  if (!value) return null;
  const gradient = value.startsWith("gradient:") ? coverGradients[value.slice(9) as keyof typeof coverGradients] : undefined;
  const uri = attachmentId ? (asset?.id === attachmentId ? "file://" + asset.path : undefined) : online && value.startsWith("https://") ? value : undefined;
  if (!gradient && !uri) return null;
  return (
    <View style={[styles.banner, { backgroundColor: colors.fillSecondary[scheme] }, gradient && { experimental_backgroundImage: gradient }]}>
      {!!uri && <Image accessible={false} source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover" />}
      {!!cover?.author && (
        <Text style={[styles.credit, { backgroundColor: colors.background[scheme], color: colors.labelPrimary[scheme] }]}>
          {t("cover.photoBy")} {cover.author}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { minHeight: 116, overflow: "hidden", borderRadius: radius.card, justifyContent: "flex-end", alignItems: "flex-end" },
  credit: { margin: space[2], padding: space[1], borderRadius: radius.chip },
});
