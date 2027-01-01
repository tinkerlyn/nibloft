import { useState } from "react";
import { t, type AdminPluginInfo, type PluginSetting } from "@nibloft/shared";
import { Button } from "./ui";

/* The switch and the settings of a plugin (Administration) and of a feature of a space (the space's settings). */

export type Values = Record<string, string | number | boolean | null>;

export function SettingsForm({
  settings,
  current,
  pending,
  onSave,
}: {
  settings: PluginSetting[];
  current: AdminPluginInfo["values"];
  pending: boolean;
  /** Fails if it couldn't be saved: what was typed then stays. */
  onSave: (values: Values) => Promise<unknown>;
}) {
  const [values, setValues] = useState<Values>({});
  const [saved, setSaved] = useState(false);
  const dirty = Object.keys(values).length > 0;
  return (
    <form
      className="mt-3 space-y-3 rounded-md bg-neutral-50 p-3 dark:bg-neutral-900"
      onSubmit={async (e) => {
        e.preventDefault();
        // An empty password field keeps the saved password.
        const sent = Object.fromEntries(Object.entries(values).filter(([k, v]) => !(v === "" && settings.find((s) => s.key === k)?.type === "password")));
        await onSave(sent);
        setValues({});
        setSaved(true);
      }}
    >
      {settings.map((s) => (
        <SettingField
          key={s.key}
          setting={s}
          current={current[s.key]}
          value={values[s.key]}
          onChange={(v) => {
            setSaved(false);
            setValues((x) => ({ ...x, [s.key]: v }));
          }}
        />
      ))}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!dirty || pending}>
          {t("plugins.saveSettings")}
        </Button>
        {saved && !dirty && <span className="text-sm text-green-600">{t("common.saved")}</span>}
      </div>
    </form>
  );
}

/** On/off switch, a real checkbox underneath so that keyboards and screen readers know it. */
export function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="relative inline-flex shrink-0 cursor-pointer items-center" title={checked ? t("plugins.enabled") : t("plugins.disabled")}>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        className="peer sr-only"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="h-5 w-9 rounded-full bg-neutral-300 transition-colors peer-checked:bg-green-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 peer-disabled:opacity-60 dark:bg-neutral-700 dark:peer-checked:bg-green-600 dark:peer-focus-visible:ring-offset-neutral-950" />
      <span className="pointer-events-none absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform peer-checked:translate-x-4" />
    </label>
  );
}

const input =
  "w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800";

function SettingField({
  setting: s,
  current,
  value,
  onChange,
}: {
  setting: PluginSetting;
  current: AdminPluginInfo["values"][string] | undefined;
  value: string | number | boolean | null | undefined;
  onChange: (v: string | number | boolean | null) => void;
}) {
  const help = s.help && <span className="mt-1 block text-xs text-neutral-500">{s.help}</span>;
  if (s.type === "boolean") {
    const checked = (value ?? current) === true;
    return (
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span>
          <span className="font-medium">{s.label}</span>
          {help}
        </span>
      </label>
    );
  }
  const shown = value ?? (typeof current === "object" ? "" : (current ?? ""));
  const passwordSet = s.type === "password" && typeof current === "object" && current?.set;
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{s.label}</span>
      {s.type === "select" ? (
        <select className={input} value={String(shown)} onChange={(e) => onChange(e.target.value)}>
          {s.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : "multiline" in s && s.multiline ? (
        <textarea className={input} rows={3} spellCheck={false} value={String(shown)} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input
          className={input}
          type={s.type === "password" ? "password" : s.type === "number" ? "number" : "text"}
          value={String(shown)}
          placeholder={passwordSet ? `•••••••• (${t("plugins.passwordKept")})` : undefined}
          autoComplete={s.type === "password" ? "new-password" : undefined}
          onChange={(e) => onChange(s.type === "number" ? (e.target.value === "" ? null : Number(e.target.value)) : e.target.value)}
        />
      )}
      {help}
    </label>
  );
}
