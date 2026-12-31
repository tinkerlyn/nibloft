import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../../../account/preferences/SettingsUI";
import { connection } from "../../../connection/runtime";
import type { AccountIdentity } from "../../../connection/types";
import { SettingsCell, SettingsRow, SettingsSection } from "../../../design/SettingsList";
import { space } from "../../../design/tokens";
import type { WatchedView } from "../../../reuse/notices";
import type { SyncEngine } from "../../../sync/engine";
import { openAccountSync } from "../../../sync/native";
import { useAsked, useShown } from "../useShown";
import { watchedViewsOnServer } from "../wire";

type Props = { identity: AccountIdentity; online: boolean; open(pageId: string): void };

/** The views one watches, to open or to stop, in the account's settings. As `WatchedViews` in apps/web/src/notices/NoticeSettings.tsx. */
export function WatchedViews(props: Props) {
  const { identity } = props;
  const [opened, setOpened] = useState<{ identity: AccountIdentity; engine: SyncEngine }>();
  useEffect(() => {
    let live = true;
    void openAccountSync(identity).then(
      (engine) => live && setOpened({ identity, engine }),
      () => undefined,
    );
    return () => void (live = false);
  }, [identity]);
  // An older server doesn't let devices watch views.
  if (opened?.identity !== identity || !opened.engine.supportsWatchedViews()) return null;
  return <Views {...props} engine={opened.engine} />;
}

function Views({ identity, online, open, engine }: Props & { engine: SyncEngine }) {
  const { t, scheme } = useAccountPresentation();
  const [broken, setBroken] = useState(false);
  const shown = useShown(engine, engine.readWatchedViews);
  const error = useAsked(
    useCallback(() => engine.askWatchedViews(() => watchedViewsOnServer(connection, identity)), [engine, identity]),
    { online, waiting: shown?.waiting === true, open: true },
  );
  if (!shown) return null;
  const { views, known, waiting } = shown;
  const stop = ({ id, database }: WatchedView) => {
    setBroken(false);
    void engine.queueViewWatching({ id, databaseId: database.id }, false).then(
      () => {
        AccessibilityInfo.announceForAccessibility(t("mobileWatch.viewStopped"));
        if (online) void engine.sync();
      },
      () => setBroken(true),
    );
  };
  const note = broken
    ? t("mobileWatch.failed")
    : waiting && !online
      ? t("mobileWatch.waiting")
      : !known
        ? t(!online || error !== undefined ? "mobileWatch.viewsUnknown" : "common.loading")
        : views.length
          ? t("watch.viewsHelp")
          : undefined;
  return (
    <SettingsSection scheme={scheme} header={t("watch.views")} footer={note}>
      {known && !views.length && (
        <SettingsCell>
          <SettingsText kind="detail">{t("watch.viewsNone")}</SettingsText>
        </SettingsCell>
      )}
      {views.map((view) => {
        const { id, name, type, database, page } = view;
        const title = name || t(`view.${type}`);
        return (
          <View key={id} style={styles.view}>
            <View style={styles.names}>
              <SettingsRow
                scheme={scheme}
                label={title}
                detail={[database.title || t("common.untitled"), page && t("watch.viewOn", { page: page.title || t("common.untitled") })].filter(Boolean).join(" ")}
                symbol="line.3.horizontal.decrease"
                chevron={false}
                onPress={() => open(page?.id ?? database.id)}
              />
            </View>
            <SettingsButton label={t("watch.stop")} accessibilityLabel={t("watch.viewStop", { name: title })} onPress={() => stop(view)} />
          </View>
        );
      })}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  view: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", paddingEnd: space[4], paddingBottom: space[1] },
  names: { flexGrow: 1, flexShrink: 1, flexBasis: 200 },
});
