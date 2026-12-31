import { useCallback, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../../../account/preferences/SettingsUI";
import { connection } from "../../../connection/runtime";
import type { AccountIdentity } from "../../../connection/types";
import { PageAction } from "../../../design/PageAction";
import { Sheet } from "../../../design/Sheet";
import type { SyncEngine } from "../../../sync/engine";
import { useAsked, useShown } from "../useShown";
import { watchedViewsOnServer } from "../wire";

type Props = {
  identity: AccountIdentity;
  engine: Pick<SyncEngine, "readWatchedView" | "askWatchedViews" | "queueViewWatching" | "subscribeWatching" | "sync">;
  viewId: string;
  databaseId: string;
  /** The view has a filter; without one it shows every item. */
  filtered: boolean;
  online: boolean;
};

/**
 * The bell above a database: whether one watches the view that is open, and under it a sheet to watch or stop. Adapted from
 * `ViewWatchButton` and `ViewWatchPanel` in apps/web/src/notices.
 */
export function ViewWatchBell({ identity, engine, viewId, databaseId, filtered, online }: Props) {
  const { t, scheme } = useAccountPresentation();
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const shown = useShown(
    engine,
    useCallback(() => engine.readWatchedView({ id: viewId, databaseId }), [engine, viewId, databaseId]),
  );
  useAsked(
    useCallback(() => engine.askWatchedViews(() => watchedViewsOnServer(connection, identity)), [engine, identity]),
    { online, waiting: shown?.waiting === true, open },
  );
  if (!shown) return null;
  const watching = shown.watching === true;
  const change = (next: boolean) => {
    setBroken(false);
    void engine.queueViewWatching({ id: viewId, databaseId }, next).then(
      () => {
        AccessibilityInfo.announceForAccessibility(t(next ? "watch.viewing" : "mobileWatch.viewStopped"));
        if (online) void engine.sync();
      },
      () => setBroken(true),
    );
  };
  return (
    <>
      <PageAction scheme={scheme} label={t(watching ? "watch.viewing" : "watch.view")} symbol={watching ? "bell.fill" : "bell"} onPress={() => setOpen(true)} />
      {open && (
        <Sheet scheme={scheme} title={t("watch.view")} cancelLabel={t("common.close")} leading="close" onCancel={() => setOpen(false)}>
          {/* Not known here yet: both can be asked for. */}
          {!watching && <SettingsButton fullWidth label={t("watch.view")} onPress={() => change(true)} />}
          {shown.watching !== false && <SettingsButton fullWidth label={t("watch.stop")} onPress={() => change(false)} />}
          {broken && <SettingsText kind="detail">{t("mobileWatch.failed")}</SettingsText>}
          {shown.waiting && !online && <SettingsText kind="detail">{t("mobileWatch.waiting")}</SettingsText>}
          <SettingsText kind="detail">{t(filtered ? "watch.viewTells" : "watch.viewTellsAll")}</SettingsText>
        </Sheet>
      )}
    </>
  );
}
