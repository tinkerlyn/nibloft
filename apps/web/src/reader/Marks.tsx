import { memo } from "react";
import type { FileAnnotation, InkAnchor, NoteAnchor, RegionAnchor, TextAnchor } from "@nibloft/shared";
import { ANNOTATION_HEX } from "../lib/reader";
import { rectToShown, toShown, type Rect, type Rotation } from "./geometry";
import { inkColor, shownStrokePath } from "./ink";

/**
 * An unsaved text mark (highlight, line, area) is framed by a dashed amber line, the same width at every zoom. A filter
 * can't be used here: in this drawing a unit is the whole page, and a glow of a few units would cover it or vanish.
 */
const UNSAVED_OUTLINE = { fill: "none", stroke: "#d97706", strokeWidth: 1.5, strokeDasharray: "4 3", vectorEffect: "non-scaling-stroke" } as const;

const cls = (...names: (string | false)[]) => names.filter(Boolean).join(" ") || undefined;

/** The rectangles an annotation has on a page, as shown. */
export function shownRects(a: FileAnnotation, page: number, rotation: Rotation): Rect[] {
  if (a.kind === "note" || a.kind === "ink") return [];
  const entry = (a.anchor as TextAnchor | RegionAnchor).pages.find((p) => p.page === page);
  return entry ? entry.rects.map((r) => rectToShown(r as Rect, rotation)) : [];
}

/** A text mark's line: under the text, or through it, whatever way the page is turned. */
function textLine(r: Rect, kind: "underline" | "strike", rotation: Rotation) {
  const [x, y, w, h] = r;
  const vertical = rotation % 180 !== 0;
  if (kind === "strike") return vertical ? { x1: x + w / 2, y1: y, x2: x + w / 2, y2: y + h } : { x1: x, y1: y + h / 2, x2: x + w, y2: y + h / 2 };
  // The bottom of the text, turned with the page.
  if (rotation === 90) return { x1: x, y1: y, x2: x, y2: y + h };
  if (rotation === 180) return { x1: x, y1: y, x2: x + w, y2: y };
  if (rotation === 270) return { x1: x + w, y1: y, x2: x + w, y2: y + h };
  return { x1: x, y1: y + h, x2: x + w, y2: y + h };
}

/**
 * The marks under the text of a page (highlights, lines, regions), drawn in fractions of the page so that a zoom
 * needs no new drawing. Highlights multiply with the page, like a marker on paper.
 */
export const TextMarks = memo(function TextMarks({
  annotations,
  page,
  rotation,
  flashId,
  activeId,
  unsaved,
}: {
  annotations: FileAnnotation[];
  page: number;
  rotation: Rotation;
  flashId: string | null;
  activeId: string | null;
  unsaved: ReadonlySet<string>;
}) {
  return (
    <svg className="nt-reader-marks" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden>
      {annotations.map((a) => {
        if (a.kind === "note" || a.kind === "ink") return null;
        const rects = shownRects(a, page, rotation);
        const color = ANNOTATION_HEX[a.color];
        const on = a.id === activeId || a.id === flashId;
        return (
          <g key={a.id} data-annotation={a.id} data-unsaved={unsaved.has(a.id) || undefined} className={a.id === flashId ? "nt-reader-flash" : undefined}>
            {rects.map((r, i) =>
              a.kind === "highlight" ? (
                <rect key={i} x={r[0]} y={r[1]} width={r[2]} height={r[3]} fill={color} fillOpacity={on ? 0.6 : 0.42} className="nt-reader-highlight" />
              ) : a.kind === "region" ? (
                <rect
                  key={i}
                  x={r[0]}
                  y={r[1]}
                  width={r[2]}
                  height={r[3]}
                  fill={color}
                  fillOpacity={on ? 0.16 : 0.08}
                  stroke={color}
                  strokeWidth={on ? 2.5 : 1.5}
                  vectorEffect="non-scaling-stroke"
                  rx={0.002}
                />
              ) : (
                <g key={i}>
                  {on && <rect x={r[0]} y={r[1]} width={r[2]} height={r[3]} fill={color} fillOpacity={0.18} />}
                  <line {...textLine(r, a.kind as "underline" | "strike", rotation)} stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" />
                </g>
              ),
            )}
            {unsaved.has(a.id) &&
              rects.map((r, i) => <rect key={`unsaved-${i}`} x={r[0]} y={r[1]} width={r[2]} height={r[3]} data-unsaved-outline {...UNSAVED_OUTLINE} />)}
          </g>
        );
      })}
    </svg>
  );
});

const INK_PALETTE = ANNOTATION_HEX as Record<string, string>;

/** Handwriting and notes, over the text. `size` is the page at 100%, the unit of the drawing. */
export const InkAndNotes = memo(function InkAndNotes({
  annotations,
  page,
  rotation,
  size,
  flashId,
  activeId,
  unsaved,
}: {
  annotations: FileAnnotation[];
  page: number;
  rotation: Rotation;
  size: { width: number; height: number };
  flashId: string | null;
  activeId: string | null;
  unsaved: ReadonlySet<string>;
}) {
  const ink = annotations.filter((a) => a.kind === "ink" && (a.anchor as InkAnchor).pages[0]?.page === page);
  const notes = annotations.filter((a) => a.kind === "note" && (a.anchor as NoteAnchor).pages[0]?.page === page);
  return (
    <>
      {ink.length > 0 && (
        <svg className="nt-reader-ink" viewBox={`0 0 ${size.width} ${size.height}`} preserveAspectRatio="none" aria-hidden>
          {ink.map((a) => (
            <g
              key={a.id}
              data-annotation={a.id}
              data-unsaved={unsaved.has(a.id) || undefined}
              className={cls(a.id === flashId && "nt-reader-flash", unsaved.has(a.id) && "nt-reader-unsaved")}
              opacity={a.id === activeId ? 0.75 : 1}
            >
              {(a.anchor as InkAnchor).strokes.map((s, i) => (
                <InkStrokePath key={i} stroke={s} size={size} rotation={rotation} />
              ))}
            </g>
          ))}
        </svg>
      )}
      {notes.map((a) => {
        const anchor = a.anchor as NoteAnchor;
        const [x, y] = toShown(anchor.pages[0]!.point as [number, number], rotation);
        return (
          <span
            key={a.id}
            data-annotation={a.id}
            data-note
            data-unsaved={unsaved.has(a.id) || undefined}
            className={`nt-reader-note ${a.id === flashId ? "nt-reader-flash" : ""} ${a.id === activeId ? "is-active" : ""} ${unsaved.has(a.id) ? "nt-reader-unsaved" : ""}`}
            style={{ left: `${x * 100}%`, top: `${y * 100}%`, ["--note" as string]: ANNOTATION_HEX[a.color] }}
            title={a.comment ?? undefined}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" fill="currentColor" />
            </svg>
          </span>
        );
      })}
    </>
  );
});

/** One stroke: an even line, or for a pen with pressure a shape whose width follows it. */
export function InkStrokePath({
  stroke,
  size,
  rotation,
}: {
  stroke: InkAnchor["strokes"][number];
  size: { width: number; height: number };
  rotation: Rotation;
}) {
  const { d, filled, strokeWidth: width } = shownStrokePath(stroke, size, rotation);
  const color = inkColor(stroke.color, INK_PALETTE);
  if (stroke.tool === "highlighter")
    return (
      <path
        d={d}
        fill="none"
        stroke={color}
        strokeOpacity={0.4}
        strokeWidth={width}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="nt-reader-highlight"
      />
    );
  if (filled) return <path d={d} fill={color} />;
  return <path d={d} fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />;
}
