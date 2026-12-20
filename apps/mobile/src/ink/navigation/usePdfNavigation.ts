import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { NativeSyntheticEvent } from "react-native";
import { studyInk, type NativeFindEvent, type NativeReaderKey } from "../../../modules/study-ink";
import { findReducer, initialFind, nativeFind, nativeFocus } from "./find";
import { currentSection, destination, outlineRows, parseOutline, type OutlineRow } from "./outline";

/** While typing, a new search starts once the typing pauses this long; opening and closing are immediate. */
export const FIND_DEBOUNCE_MS = 150;

/**
 * A File page's outline and Find, for one local PDF: read from the file on this iPad only, never from the server, so
 * both work offline. Nothing here is stored or sent.
 */
export function usePdfNavigation(localFile: string | null) {
  const [outline, setOutline] = useState<{ file: string; rows: OutlineRow[] }>();
  const [page, setPage] = useState(0);
  const [find, dispatch] = useReducer(findReducer, initialFind);
  const [focusKey, setFocusKey] = useState(0);
  const [outlineOpen, setOutlineOpen] = useState(false);
  /** How far down the find bar reaches over the PDF view, in points. */
  const [findCovers, setFindCovers] = useState(0);
  const [goTo, setGoTo] = useState<string>();
  const goToToken = useRef(0);

  // Read once the file is known, so that opening the outline is instant; a PDF without one offers none.
  useEffect(() => {
    if (!localFile) return;
    let active = true;
    Promise.resolve()
      .then(() => studyInk.pdfOutline(localFile))
      .then(
        (json) => active && setOutline({ file: localFile, rows: outlineRows(parseOutline(json)) }),
        () => active && setOutline({ file: localFile, rows: [] }),
      );
    return () => {
      active = false;
    };
  }, [localFile]);
  const rows = useMemo(() => (outline && outline.file === localFile ? outline.rows : []), [outline, localFile]);
  const current = useMemo(() => currentSection(rows, page), [rows, page]);

  const findProp = useDebouncedFind(nativeFind(find));

  const openFind = useCallback(() => {
    dispatch({ type: "open" });
    setFocusKey((key) => key + 1);
  }, []);
  const closeFind = useCallback(() => dispatch({ type: "close" }), []);

  const go = useCallback((row: OutlineRow) => {
    const next = destination(row, ++goToToken.current);
    if (!next) return false;
    setGoTo(next);
    setOutlineOpen(false);
    return true;
  }, []);

  const onReaderKey = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<{ key: NativeReaderKey }>) => {
      if (nativeEvent.key === "find") openFind();
      else if (nativeEvent.key === "close") closeFind();
      else dispatch({ type: nativeEvent.key });
    },
    [openFind, closeFind],
  );

  // An empty string, never an absent prop, closes Find and clears the current match: the native setter always runs.
  const viewProps = {
    find: findProp ?? "",
    findFocus: nativeFocus(find, findCovers) ?? "",
    goTo,
    onFind: useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeFindEvent>) => dispatch({ type: "native", event: nativeEvent }), []),
    onPage: useCallback(({ nativeEvent }: NativeSyntheticEvent<{ page: number }>) => setPage(nativeEvent.page), []),
    onReaderKey,
  };

  return { rows, current, page, find, dispatch, focusKey, openFind, closeFind, outlineOpen, setOutlineOpen, go, setFindCovers, viewProps };
}

/** The native search follows the query once typing pauses; opening, closing and the first search are not delayed. */
function useDebouncedFind(value: string | undefined) {
  const [shown, setShown] = useState(value);
  useEffect(() => {
    if (value === undefined || shown === undefined) {
      setShown(value);
      return;
    }
    const timer = setTimeout(() => setShown(value), FIND_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value, shown]);
  return value === undefined ? undefined : shown;
}
