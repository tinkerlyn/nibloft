import { ArrowDown, ArrowDownToLine, ArrowDownUp, ArrowUp, ArrowUpToLine } from "lucide-react";
import {
  ORDER_STEPS,
  placeAfterStep,
  t,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type OrderStep,
  type RowPlace,
} from "@nibloft/shared";
import { toast } from "../components/Toasts";
import type { useDatabaseActions } from "./hooks";

/*
 * Rows put in order by hand, in boards, lists and tables. There is one order for all the views without a sort: what is
 * sent is the row's place beside one that the person sees (`placeAt`).
 */

/** The columns a view sorts its rows by. Without any, it shows the manual order. */
export function sortedBy(data: Pick<DatabaseData, "properties">, view: DatabaseViewInfo | undefined): DatabaseProperty[] {
  return (view?.config.sorts ?? []).flatMap(({ propertyId }) => data.properties.find(({ id }) => id === propertyId) ?? []);
}
const names = (sorts: DatabaseProperty[]) => sorts.map(({ name }) => name).join(", ");

/** After a drop in a view that is sorted: it changed the group at most. */
export const saySorted = (sorts: DatabaseProperty[]) => void toast({ text: t("order.sortedDrop", { names: names(sorts) }) });

/** What a view is sorted by, where cards look as if they could be put in order, and the way out for those who may change the view. */
export function SortedNote({
  sorts,
  view,
  actions,
  viewEditable,
}: {
  sorts: DatabaseProperty[];
  view: DatabaseViewInfo;
  actions?: ReturnType<typeof useDatabaseActions>;
  viewEditable: boolean;
}) {
  if (!sorts.length) return null;
  return (
    <p data-sorted-note data-print-hide className="flex flex-wrap items-center gap-x-2 px-1.5 pb-1.5 text-sm text-neutral-500">
      <span className="flex min-w-0 items-center gap-1.5">
        <ArrowDownUp size={13} className="shrink-0" />
        <span className="min-w-0 wrap-anywhere">{t("order.sortedBy", { names: names(sorts) })}</span>
      </span>
      {viewEditable && actions && (
        <button
          type="button"
          onClick={() => actions.updateView.mutate({ viewId: view.id, config: { ...view.config, sorts: [] } })}
          className="rounded px-1.5 py-0.5 text-blue-600 hover:bg-neutral-100 pointer-coarse:min-h-10 dark:text-blue-400 dark:hover:bg-neutral-800"
        >
          {t("order.byHand")}
        </button>
      )}
    </p>
  );
}

/** The steps a row can take among those of its group, for its menu; `undefined` for one that leads nowhere. */
export type OrderSteps = Record<OrderStep, (() => void) | undefined>;
export function orderSteps(rows: DatabaseRow[], row: DatabaseRow, put: (place: RowPlace) => void): OrderSteps {
  const step = (name: OrderStep) => {
    const to = placeAfterStep(rows, row.id, name);
    return (
      to &&
      (() => {
        put(to.place);
        announce(t("order.now", { name: row.title || t("common.untitled"), place: to.index + 1, count: rows.length }));
      })
    );
  };
  return Object.fromEntries(ORDER_STEPS.map((name) => [name, step(name)])) as OrderSteps;
}

export const stepLabel = (step: OrderStep) => t(({ top: "order.top", up: "order.up", down: "order.down", bottom: "order.bottom" } as const)[step]);

/** Alt with an arrow moves the focused card or line one step. True when the key was taken. */
export function stepByKey(e: React.KeyboardEvent<HTMLElement>, steps: () => OrderSteps): boolean {
  if (!e.altKey || e.target !== e.currentTarget || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return false;
  e.preventDefault();
  steps()[e.key === "ArrowUp" ? "up" : "down"]?.();
  keepFocus(e.currentTarget);
  return true;
}

/** An element that is moved in the page loses the focus: it gets it back once it is in its new place. */
function keepFocus(element: HTMLElement) {
  let frames = 20;
  const look = () => {
    if (!element.isConnected) return;
    if (document.activeElement === document.body) {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest" });
    }
    if (frames--) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

let status: HTMLElement | undefined;
/** For screen readers: where a row is that was moved without a pointer. */
function announce(text: string) {
  if (!globalThis.document) return;
  if (!status) {
    status = document.createElement("div");
    status.setAttribute("role", "status");
    status.className = "sr-only";
    document.body.append(status);
  }
  status.textContent = text;
}

export const STEP_ICONS = { top: ArrowUpToLine, up: ArrowUp, down: ArrowDown, bottom: ArrowDownToLine };

/** Marks the cards and lines a row can be dropped between. */
export const DROP_ITEM = { "data-drop-item": true } as const;

/** Where between the cards of `list` (`DROP_ITEM`) the pointer is, and how far down the middle of that gap is. */
export function dropSpot(list: Element, y: number): { index: number; top: number } {
  const cards = [...list.querySelectorAll("[data-drop-item]")].map((card) => card.getBoundingClientRect());
  const below = cards.findIndex((card) => y < card.top + card.height / 2);
  const index = below < 0 ? cards.length : below;
  const [above, next] = [cards[index - 1], cards[index]];
  const middle = above && next ? (above.bottom + next.top) / 2 : next ? next.top - 3 : above ? above.bottom + 3 : 0;
  return { index, top: middle - list.getBoundingClientRect().top };
}

/**
 * The line that shows where a dragged card lands. It is moved by hand (`markDrop`): drawing a board of hundreds of cards
 * again each time the pointer passes one would hold up the drag.
 */
export function DropLine() {
  return <div aria-hidden hidden data-drop-line className="pointer-events-none absolute inset-x-1 z-20 h-0.5 -translate-y-1/2 rounded bg-blue-500" />;
}

let marked: HTMLElement | null = null;
/** Shows the line in `list` (its parent is `relative`), and none elsewhere; `null`: nowhere. */
export function markDrop(list: Element | null, top = 0) {
  const line = list?.querySelector<HTMLElement>("[data-drop-line]") ?? null;
  if (marked && marked !== line) marked.hidden = true;
  marked = line;
  if (!line) return;
  line.style.top = `${top}px`;
  line.hidden = false;
}

const EDGE = 56;
const SPEED = 16;
/** Browsers repeat `dragover` several times a second, also while the pointer rests. Without it the place of the pointer isn't known. */
const KNOWN_FOR = 500;
/**
 * While a card is dragged, what it lies in scrolls as the pointer comes near an edge: the page down a long column, the
 * board sideways. Browsers do so by themselves only at the very edge, and not all of them.
 */
export function scrollWhileDragging(card: HTMLElement) {
  const page = document.scrollingElement as HTMLElement | null;
  const areas: { box: HTMLElement; axes: ("x" | "y")[] }[] = [];
  for (let el = card.parentElement; el; el = el.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(el);
    const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";
    const axes = (["x", "y"] as const).filter((axis) =>
      axis === "x" ? scrolls(overflowX) && el.scrollWidth > el.clientWidth : scrolls(overflowY) && el.scrollHeight > el.clientHeight,
    );
    if (axes.length && el !== page) areas.push({ box: el, axes });
  }
  if (page) areas.push({ box: page, axes: ["x", "y"] });

  let at = { x: 0, y: 0, time: -Infinity };
  const started = performance.now();
  let frame = 0;
  /** -1 to 1: how close to one of two edges, and which. */
  const pull = (value: number, start: number, end: number) => {
    const [low, high] = [start + EDGE - value, value - (end - EDGE)];
    return low > 0 ? -Math.min(1, low / EDGE) : high > 0 ? Math.min(1, high / EDGE) : 0;
  };
  const tick = () => {
    frame = requestAnimationFrame(tick);
    if (performance.now() - at.time > KNOWN_FOR) return;
    for (const { box, axes } of areas) {
      const { left, top, right, bottom } = box.getBoundingClientRect();
      // Only the part of it that is on the screen has edges to come near to.
      if (axes.includes("y"))
        box.scrollTop += Math.round(SPEED * pull(at.y, Math.max(0, box === page ? 0 : top), Math.min(innerHeight, box === page ? innerHeight : bottom)));
      if (axes.includes("x"))
        box.scrollLeft += Math.round(SPEED * pull(at.x, Math.max(0, box === page ? 0 : left), Math.min(innerWidth, box === page ? innerWidth : right)));
    }
  };
  const over = (e: DragEvent) => (at = { x: e.clientX, y: e.clientY, time: performance.now() });
  const ends = ["dragend", "drop"] as const;
  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("dragover", over, true);
    window.removeEventListener("mousemove", moved, true);
    for (const type of ends) window.removeEventListener(type, stop, true);
    markDrop(null);
  };
  // A card that was taken off the page meanwhile gets no `dragend`: then it is over once the mouse moves by itself again.
  const moved = () => {
    if (performance.now() - Math.max(started, at.time) > 2 * KNOWN_FOR) stop();
  };
  window.addEventListener("dragover", over, true);
  window.addEventListener("mousemove", moved, true);
  for (const type of ends) window.addEventListener(type, stop, true);
  frame = requestAnimationFrame(tick);
}
