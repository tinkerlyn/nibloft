import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../../account/preferences/SettingsUI";
import { connection } from "../../connection/runtime";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { Sheet } from "../../design/Sheet";
import { space } from "../../design/tokens";
import { useShell } from "../../shell/context";
import type { SyncEngine } from "../../sync/engine";
import type { ShownWatching } from "./replica";
import { AddWatchers } from "./AddWatchers";
import { Person } from "./Person";
import { useAsked, useShown } from "./useShown";
import { watchersOnServer } from "./wire";

type Props = {
  identity: AccountIdentity;
  /** The person's own name, for the list before the server has a change. */
  name?: string;
  engine: Pick<SyncEngine, "readWatching" | "askWatching" | "queueWatching" | "subscribeWatching" | "sync">;
  pageId: string;
  online: boolean;
  /** Where the server admits it, whoever may comment on the page can add others. */
  canAdd: boolean;
};

/**
 * The bell of the page or item in use, in the toolbar: whether one watches it, and under it a sheet to watch or stop, with why and
 * who else does. Adapted from `WatchButton` and `WatchPanel` in apps/web/src/notices.
 */
export function WatchBell({ identity, name, engine, pageId, online, canAdd }: Props) {
  const { t } = useAccountPresentation();
  const { registerToolbar } = useShell();
  const [open, setOpen] = useState(false);
  const { userId } = identity;
  const shown = useShown(
    engine,
    useCallback(() => engine.readWatching(pageId, { id: userId, name }), [engine, pageId, userId, name]),
  );
  const ask = useCallback(() => engine.askWatching(pageId, (id) => watchersOnServer(connection, identity, id)), [engine, identity, pageId]);
  const error = useAsked(ask, { online, waiting: shown?.waiting === true, open });
  const status = error instanceof ConnectionError ? error.details.status : undefined;
  // There is nothing here that this account could watch.
  const refused = status === 400 || status === 403 || status === 404;

  const available = !!shown && !refused;
  const watching = shown?.watching === true;
  useEffect(() => {
    if (!available) return;
    return registerToolbar({
      id: "watching",
      placement: "trailing",
      items: [{ id: "bell", title: t(watching ? "watch.watching" : "watch.watch"), symbol: watching ? "bell.fill" : "bell", run: () => setOpen(true) }],
    });
  }, [available, watching, registerToolbar, t]);

  if (!open || !available) return null;
  return (
    <WatchSheet
      shown={shown}
      online={online}
      failed={error !== undefined}
      close={() => setOpen(false)}
      change={async (next) => {
        await engine.queueWatching(pageId, next);
        AccessibilityInfo.announceForAccessibility(t(next ? "watch.watching" : "watch.stopped"));
        if (online) void engine.sync();
      }}
    >
      {canAdd && shown.comments && <AddWatchers {...{ identity, engine, pageId, online }} watching={shown.info?.people.length} />}
    </WatchSheet>
  );
}

type SheetProps = { shown: ShownWatching; online: boolean; failed: boolean; close(): void; change(watching: boolean): Promise<void>; children?: ReactNode };

function WatchSheet({ shown: { info, watching, waiting }, online, failed, close, change, children }: SheetProps) {
  const { t, scheme } = useAccountPresentation();
  const [broken, setBroken] = useState(false);
  const toggle = (next: boolean) => {
    setBroken(false);
    void change(next).catch(() => setBroken(true));
  };
  const why = !info ? null : !info.watching ? (info.reason ? t("watch.stopped") : null) : info.reason && info.reason !== "manual" ? t(`watch.why.${info.reason}`) : null;
  return (
    <Sheet scheme={scheme} title={t("watch.people")} cancelLabel={t("common.close")} leading="close" onCancel={close}>
      {watching === undefined ? (
        // Not known here yet: both can be asked for.
        <>
          <SettingsButton fullWidth label={t("watch.watch")} onPress={() => toggle(true)} />
          <SettingsButton fullWidth label={t("watch.stop")} onPress={() => toggle(false)} />
        </>
      ) : (
        <SettingsButton fullWidth label={t(watching ? "watch.stop" : "watch.watch")} onPress={() => toggle(!watching)} />
      )}
      <View style={styles.texts}>
        {broken && <SettingsText kind="detail">{t("mobileWatch.failed")}</SettingsText>}
        {waiting && !online && <SettingsText kind="detail">{t("mobileWatch.waiting")}</SettingsText>}
        {why && <SettingsText kind="detail">{why}</SettingsText>}
        {info && <SettingsText kind="detail">{t(info.changes ? "watch.tellsItem" : "watch.tellsPage")}</SettingsText>}
      </View>
      {info ? (
        <View style={styles.people}>
          <SettingsText kind="header">{t("watch.people")}</SettingsText>
          {!info.people.length && <SettingsText kind="detail">{t("watch.nobody")}</SettingsText>}
          {info.people.map(({ id, name }) => (
            <View key={id} accessible accessibilityLabel={name}>
              <Person name={name} />
            </View>
          ))}
        </View>
      ) : (
        <SettingsText kind="detail">{t(!online || failed ? "mobileWatch.unknown" : "common.loading")}</SettingsText>
      )}
      {children}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  texts: { gap: space[1] },
  people: { gap: space[1], paddingTop: space[2] },
});
