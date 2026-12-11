import { useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Alert, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { copyShellText } from "../../../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { EmptyState, Skeleton, StatusPill, Toast } from "../../../design/feedback";
import { breakpoints, colors, hitTarget, radius, space, typeScale, typography } from "../../../design/tokens";
import { TimerReview } from "../tracking/TimerReview";
import { controlStyles, TrackerButton, TrackerText } from "../tracking/controls";
import { formatTimerMinutes, type TimerSessionPrompt } from "../../../reuse/timer";
import { describeTimerLog } from "../../../sidebar/notSent";
import type { Translate } from "../../../sidebar/model";
import { savedTimerEntry, timerLogIsExpired } from "../tracking/journal";
import { TrackingPanel } from "../tracking/TrackingPanel";
import { hasTimerTracking } from "../tracking/remote";
import { badgeCount } from "./alerts";
import { durationLimits, MINUTE, modes, type Durations, type TimerState } from "./clock";
import { canToggleTimer, trackedTimer, type TimerController } from "./controller";
import { durationKey, modeKey, phaseKey, timerCaption } from "./labels";
import { TimerControls, TimerSheetBar, TimerSymbol } from "./native";
import { useTimer, useTimerClock } from "./TimerProvider";

const toggleKey = { idle: "mobileTimer.start", running: "mobileTimer.pause", paused: "mobileTimer.resume" } as const;

function run(controller: TimerController | undefined, action: Parameters<TimerController["command"]>[0]) {
  void controller?.command(action).catch(() => undefined);
}

function TimerButton({
  title,
  onPress,
  disabled,
  primary,
  symbol,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  symbol?: string;
}) {
  const { scheme } = useAccountPresentation();
  const [hovered, setHovered] = useState(false);
  const label = (disabled ? colors.labelTertiary : primary ? colors.onTint : colors.labelPrimary)[scheme];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={title}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        symbol && styles.iconButton,
        {
          backgroundColor: (primary && !disabled ? colors.tint : pressed ? colors.fillPressed : hovered ? colors.fillHover : colors.fillSecondary)[scheme],
          opacity: primary && (pressed || hovered) ? 0.85 : 1,
        },
      ]}
    >
      {symbol ? (
        <TimerSymbol symbol={symbol} color={label} style={styles.symbol} />
      ) : (
        <Text style={{ color: label, fontSize: typography.button.size, fontWeight: typography.button.weight, textAlign: "center" }}>{title}</Text>
      )}
    </Pressable>
  );
}

const timeUnits = ["hour", "minute", "second"] as const;

function spokenTime(time: string, units: Intl.NumberFormat[]) {
  const values = time.split(":").map(Number);
  return units
    .slice(-values.length)
    .flatMap((format, index) => {
      const value = values[index];
      return value || index === values.length - 1 ? [format.format(value ?? 0)] : [];
    })
    .join(" ");
}

function TimerClock({ controller, state, compact = false }: { controller?: TimerController; state: TimerState; compact?: boolean }) {
  const { scheme, t, locale } = useAccountPresentation();
  const time = useTimerClock(controller);
  const unitFormats = useMemo(() => timeUnits.map((unit) => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" })), [locale]);
  const spoken = spokenTime(time, unitFormats);
  const phase = state.mode === "pomodoro" && state.status !== "idle" ? phaseKey[state.phase] : timerCaption(state);
  const duration = state.mode === "stopwatch" ? spoken : t("mobileTimer.remaining", { time: spoken });
  return (
    <Text
      accessibilityLabel={t("mobileTimer.clockLabel", { time: duration, phase: t(phase) })}
      accessibilityLiveRegion="none"
      maxFontSizeMultiplier={typography.timerClock.maxScale}
      numberOfLines={1}
      adjustsFontSizeToFit
      minimumFontScale={0.65}
      style={[compact ? styles.widgetClock : styles.clock, { color: (state.status === "paused" ? colors.labelSecondary : colors.labelPrimary)[scheme] }]}
    >
      {time}
    </Text>
  );
}

export function TimerWidget({ onOpen }: { onOpen: () => void }) {
  const { snapshot, controller } = useTimer();
  const { scheme, t } = useAccountPresentation();
  const { profile } = useAccountPreferences();
  const [hovered, setHovered] = useState(false);
  if (!snapshot.enabled) return null;
  const { state } = snapshot;
  const idle = state.status === "idle";
  const tracked = trackedTimer(snapshot) && !hasTimerTracking(profile?.profile);
  const canToggle = canToggleTimer(snapshot, hasTimerTracking(profile?.profile));
  const toggle = t(toggleKey[state.status]);
  const stop = t("mobileTimer.stop");
  const caption = t(timerCaption(state));
  return (
    <View>
      <View style={[styles.widget, { backgroundColor: colors.fillSecondary[scheme] }]}>
        <Pressable
          onPress={onOpen}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          accessibilityRole="button"
          accessibilityLabel={idle ? t("mobileTimer.openTimer") : caption}
          accessibilityHint={tracked ? t("mobileTimer.tracked") : undefined}
          accessibilityActions={
            idle ? undefined : [...(canToggle ? [{ name: "toggleTimer", label: toggle }] : []), ...(!tracked ? [{ name: "stopTimer", label: stop }] : [])]
          }
          onAccessibilityAction={({ nativeEvent }) => {
            if (idle) return;
            if (canToggle && nativeEvent.actionName === "toggleTimer") run(controller, "toggle");
            if (!tracked && nativeEvent.actionName === "stopTimer") run(controller, "stop");
          }}
          style={({ pressed }) => [
            styles.widgetMain,
            { backgroundColor: (pressed ? colors.fillPressed : hovered ? colors.fillHover : colors.fillSecondary)[scheme] },
          ]}
        >
          {badgeCount(state, snapshot.enabled) > 0 && <View accessibilityElementsHidden style={[styles.dot, { backgroundColor: colors.tint[scheme] }]} />}
          {idle ? (
            <Text style={{ color: colors.labelPrimary[scheme], fontSize: typography.sidebarRow.size }}>{t("mobileTimer.timer")}</Text>
          ) : (
            <View style={styles.widgetReadout}>
              <TimerClock controller={controller} state={state} compact />
              <Text style={{ color: colors.labelSecondary[scheme], fontSize: typography.cardMeta.size }}>{caption}</Text>
            </View>
          )}
        </Pressable>
        {!idle && canToggle && (
          <TimerButton title={toggle} symbol={state.status === "running" ? "pause.fill" : "play.fill"} onPress={() => run(controller, "toggle")} />
        )}
        {!idle && !tracked && <TimerButton title={stop} symbol="stop.fill" onPress={() => run(controller, "stop")} />}
      </View>
      {tracked && <Text style={[styles.widgetExplanation, { color: colors.labelSecondary[scheme] }]}>{t("mobileTimer.tracked")}</Text>}
    </View>
  );
}

export function TimerFeedback() {
  const { feedback } = useTimer();
  const { scheme } = useAccountPresentation();
  return feedback ? <Toast key={feedback.id} announce={false} scheme={scheme} message={feedback.message} expiresAt={feedback.expiresAt} /> : null;
}

function DurationInput({ field, amount, onCommit }: { field: keyof Durations; amount: number; onCommit: (value: number) => void }) {
  const { scheme, t } = useAccountPresentation();
  const label = field === "rounds" ? t(durationKey[field]) : t("mobileTimer.minutesField", { label: t(durationKey[field]) });
  const [draft, setDraft] = useState(String(amount));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(String(amount));
  }, [amount]);
  return (
    <View style={styles.setting}>
      <Text style={[styles.label, { color: colors.labelPrimary[scheme] }]}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={draft}
        maxLength={String(durationLimits[field]).length}
        keyboardType="number-pad"
        onChangeText={setDraft}
        onFocus={() => {
          focused.current = true;
        }}
        onEndEditing={({ nativeEvent }) => {
          focused.current = false;
          setDraft(String(amount));
          onCommit(Number(nativeEvent.text));
        }}
        selectTextOnFocus
        style={[styles.input, { backgroundColor: colors.background[scheme], color: colors.labelPrimary[scheme] }]}
      />
    </View>
  );
}

export function TimerPanel() {
  const { snapshot, controller, tracking } = useTimer();
  const { account, profile } = useAccountPreferences();
  const { scheme, t } = useAccountPresentation();
  const { width, fontScale } = useWindowDimensions();
  const { state, prefs } = snapshot;
  const idle = state.status === "idle";
  const trackerSupported = hasTimerTracking(profile?.profile);
  const tracked = trackedTimer(snapshot) && !trackerSupported;
  const phase = state.mode === "pomodoro" && !idle ? state.phase : null;
  const phaseLabel = phase ? t(phaseKey[phase]) : null;
  const caption = state.status === "paused" ? t("mobileTimer.paused") : phaseLabel;
  const previous = useRef<string | null>(null);
  const labels = useMemo(() => modes.map((mode) => t(modeKey[mode])), [t]);
  const accessibilityText = fontScale >= typeScale.accessibility;
  const round = ((state.round - 1) % state.durations.rounds) + 1;
  const roundLabel = t("mobileTimer.round", { round, rounds: state.durations.rounds });
  useEffect(() => {
    if (phaseLabel && previous.current && phaseLabel !== previous.current) {
      // Completion is announced separately by the provider, even with the sheet closed.
      AccessibilityInfo.announceForAccessibilityWithOptions(phaseLabel, { queue: true });
    }
    previous.current = phaseLabel;
  }, [phaseLabel]);

  if (!snapshot.enabled)
    return (
      <EmptyState
        scheme={scheme}
        title={t("mobileTimer.unavailable")}
        message={t("mobileTimer.disabled")}
        glyph={<TimerSymbol symbol="timer" color={colors.labelTertiary[scheme]} style={styles.emptyGlyph} />}
      />
    );
  if (!snapshot.server)
    return (
      <View style={styles.face}>
        <Skeleton label={t("mobileTimer.loading")} scheme={scheme} style={styles.clockSkeleton} />
      </View>
    );
  return (
    <View style={styles.panel}>
      <TimerControls
        modes={labels}
        index={modes.indexOf(state.mode)}
        modeLabel={t("mobileTimer.mode")}
        menuTitle={t("mobileTimer.modeLabel", { mode: t(modeKey[state.mode]) })}
        editable={idle}
        style={[styles.modePicker, accessibilityText && { minHeight: hitTarget.min * fontScale }]}
        onMode={({ nativeEvent }) => {
          const mode = modes[nativeEvent.index];
          if (idle && mode) run(controller, { mode });
        }}
      />
      <View style={styles.face}>
        <TimerClock controller={controller} state={state} />
        {caption && <Text style={[styles.label, { color: colors.labelSecondary[scheme] }]}>{caption}</Text>}
        {state.mode === "pomodoro" &&
          (accessibilityText ? (
            <Text style={[styles.label, { color: colors.labelSecondary[scheme] }]}>{roundLabel}</Text>
          ) : (
            <View accessible accessibilityLabel={roundLabel} style={styles.dots}>
              {Array.from({ length: state.durations.rounds }, (_, index) => (
                <View
                  key={index}
                  style={[styles.dot, { backgroundColor: (index < round - Number(state.phase === "focus") ? colors.tint : colors.separatorStrong)[scheme] }]}
                />
              ))}
            </View>
          ))}
        {(state.status === "running" || snapshot.synced) && snapshot.pending.length > 0 && account?.state === "offline" && (
          <StatusPill scheme={scheme}>{t("mobileTimer.waiting")}</StatusPill>
        )}
      </View>
      <View style={styles.actions}>
        <TimerButton
          title={t(toggleKey[state.status])}
          primary
          disabled={!canToggleTimer(snapshot, trackerSupported)}
          onPress={() => run(controller, "toggle")}
        />
        {!idle && <TimerButton title={t("mobileTimer.stop")} disabled={tracked} onPress={() => run(controller, "stop")} />}
        {!idle && state.mode === "pomodoro" && <TimerButton title={t("mobileTimer.skip")} disabled={tracked} onPress={() => run(controller, "skip")} />}
      </View>
      {tracked && <Text style={[styles.explanation, { color: colors.labelSecondary[scheme] }]}>{t("mobileTimer.tracked")}</Text>}
      {idle && state.mode !== "stopwatch" && (
        <View style={[styles.settings, { backgroundColor: colors.fillSecondary[scheme] }, width < breakpoints.narrowest && styles.tightSettings]}>
          {(state.mode === "countdown" ? (["countdown"] as const) : (["focus", "short", "long", "rounds"] as const)).map((field) => (
            <DurationInput
              key={field}
              field={field}
              amount={(snapshot.synced ? prefs.durations : state.durations)[field]}
              onCommit={(minutes) => run(controller, { duration: field, minutes })}
            />
          ))}
          {state.mode === "pomodoro" &&
            (["autoStartBreaks", "autoStartFocus"] as const).map((field) => (
              <View key={field} style={styles.setting}>
                <Text style={[styles.label, { color: colors.labelPrimary[scheme] }]}>{t(`mobileTimer.${field}`)}</Text>
                <Switch
                  accessibilityLabel={t(`mobileTimer.${field}`)}
                  value={prefs[field]}
                  onValueChange={(enabled) => run(controller, { autoStart: field, enabled })}
                />
              </View>
            ))}
        </View>
      )}
      {trackerSupported && tracking && <TrackingPanel key={account?.identity.userId} remote={tracking} controller={controller} idle={idle} />}
    </View>
  );
}

function SessionPrompt({ prompt, controller }: { prompt: TimerSessionPrompt; controller?: TimerController }) {
  const { t, locale } = useAccountPresentation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const answer = (choice: Parameters<TimerController["resolvePrompt"]>[1]) => {
    if (!controller || busy) return;
    setBusy(true);
    setFailed(false);
    void controller
      .resolvePrompt(prompt, choice)
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };
  const time =
    prompt.kind === "idle"
      ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(prompt.at)
      : formatTimerMinutes(prompt.duration / MINUTE, locale);
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{t(prompt.kind === "idle" ? "mobileTracker.idlePrompt" : "mobileTracker.maxPrompt", { time })}</TrackerText>
      {failed && <TrackerText status>{t("mobileTimer.saveError")}</TrackerText>}
      <View style={controlStyles.row}>
        <TrackerButton title={t("mobileTracker.discardSession")} accessibilityHint={t("mobileTracker.discardSessionHint")} disabled={busy} onPress={() => answer("discard")} />
        {prompt.kind === "idle" && <TrackerButton title={t("mobileTracker.trimIdle")} disabled={busy} onPress={() => answer("trim")} />}
        <TrackerButton title={t("mobileTracker.keepRunning")} disabled={busy} onPress={() => answer("keep")} />
      </View>
    </View>
  );
}

export function confirmDismissTimerNotice(t: Translate, dismiss: () => void) {
  Alert.alert(t("mobileTracker.dismissSavedEntry"), t("mobileTracker.dismissSavedEntryConfirm"), [
    { text: t("common.cancel"), style: "cancel" },
    { text: t("mobileTracker.dismissSavedEntry"), style: "destructive", onPress: dismiss },
  ]);
}

export function TimerSheet({ open, onClose, openSavedEntry }: {
  open: boolean; onClose: () => void; openSavedEntry?: (databaseId: string, rowId: string) => void;
}) {
  const presentation = useAccountPresentation();
  const { scheme, t } = presentation;
  const { snapshot, controller, tracking, reviews, selectedReview, selectReview, saveReview, discardReview, markUnsupportedReviewShown, foreground } = useTimer();
  const [hiddenPrompt, hidePrompt] = useState<string>();
  const [hiddenReviews, hideReviews] = useState<ReadonlySet<string>>(() => new Set());
  const [visibleUnsupportedReview, setVisibleUnsupportedReview] = useState<string>();
  const [noticeError, setNoticeError] = useState<{ id: string; copy?: true }>();
  const { prompt } = snapshot;
  const promptKey = prompt && [prompt.session, prompt.kind, prompt.at].join(":");
  const renewal = tracking?.canRenew() === true;
  const autoReviews = reviews?.filter(({ reason, command, timerLog }) =>
    reason === "timer_log_already_saved" || reason === "timer_log_review" || reason === "timer_log_range" ||
    (timerLogIsExpired(reason) && (renewal || !timerLog?.unsupportedReviewShown || command.id === visibleUnsupportedReview)));
  const review = reviews?.find(({ command }) => command.id === selectedReview)
    ?? autoReviews?.find(({ command }) => !hiddenReviews.has(command.id));
  const hiddenReview = autoReviews?.find(({ command }) => hiddenReviews.has(command.id));
  const prompting = !!prompt && promptKey !== hiddenPrompt;
  const editing = !prompt && review && tracking && saveReview && discardReview;
  const existing = editing ? savedTimerEntry(review) : undefined;
  const notice = existing && review ? describeTimerLog(review, t, presentation) : undefined;
  const automaticallyShown = editing && foreground && !renewal && timerLogIsExpired(review.reason) && !review.timerLog?.unsupportedReviewShown
    ? review.command.id : undefined;
  useEffect(() => {
    if (!automaticallyShown || !markUnsupportedReviewShown) return;
    setVisibleUnsupportedReview(automaticallyShown);
    markUnsupportedReviewShown(automaticallyShown);
  }, [automaticallyShown, markUnsupportedReviewShown]);
  function closeSheet() {
    if (prompting) hidePrompt(promptKey);
    if (editing) {
      hideReviews((previous) => new Set(previous).add(review.command.id));
      setVisibleUnsupportedReview(undefined);
      selectReview?.();
    }
    onClose();
  }
  function dismissNotice() {
    if (!review || !discardReview) return;
    confirmDismissTimerNotice(t, () => {
      setNoticeError(undefined);
      void discardReview(review.command.id)
        .then(closeSheet)
        .catch(() => setNoticeError({ id: review.command.id }));
    });
  }
  return (
    <Modal visible={open || (foreground === true && (prompting || !!editing))} animationType="none" presentationStyle="pageSheet" onRequestClose={closeSheet}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.background[scheme] }} accessibilityViewIsModal>
        <TimerSheetBar title={t("mobileTimer.timer")} done={t("mobileTimer.done")} onDone={closeSheet} style={styles.sheetBar} />
        <ScrollView
          key={prompting ? promptKey : editing ? review.command.id : "timer"}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          onTouchStart={controller?.noteActivity}
          onTouchMove={controller?.noteActivity}
          contentContainerStyle={styles.sheet}
        >
          {prompting ? (
            <SessionPrompt key={promptKey} prompt={prompt} controller={controller} />
          ) : editing && existing && notice ? (
            <View style={controlStyles.section}>
              <TrackerText heading>{t("mobileTracker.savedEntryTitle")}</TrackerText>
              <TrackerText status>{notice.message}</TrackerText>
              {!!notice.intent && <TrackerText>{notice.intent}</TrackerText>}
              {noticeError?.id === review.command.id && <TrackerText status>{t(noticeError.copy ? "mobileSecurity.copyFailed" : "mobileTimer.saveError")}</TrackerText>}
              <View style={controlStyles.row}>
                {notice.copyText && <TrackerButton title={t("common.copy")} onPress={() => {
                  setNoticeError(undefined);
                  void copyShellText(notice.copyText!).catch(() => setNoticeError({ id: review.command.id, copy: true }));
                }} />}
                {openSavedEntry && !existing.trashed && <TrackerButton title={t("mobileTracker.openSavedEntry")} onPress={() => {
                  closeSheet();
                  openSavedEntry(existing.databaseId, existing.rowId);
                }} />}
                <TrackerButton title={t("mobileTracker.dismissSavedEntry")} onPress={dismissNotice} />
              </View>
            </View>
          ) : editing ? (
            <TimerReview key={review.command.id} record={review} remote={tracking} save={saveReview} discard={discardReview} />
          ) : (
            <>
              {prompt && <TrackerButton title={t("mobileTracker.reviewSession")} onPress={() => hidePrompt(undefined)} />}
              {!prompt && hiddenReview && <TrackerButton title={t("mobileTracker.reviewEntry")} onPress={() => selectReview?.(hiddenReview.command.id)} />}
              <TimerPanel />
            </>
          )}
        </ScrollView>
        <TimerFeedback />
      </SafeAreaView>
    </Modal>
  );
}

/** Keeps a trial entry available in the pre-shell Debug route. */
export function TimerTrial() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <TimerWidget onOpen={() => setOpen(true)} />
      <TimerSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const styles = StyleSheet.create({
  sheet: { padding: space[5] },
  sheetBar: { height: hitTarget.min },
  panel: { gap: space[4] },
  label: { fontSize: typography.contentBody.size, flexShrink: 1 },
  face: { alignItems: "center", gap: space[2], paddingVertical: space[4] },
  clock: {
    fontSize: typography.timerClock.size,
    lineHeight: typography.timerClock.lineHeight,
    fontVariant: ["tabular-nums"],
    fontWeight: typography.timerClock.weight,
    textAlign: "center",
  },
  clockSkeleton: { width: space[24] * 2, height: typography.timerClock.lineHeight },
  modePicker: { minHeight: hitTarget.min },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center", gap: space[2] },
  button: { minHeight: hitTarget.min, paddingHorizontal: space[3], borderRadius: radius.control, justifyContent: "center", alignItems: "center" },
  iconButton: { width: hitTarget.min, paddingHorizontal: 0 },
  symbol: { width: space[5], height: space[5] },
  emptyGlyph: { width: hitTarget.min, height: hitTarget.min },
  dots: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
  dot: { width: space[2], height: space[2], borderRadius: radius.capsule },
  widget: {
    minHeight: hitTarget.min,
    borderRadius: radius.capsule,
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    maxWidth: "100%",
    paddingHorizontal: space[1],
  },
  widgetMain: {
    minHeight: hitTarget.min,
    paddingHorizontal: space[2],
    borderRadius: radius.capsule,
    flexShrink: 1,
    flexDirection: "row",
    gap: space[2],
    alignItems: "center",
  },
  widgetReadout: { flexShrink: 1, paddingVertical: space[1] },
  widgetClock: { fontSize: typography.contentBody.size, fontWeight: typography.timerClock.weight, fontVariant: ["tabular-nums"] },
  widgetExplanation: { fontSize: typography.cardMeta.size, padding: space[1] },
  settings: { borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[1] },
  tightSettings: { paddingHorizontal: space[2] },
  setting: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space[2], minHeight: hitTarget.min },
  input: { padding: space[2], borderRadius: radius.control, minHeight: hitTarget.min, fontSize: typography.contentBody.size },
  explanation: { fontSize: typography.cardMeta.size, textAlign: "center" },
});
