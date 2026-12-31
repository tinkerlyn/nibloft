/** The first wait between two tries, in milliseconds. */
const FIRST = 5_000;
/** The longest one. A server that is back is noticed that soon while the app is in front; in the background it isn't asked. */
const LONGEST = 20_000;

/** When a server that didn't answer is asked again: after 5, 10 and then every 20 seconds, and sooner for whoever sends something. */
export class Probe {
  /** From this time on it may be asked. */
  at = 0;
  private delay = FIRST;
  private triedAt = 0;

  /** At once, and then with the first waits again. */
  reset() {
    this.at = 0;
    this.delay = FIRST;
  }

  /** It was asked, and that ended now. */
  tried(now: number) {
    this.triedAt = now;
    this.at = now + this.delay;
    this.delay = Math.min(LONGEST, this.delay * 2);
  }

  /** Something was sent or saved. Never sooner after the last try than the first wait, however much is sent. Says whether that is earlier than planned. */
  sooner(): boolean {
    const at = this.triedAt + FIRST;
    if (this.at <= at) return false;
    this.at = at;
    return true;
  }
}
