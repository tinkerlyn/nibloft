// When the app checks for updates by itself: 15 seconds after it starts (not during the start, when the window and the
// server's web app are loading), then every hour, and 15 seconds after the computer wakes up (a laptop that slept
// through a release checks then, not at the next hour; the network needs a moment to come back). A check that fails
// gets one more try two minutes later, for a network that wasn't ready yet. Checks never overlap.

export const STARTUP_DELAY_MS = 15_000;
export const POLL_INTERVAL_MS = 60 * 60_000;
export const RESUME_DELAY_MS = 15_000;
export const RETRY_DELAY_MS = 2 * 60_000;

/** `skipped`: nothing was checked (one is running, a download is going on, the app is quitting). */
export type CheckOutcome = "ok" | "failed" | "skipped";

export interface SchedulerDeps {
  check(): Promise<CheckOutcome>;
  /** Subscribes to the computer waking up (`powerMonitor` "resume"). */
  onResume(listener: () => void): void;
}

export class UpdateScheduler {
  private readonly deps: SchedulerDeps;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private interval: ReturnType<typeof setInterval> | undefined;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.later(STARTUP_DELAY_MS, () => void this.poll());
    this.interval = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    this.deps.onResume(() => {
      if (this.stopped) return;
      if (this.resumeTimer) this.cancel(this.resumeTimer);
      this.resumeTimer = this.later(RESUME_DELAY_MS, () => void this.poll());
    });
  }

  /** For a quit: nothing runs afterwards. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.interval);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private async poll(isRetry = false): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    let outcome: CheckOutcome;
    try {
      outcome = await this.deps.check();
    } catch {
      outcome = "failed";
    } finally {
      this.running = false;
    }
    if (outcome === "ok" && this.retryTimer) {
      this.cancel(this.retryTimer);
      this.retryTimer = undefined;
    }
    // One retry per failure: a retry that fails waits for the next regular check.
    if (outcome === "failed" && !isRetry && !this.retryTimer) {
      this.retryTimer = this.later(RETRY_DELAY_MS, () => {
        this.retryTimer = undefined;
        void this.poll(true);
      });
    }
  }

  private later(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private cancel(timer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}
