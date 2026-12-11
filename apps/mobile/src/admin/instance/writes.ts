import { ConnectionError } from "../../connection/errors";
import { assertActive } from "../../connection/http";
import type { AccountRequest } from "../../security/request";
import type { InstanceSettings } from "../../reuse/contracts";
import { instanceAdminApi, type SettingsPatch } from "./api";
import type { AdminSectionProps } from "../sections";

export type Send = <T>(write: () => Promise<T>) => Promise<T>;

export class UncertainWrite extends Error {}

export function requireOnline(online: () => boolean, signal: AbortSignal) {
  assertActive(signal);
  if (!online()) throw new ConnectionError("offline", { delivery: "unsent" });
}

function unknownDelivery(error: unknown) {
  if (!(error instanceof ConnectionError) || error.details.delivery === "unsent" || error.details.serverCode === "mail_failed") return false;
  return (
    error.details.delivery === "unknown" ||
    (error.details.status ?? 0) >= 500 ||
    ["offline", "timeout", "malformed", "captive_portal", "redirect_blocked", "response_too_large"].includes(error.code)
  );
}

export async function performInstanceWrite<T>(
  stepUp: AdminSectionProps["stepUp"],
  online: () => boolean,
  signal: AbortSignal,
  action: (request: AccountRequest, signal: AbortSignal, send: Send) => Promise<T>,
  dispatched: (possible: boolean) => void = () => {},
) {
  requireOnline(online, signal);
  return stepUp(
    "administration-settings",
    async (request, attempt) => {
      requireOnline(online, attempt);
      return action(request, attempt, async (write) => {
        requireOnline(online, attempt);
        dispatched(true);
        try {
          return await write();
        } catch (error) {
          if (unknownDelivery(error)) throw new UncertainWrite();
          if (!attempt.aborted || (error instanceof ConnectionError && error.details.delivery === "unsent")) dispatched(false);
          throw error;
        }
      });
    },
    signal,
  );
}

export type PageTypeField = keyof InstanceSettings["pageTypes"];
export type SettingsField = Exclude<keyof SettingsPatch, "pageTypes"> | PageTypeField;

function settingValue(settings: InstanceSettings, field: SettingsField) {
  return field in settings.pageTypes ? settings.pageTypes[field as PageTypeField] : settings[field as Exclude<SettingsField, PageTypeField>];
}

function sameValue(a: unknown, b: unknown) {
  return Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((value, i) => value === b[i]) : a === b;
}

export function changedSettings(base: InstanceSettings, draft: InstanceSettings): SettingsPatch {
  const { logo: _logo, pageTypes, ...rest } = draft;
  const patch = Object.fromEntries(
    Object.entries(rest).filter(([field, value]) => !sameValue(value, settingValue(base, field as SettingsField))),
  ) as SettingsPatch;
  const changedTypes = Object.entries(pageTypes).filter(([field, value]) => value !== base.pageTypes[field as PageTypeField]);
  if (changedTypes.length) patch.pageTypes = Object.fromEntries(changedTypes);
  return patch;
}

function patchFields(patch: SettingsPatch): [SettingsField, unknown][] {
  const { pageTypes, ...fields } = patch;
  return [...Object.entries(fields), ...Object.entries(pageTypes ?? {})] as [SettingsField, unknown][];
}

export function withoutConflictingSettings(patch: SettingsPatch, conflicts: readonly SettingsField[]): SettingsPatch {
  const { pageTypes, ...values } = patch;
  const kept = Object.fromEntries(Object.entries(values).filter(([field]) => !conflicts.includes(field as SettingsField))) as SettingsPatch;
  const keptTypes = Object.entries(pageTypes ?? {}).filter(([field]) => !conflicts.includes(field as PageTypeField));
  if (keptTypes.length) kept.pageTypes = Object.fromEntries(keptTypes);
  return kept;
}

export function observesSettings(current: InstanceSettings, patch: SettingsPatch) {
  return patchFields(patch).every(([field, value]) => sameValue(value, settingValue(current, field)));
}

export class SettingsConflict extends Error {
  constructor(
    readonly current: InstanceSettings,
    readonly fields: SettingsField[],
  ) {
    super("Settings conflict");
  }
}

export function saveInstanceSettings(base: InstanceSettings, patch: SettingsPatch) {
  return async (request: AccountRequest, signal: AbortSignal, send: Send) => {
    const api = instanceAdminApi(request);
    // This callback runs again after step-up. Compare against the same reviewed baseline immediately before each PUT.
    const current = await api.settings(signal);
    const changed = patchFields(patch).filter(([field]) => !sameValue(settingValue(current, field), settingValue(base, field)));
    if (changed.length)
      throw new SettingsConflict(
        current,
        changed.map(([field]) => field),
      );
    return send(() => api.saveSettings(patch, signal));
  };
}
