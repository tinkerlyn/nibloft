import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { DatabaseRow } from "../../reuse/database";
import { BULK_ROWS_MAX, NOTHING_PICKED, pick, type Picked, type Spot } from "../../reuse/manyRows";
import type { Viewport } from "../table/window";

/** What the rows and cards of a view need while some are being selected. */
export type Selecting = {
  ids: ReadonlySet<string>;
  /** Selects a row, or lets go of it. `from`: with all between there and here, where nothing is named from the one picked last. */
  toggle: (spot: Spot, from?: Spot | "last") => void;
  end: () => void;
  /** Where the fingers of this touch came down, over all rows. */
  fingers: RefObject<Spot[]>;
  /** The groups whose cards a board doesn't show. */
  hide: (groups: readonly string[]) => void;
};
type Found = { view: string; rows: (Spot & { row: DatabaseRow })[] };

const NO_GROUPS: readonly string[] = [];
/** One change takes this many: the first ones picked stay. */
const limited = (picked: Picked): Picked =>
  picked.selected.size > BULK_ROWS_MAX ? { ...picked, selected: new Set([...picked.selected].slice(0, BULK_ROWS_MAX)) } : picked;

/**
 * The rows selected in a view, to be changed together. It ends when another view is opened: `view` names the one on screen, and is
 * absent while there is none to read. `folded`: the groups that are closed; `may`: whether a row can be changed here.
 */
export function useRowSelection(viewport: Viewport | undefined, view: string | undefined, folded: ReadonlySet<string>, may: (row: DatabaseRow) => boolean) {
  const [started, setStarted] = useState<{ view: string; picked: Picked }>();
  const [found, setFound] = useState<Found>();
  const [hidden, setHidden] = useState(NO_GROUPS);
  const fingers = useRef<Spot[]>([]);
  const allowed = useRef(may);
  allowed.current = may;
  const active = view !== undefined && started?.view === view;
  useEffect(() => {
    if (view !== undefined) setStarted((now) => (now && now.view !== view ? undefined : now));
  }, [view]);

  useEffect(() => {
    const reader = viewport?.reader();
    if (!active || !reader?.selectable) return;
    let open = true;
    let reading = false;
    let again = false;
    const load = async () => {
      if (reading) return void (again = true);
      reading = true;
      do {
        again = false;
        const rows = await reader.selectable!().catch(() => undefined);
        if (open && rows) setFound({ view, rows });
      } while (open && again);
      reading = false;
    };
    const stop = reader.subscribe(() => void load());
    void load();
    return () => {
      open = false;
      stop();
      setFound(undefined);
    };
  }, [viewport, view, active]);

  const rows = useMemo(() => (active && found?.view === view ? found.rows.filter(({ row }) => allowed.current(row)) : []), [active, found, view]);
  const shown = useMemo(() => {
    const closed = new Set([...folded, ...hidden]);
    return closed.size ? rows.filter(({ group }) => group === undefined || !closed.has(group)) : rows;
  }, [rows, folded, hidden]);
  const spots = useRef(shown);
  spots.current = shown;
  const picked = active ? started.picked : NOTHING_PICKED;
  const chosen = useMemo(() => [...new Map(rows.flatMap(({ id, row }) => (picked.selected.has(id) ? [[id, row] as const] : []))).values()], [rows, picked]);

  const change = useCallback((next: (now: Picked) => Picked) => setStarted((now) => now && { ...now, picked: limited(next(now.picked)) }), []);
  const end = useCallback(() => setStarted(undefined), []);
  const hide = useCallback(
    (groups: readonly string[]) => setHidden((now) => (now.length === groups.length && now.every((key, at) => key === groups[at]) ? now : groups)),
    [],
  );
  const toggle = useCallback<Selecting["toggle"]>(
    (spot, from) => change((now) => pick(from && from !== "last" ? { ...now, focus: from } : now, spot, () => spots.current, !!from)),
    [change],
  );
  const selecting = useMemo<Selecting | undefined>(
    () => (active ? { ids: picked.selected, toggle, end, fingers, hide } : undefined),
    [active, picked, toggle, end, hide],
  );
  return {
    /** Absent while nothing is being selected. */
    selecting,
    /** Those selected that the view shows, which are the ones that are changed. */
    rows: chosen,
    /** How many could be selected. */
    count: useMemo(() => Math.min(BULK_ROWS_MAX, new Set(shown.map(({ id }) => id)).size), [shown]),
    start: () => view !== undefined && setStarted({ view, picked: NOTHING_PICKED }),
    all: () => change(() => ({ selected: new Set(spots.current.map(({ id }) => id)), focus: null })),
  };
}
