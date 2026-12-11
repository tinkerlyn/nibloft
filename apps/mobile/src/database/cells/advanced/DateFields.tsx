import { useContext, useState } from "react";
import { requireNativeView } from "expo";
import { StyleSheet, Switch, Text, View, useWindowDimensions, type ViewProps } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../../design/tokens";
import { intlLocale } from "../../../reuse/database";
import { AdvancedCellContext } from "./context";
import { EditorButton, EditorInput } from "./controls";
import { changeDate, dateDraft, formatPickerDay, todayForPicker, type DateDraft } from "./date";

import { pickerDay } from "./draft";

export const DatePicker = requireNativeView<
  ViewProps & {
    value: string;
    language: string;
    fieldLabel: string;
    timeOnly: boolean;
    mondayFirst: boolean;
    onPicked: (event: { nativeEvent: { value: string } }) => void;
  }
>("NibloftCore", "DatabaseDatePickerView");

export function DateFields({
  draft,
  setDraft,
  onBlur,
  submit,
}: {
  draft: DateDraft;
  setDraft: (value: DateDraft) => void;
  onBlur: () => void;
  submit: () => void;
}) {
  const { locale, dateOrder, scheme, t } = useAccountPresentation();
  const context = useContext(AdvancedCellContext);
  const { fontScale } = useWindowDimensions();
  const clockHeight = hitTarget.min * Math.min(fontScale, 2);
  const [activeDay, setActiveDay] = useState<"start" | "end">();
  const language = intlLocale(locale, null);
  const today = todayForPicker();
  const label = { color: colors.labelPrimary[scheme], fontSize: typography.contentBody.size };

  function update(patch: Partial<DateDraft>) {
    setDraft(changeDate(draft, patch));
  }

  return (
    <>
      {(draft.hasEnd ? (["start", "end"] as const) : (["start"] as const)).map((part) => {
        const time = part === "start" ? "startTime" : "endTime";
        const dateLabel = t(part === "start" ? (draft.hasEnd ? "cell.start" : "cell.date") : "cell.end");
        const timeLabel = t(part === "start" ? "cell.startTime" : "cell.endTime");
        const day = pickerDay(draft[part], dateOrder);
        return (
          <View key={part} style={styles.section}>
            <Text maxFontSizeMultiplier={2} style={label}>
              {dateLabel}
            </Text>
            <EditorInput
              label={dateLabel}
              value={day === draft[part] ? formatPickerDay(day, language, dateOrder) : draft[part]}
              onChange={(text) => update({ [part]: text })}
              onBlur={onBlur}
              submit={submit}
            />
            <EditorButton
              label={t("view.calendar")}
              action={dateLabel + ", " + (day ? formatPickerDay(day, language, dateOrder) : t("cell.empty"))}
              onPress={() => setActiveDay(activeDay === part ? undefined : part)}
            />
            {activeDay === part && (
              <>
                <DatePicker
                  style={styles.calendar}
                  fieldLabel={dateLabel}
                  language={language}
                  value={day || today}
                  mondayFirst={context?.weekStartsOn === 1}
                  timeOnly={false}
                  onPicked={({ nativeEvent }) => update({ [part]: nativeEvent.value })}
                />
                {!day && <EditorButton label={t("calendar.today")} onPress={() => update({ [part]: today })} />}
              </>
            )}
            {draft.withTime && (
              <View style={styles.time}>
                <Text maxFontSizeMultiplier={2} style={label}>
                  {timeLabel}
                </Text>
                {draft[time] ? (
                  <View style={styles.timeControls}>
                    <DatePicker
                      style={[styles.clock, { height: clockHeight }]}
                      fieldLabel={timeLabel}
                      language={language}
                      value={draft[time]}
                      mondayFirst={false}
                      timeOnly
                      onPicked={({ nativeEvent }) => update({ [time]: nativeEvent.value })}
                    />
                    <EditorButton
                      label={t("cell.clearDate")}
                      action={t("mobileDatabase.removeItem", { name: timeLabel })}
                      onPress={() => update({ [time]: "" })}
                    />
                  </View>
                ) : (
                  <EditorButton
                    label={t("common.add")}
                    action={t("mobileDatabase.addItem", { name: timeLabel })}
                    onPress={() => update({ [time]: "00:00", ...(!draft.start && { start: today }) })}
                  />
                )}
              </View>
            )}
          </View>
        );
      })}
      <View style={styles.toggle}>
        <Text maxFontSizeMultiplier={2} style={[label, styles.switchLabel]}>
          {t("cell.endDate")}
        </Text>
        <Switch
          accessibilityLabel={t("cell.endDate")}
          value={draft.hasEnd}
          onValueChange={(hasEnd) => {
            if (!hasEnd && activeDay === "end") setActiveDay(undefined);
            update({ hasEnd, end: hasEnd ? draft.end || draft.start : draft.end });
          }}
        />
      </View>
      <View style={styles.toggle}>
        <Text maxFontSizeMultiplier={2} style={[label, styles.switchLabel]}>
          {t("cell.includeTime")}
        </Text>
        <Switch accessibilityLabel={t("cell.includeTime")} value={draft.withTime} onValueChange={(withTime) => update({ withTime })} />
      </View>
      <EditorButton
        label={t("cell.clearDate")}
        onPress={() => {
          setActiveDay(undefined);
          setDraft(dateDraft(null, draft.withTime));
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  section: { gap: space[1] },
  calendar: { width: "100%", height: 330 },
  time: { alignItems: "flex-start", gap: space[1] },
  timeControls: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  clock: { width: 156 },
  toggle: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2], minHeight: hitTarget.min },
  switchLabel: { flexShrink: 1 },
});
