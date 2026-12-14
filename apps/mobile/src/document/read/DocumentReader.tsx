import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { useDownloadQueue, useDownloadView, usePageReadiness } from "../../downloads/context";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { ShellContext } from "../../shell/context";
import { blockGap, DocumentBlock } from "./blocks";
import { loadDocument, type LoadedDocument } from "./load";
import { imageAttachments, type ReadBlock } from "./model";
import { ReaderContext, typeStyle, type Reader } from "./Prose";
import { readerState } from "./state";

/** Blocks drawn with the first frame; the rest follow a batch per frame, so a long page opens at once. */
export const FIRST_BATCH = 40;
export const NEXT_BATCH = 80;

type Props = { pageId: string; pages: Reader["pages"]; otherwise: ReactNode };

/**
 * The body of a Document page, read-only, from this iPad's downloaded copy.
 *
 * Opening the page records a visit, which asks the download queue for the body (and its images) when automatic
 * downloads are on. While the first copy downloads the reader shows progress; with no copy it shows `otherwise`, the
 * shell's "not downloaded" or "not available" message.
 */
export function DocumentReader({ pageId, pages, otherwise }: Props) {
  const queue = useDownloadQueue();
  const view = useDownloadView(queue);
  const readiness = usePageReadiness(pageId);
  const presentation = useAccountPresentation();
  const plugins = usePluginCatalog();
  const shell = useContext(ShellContext);
  const [loaded, setLoaded] = useState<{ pageId: string; queue: typeof queue; document: LoadedDocument | null }>();
  const [images, setImages] = useState<{ pageId: string; paths: ReadonlyMap<string, string | null> }>();

  useEffect(() => {
    void queue?.recordOpen(pageId).catch(() => undefined);
  }, [queue, pageId]);

  // Read again when the download's state changes: a first copy, a newer version, or access lost.
  useEffect(() => {
    let current = true;
    if (!queue) return;
    void loadDocument(queue, pageId)
      .catch(() => null)
      .then((document) => {
        if (current) setLoaded((previous) => (previous?.document === document && previous.pageId === pageId ? previous : { pageId, queue, document }));
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness]);

  const document = loaded?.queue === queue && loaded?.pageId === pageId ? loaded.document : undefined;
  const attachments = useMemo(() => (document ? [...imageAttachments(document.blocks)] : []), [document]);
  useEffect(() => {
    let current = true;
    if (!queue || !attachments.length) return;
    void Promise.all(attachments.map(async (id) => [id, await queue.readAsset(pageId, id).catch(() => null)] as const)).then((entries) => {
      if (current) setImages({ pageId, paths: new Map(entries) });
    });
    return () => {
      current = false;
    };
  }, [queue, pageId, attachments, readiness]);

  const reader = useMemo<Reader>(
    () => ({
      scheme: presentation.scheme,
      t: presentation.t,
      locale: presentation.locale,
      dateOrder: presentation.dateOrder,
      pageId,
      pages,
      openPage: shell ? (id: string) => shell.open({ type: "page", id }) : undefined,
      images: images?.pageId === pageId ? images.paths : new Map(),
      plugins,
    }),
    [presentation, pageId, pages, shell, images, plugins],
  );

  const state = readerState({ queue: !!queue, document, readiness, automatic: view.settings.automatic });
  const { scheme, t } = presentation;
  if (state === "blocks") {
    return (
      <ReaderContext.Provider value={reader}>
        <DocumentBody key={document!.version} blocks={document!.blocks} />
      </ReaderContext.Provider>
    );
  }
  if (state === "loading") {
    return (
      <View style={styles.status} accessible accessibilityRole="progressbar" accessibilityLabel={t("mobileDownloads.queued")}>
        <ActivityIndicator color={colors.labelSecondary[scheme]} />
        <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
          {readiness.status === "downloading" && readiness.total > 0
            ? t("mobileDownloads.progress", { used: formatBytes(readiness.bytes), total: formatBytes(readiness.total) })
            : t("mobileDownloads.queued")}
        </Text>
      </View>
    );
  }
  if (state === "keep-offline") {
    return (
      <View style={styles.offline}>
        <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelSecondary[scheme] }]}>
          {t("documentReader.notDownloaded")}
        </Text>
        <Pressable accessibilityRole="button" onPress={() => void queue?.pin({ kind: "page", id: pageId }, true).catch(() => undefined)} style={styles.keep}>
          <Text dynamicTypeRamp="headline" style={[typeStyle(typography.button), { color: colors.tint[scheme] }]}>
            {t("documentReader.keepOffline")}
          </Text>
        </Pressable>
      </View>
    );
  }
  return state === "pending" ? null : <>{otherwise}</>;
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
  offline: { gap: space[2], alignItems: "flex-start" },
  keep: { minHeight: hitTarget.min, justifyContent: "center" },
});
