import { useCallback, useEffect, useState } from "react";

/**
 * What a text field following a value stored on the server shows. A value changed elsewhere (another person, another
 * tab) is shown, unless the field holds something typed and not saved yet: a save of an earlier value, or a page
 * refetched in the background, may land while the person is still typing, and must not take away what they typed
 * since. Once the last save went through, the field shows someone else's newer value if one arrived after the typed one.
 *
 * Each method returns the text the field should show now, or null to keep what it shows.
 */
export class TextDraft {
  private unsaved: string | null = null;
  /** Whether the typed value has been the stored one since it was typed. */
  private seen = false;

  constructor(private latest: string) {}

  /** The person typed this value. */
  typed(value: string) {
    this.unsaved = value;
    this.seen = false;
  }

  /** The stored value changed (only called on a change, as an effect on it runs). */
  stored(value: string): string | null {
    this.latest = value;
    if (value === this.unsaved) this.seen = true;
    return this.unsaved === null ? value : null;
  }

  /**
   * The save of this value ended. What was typed after it still waits for its own save. A failed save leaves the typed
   * text in the field. So does one that ends before the stored value was drawn again: the latest one known here is then
   * from before the save, and showing it for a moment would send the cursor to the end.
   */
  settled(value: string, saved: boolean): string | null {
    if (this.unsaved !== value) return null;
    this.unsaved = null;
    return saved && this.seen ? this.latest : null;
  }
}

/** A text field following a stored value (TextDraft): call `settled` once the save of a typed value is over. */
export function useEditedText(stored: string) {
  const [draft] = useState(() => new TextDraft(stored));
  const [value, setValue] = useState(stored);
  const show = useCallback((next: string | null) => {
    if (next !== null) setValue(next);
  }, []);
  useEffect(() => show(draft.stored(stored)), [draft, show, stored]);
  const edit = useCallback(
    (next: string) => {
      draft.typed(next);
      setValue(next);
    },
    [draft],
  );
  const settled = useCallback((value: string, saved: boolean) => show(draft.settled(value, saved)), [draft, show]);
  return { value, edit, settled };
}

/** Calls `save` after `ms`, or at once, with `leaving`, when the page is hidden or closed before. Returns the cancel. */
export function saveSoon(ms: number, save: (leaving: boolean) => void): () => void {
  const run = (leaving: boolean) => {
    cancel();
    save(leaving);
  };
  const leave = () => run(true);
  const hide = () => document.visibilityState === "hidden" && leave();
  const timer = window.setTimeout(() => run(false), ms);
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", hide);
  const cancel = () => {
    window.clearTimeout(timer);
    window.removeEventListener("pagehide", leave);
    document.removeEventListener("visibilitychange", hide);
  };
  return cancel;
}
