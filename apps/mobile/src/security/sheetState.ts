export type SheetState<T> = { kind: "closed" } | { kind: "form" } | { kind: "shown"; value: T };

export function sheetPresentation<T>(state: SheetState<T>, online: boolean) {
  return {
    mounted: state.kind !== "closed",
    editable: online,
    swipe: state.kind === "form",
  };
}

export function dismissSheet<T>(state: SheetState<T>, explicit: boolean): SheetState<T> {
  return explicit || state.kind !== "shown" ? { kind: "closed" } : state;
}

export function revealSheet<T>(state: SheetState<T>, value: T): SheetState<T> {
  return state.kind === "closed" ? state : { kind: "shown", value };
}
