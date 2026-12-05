import { ANNOTATION_COLORS, t, type AnnotationColor, type ReaderSettings } from "@nibloft/shared";
import { Check } from "lucide-react";
import { ANNOTATION_HEX } from "../lib/reader";

/** What a color means to the user ("Key term"), or the color's own name when they gave it none. */
export function colorLabel(color: AnnotationColor, settings?: Pick<ReaderSettings, "colorLabels"> | null) {
  return settings?.colorLabels?.[color]?.trim() || t(`reader.color.${color}` as `reader.color.${AnnotationColor}`);
}

/** A round dot of an annotation color. */
export function ColorDot({ color, size = 12, className = "" }: { color: AnnotationColor | string; size?: number; className?: string }) {
  const hex = (ANNOTATION_HEX as Record<string, string>)[color] ?? color;
  return (
    <span
      className={`inline-block shrink-0 rounded-full ring-1 ring-black/10 ring-inset dark:ring-white/15 ${className}`}
      style={{ width: size, height: size, background: hex }}
    />
  );
}

/** The palette as a row of dots to pick from; each one's label shows on hover. */
export function ColorDots({
  value,
  onPick,
  settings,
  colors = ANNOTATION_COLORS,
  size = 16,
}: {
  value?: AnnotationColor | null;
  onPick: (color: AnnotationColor) => void;
  settings?: Pick<ReaderSettings, "colorLabels"> | null;
  colors?: readonly AnnotationColor[];
  size?: number;
}) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("reader.color")}>
      {colors.map((c) => {
        const label = colorLabel(c, settings);
        return (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={value === c}
            title={label}
            aria-label={label}
            onClick={() => onPick(c)}
            className="flex items-center justify-center rounded-full p-1 outline-none transition hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800"
            data-color={c}
          >
            <span className="relative flex items-center justify-center">
              <ColorDot color={c} size={size} />
              {value === c && <Check size={size - 6} strokeWidth={3} className="absolute text-black/60" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}
