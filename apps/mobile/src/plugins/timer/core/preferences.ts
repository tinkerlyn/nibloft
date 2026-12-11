import { defaults, durationLimits, type Durations, type TimerPreferences } from "./clock";
import type { TimerPreferencesPatch } from "./wire";

const flags = ["sound", "notify", "autoStartBreaks", "autoStartFocus", "askBeforeSaving", "idleMinutes"] as const;
const durations = Object.keys(durationLimits) as (keyof Durations)[];

export function mergeTimerPrefs(prefs: TimerPreferences, patch: TimerPreferencesPatch): TimerPreferences {
  return { ...prefs, ...patch, durations: { ...prefs.durations, ...patch.durations } };
}

export function patchesUnchanged(patch: TimerPreferencesPatch, base: TimerPreferences, current: TimerPreferences) {
  return (
    flags.every((key) => patch[key] === undefined || base[key] === current[key]) &&
    durations.every((key) => patch.durations?.[key] === undefined || base.durations[key] === current.durations[key])
  );
}

export function legacyTimerPatch(prefs: TimerPreferences, changes: Partial<Durations>): TimerPreferencesPatch {
  return {
    ...(prefs.autoStartBreaks !== defaults.autoStartBreaks && { autoStartBreaks: prefs.autoStartBreaks }),
    ...(prefs.autoStartFocus !== defaults.autoStartFocus && { autoStartFocus: prefs.autoStartFocus }),
    ...(Object.keys(changes).length && { durations: changes }),
  };
}

export function mergeLegacyPatch(patch: TimerPreferencesPatch, remote: TimerPreferences) {
  const safe: TimerPreferencesPatch = {};
  let overlap = false;
  for (const key of flags) {
    const value = patch[key];
    if (value === undefined || value === remote[key]) continue;
    if (remote[key] !== defaults[key]) overlap = true;
    else Object.assign(safe, { [key]: value });
  }
  for (const key of durations) {
    const value = patch.durations?.[key];
    if (value === undefined || value === remote.durations[key]) continue;
    if (remote.durations[key] !== defaults.durations[key]) overlap = true;
    else (safe.durations ??= {})[key] = value;
  }
  return { patch: Object.keys(safe).length ? safe : undefined, overlap };
}
