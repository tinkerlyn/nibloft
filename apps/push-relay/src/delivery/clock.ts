const WALL_TOLERANCE_MS = 100;
export const CLOCK_CHECKPOINT_MS = 5000;

/** Follows wall time normally and continues at the elapsed-time rate after a correction. */
export class RelayClock {
  private time = 0;
  private sampledAt: number;

  constructor(private readonly monotonic: () => number) {
    this.sampledAt = monotonic();
  }

  sample(wallMs: number, checkpoint = 0): number {
    const sampledAt = this.monotonic();
    const predicted = this.time + Math.max(0, sampledAt - this.sampledAt);
    this.sampledAt = sampledAt;
    const elapsedTime = predicted > wallMs + WALL_TOLERANCE_MS ? predicted : wallMs;
    this.time = Math.max(this.time, checkpoint, elapsedTime);
    return Math.floor(this.time);
  }
}
