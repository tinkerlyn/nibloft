import { LocalDocument } from "../LocalDocument";
import { useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { ReaderActions, usePageReader } from "../../downloads/ReaderActions";
import { reasons } from "../../downloads/messages";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { ShellContext } from "../../shell/context";
import { blockGap, DocumentBlock } from "./blocks";
import { loadDocument, type LoadedDocument } from "./load";
import type { ReadBlock } from "./model";
import { useCardPreviews, usePageImages } from "./usePageImages";
import { ReaderContext, typeStyle, type Reader } from "./Prose";
import { readerState } from "./state";

/** Blocks drawn with the first frame; the rest follow a batch per frame, so a long page opens at once. */
export const FIRST_BATCH = 40;
export const NEXT_BATCH = 80;

type Props = { pageId: string; pages: Reader["pages"]; otherwise: ReactNode };
const subscribeEmpty = () => () => {};

export function DocumentReader({ pageId, pages, otherwise }: Props) {
  const access = usePageReader(pageId);
  const { queue, readiness } = access;
  const presentation = useAccountPresentation();
  const plugins = usePluginCatalog();
  const shell = useContext(ShellContext);
  const [loaded, setLoaded] = useState<{ pageId: string; queue: typeof queue; accessVersion: number; document: LoadedDocument | null }>();
  const accessVersion = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, () => queue?.documentAccessVersion?.(pageId) ?? 0);
  const issuer = useAccountPreferences().account?.identity.issuer;

  // Read again when the download's state changes: a first copy, a newer version, or access lost.
  useEffect(() => {
    let current = true;
    if (!queue) return;
    void loadDocument(queue, pageId, issuer)
      .catch(() => null)
      .then((document) => {
        if (current)
          setLoaded((previous) =>
            previous?.document === document && previous.pageId === pageId && previous.queue === queue && previous.accessVersion === accessVersion
              ? previous : { pageId, queue, accessVersion, document },
          );
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness, issuer, accessVersion]);

  const document = loaded?.queue === queue && loaded?.pageId === pageId && loaded.accessVersion === accessVersion ? loaded.document : undefined;
  const images = usePageImages(queue, pageId, readiness, document?.blocks);

  const previews = useCardPreviews(queue, pageId, document?.version);
  const reader = useMemo<Reader>(
    () => ({
      scheme: presentation.scheme,
      t: presentation.t,
      locale: presentation.locale,
      dateOrder: presentation.dateOrder,
      pageId,
      pages,
      openPage: shell ? (id: string) => shell.open({ type: "page", id }) : undefined,
      images,
      previews,
      plugins,
    }),
    [presentation, pageId, pages, shell, images, previews, plugins],
  );

  const state = readerState({ queue: !!queue, document, readiness });
  const { scheme, t } = presentation;
  let content: ReactNode = state === "pending" ? null : otherwise;
  if (state === "blocks") {
    content = (
      <ReaderContext.Provider value={reader}>
        {readiness.status === "incomplete" && (
          <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
            {t(reasons[readiness.reason])}
          </Text>
        )}
        <DocumentBody key={document!.shown} blocks={document!.blocks} />
      </ReaderContext.Provider>
    );
  }
  const loading = (
    <View style={styles.status} accessible accessibilityRole="progressbar" accessibilityLabel={t("common.loading")}>
      <ActivityIndicator color={colors.labelSecondary[scheme]} />
      <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
        {readiness.status === "downloading" && readiness.total > 0
          ? t("mobileDownloads.progress", { used: formatBytes(readiness.bytes), total: formatBytes(readiness.total) })
          : t("common.loading")}
      </Text>
    </View>
  );
  if (state === "loading") content = loading;
  else if (state === "load") content = <ReaderActions reader={access} />;
  // A draft waiting for its body shows the page loading, or why it cannot yet; never the body itself, which it is
  // offered again with, as text to edit, once its own read sees it.
  return <LocalDocument key={pageId} pageId={pageId} waiting={state === "load" ? content : loading}>{content}</LocalDocument>;
}

function formatBytes(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The page's blocks, mounted a batch per frame after the first screenful. */
function DocumentBody({ blocks }: { blocks: readonly ReadBlock[] }) {
  const { scheme, t } = useContext(ReaderContext)!;
  const [shown, setShown] = useState(Math.min(blocks.length, FIRST_BATCH));
  useEffect(() => {
    if (shown >= blocks.length) return;
    const frame = requestAnimationFrame(() => setShown((count) => Math.min(blocks.length, count + NEXT_BATCH)));
    return () => cancelAnimationFrame(frame);
  }, [shown, blocks.length]);
  if (!blocks.length) {
    return <Text style={[typeStyle(typography.stateMessage), { color: colors.labelTertiary[scheme] }]}>{t("documentReader.empty")}</Text>;
  }
  return (
    <View style={styles.body}>
      {blocks.slice(0, shown).map((block, index) => (
        <View key={block.key} style={index ? { marginTop: blockGap(block) } : undefined}>
          <DocumentBlock block={block} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { paddingBottom: space[16] },
  status: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min },
});
