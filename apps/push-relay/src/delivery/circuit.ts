/** One circuit for each route and traffic class, so challenge traffic cannot open the alert circuit. */
export class Circuit {
  private failures = 0;
  private until = 0;
  private probing = false;
  private interval: number;

  constructor(
    private readonly threshold: number,
    private readonly initialMs: number,
    private readonly maximumMs: number,
  ) {
    this.interval = initialMs;
  }

  get state() {
    return this.probing ? "probing" : this.until ? "open" : "closed";
  }

  allows(now: number): boolean {
    return !this.probing && now >= this.until;
  }

  begin(): boolean {
    if (!this.until) return false;
    this.probing = true;
    return true;
  }

  complete(now: number, failed: boolean, probe: boolean) {
    if (this.until && !probe) return;
    this.probing = false;
    if (!failed) {
      this.failures = 0;
      this.until = 0;
      this.interval = this.initialMs;
    } else if (++this.failures >= this.threshold || probe) {
      this.until = now + this.interval;
      this.interval = Math.min(this.maximumMs, this.interval * 2);
    }
  }

  connectFailed(now: number) {
    if (!this.allows(now)) return;
    this.complete(now, true, this.begin());
  }
}
