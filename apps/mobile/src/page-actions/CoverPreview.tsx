import { useEffect, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { record } from "../connection/errors";
import { accountKey } from "../connection/types";
import { externalCardImage } from "../connection/urls";
import { colors, radius, space, type Scheme } from "../design/tokens";
import { ExternalImage } from "../document/read/ExternalImage";
import { useCardPreviews } from "../document/read/usePageImages";
import { documentAttachmentId } from "../downloads/attachment";
import { useDownloadQueue, usePageReadiness } from "../downloads/context";
import { coverCreditSchema, coverSchema } from "../reuse/covers";
import type { Translate } from "../sidebar/model";
import type { SyncEngine } from "../sync";
import { coverGradients } from "./covers";

type Props = { engine: SyncEngine; pageId: string; online: boolean; scheme: Scheme; t: Translate };
type Cover = { pending: boolean; value?: string; author?: string; revision?: string };

/** Read the same local overlay for display, before dispatch and before publishing the response. */
async function readCover(engine: SyncEngine, pageId: string): Promise<Cover | undefined> {
  const [fields, observation, draft] = await Promise.all([engine.readLocalFields(pageId), engine.readSidebarRevision(pageId), engine.pendingCover(pageId)]);
  if (draft) return { pending: true, value: draft.uri };
  const saved = observation?.target.fields.cover;
  const local = "cover" in fields;
  const candidate = record(local ? fields.cover : saved?.value);
  const value = coverSchema.safeParse(candidate.cover).data;
  const credit = coverCreditSchema.safeParse(candidate.coverCredit).data;
  if (value) return { pending: false, value, author: credit?.author, revision: local ? undefined : saved?.revision };
}

export function CoverPreview({ engine, pageId, online, scheme, t }: Props) {
  const { account } = useAccountPreferences();
  const { locale } = useAccountPresentation();
  const scope = JSON.stringify([account && accountKey(account.identity), pageId]);
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId);
  const [loaded, setLoaded] = useState<{ scope: string; engine: SyncEngine; cover?: Cover }>();
  const [asset, setAsset] = useState<{ scope: string; queue: typeof queue; id: string; path: string }>();
  useEffect(() => {
    let version = 0;
    function refresh() {
      const reading = ++version;
      void readCover(engine, pageId)
        .catch(() => undefined)
        .then((cover) => {
          if (reading === version) setLoaded({ scope, engine, cover });
        });
    }
    const unsubscribe = engine.subscribeSidebar(refresh, true);
    refresh();
    return () => {
      version++;
      unsubscribe();
    };
  }, [engine, pageId, scope]);

  const cover = loaded?.scope === scope && loaded.engine === engine ? loaded.cover : undefined;
  const value = cover?.value;
  const attachmentId = cover?.pending ? undefined : documentAttachmentId(value, account?.identity.issuer);
  useEffect(() => {
    if (!attachmentId || !queue) return;
    let active = true;
    void queue
      .readAsset(pageId, attachmentId)
      .catch(() => null)
      .then((path) => {
        if (active) setAsset(path ? { scope, queue, id: attachmentId, path } : undefined);
      });
    return () => {
      active = false;
    };
  }, [scope, pageId, attachmentId, queue, readiness]);

  const preview = externalCardImage(value ?? null, account?.identity.issuer);
  const identity = JSON.stringify(cover);
  const access = useCardPreviews(
    queue,
    pageId,
    online && preview
      ? {
          cover: identity,
          current: async () => JSON.stringify(await readCover(engine, pageId)) === identity,
        }
      : undefined,
  );
  const gradient = !cover?.pending && value?.startsWith("gradient:") ? coverGradients[value.slice(9) as keyof typeof coverGradients] : undefined;
  const file =
    cover?.pending && value?.startsWith("file:///")
      ? value
      : attachmentId && asset?.id === attachmentId && asset.scope === scope && asset.queue === queue
        ? "file://" + asset.path
        : undefined;
  if (!cover || (!cover.pending && !gradient && !file && !preview)) return null;
  const image = (uri?: string, failed?: () => void) =>
    uri && <Image accessible={false} source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover" onError={failed} />;
  return (
    <View style={[styles.banner, { backgroundColor: colors.fillSecondary[scheme] }, gradient && { experimental_backgroundImage: gradient }]}>
      {file ? (
        image(file)
      ) : preview && access ? (
        <ExternalImage profile="document" presentation={{ scheme, t, locale }} preview={preview} access={access}>
          {image}
        </ExternalImage>
      ) : preview ? (
        <Text style={[styles.credit, { color: colors.labelSecondary[scheme] }]}>{preview.host}</Text>
      ) : null}
      {(cover.pending || !!cover.author) && (
        <Text
          accessibilityLiveRegion={cover.pending ? "polite" : undefined}
          style={[styles.credit, { backgroundColor: colors.background[scheme], color: colors.labelPrimary[scheme] }]}
        >
          {cover.pending ? t("sync.pending", { count: 1 }) : t("cover.photoBy") + " " + cover.author}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { minHeight: 116, overflow: "hidden", borderRadius: radius.card, justifyContent: "flex-end", alignItems: "flex-end" },
  credit: { margin: space[2], padding: space[1], borderRadius: radius.chip },
});
