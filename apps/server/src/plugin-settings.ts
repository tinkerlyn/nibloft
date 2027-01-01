import { localized, t, type PluginManifest } from "@nibloft/shared";
import { HttpError } from "./http.js";

/** Settings that a manifest declares: of a plugin for the whole server (plugins.ts), of a feature for each space (space-features.ts). */
type Setting = PluginManifest["settings"][number];
export type SettingValue = string | number | boolean;

/** The value if it fits the setting, or a 400 that names it. */
export function checkSetting(s: Setting, v: SettingValue): SettingValue {
  const bad = () => new HttpError(400, "invalid_setting", t("error.invalidValue", { name: localized(s.label) }));
  switch (s.type) {
    case "boolean":
      if (typeof v !== "boolean") throw bad();
      return v;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) throw bad();
      return v;
    case "select":
      if (typeof v !== "string" || !s.options?.some((o) => o.value === v)) throw bad();
      return v;
    default:
      if (typeof v !== "string") throw bad();
      return v;
  }
}

/** Setting values with defaults filled in and passwords decrypted. */
export function settingValues(settings: Setting[], stored: Record<string, unknown>, decrypt: (value: string) => string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of settings) {
    const v = stored[s.key];
    if (s.type === "password") out[s.key] = typeof v === "string" ? decrypt(v) : null;
    else out[s.key] = v ?? s.default ?? (s.type === "boolean" ? false : null);
  }
  return out;
}

/** The same for the person who fills them in: of a password only whether there is one. */
export function shownSettings(settings: Setting[], stored: Record<string, unknown>): Record<string, SettingValue | { set: boolean }> {
  const values = settingValues(settings, stored, () => null);
  return Object.fromEntries(settings.map((s) => [s.key, s.type === "password" ? { set: typeof stored[s.key] === "string" } : (values[s.key] as SettingValue)]));
}
