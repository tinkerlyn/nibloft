import type { InkReadGuard } from "../../downloads/queue";

/** Per engine. Only clean reads can be superseded, never journal reconciliation. */
export class InkRefresh {
  private active?: { guard: InkReadGuard; promise: Promise<void> };

  get pending() {
    return this.active?.promise;
  }

  run(guard: InkReadGuard, pull: () => Promise<void>): Promise<void> {
    if (this.active) {
      // A joining pane must stop waiting when the owner closes, even if the
      // transport is stalled. Journal reconciliation still waits for the pull.
      if (this.active.guard.isCurrent()) return Promise.race([this.active.promise, this.active.guard.closed]);
      // A poll or reconnect alone must never replace a cancelled request.
      if (!guard.explicit) return Promise.resolve();
      this.active.guard.close();
    }
    const promise = pull().finally(() => {
      if (this.active?.promise === promise) this.active = undefined;
    });
    this.active = { guard, promise };
    return promise;
  }
}
