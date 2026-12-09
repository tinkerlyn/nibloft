import { createContext, useContext } from "react";

export const SurfaceFocusContext = createContext({ focused: false, setFocused: (_value: boolean) => {} });
export const useSurfaceFocus = () => useContext(SurfaceFocusContext);

/** Escape leaves focus mode when nothing used it before (a popover, the find bar, a selection) and no menu or dialog is open. */
export const leavesFocus = (event: Pick<KeyboardEvent, "key" | "defaultPrevented">, overlayOpen: boolean) =>
  event.key === "Escape" && !event.defaultPrevented && !overlayOpen;
