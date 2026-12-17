/** The part of a document `whenHidden` uses. */
export type VisibilitySource = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

/**
 * Calls `onHidden` each time the document is hidden (another tab, the browser or app in the background): a pointer that
 * is down then gets no pointerup, so a stroke in progress has to end here. Returns the function that stops listening.
 */
export function whenHidden(doc: VisibilitySource | null | undefined, onHidden: () => void): () => void {
  if (!doc) return () => {};
  const listener = () => {
    if (doc.visibilityState === "hidden") onHidden();
  };
  doc.addEventListener("visibilitychange", listener);
  return () => doc.removeEventListener("visibilitychange", listener);
}
