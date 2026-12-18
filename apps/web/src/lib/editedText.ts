import { useCallback, useEffect, useState } from "react";

/**
 * Whether a text field takes a value stored on the server. A value changed elsewhere (another person, another tab) is
 * shown, unless the field holds something typed and not saved yet: a save of an earlier value, or a page refetched in
 * the background, may land while the person is still typing, and must not take away what they typed since.
 */
export class TextDraft {
  private unsaved: string | null = null;

  /** The person typed this value. */
  typed(value: string) {
    this.unsaved = value;
  }

  /** The save of this value ended (saved, or failed): what was typed after it still waits for its own. */
  settled(value: string) {
    if (this.unsaved === value) this.unsaved = null;
  }

  /** Whether the field may show the stored value now. */
  get takesStored() {
    return this.unsaved === null;
  }
}

/** A text field following a stored value (TextDraft): call `settled` once the save of a typed value is over. */
export function useEditedText(stored: string) {
  const [draft] = useState(() => new TextDraft());
  const [value, setValue] = useState(stored);
  useEffect(() => {
    if (draft.takesStored) setValue(stored);
  }, [draft, stored]);
  const edit = useCallback(
    (next: string) => {
      draft.typed(next);
      setValue(next);
    },
    [draft],
  );
  const settled = useCallback((saved: string) => draft.settled(saved), [draft]);
  return { value, edit, settled };
}
