import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  calendarDateProp,
  dependencyPath,
  dependencyProps,
  dependencyRoute,
  daysBetween,
  intlLocale,
  isTimelineTick,
  localDay,
  shiftDate,
  t,
  TIMELINE_SCALE,
  timelineDays,
  timelineDragRange,
  timelineEditValue,
  timelineRange,
  timelineStart,
  timelineStep,
  timelineToday,
  weekStartDay,
  type DatabaseRow,
  type DateValue,
  type TimelineEdit,
  type TimelineScale,
} from "@nibloft/shared";
import { mayChange } from "./rowRights";
import type { MoreViewProps } from "./MoreViews";
import { isTypedBody, RowGlyph, RowTitle } from "../lib/icons";
import { countGroupRows, limitGroups, ShowMoreRows, useShownRows } from "./progressive";
import { GroupDropLine, GroupHeader, useGroupDrag, useRowGroups } from "./grouping";

type Scale = TimelineScale;

const ROW_HEIGHT = 34;
const dateOf = (day: string) => new Date(`${day}T00:00:00`);

type Drag = { rowId: string; kind: TimelineEdit; x: number; delta: number; moved: boolean };

/**
 * Rows as bars from their start date to their end date. Bars are dragged to move them, and by their ends to
 * change the start or the end; a row without a date gets one by clicking on its line.
 */
export function TimelineView(props: MoreViewProps) {
  const { data, actions, view, rows: allRows, editable, rowHref } = props;
  const navigate = useNavigate();
  const viewEditable = props.viewEditable ?? (!!actions && editable && !data.locked);
  const { prop: groupProp, groups, isOpen, toggle, move } = useRowGroups({ ...props, viewEditable });
  const groupDrag = useGroupDrag(move);
  // A line per row: thousands of rows are shown a batch at a time.
  const { limit, more } = useShownRows(`${data.id}|${view.id}|${groupProp?.id}`);
  // Grouped: each group's title, then its rows (a row in several groups, by a multi-select, is on a line in each).
  const shownGroups = useMemo(() => (groups ? limitGroups(groups, limit, isOpen) : null), [groups, limit, isOpen]);
  const rows = useMemo(
    () => (shownGroups ? shownGroups.flatMap((g) => g.rows) : allRows.length > limit ? allRows.slice(0, limit) : allRows),
    [shownGroups, allRows, limit],
  );
  const total = groups ? countGroupRows(groups, isOpen) : allRows.length;
  const prop = calendarDateProp(data.properties, view.config.dateProperty);
  const [localScale, setLocalScale] = useState<Scale>("week");
  // Somebody with a part who can't change the view chooses for this screen.
  const [chosen, setChosen] = useState<Scale | null>(null);
  const scale = actions ? ((!viewEditable && chosen) || (view.config.timelineScale ?? "week")) : localScale;
  const setScale = (s: Scale) =>
    actions && viewEditable ? actions.updateView.mutate({ viewId: view.id, config: { ...view.config, timelineScale: s } }) : data.partial ? setChosen(s) : setLocalScale(s);
  const { px, span } = TIMELINE_SCALE[scale];
  const today = localDay(new Date());
  // First day shown: a little before today, then moved by the arrows.
  const [from, setFrom] = useState(() => timelineStart(today));
  const [drag, setDrag] = useState<Drag | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const dated = prop?.type === "date" && !!actions;
  const deps = dependencyProps(data.properties);
  const arrows = useDependencyArrows(scroller, deps ? deps.blocks.id : null, rows, [drag, from, scale]);

  const days = useMemo(() => timelineDays(from, scale), [from, scale]);
  // Labels: every day (day scale), every first day of the week (weeks) or every first of the month.
  const ticks = useMemo(() => days.map((day, i) => ({ day, i })).filter(({ day }) => isTimelineTick(day, scale, weekStartDay())), [days, scale]);

  // Today near the left of what is visible, on phones too.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const offset = daysBetween(from, today);
    if (offset < 0 || offset >= span) return;
    const show = () => (el.scrollLeft = Math.max(0, offset * px - el.clientWidth / 4));
    if (el.clientWidth) return void show();
    // In a text that is on another tab of the page than the open one: once it has a width.
    const observer = new ResizeObserver(() => {
      if (!el.clientWidth) return;
      observer.disconnect();
      show();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [from, px, span, today]);

  if (!prop) {
    return <p className="rounded border border-dashed border-neutral-300 px-3 py-4 text-sm text-neutral-500 dark:border-neutral-700">{t("calendar.noDate")}</p>;
  }

  const range = (row: DatabaseRow) => timelineRange(prop, row);
  const width = span * px;
  const x = (day: string) => daysBetween(from, day) * px;

  const save = (row: DatabaseRow, d: Drag) => {
    const next = timelineEditValue(row.values[prop.id] as DateValue | null, d.kind, d.delta);
    if (!next) return;
    actions!.updateCell.mutate({ rowId: row.id, propId: prop.id, value: next });
  };

  const startDrag = (e: React.PointerEvent, row: DatabaseRow, kind: Drag["kind"]) => {
    if (!dated || !mayChange(data, row)) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { rowId: row.id, kind, x: e.clientX, delta: 0, moved: false };
    setDrag(dragRef.current);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const delta = Math.round((e.clientX - d.x) / px);
    const moved = d.moved || Math.abs(e.clientX - d.x) > 4;
    if (delta !== d.delta || moved !== d.moved) setDrag((dragRef.current = { ...d, delta, moved }));
  };
  const onPointerUp = (row: DatabaseRow) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!d) return;
    if (d.moved) save(row, d);
    else if (d.kind === "move") navigate(rowHref(row));
  };

  /** Bar position while dragging. */
  const shown = (row: DatabaseRow, r: [string, string]): [string, string] => {
    if (drag?.rowId !== row.id) return r;
    return timelineDragRange(r, drag.kind, drag.delta);
  };

  const label = (day: string) =>
    scale === "day"
      ? String(dateOf(day).getDate())
      : dateOf(day).toLocaleDateString(intlLocale(), scale === "week" ? { day: "numeric", month: "short" } : { month: "short", year: "2-digit" });
  const months = days.filter((d, i) => i === 0 || dateOf(d).getDate() === 1);
  const btn = "rounded p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800";
  const seg = (on: boolean) =>
    `px-2 py-0.5 ${on ? "bg-neutral-100 font-medium dark:bg-neutral-800" : "text-neutral-500 hover:bg-neutral-50 dark:hover:bg-neutral-800/60"}`;
  const titleCol = "sticky left-0 z-10 w-28 shrink-0 truncate border-r border-neutral-200 bg-white px-2 sm:w-48 dark:border-neutral-800 dark:bg-neutral-900";

  const renderRow = (row: DatabaseRow, groupKey?: string) => {
    const r = range(row);
    const editableDates = dated && mayChange(data, row);
    const [start, end] = r ? shown(row, r) : ["", ""];
    const visible = r && end >= from && start <= days[days.length - 1]!;
    const barWidth = r ? Math.max(px, (daysBetween(start, end) + 1) * px) : 0;
    // Short bars show their title after them, and keep the whole bar to drag (no ends to resize).
    const wide = barWidth >= 72;
    const resizable = editableDates && barWidth >= 28;
    return (
      <div
        key={groupKey === undefined ? row.id : `${groupKey}|${row.id}`}
        className="flex border-b border-neutral-100 last:border-b-0 dark:border-neutral-800/60"
        style={{ height: ROW_HEIGHT }}
        data-row={row.id}
      >
        <button
          onClick={() => navigate(rowHref(row))}
          data-prefetch={rowHref(row)}
          className={`${titleCol} text-left hover:underline`}
          title={row.title || t("common.untitled")}
        >
          <RowTitle row={row} />
        </button>
        <div
          className={`relative ${!r && editableDates ? "cursor-copy" : ""}`}
          style={{ width }}
          onClick={(e) => {
            // A row without a date gets the clicked day.
            if (r || !editableDates) return;
            const day = shiftDate(from, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left) / px));
            actions!.updateCell.mutate({ rowId: row.id, propId: prop.id, value: { start: day, end: null } });
          }}
          title={!r && editableDates ? t("timeline.setDate") : undefined}
        >
          {today >= from && today <= days[days.length - 1]! && (
            <div className="pointer-events-none absolute inset-y-0 w-px bg-red-400/70" style={{ left: x(today) + px / 2 }} />
          )}
          {visible && !wide && (
            // Short bars: the title follows the bar.
            <span
              className="pointer-events-none absolute top-1/2 -translate-y-1/2 truncate pl-1.5 text-xs text-neutral-600 dark:text-neutral-300"
              style={{ left: x(start) + barWidth, maxWidth: 220 }}
            >
              {isTypedBody(row.pageType) && (
                <>
                  <RowGlyph row={row} />{" "}
                </>
              )}
              {row.title || t("common.untitled")}
            </span>
          )}
          {visible && (
            <div
              role="button"
              aria-label={row.title || t("common.untitled")}
              data-bar={row.id}
              data-prefetch={rowHref(row)}
              onPointerDown={(e) => startDrag(e, row, "move")}
              onPointerMove={onPointerMove}
              onPointerUp={() => onPointerUp(row)}
              onClick={(e) => !editableDates && (e.stopPropagation(), navigate(rowHref(row)))}
              className={`group absolute top-1 flex items-center overflow-hidden rounded-md border border-blue-300 bg-blue-100 px-1.5 text-xs text-blue-900 shadow-sm select-none dark:border-blue-700 dark:bg-blue-900/60 dark:text-blue-100 ${editableDates ? "cursor-grab touch-none active:cursor-grabbing" : "cursor-pointer"} ${drag?.rowId === row.id ? "ring-2 ring-blue-400" : ""}`}
              style={{ left: x(start), width: barWidth, height: ROW_HEIGHT - 8 }}
            >
              {resizable && (
                <span
                  data-edge="start"
                  onPointerDown={(e) => startDrag(e, row, "start")}
                  onPointerMove={onPointerMove}
                  onPointerUp={() => onPointerUp(row)}
                  className="absolute inset-y-0 left-0 w-2 cursor-ew-resize hover:bg-blue-300/60"
                />
              )}
              {wide && (
                <span className="truncate">
                  {isTypedBody(row.pageType) && (
                    <>
                      <RowGlyph row={row} />{" "}
                    </>
                  )}
                  {row.title || t("common.untitled")}
                </span>
              )}
              {resizable && (
                <span
                  data-edge="end"
                  onPointerDown={(e) => startDrag(e, row, "end")}
                  onPointerMove={onPointerMove}
                  onPointerUp={() => onPointerUp(row)}
                  className="absolute inset-y-0 right-0 w-2 cursor-ew-resize hover:bg-blue-300/60"
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="text-sm">
      <div className="mb-2 flex flex-wrap items-center gap-1">
        <div className="mr-auto flex overflow-hidden rounded border border-neutral-200 text-xs dark:border-neutral-700">
          {(["day", "week", "month"] as const).map((s) => (
            <button key={s} className={seg(scale === s)} onClick={() => setScale(s)}>
              {t(`timeline.${s}`)}
            </button>
          ))}
        </div>
        <button className={btn} onClick={() => setFrom(timelineStep(from, scale, -1))} aria-label={t("calendar.previous")}>
          <ChevronLeft size={16} />
        </button>
        <button
          className="rounded px-2 py-0.5 text-xs text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
          onClick={() => setFrom(timelineToday(today, scale))}
        >
          {t("calendar.today")}
        </button>
        <button className={btn} onClick={() => setFrom(timelineStep(from, scale, 1))} aria-label={t("calendar.next")}>
          <ChevronRight size={16} />
        </button>
      </div>
      <div ref={scroller} className="thin-scroll overflow-x-auto rounded border border-neutral-200 dark:border-neutral-800" data-timeline>
        <div className="relative w-max min-w-full">
          {arrows.length > 0 && (
            // Dependencies: an arrow from the end of a row's bar to the start of each row waiting on it.
            <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden data-dependency-arrows>
              <defs>
                <marker id="dep-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L8,4 L0,8 z" className="fill-neutral-400 dark:fill-neutral-500" />
                </marker>
                <marker id="dep-arrow-late" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L8,4 L0,8 z" className="fill-red-500" />
                </marker>
              </defs>
              {arrows.map((a) => (
                <path
                  key={a.key}
                  d={a.d}
                  fill="none"
                  strokeWidth={1.5}
                  className={a.late ? "stroke-red-500" : "stroke-neutral-400 dark:stroke-neutral-500"}
                  markerEnd={`url(#${a.late ? "dep-arrow-late" : "dep-arrow"})`}
                  data-late={a.late || undefined}
                />
              ))}
            </svg>
          )}
          {/* Months, then days, weeks or months. */}
          <div className="flex border-b border-neutral-200 text-xs text-neutral-500 dark:border-neutral-800">
            <div className={`${titleCol} py-1`} />
            <div className="relative h-10" style={{ width }}>
              {scale !== "month" &&
                months.map((m) => (
                  <span key={m} className="absolute top-0.5 whitespace-nowrap pl-1 font-medium first-letter:uppercase" style={{ left: x(m) }}>
                    {dateOf(m).toLocaleDateString(intlLocale(), { month: "long", year: "numeric" })}
                  </span>
                ))}
              {ticks.map(({ day }) => (
                <span
                  key={day}
                  className={`absolute bottom-0.5 whitespace-nowrap border-l border-neutral-200 pl-1 dark:border-neutral-800 ${day === today ? "font-semibold text-red-500" : ""}`}
                  style={{ left: x(day) }}
                >
                  {label(day)}
                </span>
              ))}
            </div>
          </div>
          {shownGroups && groupProp
            ? shownGroups.map(({ group: g, rows: groupRowsShown }) => (
                // Positioned only while a group is dragged (for its drop line), so the dependency arrows stay on top.
                <div key={g.key} className={groupDrag.active ? "relative" : undefined} {...groupDrag.target(g.key)}>
                  <GroupDropLine side={groupDrag.side(g.key)} />
                  <div className="flex border-b border-neutral-200 bg-neutral-50/60 dark:border-neutral-800 dark:bg-neutral-900/60" data-group={g.key}>
                    <div className="sticky left-0 z-10 py-1 pl-1">
                      <GroupHeader group={g} prop={groupProp} open={isOpen(g)} onToggle={() => toggle(g.key)} drag={groupDrag} inline />
                    </div>
                  </div>
                  {groupRowsShown.map((row) => renderRow(row, g.key))}
                </div>
              ))
            : rows.map((row) => renderRow(row))}
          <ShowMoreRows shown={rows.length} total={total} onMore={more} className="sticky left-0" />
          {!rows.length && <p className="px-2 py-3 text-neutral-400">{t("view.noRows")}</p>}
        </div>
      </div>
    </div>
  );
}

interface Arrow {
  key: string;
  d: string;
  /** The row waiting starts before the one it waits on ends. */
  late: boolean;
}

/** Arrows between the bars shown, measured on the page after each render (bars move while being dragged). */
function useDependencyArrows(scroller: React.RefObject<HTMLDivElement | null>, blocksId: string | null, rows: DatabaseRow[], deps: unknown[]): Arrow[] {
  const [arrows, setArrows] = useState<Arrow[]>([]);
  useLayoutEffect(() => {
    const root = scroller.current?.firstElementChild as HTMLElement | null;
    if (!root || !blocksId) {
      if (arrows.length) setArrows([]);
      return;
    }
    const box = root.getBoundingClientRect();
    const bars = new Map<string, DOMRect>();
    root.querySelectorAll<HTMLElement>("[data-bar]").forEach((el) => bars.set(el.dataset.bar!, el.getBoundingClientRect()));
    const next: Arrow[] = [];
    for (const row of rows) {
      const from = bars.get(row.id);
      if (!from) continue;
      for (const id of (row.values[blocksId] as string[] | null) ?? []) {
        const to = bars.get(id);
        if (!to) continue;
        const route = dependencyRoute(from.right - box.left, from.top + from.height / 2 - box.top, to.left - box.left, to.top + to.height / 2 - box.top);
        next.push({ key: `${row.id}>${id}`, d: dependencyPath(route.points), late: route.late });
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(arrows)) setArrows(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocksId, rows, ...deps]);
  return arrows;
}
