/** One write per open sheet. Dismissing the sheet cancels the request and its follow-up read. */
export class SharingFlight {
  private flight?: AbortController;

  start(ready: boolean) {
    if (!ready || this.flight) return;
    return (this.flight = new AbortController());
  }

  finish(flight: AbortController) {
    if (this.flight === flight) this.flight = undefined;
  }

  cancel() {
    this.flight?.abort();
    this.flight = undefined;
  }
}
