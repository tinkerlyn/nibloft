import { TIMER_COMMENT_LIMIT, trackerFieldsReady, type DatabaseProperty, type TimerTracker, type TrackerFields } from "../../../reuse/timer";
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
  online,
}: {
  remote: TrackingRemote;
  tracker: TimerTracker;
  column: DatabaseProperty;
  label: string;
  fields: TrackerFields;
  change: (patch: TrackerFields) => void;
  preset?: string;
  online: boolean;
}) {
  const { t } = useAccountPresentation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const load = useMemo(
    () => (open && online ? async () => remote.options(tracker.id, column.id, query, fields) : undefined),
    [open, online, remote, tracker.id, column.id, query, fields],
  );
  const options = useTrackerResource(load);
  const current = selection(fields[column.id]);
  const invalid = options?.data?.invalidSelection;
  useEffect(() => {
    if (invalid?.some((id) => selection(fields[column.id]).includes(id))) {
      change({ [column.id]: selection(fields[column.id]).filter((id) => !invalid.includes(id)) });
    }
  }, [invalid, column.id, change, fields]);
  const localOptions = column.config.options?.map(({ id, name }) => ({ id, title: name }));
  const shown =
    options?.data?.options ?? (!online ? localOptions?.filter(({ title }) => title.toLocaleLowerCase().includes(query.toLocaleLowerCase())) : undefined);
  const known = options?.data?.options ?? localOptions;
  const selectedTitles = current.map((id) => known?.find((option) => option.id === id)?.title ?? id);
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
          {shown?.map((option) => (
            <TrackerButton key={option.id} title={option.title} selected={current.includes(option.id)} onPress={() => choose(option)} />
          ))}
          {shown?.length === 0 && <TrackerText>{t("mobileTracker.noOptions")}</TrackerText>}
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
          {!online && !localOptions && (
            <>
              <TrackerText status>{t("mobileTracker.pickerNeedsConnection")}</TrackerText>
              {current.map((id, index) => (
                <TrackerButton key={id} title={t("mobileDatabase.removeItem", { name: selectedTitles[index] })} onPress={() => choose({ id })} />
              ))}
            </>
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
  const ready = trackerFieldsReady(tracker, fields) && !invalidNumbers.length;
  const change = (patch: TrackerFields) => setFields((old) => ({ ...old, ...patch }));
  return (
    <View style={controlStyles.section}>
      <TrackerText heading>{tracker.name}</TrackerText>
      {tracker.commentProperty && <TrackerInput label={t("mobileTracker.comment")} value={comment} onChangeText={setComment} maxLength={TIMER_COMMENT_LIMIT} />}
      <TrackerPickers
        tracker={tracker}
        online={online}
        remote={remote}
        fields={fields}
        change={change}
        setNumberValid={(propertyId, valid) => setInvalidNumbers((old) => [...old.filter((id) => id !== propertyId), ...(!valid ? [propertyId] : [])])}
      />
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

export function TrackerPickers({
  tracker,
  online,
  remote,
  fields,
  change,
  setNumberValid,
  setRequiredOffline,
}: {
  tracker: TimerTracker;
  online: boolean;
  remote: TrackingRemote;
  fields: TrackerFields;
  change: (patch: TrackerFields) => void;
  setNumberValid: (propertyId: string, valid: boolean) => void;
  setRequiredOffline?: (required: boolean) => void;
}) {
  const { t } = useAccountPresentation();
  const load = useMemo(
    () => (tracker.pickers.length ? () => remote.pickerColumns(tracker.id, online) : undefined),
    [remote, tracker.id, tracker.pickers.length, online],
  );
  const columns = useTrackerResource(load);
  const requiredOffline = !online && tracker.pickers.some((picker) => {
    const column = columns?.data?.properties.find(({ id }) => id === picker.propertyId);
    return (!column || column.type === "relation" || column.type === "person") && !trackerFieldsReady({ ...tracker, pickers: [picker] }, fields);
  });
  useEffect(() => setRequiredOffline?.(requiredOffline), [setRequiredOffline, requiredOffline]);
  return (
    <>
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
              defaultValue={value == null ? "" : String(value)}
              onChangeText={(text) => {
                if (column.type === "text") {
                  change({ [propertyId]: text });
                  return;
                }
                const amount = text.trim() ? Number(text.replace(",", ".")) : null;
                const valid = amount === null || Number.isFinite(amount);
                setNumberValid(propertyId, valid);
                if (valid) change({ [propertyId]: amount });
              }}
            />
          );
        return <Options key={propertyId} {...{ remote, tracker, column, label, fields, change, preset, online }} />;
      })}
      {columns?.error && <TrackerText status>{t(columns.error)}</TrackerText>}
    </>
  );
}
