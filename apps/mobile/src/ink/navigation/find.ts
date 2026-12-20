import type { NativeFindEvent } from "../../../modules/study-ink";

/**
 * "Find in the document" on a File page, as the browser's reader does it (apps/web/src/reader/FindBar.tsx): the words,
 * "3 / 27", previous and next wrapping around, the first match from the page on screen. The native view searches the
 * local PDF off the main thread and marks the matches (modules/study-ink/ios/PDFReaderNavigation.swift); this is the
 * state the page keeps. Each search has its own token, so an answer to an older query is never shown.
 */

export type FindState = {
  open: boolean;
  /** What is typed; kept while Find is closed, as in the browser. */
  query: string;
  /** The search the native view runs; grows with every new one. */
  token: number;
  total: number;
  /** The current match, from 0, or -1. */
  index: number;
  done: boolean;
  /** More matches than the native cap (PDFFindSearch.cap). */
  capped: boolean;
  /** Known once a search found out: the PDF has text (true), is a scan without a text layer (false), or not yet. */
  hasText: boolean | null;
};

export type FindAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "query"; query: string }
  | { type: "native"; event: NativeFindEvent }
  | { type: "next" }
  | { type: "previous" };

export const initialFind: FindState = { open: false, query: "", token: 0, total: 0, index: -1, done: true, capped: false, hasText: null };

/** A new search for the current query (an empty one only asks whether the PDF has text). */
function restart(state: FindState, query: string): FindState {
  return { ...state, open: true, query, token: state.token + 1, total: 0, index: -1, done: false, capped: false };
}

export function findReducer(state: FindState, action: FindAction): FindState {
  switch (action.type) {
    case "open":
      return state.open ? state : restart(state, state.query);
    case "close":
      // The marks go with the search; what was typed and what is known about the text stay for the next time.
      return state.open ? { ...state, open: false, total: 0, index: -1, done: true, capped: false } : state;
    case "query":
      return action.query === state.query && state.open ? state : restart(state, action.query);
    case "native": {
      const { event } = action;
      if (!state.open || event.token !== state.token) return state;
      const total = event.total;
      let index = state.index;
      if (!total) index = -1;
      else if (index < 0) index = event.start ?? (event.done ? 0 : -1);
      else if (index >= total) index = total - 1;
      // Text found anywhere settles it; no text is known only once every page was read.
      const hasText = event.hasText ? true : event.done ? false : state.hasText;
      return { ...state, total, index, done: event.done, capped: event.capped, hasText };
    }
    case "next":
    case "previous": {
      if (!state.open || !state.total) return state;
      const step = action.type === "next" ? 1 : -1;
      const from = state.index < 0 ? (step === 1 ? -1 : 0) : state.index;
      return { ...state, index: (from + step + state.total) % state.total };
    }
  }
}

export type FindStatus =
  | { kind: "idle" }
  | { kind: "searching" }
  | { kind: "noText" }
  | { kind: "none" }
  | { kind: "matches"; index: number; total: number; capped: boolean; done: boolean };

const searching = (query: string) => query.trim().length > 0;

export function findStatus(state: FindState): FindStatus {
  if (state.hasText === false) return { kind: "noText" };
  if (!searching(state.query)) return { kind: "idle" };
  if (state.total > 0) return { kind: "matches", index: state.index, total: state.total, capped: state.capped, done: state.done };
  return state.done ? { kind: "none" } : { kind: "searching" };
}

/** "3 / 27", "3 / 1000+", "– / 12…" while the first match from the page on screen is still being looked for. */
export function countLabel(status: FindStatus) {
  if (status.kind !== "matches") return "";
  const position = status.index >= 0 ? String(status.index + 1) : "–";
  return `${position} / ${status.total}${status.capped ? "+" : ""}${status.done ? "" : "…"}`;
}

/** What the native view is told to search for; undefined while Find is closed. */
export function nativeFind(state: FindState): string | undefined {
  return state.open ? JSON.stringify({ token: state.token, query: state.query }) : undefined;
}

/** The current match for the native view to mark and show. */
export function nativeFocus(state: FindState, covered = 0): string | undefined {
  if (!state.open || state.index < 0) return undefined;
  // `covered`: how far down the find bar reaches over the PDF view, so the current match is never scrolled under it.
  return JSON.stringify(covered > 0 ? { token: state.token, index: state.index, covered: Math.ceil(covered) } : { token: state.token, index: state.index });
}
