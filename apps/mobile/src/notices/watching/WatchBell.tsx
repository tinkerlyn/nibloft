import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../../account/preferences/SettingsUI";
import { connection } from "../../connection/runtime";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { Sheet } from "../../design/Sheet";
import { colors, hitTarget, radius, space } from "../../design/tokens";
import { useShell } from "../../shell/context";
import type { SyncEngine } from "../../sync/engine";
import type { ShownWatching } from "./replica";
import { watchersOnServer } from "./wire";

/** Whoever only passes a page asks nothing. */
export const askAfter = 600;

type Props = {
  identity: AccountIdentity;
  /** The person's own name, for the list before the server has a change. */
  name?: string;
  engine: Pick<SyncEngine, "readWatching" | "askWatching" | "queueWatching" | "subscribeWatching" | "sync">;
  pageId: string;
  online: boolean;
};

/**
 * The bell of the page or item in use, in the toolbar: whether one watches it, and under it a sheet to watch or stop, with why and
 * who else does. Adapted from `WatchButton` and `WatchPanel` in apps/web/src/notices.
 */
export function WatchBell({ identity, name, engine, pageId, online }: Props) {
  const { t } = useAccountPresentation();
  const { registerToolbar } = useShell();
  const [shown, setShown] = useState<ShownWatching>();
  const [open, setOpen] = useState(false);
  // `refused`: there is nothing here that this account could watch.
  const [asked, setAsked] = useState<"refused" | "failed">();
  const { userId } = identity;

  useEffect(() => {
    let live = true;
    let version = 0;
    const refresh = () => {
      const read = ++version;
      void engine.readWatching(pageId, { id: userId, name }).then(
        (next) => {
          if (live && read === version) setShown(next);
        },
        () => {
          if (live && read === version) setShown(undefined);
        },
      );
    };
    const stop = engine.subscribeWatching(refresh);
    refresh();
    return () => {
      live = false;
      stop();
    };
  }, [engine, pageId, userId, name]);

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const ask = useCallback(() => {
    void engine
      .askWatching(pageId, (id) => watchersOnServer(connection, identity, id))
      .then(
        () => live.current && setAsked(undefined),
        (error: unknown) => {
          const status = error instanceof ConnectionError ? error.details.status : undefined;
          if (live.current) setAsked(status === 400 || status === 403 || status === 404 ? "refused" : "failed");
        },
      );
  }, [engine, identity, pageId]);
  // When the page opens, when there is a connection again, when a change made here has arrived, and when the sheet opens.
  const waiting = shown?.waiting === true;
  useEffect(() => {
    if (!online || waiting) return;
    if (open) return ask();
    const timer = setTimeout(ask, askAfter);
    return () => clearTimeout(timer);
  }, [online, waiting, open, ask]);

  const available = !!shown && asked !== "refused";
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
      failed={asked === "failed"}
      close={() => setOpen(false)}
      change={async (next) => {
        await engine.queueWatching(pageId, next);
        AccessibilityInfo.announceForAccessibility(t(next ? "watch.watching" : "watch.stopped"));
        if (online) void engine.sync();
      }}
    />
  );
}

type SheetProps = { shown: ShownWatching; online: boolean; failed: boolean; close(): void; change(watching: boolean): Promise<void> };

function WatchSheet({ shown: { info, watching, waiting }, online, failed, close, change }: SheetProps) {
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
            <View key={id} accessible accessibilityLabel={name} style={styles.person}>
              <View style={[styles.avatar, { backgroundColor: colors.fillSecondary[scheme] }]}>
                <Text allowFontScaling={false} style={{ color: colors.labelPrimary[scheme] }}>
                  {Array.from(name.trim())[0]?.toLocaleUpperCase() ?? ""}
                </Text>
              </View>
              <View style={styles.name}>
                <SettingsText>{name}</SettingsText>
              </View>
            </View>
          ))}
        </View>
      ) : (
        <SettingsText kind="detail">{t(!online || failed ? "mobileWatch.unknown" : "common.loading")}</SettingsText>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  texts: { gap: space[1] },
  people: { gap: space[1], paddingTop: space[2] },
  person: { flexDirection: "row", alignItems: "center", gap: space[3], minHeight: hitTarget.min },
  avatar: { width: 28, height: 28, borderRadius: radius.capsule, alignItems: "center", justifyContent: "center" },
  name: { flex: 1, minWidth: 0 },
});
