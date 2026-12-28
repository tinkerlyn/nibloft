import { useEffect, useEffectEvent, useState, type FocusEvent } from "react";

interface Focus {
  propertyId: string;
  element: Element;
  /** Whether it stands among the hidden ones that somebody asked to see. */
  hidden: boolean;
}

const active = ({ element }: Focus) => element.isConnected && document.activeElement === element;
/** Where text is typed or something is chosen: drawn anew elsewhere on the page, it would lose what was begun. */
const isEditor = (element: Element) =>
  !!element.closest(".nt-pop, textarea, select, [contenteditable=true]") || (element.matches("input") && !element.matches("[type=checkbox]"));

/**
 * The property of a list that has the focus. The page keeps it where it is until the focus leaves, also when a value set by
 * somebody else would hide it: an edit is finished first. `busy`: an edit is under way, and the page isn't rearranged meanwhile.
 * Focus inside a menu of a cell counts, though it is drawn elsewhere: React's focus events follow the components.
 */
export function useEditedProperty() {
  const [focus, setFocus] = useState<Focus | null>(null);
  // What has the focus can be taken off the page without an event (a menu that closes).
  const check = useEffectEvent(() => setFocus((now) => (now && active(now) ? now : null)));
  useEffect(() => {
    if (!focus) return;
    const later = () => void setTimeout(check);
    const events = ["focusout", "keyup", "pointerup", "click"] as const;
    for (const type of events) document.addEventListener(type, later);
    return () => {
      for (const type of events) document.removeEventListener(type, later);
    };
  }, [focus]);

  const current = focus && active(focus) ? focus : null;
  return {
    edited: current,
    busy: !!current && isEditor(current.element),
    /** For the element around a property. */
    watch: (propertyId: string, hidden: boolean) => (event: FocusEvent) => setFocus({ propertyId, element: event.target, hidden }),
  };
}
