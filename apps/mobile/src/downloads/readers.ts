import type { DownloadView, Pause, Reason, ReaderMode } from "./model";

export type ReadFailure = Pause | Reason;
type Pane = { failed: (reason: ReadFailure) => void };

// One group per page in this account. A second pane may have opened the
// first pane's local copy without pressing Load itself.
export class ReaderScopes {
  private panes = new Map<string, Set<Pane>>();
  current = new Map<string, ReaderMode>();

  constructor(private changed: (released?: string) => void) {}

  open(id: string, failed: Pane["failed"], automatic = false) {
    const pane = { failed };
    const panes = this.panes.get(id) ?? new Set<Pane>();
    panes.add(pane);
    this.panes.set(id, panes);
    if (automatic) this.set(id, "auto");
    else if (!this.current.has(id)) this.set(id, "view");
    return {
      load: () => {
        if (panes.has(pane) && this.current.get(id) !== "auto") this.set(id, "load");
      },
      close: () => {
        if (!panes.delete(pane) || panes.size) return;
        this.panes.delete(id);
        this.set(id, undefined);
      },
    };
  }

  private set(id: string, mode: ReaderMode | undefined) {
    const old = this.current.get(id);
    if (old === mode) return;
    this.current = new Map(this.current);
    if (mode) this.current.set(id, mode);
    else this.current.delete(id);
    this.changed((old === "load" || old === "auto") && !mode ? id : undefined);
  }

  // A request is one-shot. Pauses and failures need another gesture, even if
  // connectivity returns. A completed load only retains the readable copy.
  finish(view: DownloadView, interrupted?: ReadFailure, incomplete?: (id: string) => "retry" | "original" | undefined) {
    for (const [id, mode] of this.current) {
      if (mode !== "load") continue;
      const state = view.pages.get(id)?.readiness;
      // A journal or upgrade cache may have retained a previous error.
      // Let a new gesture run an eligible retry, respecting Retry-After.
      if (!interrupted && !view.error && state?.status === "incomplete") {
        const action = incomplete?.(id);
        if (action === "retry") continue;
        // A legacy PDF Load can satisfy the reader without certifying the
        // annotation body for offline readiness.
        if (action === "original") {
          this.set(id, "view");
          continue;
        }
      }
      const error = interrupted ?? view.error ?? (!state ? "body_unavailable" : state.status === "incomplete" ? state.reason : undefined);
      if (error) {
        // Only close() releases a mounted pane. Passive viewing retains
        // readable bytes without selecting another transfer on reconnect.
        this.set(id, "view");
        for (const pane of this.panes.get(id) ?? []) pane.failed(error);
      } else if (state?.status === "ready") this.set(id, "view");
    }
  }
}
