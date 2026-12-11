import { trackerFieldsReady, type DatabaseProperty, type TimerTracker, type TrackerFields } from "../../../reuse/timer";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import type { MessageKey } from "../../../reuse/i18n";
import { controlStyles, TrackerButton, TrackerChoice, TrackerInput, TrackerText, trackingError, useTrackerResource } from "./controls";
import type { TrackerStart } from "./model";
import type { TrackingRemote } from "./remote";

const selection = (value: TrackerFields[string] | undefined) => (Array.isArray(value) ? value : typeof value === "string" && value ? [value] : []);

function Options({
  remote,
  tracker,
  column,
  label,
  fields,
  change,
  preset,
}: {
  remote: TrackingRemote;
  tracker: TimerTracker;
  column: DatabaseProperty;
  label: string;
  fields: TrackerFields;
  change: (patch: TrackerFields) => void;
  preset?: string;
}) {
  const { t } = useAccountPresentation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const load = useMemo(
    () => (open ? async () => remote.options(tracker.id, column.id, query, fields) : undefined),
    [open, remote, tracker.id, column.id, query, fields],
  );
  const options = useTrackerResource(load);
  const current = selection(fields[column.id]);
  const invalid = options?.data?.invalidSelection;
  useEffect(() => {
    if (invalid?.some((id) => selection(fields[column.id]).includes(id))) {
      change({ [column.id]: selection(fields[column.id]).filter((id) => !invalid.includes(id)) });
    }
  }, [invalid, column.id, change, fields]);
  const selectedTitles = options?.data?.options.filter(({ id }) => current.includes(id)).map(({ title }) => title);
  const multi = ["multi_select", "person", "relation"].includes(column.type);
  function choose({ id, fills }: { id: string; fills?: Record<string, string[]> }) {
    const checked = current.includes(id);
    const patch: TrackerFields = {
      [column.id]: multi ? (checked ? current.filter((value) => value !== id) : [...current, id].slice(0, 30)) : checked ? null : id,
    };
    if (!checked)
      for (const [id, values] of Object.entries(fills ?? {})) {
        if (!selection(fields[id]).length) patch[id] = values.slice(0, 30);
      }
    change(patch);
  }
  return (
    <View style={controlStyles.stack}>
      <TrackerButton title={label} onPress={() => setOpen(!open)} />
      {!!preset && <TrackerText>{t("mobileTracker.presetDefault", { value: preset })}</TrackerText>}
      {!!selectedTitles?.length && <TrackerText>{selectedTitles.join(", ")}</TrackerText>}
      {open && (
        <>
          <TrackerInput label={t("mobileTracker.search")} value={query} onChangeText={setQuery} maxLength={160} />
          {options?.data?.options.map((option) => (
            <TrackerButton key={option.id} title={option.title} selected={current.includes(option.id)} onPress={() => choose(option)} />
          ))}
          {options?.data?.options.length === 0 && <TrackerText>{t("mobileTracker.noOptions")}</TrackerText>}
          {options?.data?.canCreate && !!query.trim() && (
            <TrackerButton
              title={t("mobileTracker.create", { title: query.trim() })}
              disabled={creating}
              onPress={() => {
                setCreating(true);
                setError(undefined);
                void remote
                  .createOption(tracker.id, column.id, query.trim(), fields)
                  .then(
                    (option) => {
                      choose(option);
                      setQuery("");
                    },
                    (error: unknown) => setError(trackingError(error)),
                  )
                  .finally(() => setCreating(false));
              }}
            />
          )}
          {(error || options?.error) && <TrackerText status>{t(error ?? options!.error!)}</TrackerText>}
        </>
      )}
    </View>
  );
}

export function TrackerRun({
  tracker,
  online,
  remote,
  start,
  close,
}: {
  tracker: TimerTracker;
  online: boolean;
  remote: TrackingRemote;
  start: (value: TrackerStart) => Promise<void>;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const [fields, setFields] = useState<TrackerFields>({});
  const [invalidNumbers, setInvalidNumbers] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const load = useMemo(
    () => (online && tracker.pickers.length ? () => remote.columns(tracker.databaseId) : undefined),
    [online, remote, tracker.databaseId, tracker.pickers.length],
  );
  const columns = useTrackerResource(load);
  const ready = trackerFieldsReady(tracker, fields) && !invalidNumbers.length;
  const change = (patch: TrackerFields) => setFields((old) => ({ ...old, ...patch }));
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{tracker.name}</TrackerText>
      {tracker.commentProperty && <TrackerInput label={t("mobileTracker.comment")} value={comment} onChangeText={setComment} maxLength={2000} />}
      {tracker.pickers.map(({ propertyId, required }) => {
        const column = columns?.data?.properties.find(({ id }) => id === propertyId);
        if (!column) return null;
        const label = required ? t("mobileTracker.requiredField", { name: column.name }) : column.name;
        const preset = Object.hasOwn(fields, propertyId) ? undefined : tracker.presets[propertyId];
        const value = fields[propertyId];
        if (column.type === "checkbox")
          return (
            <TrackerChoice
              key={propertyId}
              label={label}
              value={typeof value === "boolean" ? String(value) : preset ? "preset" : ""}
              choices={[
                ...(preset ? [["preset", t("mobileTracker.presetDefault", { value: preset })] as const] : []),
                ["", t("mobileTracker.none")],
                ["true", t("mobileTracker.yes")],
                ["false", t("mobileTracker.no")],
              ]}
              select={(value) => {
                if (value !== "preset") change({ [propertyId]: value === "" ? null : value === "true" });
              }}
            />
          );
        if (column.type === "text" || column.type === "number")
          return (
            <TrackerInput
              key={propertyId}
              label={label}
              maxLength={2000}
              placeholder={preset ? t("mobileTracker.presetDefault", { value: preset }) : undefined}
              keyboardType={column.type === "number" ? "decimal-pad" : "default"}
              onChangeText={(text) => {
                if (column.type === "text") {
                  change({ [propertyId]: text });
                  return;
                }
                const amount = text.trim() ? Number(text.replace(",", ".")) : null;
                const valid = amount === null || Number.isFinite(amount);
                setInvalidNumbers((old) => [...old.filter((id) => id !== propertyId), ...(!valid ? [propertyId] : [])]);
                if (valid) change({ [propertyId]: amount });
              }}
            />
          );
        return <Options key={propertyId} {...{ remote, tracker, column, label, fields, change, preset }} />;
      })}
      {columns?.error && <TrackerText status>{t(columns.error)}</TrackerText>}
      {error && <TrackerText status>{t(error)}</TrackerText>}
      {!ready && <TrackerText status>{t("mobileTracker.fillRequiredStart")}</TrackerText>}
      <View style={controlStyles.row}>
        <TrackerButton title={t("common.cancel")} onPress={close} disabled={starting} />
        <TrackerButton
          title={t("mobileTimer.start")}
          disabled={!ready || starting}
          onPress={() => {
            setStarting(true);
            setError(undefined);
            void start({ id: tracker.id, fields, comment })
              .then(close, (error: unknown) => setError(trackingError(error)))
              .finally(() => setStarting(false));
          }}
        />
      </View>
    </View>
  );
}
