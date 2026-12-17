import { useEffect, useSyncExternalStore } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, space } from "../design/tokens";
import { useDownloadQueue, usePageReadiness } from "./context";
import { pauses, reasons } from "./messages";

const idle = () => () => {};

export function usePageReader(pageId?: string) {
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId ?? "");
  const pause = useSyncExternalStore(queue?.subscribe ?? idle, queue?.foregroundPause ?? (() => undefined));
  useEffect(() => {
    if (!queue || !pageId) return;
    const close = queue.viewPage(pageId);
    void queue.recordOpen(pageId).catch(() => undefined);
    return close;
  }, [queue, pageId]);
  return { queue, pageId, readiness, pause };
}

export function ReaderActions({ reader }: { reader: ReturnType<typeof usePageReader> }) {
  const { t, scheme } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const { readiness, pause, queue } = reader;
  const message = account?.state === "needs_sign_in"
    ? "mobileAuth.reauth"
    : pause === "offline" || account?.state === "offline" || account?.state === "connecting"
    ? "mobileDownloads.unavailableOffline"
    : pause && pause !== "account"
      ? pauses[pause]
      : readiness.status === "queued" && readiness.paused
        ? readiness.paused === "offline" ? "mobileDownloads.unavailableOffline" : pauses[readiness.paused]
        : readiness.status === "incomplete"
          ? reasons[readiness.reason]
          : "common.loading";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }} accessibilityLiveRegion="polite">
      {message === "common.loading" && queue && <ActivityIndicator />}
      <Text style={{ color: colors.labelSecondary[scheme] }}>{t(message)}</Text>
    </View>
  );
}
