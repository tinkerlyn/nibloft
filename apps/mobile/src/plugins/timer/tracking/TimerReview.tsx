import { useEffect, useState } from "react";
import { Alert, View, useWindowDimensions } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { DatePicker } from "../../../database/cells/advanced/DateFields";
import { hitTarget } from "../../../design/tokens";
import { intlLocale, type MessageKey } from "../../../reuse/i18n";
import {
  TIMER_COMMENT_LIMIT,
  timerLogLongEnough,
  timerReviewMinutes,
  trackerFieldsReady,
  trackerFieldsSchema,
  validateTimerReview,
  type TrackerFields,
} from "../../../reuse/timer";
import { equalValue } from "../../../sync/editValues";
import type { NotSent } from "../../../sync/types";
import { controlStyles, TrackerButton, TrackerInput, TrackerText } from "./controls";
import { timerLogIsExpired } from "./journal";
import type { TimerLogReview } from "./model";
import type { TrackingRemote } from "./remote";
import { TrackerPickers } from "./TrackerRun";

export type HeldTimerLog = NotSent & { command: Extract<NotSent["command"], { type: "timer.log" }> };

function DateTime({ part, value, change }: { part: "start" | "end"; value: string; change: (value: string) => void }) {
  const { t, locale } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [calendar, showCalendar] = useState(false);
  const [day = "", time = ""] = value.split("T");
  const dateLabel = t(part === "start" ? "cell.start" : "cell.end");
  const timeLabel = t(part === "start" ? "cell.startTime" : "cell.endTime");
  return (
    <View style={controlStyles.stack}>
      <TrackerInput
        label={dateLabel}
        value={day}
        onChangeText={(day) => change(day + "T" + time)}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="YYYY-MM-DD"
        maxLength={10}
      />
      <TrackerButton title={t("view.calendar")} accessibilityLabel={dateLabel + ", " + t("view.calendar")} onPress={() => showCalendar(!calendar)} />
      {calendar && (
        <DatePicker
          style={{ width: "100%", height: 330 }}
          fieldLabel={dateLabel}
          language={intlLocale(locale, null)}
          value={day}
          mondayFirst={false}
          timeOnly={false}
          onPicked={({ nativeEvent }) => {
            change(nativeEvent.value + "T" + time);
            showCalendar(false);
          }}
        />
      )}
      <TrackerInput
        label={timeLabel}
        value={time}
        onChangeText={(time) => change(day + "T" + time)}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="HH:MM"
        maxLength={5}
      />
      <DatePicker
        style={{ width: 156, height: hitTarget.min * Math.min(fontScale, 2) }}
        fieldLabel={timeLabel + ", " + t("command.clock")}
        language={intlLocale(locale, null)}
        value={time}
        mondayFirst={false}
        timeOnly
        onPicked={({ nativeEvent }) => change(day + "T" + nativeEvent.value)}
      />
    </View>
  );
}

export function TimerReview({
  record,
  remote,
  save,
  discard,
}: {
  record: HeldTimerLog;
  remote: TrackingRemote;
  save: (id: string, review: TimerLogReview) => Promise<void>;
  discard: (id: string) => Promise<void>;
}) {
  const { t } = useAccountPresentation();
  const { input } = record.command.payload;
  // The local journal ID stays stable when a replaced command receives a new wire ID.
  const localId = record.command.id;
  const trackerId = typeof input.trackerId === "string" ? input.trackerId : undefined;
  const [view, setView] = useState<Awaited<ReturnType<TrackingRemote["read"]>>>();
  useEffect(() => {
    let version = 0;
    const update = () => {
      const reading = ++version;
      void remote
        .read(trackerId)
        .then((view) => {
          if (reading === version) setView(view);
        })
        .catch(() => undefined);
    };
    const stop = remote.subscribe(update);
    update();
    return () => {
      version++;
      stop();
    };
  }, [remote, trackerId]);
  const tracker = view?.access?.tracker;
  const [original] = useState<TimerLogReview>(() => ({
    start: String(input.start ?? ""),
    end: String(input.end ?? ""),
    minutes: timerReviewMinutes(Number(input.focusMs)),
    fields: trackerFieldsSchema.safeParse(input.fields).data ?? {},
    comment: typeof input.comment === "string" ? input.comment : "",
  }));
  const [draft, setDraft] = useState(original);
  const [requiredOffline, setRequiredOffline] = useState(false);
  const [invalidNumbers, setInvalidNumbers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const change = (patch: Partial<TimerLogReview>) => {
    setError(undefined);
    setDraft((old) => ({ ...old, ...patch }));
  };
  const changeFields = (patch: TrackerFields) => {
    setError(undefined);
    setDraft((old) => ({ ...old, fields: { ...old.fields, ...patch } }));
  };
  const expired = timerLogIsExpired(record.reason);
  const unconfirmed = expired && record.timerLog?.deliveryUnconfirmed === true;
  const showReuseWarning = view && !view.reuseNotice && (unconfirmed || !equalValue(original, draft));
  const unavailable = expired && view?.renewal !== true;
  const editable = tracker && !view?.access?.reason && (!input.databaseId || input.databaseId === tracker.databaseId);
  const run = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    void work()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "";
        setError(message === "timer_log_renewal_unavailable" ? "mobileTracker.logRenewalUnavailable"
          : message === "definition_edited" ? "mobileTracker.logRetargeted"
          : message === "The original delivery could not be confirmed." ? "mobileTracker.logUnknown"
          : "mobileTimer.saveError");
      })
      .finally(() => setBusy(false));
  };
  function submit() {
    if (!editable || !tracker || unavailable || busy) return;
    const result = validateTimerReview(draft.start, draft.end, draft.minutes);
    if ("error" in result) setError(result.error === "endBeforeStart" ? "mobileTracker.reviewInvalidDates" : "mobileTracker.logRange");
    else if (!timerLogLongEnough(result, tracker)) setError("mobileTracker.shortLog");
    else if (invalidNumbers.length) setError("mobileTracker.reviewInvalidNumber");
    else if (!trackerFieldsReady(tracker, draft.fields)) setError(requiredOffline ? "mobileTracker.reviewPickerQueued" : "mobileTracker.fillRequiredReview");
    else run(() => save(localId, draft));
  }

  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{t("mobileTracker.reviewEntry")}</TrackerText>
      <TrackerText>{record.timerLog?.trackerName ?? tracker?.name}</TrackerText>
      <DateTime part="start" value={draft.start} change={(start) => change({ start })} />
      <DateTime part="end" value={draft.end} change={(end) => change({ end })} />
      <TrackerInput
        label={t(input.mode === "pomodoro" ? "mobileTracker.focusMinutes" : "mobileTracker.reviewMinutes")}
        value={draft.minutes}
        onChangeText={(minutes) => change({ minutes })}
        keyboardType="decimal-pad"
        returnKeyType="done"
        onSubmitEditing={submit}
      />
      {tracker && (
        <TrackerPickers
          remote={remote}
          tracker={tracker}
          online={view?.online === true}
          fields={draft.fields}
          change={changeFields}
          setRequiredOffline={setRequiredOffline}
          setNumberValid={(propertyId, valid) => setInvalidNumbers((old) => [...old.filter((key) => key !== propertyId), ...(!valid ? [propertyId] : [])])}
        />
      )}
      <TrackerInput label={t("mobileTracker.comment")} value={draft.comment} onChangeText={(comment) => change({ comment })} maxLength={TIMER_COMMENT_LIMIT} />
      {!!view && !editable && (
        <TrackerText status>
          {t(input.databaseId && tracker && input.databaseId !== tracker.databaseId ? "mobileTracker.logRetargeted" : "mobileTracker.logRefresh")}
        </TrackerText>
      )}
      {!error && record.reason === "timer_log_range" && <TrackerText status>{t("mobileTracker.logRange")}</TrackerText>}
      {!error && expired && <TrackerText status>{t(unavailable ? "mobileTracker.logRenewalUnavailable" : "mobileTracker.logExpired")}</TrackerText>}
      {showReuseWarning && <TrackerText status>{t("mobileTracker.reviewLegacyReuse")}</TrackerText>}
      {unconfirmed && !unavailable && view?.reuseNotice === false && <TrackerText status>{t("mobileTracker.reviewLegacyPruned")}</TrackerText>}
      {error && <TrackerText status>{t(error)}</TrackerText>}
      <View style={controlStyles.row}>
        <TrackerButton
          title={t("mobileSidebar.discard")}
          disabled={busy}
          onPress={() =>
            Alert.alert(t("mobileSidebar.discard"), undefined, [
              { text: t("common.cancel"), style: "cancel" },
              { text: t("mobileSidebar.discard"), style: "destructive", onPress: () => run(() => discard(localId)) },
            ])
          }
        />
        <TrackerButton title={t("common.save")} disabled={!editable || unavailable || busy} onPress={submit} />
      </View>
    </View>
  );
}
