import { trackerInputSchema, type TimerTracker } from "../../../reuse/timer";
import { randomUUID } from "expo-crypto";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import type { MessageKey } from "../../../reuse/i18n";
import type { TimerController } from "../core/controller";
import { controlStyles, TrackerButton, TrackerChoice, TrackerText, trackingError } from "./controls";
import type { TrackingRemote } from "./remote";
import { TrackerEditor } from "./TrackerEditor";
import { TrackerRun } from "./TrackerRun";

type Selection =
  | { kind: "history" | "run"; tracker: TimerTracker }
  | { kind: "edit"; tracker: TimerTracker }
  | { kind: "template"; workspaces: Awaited<ReturnType<TrackingRemote["workspaces"]>> };

function makeTracker(databaseId: string): TimerTracker {
  const defaults = trackerInputSchema.parse({ name: "Tracker", databaseId, whenProperty: "placeholder" });
  return { ...defaults, name: "", whenProperty: "", id: randomUUID() };
}

function TemplateEditor({
  workspaces,
  remote,
  close,
}: {
  workspaces: Awaited<ReturnType<TrackingRemote["workspaces"]>>;
  remote: TrackingRemote;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const [space, setSpace] = useState(workspaces[0]?.id ?? "");
  const [kind, setKind] = useState<"study" | "work">("study");
  const [error, setError] = useState<MessageKey>();
  const [busy, setBusy] = useState(false);
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{t("mobileTracker.fromTemplate")}</TrackerText>
      <TrackerChoice
        label={t("mobileTracker.template")}
        value={kind}
        choices={[
          ["study", t("mobileTracker.study")],
          ["work", t("mobileTracker.work")],
        ]}
        select={(id) => setKind(id === "work" ? "work" : "study")}
      />
      <TrackerChoice label={t("mobileTracker.space")} value={space} choices={workspaces.map(({ id, name }) => [id, name])} select={setSpace} />
      {error && <TrackerText status>{t(error)}</TrackerText>}
      <View style={controlStyles.row}>
        <TrackerButton title={t("common.cancel")} onPress={close} disabled={busy} />
        <TrackerButton
          title={t("common.add")}
          disabled={!space || busy}
          onPress={() => {
            setBusy(true);
            setError(undefined);
            void remote
              .template(kind, space)
              .then(close, (error: unknown) => setError(trackingError(error)))
              .finally(() => setBusy(false));
          }}
        />
      </View>
    </View>
  );
}

export function TrackingPanel({ remote, controller, idle }: { remote: TrackingRemote; controller?: TimerController; idle: boolean }) {
  const { t, locale } = useAccountPresentation();
  const [view, setView] = useState<Awaited<ReturnType<TrackingRemote["read"]>>>();
  const [selection, select] = useState<Selection>();
  const [workspaces, setWorkspaces] = useState<Awaited<ReturnType<TrackingRemote["workspaces"]>>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const selectedId = selection?.kind === "history" || selection?.kind === "run" ? selection.tracker.id : undefined;
  const online = view?.online === true;
  useEffect(() => {
    let alive = true;
    let read = 0;
    const update = () => {
      const current = ++read;
      void remote
        .read(selectedId)
        .then((view) => {
          if (alive && read === current) setView(view);
        })
        .catch(() => undefined);
    };
    const stop = remote.subscribe(update);
    update();
    return () => {
      alive = false;
      stop();
    };
  }, [remote, selectedId]);
  useEffect(() => {
    if (!online) return;
    let alive = true;
    void remote.refresh().catch(() => undefined);
    void remote
      .workspaces()
      .then((items) => {
        if (alive) setWorkspaces(items);
      })
      .catch(() => {
        if (alive) setWorkspaces([]);
      });
    return () => {
      alive = false;
    };
  }, [remote, online]);
  const close = () => {
    select(undefined);
    setError(undefined);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (error) {
      setError(trackingError(error));
    } finally {
      setBusy(false);
    }
  };
  if (!view?.supported) return null;
  const trackers = view.list?.value.trackers ?? [];
  const databases = view.list?.value.databases ?? [];
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const minutes = (value: number) =>
    new Intl.NumberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "short", maximumFractionDigits: 2 }).format(value);
  function age(fetchedAt: number, stale: boolean) {
    return <TrackerText>{t(stale ? "mobileTracker.stale" : "mobileTracker.updated", { time: time.format(fetchedAt) })}</TrackerText>;
  }
  if (selection?.kind === "edit" && online) return <TrackerEditor tracker={selection.tracker} {...{ databases, remote, close }} />;
  if (selection?.kind === "template" && online) return <TemplateEditor workspaces={selection.workspaces} {...{ remote, close }} />;
  const accessibleTracker = view.access?.reason ? undefined : view.access?.tracker;
  if (selection?.kind === "run" && idle && accessibleTracker?.id === selection.tracker.id && controller)
    return (
      <>
        {!online && <TrackerText status>{t("mobileTracker.offline")}</TrackerText>}
        <TrackerRun tracker={accessibleTracker} {...{ online, remote, close }} start={(startTracker) => controller.command({ startTracker })} />
      </>
    );
  if (selection?.kind === "history") {
    const history = view.history?.value;
    return (
      <View style={controlStyles.section}>
        <TrackerText heading>{t("mobileTracker.history", { name: selection.tracker.name })}</TrackerText>
        {!online && <TrackerText status>{t("mobileTracker.offline")}</TrackerText>}
        {history && view.history && (
          <>
            {age(view.history.fetchedAt, !online || !!error)}
            <TrackerText>{t("mobileTracker.today", { time: minutes(history.today) })}</TrackerText>
            <TrackerText>{t("mobileTracker.thisWeek", { time: minutes(history.week) })}</TrackerText>
            {!history.entries.length && <TrackerText>{t("mobileTracker.noHistory")}</TrackerText>}
            {history.entries.map((entry) => (
              <View key={entry.id} style={controlStyles.stack}>
                <TrackerText>{entry.title || t("common.untitled")}</TrackerText>
                <TrackerText>{time.format(new Date(entry.start ? entry.start : entry.createdAt))}</TrackerText>
                {entry.minutes !== null && <TrackerText>{minutes(entry.minutes)}</TrackerText>}
                {online && entry.canDelete && (
                  <TrackerButton
                    title={t("mobileTracker.deleteEntry")}
                    disabled={busy}
                    onPress={() =>
                      Alert.alert(t("mobileTracker.deleteEntry"), entry.title, [
                        { text: t("common.cancel"), style: "cancel" },
                        { text: t("common.delete"), style: "destructive", onPress: () => void run(() => remote.removeEntry(selection.tracker.id, entry.id)) },
                      ])
                    }
                  />
                )}
              </View>
            ))}
          </>
        )}
        {!history && !busy && !error && <TrackerText>{t("mobileTracker.noCachedHistory")}</TrackerText>}
        {error && <TrackerText status>{t(error)}</TrackerText>}
        <View style={controlStyles.row}>
          <TrackerButton title={t("mobileTimer.done")} onPress={close} />
          {online && <TrackerButton title={t("mobileTracker.refresh")} disabled={busy} onPress={() => void run(() => remote.history(selection.tracker.id))} />}
        </View>
      </View>
    );
  }
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{t("mobileTracker.trackers")}</TrackerText>
      {!online && <TrackerText status>{t("mobileTracker.offline")}</TrackerText>}
      {view.list && age(view.list.fetchedAt, !online || !!error)}
      {!trackers.length && <TrackerText>{t("mobileTracker.noTrackers")}</TrackerText>}
      {error && <TrackerText status>{t(error)}</TrackerText>}
      {trackers.map((tracker) => {
        const editable = view.permitted?.edit.includes(tracker.id);
        return (
          <View key={tracker.id} style={controlStyles.stack}>
            <TrackerText heading>
              {tracker.icon} {tracker.name}
            </TrackerText>
            <View style={controlStyles.row}>
              {idle && editable && (
                <TrackerButton title={t("mobileTracker.startNamed", { name: tracker.name })} onPress={() => select({ kind: "run", tracker })} />
              )}
              {view.permitted?.history.includes(tracker.id) && (
                <TrackerButton
                  title={t("mobileTracker.history", { name: tracker.name })}
                  onPress={() => {
                    select({ kind: "history", tracker });
                    if (online) void run(() => remote.history(tracker.id));
                  }}
                />
              )}
              {online && (
                <>
                  <TrackerButton title={t("mobileTracker.edit")} onPress={() => select({ kind: "edit", tracker })} />
                  <TrackerButton
                    title={t("mobileTracker.delete")}
                    disabled={busy}
                    onPress={() =>
                      Alert.alert(t("mobileTracker.delete"), t("mobileTracker.deleteConfirm", { name: tracker.name }), [
                        { text: t("common.cancel"), style: "cancel" },
                        { text: t("common.delete"), style: "destructive", onPress: () => void run(() => remote.remove(tracker.id)) },
                      ])
                    }
                  />
                </>
              )}
            </View>
          </View>
        );
      })}
      {online && (
        <View style={controlStyles.row}>
          {!!databases.length && (
            <TrackerButton title={t("mobileTracker.newTracker")} onPress={() => select({ kind: "edit", tracker: makeTracker(databases[0]!.id) })} />
          )}
          {!!workspaces.length && <TrackerButton title={t("mobileTracker.fromTemplate")} onPress={() => select({ kind: "template", workspaces })} />}
          <TrackerButton
            title={t("mobileTracker.refresh")}
            disabled={busy}
            onPress={() =>
              void run(async () => {
                await remote.refresh();
                setWorkspaces(await remote.workspaces());
              })
            }
          />
        </View>
      )}
    </View>
  );
}
