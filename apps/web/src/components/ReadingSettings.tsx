import { useEffect, useState } from "react";
import { ANNOTATION_COLORS, t, type AnnotationColor, type ReaderSettings } from "@nibloft/shared";
import { useReaderSettings, useSaveReaderSettings } from "../lib/reader";
import { ColorDot } from "./AnnotationColors";
import { Select } from "./ui";

/** Account › Reading: the PDF reader's settings, the same on every device. */
export function ReadingSettings() {
  const settings = useReaderSettings().data;
  const save = useSaveReaderSettings();
  if (!settings) return <div className="h-40" />;
  const zoom = typeof settings.defaultZoom === "number" ? "100" : settings.defaultZoom;
  return (
    <div className="space-y-6" data-reading-settings>
      <div>
        <p className="mb-1 text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("reading.colors")}</p>
        <p className="mb-3 text-xs text-neutral-500">{t("reading.colorsHelp")}</p>
        <div role="radiogroup" aria-label={t("reading.defaultColor")} className="grid gap-1.5 sm:grid-cols-2">
          {ANNOTATION_COLORS.map((c) => (
            <ColorRow
              key={c}
              color={c}
              settings={settings}
              onLabel={(label) => save.mutate({ colorLabels: { [c]: label } })}
              onDefault={() => save.mutate({ defaultColor: c })}
            />
          ))}
        </div>
      </div>
      <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>{t("reading.defaultZoom")}</span>
        <Select
          value={zoom}
          onChange={(e) => save.mutate({ defaultZoom: e.target.value === "100" ? 1 : (e.target.value as "fit-width" | "fit-page") })}
          data-reading-zoom
        >
          <option value="fit-width">{t("reader.fitWidth")}</option>
          <option value="fit-page">{t("reader.fitPage")}</option>
          <option value="100">100 %</option>
        </Select>
      </label>
      <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>{t("reading.quoteTarget")}</span>
        <Select value={settings.quoteTarget} onChange={(e) => save.mutate({ quoteTarget: e.target.value as ReaderSettings["quoteTarget"] })} data-reading-quote>
          <option value="side-pane">{t("reading.quoteSidePane")}</option>
          <option value="ask">{t("reading.quoteAsk")}</option>
        </Select>
      </label>
      <div className="space-y-3">
        <Check
          checked={settings.dimPagesInDarkMode}
          onChange={(v) => save.mutate({ dimPagesInDarkMode: v })}
          label={t("reading.dim")}
          help={t("reading.dimHelp")}
        />
        <Check
          checked={settings.showOthersAnnotations}
          onChange={(v) => save.mutate({ showOthersAnnotations: v })}
          label={t("reading.showOthers")}
          help={t("reading.showOthersHelp")}
        />
      </div>
    </div>
  );
}

function Check({ checked, onChange, label, help }: { checked: boolean; onChange: (v: boolean) => void; label: string; help: string }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5 h-4 w-4 accent-blue-600" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        <span className="mt-0.5 block text-xs text-neutral-500">{help}</span>
      </span>
    </label>
  );
}

/** A colour: what it means (saved when the field is left), and whether new highlights take it (offered on hover). */
function ColorRow({
  color,
  settings,
  onLabel,
  onDefault,
}: {
  color: AnnotationColor;
  settings: ReaderSettings;
  onLabel: (label: string) => void;
  onDefault: () => void;
}) {
  const saved = settings.colorLabels[color] ?? "";
  const [value, setValue] = useState(saved);
  useEffect(() => setValue(saved), [saved]);
  const isDefault = settings.defaultColor === color;
  const name = t(`reader.color.${color}`);
  return (
    <div className="group flex items-center gap-2 rounded-lg border border-neutral-200 py-1 pr-1 pl-2.5 focus-within:border-neutral-400 dark:border-neutral-800 dark:focus-within:border-neutral-600">
      <ColorDot color={color} size={14} />
      <input
        value={value}
        maxLength={60}
        placeholder={name}
        aria-label={t("reading.colorLabel", { color: name })}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => value.trim() !== saved && onLabel(value.trim())}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-neutral-400"
        data-color-label={color}
      />
      <button
        type="button"
        role="radio"
        aria-checked={isDefault}
        onClick={onDefault}
        title={t("reading.defaultColor")}
        className={`shrink-0 rounded-md px-2 py-1 text-xs transition ${
          isDefault
            ? "bg-neutral-100 font-medium text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
            : "text-neutral-400 group-hover:opacity-100 hover:bg-neutral-50 hover:text-neutral-600 focus-visible:opacity-100 dark:hover:bg-neutral-800/60 [@media(hover:hover)]:opacity-0"
        }`}
      >
        {t("reading.default")}
      </button>
    </div>
  );
}
