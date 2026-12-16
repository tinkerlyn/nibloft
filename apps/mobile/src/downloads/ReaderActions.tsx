import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../design/tokens";
import { useDownloadQueue, usePageReadiness } from "./context";
import { pauses, reasons } from "./messages";
import type { DownloadQueue } from "./queue";
import type { ReadFailure } from "./readers";

const messages = { ...pauses, ...reasons };

export function usePageReader(pageId?: string) {
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId ?? "");
  const pane = useRef<ReturnType<DownloadQueue["openReader"]> | undefined>(undefined);
  const [failure, setFailure] = useState<ReadFailure>();
  useEffect(() => {
    setFailure(undefined);
    if (!queue || !pageId) return;
    const reader = queue.openReader(pageId, setFailure);
    pane.current = reader;
    void queue.recordOpen(pageId).catch(() => undefined);
    return () => {
      pane.current = undefined;
      reader.close();
    };
  }, [queue, pageId]);

  function load() {
    setFailure(undefined);
    return pane.current?.load();
  }
  function keep() {
    if (pageId) void queue?.pin({ kind: "page", id: pageId }, true).catch(() => setFailure("storage"));
  }
  return { queue, pageId, readiness, failure, load, keep };
}

export function ReaderActions({ reader, onLoad, loading = false }: { reader: ReturnType<typeof usePageReader>; onLoad?: () => void; loading?: boolean }) {
  const { t, scheme } = useAccountPresentation();
  const { readiness, failure, queue, pageId } = reader;
  if (!queue || !pageId) return null;
  const status = readiness.status;
  const issue = failure ?? (status === "queued" ? readiness.paused : status === "incomplete" ? readiness.reason : undefined);
  // The PDF original can finish before this pane's annotation identity read.
  const busy = loading || (!issue && (status === "queued" || status === "downloading"));
  const button = [styles.button, { color: colors.tint[scheme] }];
  return (
    <View style={styles.actions}>
      <Text style={{ color: colors.labelSecondary[scheme] }}>
        {t(busy ? "mobileDownloads.queued" : issue ? messages[issue] : "documentReader.notDownloaded")}
      </Text>
      {!busy && (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (reader.load()) onLoad?.();
          }}
          style={styles.target}
        >
          <Text dynamicTypeRamp="headline" style={button}>
            {t("documentReader.load")}
          </Text>
        </Pressable>
      )}
      <Pressable accessibilityRole="button" onPress={reader.keep} style={styles.target}>
        <Text dynamicTypeRamp="headline" style={button}>
          {t("documentReader.keepOffline")}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { gap: space[2], alignItems: "flex-start" },
  target: { minHeight: hitTarget.min, justifyContent: "center" },
  button: { fontSize: typography.button.size, fontWeight: "600" },
});
