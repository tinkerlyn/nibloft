/**
 * Drawing pages is the slow part of reading a PDF: pages wait here and are drawn two at a time, the one nearest to what
 * is on screen first. A page that leaves the screen before its turn is dropped; one being drawn is stopped.
 */
export interface RenderJob {
  page: number;
  run: () => Promise<void>;
  /** Stops it while it is drawn. */
  cancel?: () => void;
}

export class RenderQueue {
  private waiting = new Set<RenderJob>();
  private running = new Set<RenderJob>();
  /** The page in the middle of the screen: the nearest pages go first. */
  focus = 0;

  constructor(private readonly parallel = 2) {}

  schedule(job: RenderJob): () => void {
    this.waiting.add(job);
    queueMicrotask(() => this.pump());
    return () => {
      this.waiting.delete(job);
      if (this.running.delete(job)) {
        job.cancel?.();
        this.pump();
      }
    };
  }

  private pump() {
    while (this.running.size < this.parallel && this.waiting.size) {
      let next: RenderJob | null = null;
      for (const job of this.waiting) if (!next || Math.abs(job.page - this.focus) < Math.abs(next.page - this.focus)) next = job;
      this.waiting.delete(next!);
      this.running.add(next!);
      void next!
        .run()
        .catch(() => {
          // Cancelled, or a page that can't be drawn: the page stays blank.
        })
        .finally(() => {
          if (this.running.delete(next!)) this.pump();
        });
    }
  }
}
