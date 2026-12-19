/**
 * Which pane a navigation changes while two panes are shown, once one of them is pinned. The web and the iPad app each
 * keep their own panes (the web's main pane follows the address bar, the iPad's have tabs of their own), but they
 * share this rule, so pinning means the same thing on both:
 *
 * - At most one pane is pinned (`PanePin`: the pinned pane, or null).
 * - A pinned pane's content never changes through navigation: whatever would have changed it (the sidebar, search, a
 *   link, quick open, back and forward, a link inside the pinned pane itself) changes the other pane instead. Only
 *   what the person chooses pane by pane (dropping a page onto it, "Open to the side") replaces its content, and it
 *   stays pinned.
 * - Moving inside the place the pinned pane shows (another view, a block of the same page) is not leaving it.
 * - Pinning a pane releases the other one; swapping the panes carries the pin with its content.
 * - The pin only acts while two panes are shown. Closing the second pane clears it; a window too narrow for two panes
 *   keeps it, for when they come back.
 */
export type PaneId = "main" | "side";
export type PanePin = PaneId | null;

export const otherPane = (pane: PaneId): PaneId => (pane === "main" ? "side" : "main");

/**
 * The pane a navigation changes. `wanted` is the one it would change without a pin (the focused pane, or the pane a
 * link is drawn in); `samePlace` is true when it moves inside the place `wanted` already shows.
 */
export function navigationPane(pin: PanePin, wanted: PaneId, samePlace = false): PaneId {
  return pin === wanted && !samePlace ? otherPane(wanted) : wanted;
}

/** The pin after the pin button of `pane` is used: it pins that pane, or releases it if it was the pinned one. */
export const togglePanePin = (pin: PanePin, pane: PaneId): PanePin => (pin === pane ? null : pane);

/** The pin after the panes trade places: it stays with the content it was set on. */
export const swapPanePin = (pin: PanePin): PanePin => (pin ? otherPane(pin) : null);

/** Reads a remembered pin back, whatever was saved. */
export const parsePanePin = (value: unknown): PanePin => (value === "main" || value === "side" ? value : null);
