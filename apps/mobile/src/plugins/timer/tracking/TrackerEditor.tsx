import { trackerColumnsValid, trackerInputSchema, trackerModes, trackerPickerTypes, trackerPresetExclusions, type TimerTracker } from "../../../reuse/timer";
import { useMemo, useState } from "react";
import { Switch, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { accountKey } from "../../../connection";
import { IconPickerAnchor } from "../../../icons/IconPicker";
import type { MessageKey } from "../../../reuse/i18n";
import { modeKey } from "../core/labels";
import type { TrackerList } from "./cache";
import { controlStyles, TrackerButton, TrackerChoice, TrackerInput, TrackerText, trackingError, useTrackerResource, type Choice } from "./controls";
import type { TrackingRemote } from "./remote";

export function TrackerEditor({
  tracker,
  databases,
  remote,
  close,
}: {
  tracker: TimerTracker;
  databases: TrackerList["databases"];
  remote: TrackingRemote;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const [draft, setDraft] = useState(tracker);
  const [choosingIcon, setChoosingIcon] = useState(false);
  const [numbers, setNumbers] = useState({ minMinutes: String(tracker.minMinutes), maxHours: String(tracker.maxHours) });
  const [presetId, setPresetId] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const loadColumns = useMemo(() => {
    if (!databases.some(({ id }) => id === draft.databaseId)) return;
    return () => {
      void revision;
      return remote.columns(draft.databaseId);
    };
  }, [remote, draft.databaseId, databases, revision]);
  const columns = useTrackerResource(loadColumns);
  const properties = columns?.data?.properties ?? [];
  const none: Choice = ["", t("mobileTracker.none")];
  const choices = (type: string) => properties.filter((p) => p.type === type).map(({ id, name }) => [id, name] as const);
  const set = <K extends keyof TimerTracker>(key: K, value: TimerTracker[K]) => setDraft((old) => ({ ...old, [key]: value }));
  const mapped = [draft.whenProperty, draft.durationProperty, draft.commentProperty, draft.modeProperty];
  const pickers = properties.filter(({ type }) => trackerPickerTypes.some((allowed) => allowed === type));
  const presetChoices = properties.filter(({ type, id }) => !trackerPresetExclusions.includes(type) && !Object.hasOwn(draft.presets, id));
  const parsed = trackerInputSchema.safeParse({
    ...draft,
    minMinutes: numbers.minMinutes.trim() ? Number(numbers.minMinutes.replace(",", ".")) : NaN,
    maxHours: numbers.maxHours.trim() ? Number(numbers.maxHours.replace(",", ".")) : NaN,
  });
  const valid = parsed.success && trackerColumnsValid({ id: draft.id, ...parsed.data }, properties);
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
  if (!databases.some(({ id }) => id === draft.databaseId)) return (
    <View style={controlStyles.section}>
      <TrackerText status>{t("error.forbidden")}</TrackerText>
      <TrackerButton title={t("mobileTimer.done")} onPress={close} />
    </View>
  );
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{t(tracker.name ? "mobileTracker.edit" : "mobileTracker.newTracker")}</TrackerText>
      <TrackerInput label={t("mobileTracker.name")} value={draft.name} onChangeText={(name) => set("name", name)} maxLength={100} />
      <View style={controlStyles.stack}>
        <TrackerText>{t("mobileTracker.icon")}</TrackerText>
        <View style={controlStyles.row}>
          <IconPickerAnchor
            open={choosingIcon && !!account}
            account={account ? accountKey(account.identity) : ""}
            icon={draft.icon}
            removable={false}
            onPick={(icon) => {
              setChoosingIcon(false);
              if (icon) set("icon", icon);
            }}
            onClose={() => setChoosingIcon(false)}
          >
            <TrackerButton
              title={draft.icon || t("icon.add")}
              accessibilityLabel={draft.icon ? t("mobileTracker.icon") + ", " + draft.icon : t("icon.add")}
              accessibilityHint={t("icon.change")}
              disabled={!account}
              onPress={() => setChoosingIcon(true)}
            />
          </IconPickerAnchor>
        </View>
      </View>
      <TrackerChoice
        label={t("mobileTracker.database")}
        value={draft.databaseId}
        choices={databases.map(({ id, title }) => [id, title])}
        select={(databaseId) => {
          setPresetId("");
          setDraft((old) => ({
            ...old,
            databaseId,
            whenProperty: "",
            durationProperty: null,
            commentProperty: "title",
            modeProperty: null,
            pickers: [],
            presets: {},
          }));
        }}
      />
      {loadColumns && !columns && <TrackerText status>{t("mobileTimer.loading")}</TrackerText>}
      {columns?.error && <TrackerText status>{t(columns.error)}</TrackerText>}
      {columns?.data && (
        <>
          <TrackerChoice
            label={t("mobileTracker.when")}
            value={draft.whenProperty}
            choices={properties.filter((p) => p.type === "date" && p.config.includeTime).map(({ id, name }) => [id, name])}
            select={(id) => set("whenProperty", id)}
          />
          <TrackerChoice
            label={t("mobileTracker.duration")}
            value={draft.durationProperty ?? ""}
            choices={[none, ...choices("number")]}
            select={(id) => set("durationProperty", id || null)}
          />
          <TrackerChoice
            label={t("mobileTracker.durationUnit")}
            value={draft.durationUnit}
            choices={[
              ["minutes", t("mobileTracker.minutes")],
              ["hours", t("mobileTracker.hours")],
            ]}
            select={(id) => set("durationUnit", id === "hours" ? "hours" : "minutes")}
          />
          <TrackerButton
            title={t("mobileTracker.addColumns")}
            disabled={busy}
            onPress={() =>
              void run(async () => {
                const columns = await remote.addColumns(draft);
                setDraft((old) => ({ ...old, ...columns }));
                setRevision((value) => value + 1);
              })
            }
          />
          <TrackerChoice
            label={t("mobileTracker.comment")}
            value={draft.commentProperty ?? ""}
            choices={[none, ["title", t("mobileTracker.title")], ...choices("text")]}
            select={(id) => set("commentProperty", id || null)}
          />
          <TrackerChoice
            label={t("mobileTimer.mode")}
            value={draft.modeProperty ?? ""}
            choices={[none, ...choices("select")]}
            select={(id) => set("modeProperty", id || null)}
          />
          <TrackerText heading>{t("mobileTracker.pickers")}</TrackerText>
          {draft.pickers.map(({ propertyId, required }, index) => {
            const replace = (value: TimerTracker["pickers"][number]) =>
              set(
                "pickers",
                draft.pickers.map((p, i) => (i === index ? value : p)),
              );
            const move = (offset: number) => {
              const order = [...draft.pickers];
              [order[index], order[index + offset]] = [order[index + offset]!, order[index]!];
              set("pickers", order);
            };
            return (
              <View key={index} style={controlStyles.stack}>
                <TrackerChoice
                  label={t("mobileTracker.column")}
                  value={propertyId}
                  choices={pickers
                    .filter(({ id }) => id === propertyId || (!mapped.includes(id) && !draft.pickers.some((p) => p.propertyId === id)))
                    .map(({ id, name }) => [id, name])}
                  select={(id) => replace({ propertyId: id, required })}
                />
                <View style={controlStyles.row}>
                  <TrackerText>{t("mobileTracker.required")}</TrackerText>
                  <Switch
                    accessibilityLabel={t("mobileTracker.required")}
                    value={required}
                    onValueChange={(value) => replace({ propertyId, required: value })}
                  />
                </View>
                <View style={controlStyles.row}>
                  <TrackerButton title={t("mobileTracker.moveUp")} disabled={!index} onPress={() => move(-1)} />
                  <TrackerButton title={t("mobileTracker.moveDown")} disabled={index === draft.pickers.length - 1} onPress={() => move(1)} />
                  <TrackerButton
                    title={t("mobileTracker.remove")}
                    onPress={() =>
                      set(
                        "pickers",
                        draft.pickers.filter((_, i) => i !== index),
                      )
                    }
                  />
                </View>
              </View>
            );
          })}
          <TrackerButton
            title={t("mobileTracker.addPicker")}
            disabled={
              draft.pickers.length >= 4 || !pickers.some(({ id }) => !mapped.includes(id) && !draft.pickers.some(({ propertyId }) => propertyId === id))
            }
            onPress={() => set("pickers", [...draft.pickers, { propertyId: "", required: false }])}
          />
          <TrackerText heading>{t("mobileTracker.presets")}</TrackerText>
          {Object.entries(draft.presets).map(([id, value]) => (
            <View key={id} style={controlStyles.stack}>
              <TrackerInput
                label={properties.find((p) => p.id === id)?.name ?? t("mobileTracker.value")}
                value={value}
                onChangeText={(text) => set("presets", { ...draft.presets, [id]: text })}
                maxLength={2000}
              />
              <TrackerButton
                title={t("mobileTracker.remove")}
                onPress={() => {
                  const presets = { ...draft.presets };
                  delete presets[id];
                  set("presets", presets);
                }}
              />
            </View>
          ))}
          <TrackerChoice
            label={t("mobileTracker.addPreset")}
            value={presetId}
            choices={presetChoices.map(({ id, name }) => [id, name])}
            select={(id) => {
              set("presets", { ...draft.presets, [id]: "" });
              setPresetId("");
            }}
          />
          <TrackerChoice
            label={t("mobileTracker.pomodoroLog")}
            value={draft.pomodoroLog}
            choices={[
              ["session", t("mobileTracker.session")],
              ["focus", t("mobileTracker.eachFocus")],
            ]}
            select={(id) => set("pomodoroLog", id === "focus" ? "focus" : "session")}
          />
          <TrackerChoice
            label={t("mobileTracker.defaultMode")}
            value={draft.defaultMode}
            choices={trackerModes.map((mode) => [mode, t(modeKey[mode])])}
            select={(id) => set("defaultMode", trackerModes.find((mode) => mode === id) ?? "pomodoro")}
          />
          <TrackerInput
            label={t("mobileTracker.minMinutes")}
            keyboardType="decimal-pad"
            value={numbers.minMinutes}
            onChangeText={(minMinutes) => setNumbers((old) => ({ ...old, minMinutes }))}
          />
          <TrackerInput
            label={t("mobileTracker.maxHours")}
            keyboardType="decimal-pad"
            value={numbers.maxHours}
            onChangeText={(maxHours) => setNumbers((old) => ({ ...old, maxHours }))}
          />
        </>
      )}
      {error && <TrackerText status>{t(error)}</TrackerText>}
      {columns?.data && parsed.success && !valid && <TrackerText status>{t("mobileTracker.wrongColumn")}</TrackerText>}
      <View style={controlStyles.row}>
        <TrackerButton title={t("common.cancel")} onPress={close} disabled={busy} />
        <TrackerButton
          title={t("common.save")}
          disabled={!valid || busy}
          onPress={() => {
            if (parsed.success && valid)
              void run(async () => {
                await remote.save({ ...parsed.data, id: draft.id });
                close();
              });
          }}
        />
      </View>
    </View>
  );
}
