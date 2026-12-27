export type IndexerLog = { error: (obj: unknown, msg?: string) => void };

/**
 * Keeps an index up to date in the background, a batch at a time. `refresh` does one batch and says whether more may be
 * waiting: the next one then follows right away (first start after an upgrade), otherwise a few seconds later.
 */
export function backgroundIndexer(refresh: () => boolean, name: string, log?: IndexerLog) {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const schedule = (ms: number) => {
    timer = setTimeout(run, ms);
    timer.unref();
  };
  const run = () => {
    timer = null;
    if (stopped) return;
    let more = false;
    try {
      more = refresh();
    } catch (err) {
      log?.error({ err }, name);
    }
    schedule(more ? 0 : 5000);
  };
  return {
    wake() {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      schedule(0);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
