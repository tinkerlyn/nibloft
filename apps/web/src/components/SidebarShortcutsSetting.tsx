import { useId, useLayoutEffect, useRef, useState } from "react";
import { GripVertical } from "lucide-react";
import { t } from "@nibloft/shared";
import { moveShortcut, setSidebarOrder, useSidebarOrder } from "../lib/sidebarShortcuts";

interface Props {
  userId: string;
  /** Every shortcut button there is, in the default order. */
  defaults: readonly string[];
  /** The ones that can be set here, and how they are named. */
  labels: Readonly<Record<string, string>>;
  hidden: ReadonlySet<string>;
  onToggle: (id: string, show: boolean) => void;
}

/** `moved`, the order of the listed ones, put back among all of them: the others keep their places. */
function within(all: readonly string[], listed: ReadonlySet<string>, moved: readonly string[]) {
  const queue = [...moved];
  return all.map((id) => (listed.has(id) ? queue.shift()! : id));
}

/**
 * The shortcuts, in the order the sidebar shows them: shown or hidden with the checkbox, and moved by their handle,
 * with the pointer (a mouse or a finger) or with ↑ ↓ Home End once it has the focus. The order is kept in this browser.
 */
export function SidebarShortcutsSetting({ userId, defaults, labels, hidden, onToggle }: Props) {
  const all = useSidebarOrder(userId, defaults);
  const listed = new Set(Object.keys(labels));
  const saved = all.filter((id) => listed.has(id));
  // While dragging, rows stay where they are (moving one in the document would release the pointer): a line shows where it will land.
  const [drag, setDrag] = useState<{ id: string; to: number } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const pointer = useRef<{ id: string; pointerId: number; y: number; frame: number | null; scroller: HTMLElement | null }>(null);
  const list = useRef<HTMLUListElement>(null);
  const refocus = useRef<string | null>(null);
  const help = useId();

  const commit = (next: string[]) => setSidebarOrder(userId, defaults, within(all, listed, next));
  const handle = (id: string) =>
    [...(list.current?.querySelectorAll<HTMLElement>("[data-sidebar-handle]") ?? [])].find((el) => el.dataset.sidebarHandle === id);
  const say = (id: string, position: number) => setAnnouncement(t("account.sidebarMoved", { name: labels[id]!, position, count: saved.length }));
  // Moving a row in the document can take the focus from its handle.
  useLayoutEffect(() => {
    if (!refocus.current) return;
    handle(refocus.current)?.focus();
    refocus.current = null;
  });
  useLayoutEffect(
    () => () => {
      const frame = pointer.current?.frame;
      if (frame != null) cancelAnimationFrame(frame);
    },
    [],
  );

  function key(event: React.KeyboardEvent, id: string) {
    if (pointer.current) {
      if (event.key === "Escape") stopDrag();
      return;
    }
    const from = saved.indexOf(id);
    const to =
      event.key === "ArrowUp" ? from - 1 : event.key === "ArrowDown" ? from + 1 : event.key === "Home" ? 0 : event.key === "End" ? saved.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const target = Math.max(0, Math.min(saved.length - 1, to));
    if (target === from) return;
    commit(moveShortcut(saved, id, target));
    refocus.current = id;
    say(id, target + 1);
  }

  function down(event: React.PointerEvent<HTMLButtonElement>, id: string) {
    if (event.button !== 0 || !event.isPrimary || pointer.current) return;
    // Not a text selection or a scroll; the handle still takes the focus (Safari doesn't focus buttons on click).
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const scroller = list.current?.closest<HTMLElement>("[data-pane-scroller]") ?? null;
    pointer.current = { id, pointerId: event.pointerId, y: event.clientY, frame: null, scroller };
    setDrag({ id, to: saved.indexOf(id) });
  }

  function dropIndex(id: string, y: number) {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>("[data-shortcut-row]") ?? [])];
    return rows.filter((row) => {
      if (row.dataset.shortcutRow === id) return false;
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2 < y;
    }).length;
  }

  function trackPointer() {
    const active = pointer.current;
    if (!active) return;
    const { id, y, scroller } = active;
    if (scroller) {
      const { top, bottom, height } = scroller.getBoundingClientRect();
      const edge = Math.min(48, height / 3);
      if (edge > 0) {
        const distance = y < top + edge ? y - (top + edge) : Math.max(0, y - (bottom - edge));
        if (distance) scroller.scrollTop += Math.max(-18, Math.min(18, (18 * distance) / edge));
      }
    }
    const to = dropIndex(id, y);
    setDrag((current) => (current && current.to !== to ? { id, to } : current));
    active.frame = requestAnimationFrame(trackPointer);
  }

  function move(event: React.PointerEvent) {
    const active = pointer.current;
    if (active?.pointerId !== event.pointerId) return;
    active.y = event.clientY;
    active.frame ??= requestAnimationFrame(trackPointer);
  }

  function stopDrag(event?: React.PointerEvent) {
    const active = pointer.current;
    if (!active || (event && active.pointerId !== event.pointerId)) return;
    if (active.frame != null) cancelAnimationFrame(active.frame);
    pointer.current = null;
    setDrag(null);
  }

  function up(event: React.PointerEvent) {
    const active = pointer.current;
    if (active?.pointerId !== event.pointerId) return;
    const { id } = active;
    const from = saved.indexOf(id);
    const to = active.frame == null ? from : dropIndex(id, event.clientY);
    stopDrag(event);
    if (from >= 0 && to !== from) {
      commit(moveShortcut(saved, id, to));
      refocus.current = id;
      say(id, to + 1);
    }
  }

  return (
    <div>
      <p id={help} className="mb-2 text-xs text-neutral-500">
        {t("account.sidebarOrderHelp")}
      </p>
      <ul ref={list} className={`space-y-0.5 ${drag ? "cursor-grabbing select-none" : ""}`} data-sidebar-items data-sidebar-order>
        {saved.map((id, index) => {
          const from = drag ? saved.indexOf(drag.id) : -1;
          const line =
            drag && drag.to !== from && drag.to === index
              ? drag.to < from
                ? "shadow-[inset_0_2px_0_0] shadow-blue-500"
                : "shadow-[inset_0_-2px_0_0] shadow-blue-500"
              : "";
          return (
            <li
              key={id}
              data-shortcut-row={id}
              className={`flex items-center gap-1 rounded-md pr-2 ${drag?.id === id ? "bg-neutral-100 opacity-60 dark:bg-neutral-800" : ""} ${line}`}
            >
              <button
                type="button"
                aria-label={t("account.sidebarMove", { name: labels[id]! })}
                aria-describedby={help}
                data-sidebar-handle={id}
                onPointerDown={(event) => down(event, id)}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={stopDrag}
                onLostPointerCapture={stopDrag}
                onKeyDown={(event) => key(event, id)}
                className="grid size-9 shrink-0 cursor-grab touch-none place-items-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 focus-visible:outline-2 focus-visible:outline-blue-500 active:cursor-grabbing touch:size-11 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
              >
                <GripVertical size={16} />
              </button>
              <label className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-sm touch:min-h-11">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-blue-600"
                  checked={!hidden.has(id)}
                  onChange={(event) => onToggle(id, event.target.checked)}
                  data-sidebar-item={id}
                />
                <span className="truncate">{labels[id]}</span>
              </label>
            </li>
          );
        })}
      </ul>
      <div role="status" aria-live="polite" className="sr-only" data-sidebar-order-status>
        {announcement}
      </div>
    </div>
  );
}
