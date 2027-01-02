import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction } from "../../design/PageAction";
import { annotationColor, colors, hitTarget, space } from "../../design/tokens";
import { DiscoveryText } from "../../library/DiscoveryViews";
import { intlLocale, numberFormat } from "../../reuse/i18n";
import type { SectionProps } from "../places";
import { isNotFound, readProgress } from "../remote";

/** Several changes that arrive together are one reason to ask again, in milliseconds. */
const TOGETHER = 500;

type Read = { progress: Awaited<ReturnType<typeof readProgress>> } | { failed: "off" | "other" };

/**
 * How much of the items of a project, a sprint or a release is done, as on the web (apps/web/src/trackers/Progress.tsx). The
 * server counts: this iPad may not have all the items, and a number that leaves some out says something wrong.
 */
export function Progress({ identity, pageId, online, member, unavailable, onItems }: SectionProps) {
  const { t, scheme, locale } = useAccountPresentation();
  const [read, setRead] = useState<Read>();
  const [attempt, setAttempt] = useState(0);
  const { issuer, instanceId, userId } = identity;
  useEffect(() => {
    if (!online) return;
    const asking = new AbortController();
    const { signal } = asking;
    void readProgress({ issuer, instanceId, userId }, pageId, signal).then(
      (progress) => !signal.aborted && setRead({ progress }),
      (error: unknown) => !signal.aborted && setRead((before) => (isNotFound(error) ? { failed: "off" } : before && "progress" in before ? before : { failed: "other" })),
    );
    return () => asking.abort();
  }, [issuer, instanceId, userId, pageId, online, attempt]);
  const items = read && "progress" in read ? read.progress?.databaseId : undefined;
  useEffect(() => {
    if (!online || !items || !onItems) return;
    let later: ReturnType<typeof setTimeout> | undefined;
    const stop = onItems(items, () => {
      clearTimeout(later);
      later = setTimeout(() => setAttempt((value) => value + 1), TOGETHER);
    });
    return () => {
      clearTimeout(later);
      stop();
    };
  }, [online, items, onItems]);

  if (!read)
    return online ? (
      <View accessible accessibilityRole="progressbar" accessibilityLabel={t("common.loading")} style={styles.loading}>
        <ActivityIndicator color={colors.labelSecondary[scheme]} />
      </View>
    ) : (
      <DiscoveryText>{t("mobileFeatures.progressNeedsConnection")}</DiscoveryText>
    );
  if ("failed" in read) {
    // Where the feature is on, it is only an item that the server doesn't have yet.
    if (read.failed === "off") return <DiscoveryText>{member ? t("trackerSetup.progressNone") : unavailable}</DiscoveryText>;
    return (
      <View style={styles.failed}>
        <DiscoveryText>{t("mobileFeatures.progressFailed")}</DiscoveryText>
        <PageAction
          scheme={scheme}
          symbol="arrow.clockwise"
          label={t("common.tryAgain")}
          title={t("common.tryAgain")}
          disabled={!online}
          onPress={() => {
            setRead(undefined);
            setAttempt((value) => value + 1);
          }}
        />
      </View>
    );
  }
  const { progress } = read;
  if (!progress || !(progress.total || progress.cancelled)) return <DiscoveryText>{t("trackerSetup.progressNone")}</DiscoveryText>;
  const { done, started, total, cancelled } = progress;
  const share = total ? done / total : 0;
  // Rounded down: nothing is at 100 % while an item is open.
  const percent = numberFormat({ style: "percent" }, intlLocale(locale)).format(Math.floor(share * 100) / 100);
  return (
    <View style={styles.progress}>
      <View accessibilityElementsHidden style={[styles.bar, { backgroundColor: colors.fillSecondary[scheme] }]}>
        <View style={{ flex: done, backgroundColor: annotationColor.green }} />
        <View style={{ flex: started, backgroundColor: annotationColor.blue }} />
        <View style={{ flex: Math.max(0, total - done - started) }} />
      </View>
      <DiscoveryText>{t("trackerSetup.progressDone", { done, total, percent })}</DiscoveryText>
      {started > 0 && <DiscoveryText>{t("trackerSetup.progressStarted", { count: started })}</DiscoveryText>}
      {cancelled > 0 && <DiscoveryText>{t("trackerSetup.progressCancelled", { count: cancelled })}</DiscoveryText>}
    </View>
  );
}

const styles = StyleSheet.create({
  progress: { gap: space[1], paddingVertical: space[1] },
  bar: { height: 8, borderRadius: 4, overflow: "hidden", flexDirection: "row" },
  loading: { minHeight: hitTarget.min, alignItems: "flex-start", justifyContent: "center" },
  failed: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] },
});
