import { useEffect, useEffectEvent, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from "react";

interface Place {
  propertyId: string;
  /** Whether it stands among the hidden ones that somebody asked to see. */
  hidden: boolean;
}
interface Focus extends Place {
  element: Element;
}
/** `pressed`: between the press and what it opens. */
interface Used extends Place {
  pressed: boolean;
}

const active = ({ element }: Focus) => element.isConnected && document.activeElement === element;
/** Ticked with a click, which opens nothing. */
const isBox = (element: Element) => element.matches("[type=checkbox], [type=radio]");
/** Where text is typed or something is chosen: drawn anew elsewhere on the page, it would lose what was begun. */
const isEditor = (element: Element) =>
  !!element.closest(".nt-pop, textarea, select, [contenteditable=true]") || (element.matches("input") && !element.matches("[type=checkbox]"));
const menuOpen = () => !!document.querySelector(".nt-pop, .nt-plugin-dialog:not([hidden])");

/**
 * The property of a list that somebody is at. The page keeps it where it is until they leave it, also when a value set by
 * somebody else would hide it: an edit is finished first. `busy`: an edit is under way, and the page isn't rearranged meanwhile.
 *
 * It is the property that has the focus, or one pressed or opened with a key whose menu is still open: Safari gives a button no
 * focus, and doesn't report that of a date field. Leaving with a press goes on being busy until its click is done: a page that
 * is rearranged in between would take away what was pressed. What happens inside a menu of a cell counts, though it is drawn elsewhere:
 * React's events follow the components.
 */
export function useEditedProperty() {
  const [focus, setFocus] = useState<Focus | null>(null);
  const [used, setUsed] = useState<Used | null>(null);
  const [leaving, setLeaving] = useState(false);
  const inside = useRef<Event | null>(null);
  // What has the focus can be taken off the page without an event, as a menu that closes.
  const check = useEffectEvent((event: Event) => {
    setFocus((now) => (now && active(now) ? now : null));
    const left = event.type === "pointerdown" && event !== inside.current;
    if (event.type === "pointerup" || event.type === "pointercancel") setLeaving(false);
    setUsed((now) => (!now || left ? null : event.type === "pointerdown" ? now : menuOpen() ? { ...now, pressed: false } : null));
  });
  const press = useEffectEvent(() => busy && setLeaving(true));
  const watched = !!(focus || used) || leaving;
  useEffect(() => {
    if (!watched) return;
    // Once the event has done its work: opened a menu, closed it, or moved the focus.
    const later = (event: Event) => void setTimeout(check, 0, event);
    const events = ["focusout", "keyup", "pointerdown", "pointerup", "pointercancel", "click"] as const;
    for (const type of events) document.addEventListener(type, later, true);
    const pressed = () => void press();
    document.addEventListener("pointerdown", pressed, true);
    return () => {
      document.removeEventListener("pointerdown", pressed, true);
      for (const type of events) document.removeEventListener(type, later, true);
    };
  }, [watched]);

  const focused = focus && active(focus) ? focus : null;
  const held = used && (used.pressed || menuOpen()) ? used : null;
  const edited: Place | null = held ?? focused;
  const busy = !!held || leaving || (!!focused && isEditor(focused.element));
  return {
    edited,
    busy,
    /** For the element around a property. */
    watch: (propertyId: string, hidden: boolean) => {
      const touch = (event: SyntheticEvent) => {
        inside.current = event.nativeEvent;
        setUsed({ propertyId, hidden, pressed: true });
      };
      return {
        onFocus: (event: FocusEvent) => setFocus({ propertyId, element: event.target, hidden }),
        onPointerDownCapture: touch,
        // A tap can come as a click alone. Not for a box: the browser has ticked it before the click is heard, and drawing the page
        // while the click is still on its way down would take that back before the box could tell of its change.
        onClickCapture: (event: MouseEvent) => {
          if (!isBox(event.target as Element)) touch(event);
        },
        // On the cell itself a key can open its menu. While somebody types, the focus says enough.
        onKeyDownCapture: (event: KeyboardEvent) => {
          if (!isEditor(event.target as Element)) touch(event);
        },
      };
    },
  };
}
