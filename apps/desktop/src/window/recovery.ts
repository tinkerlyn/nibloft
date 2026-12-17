// When a window's page process dies (a crash, out of memory, killed by the system), the page is loaded again rather
// than leaving a blank window. A page that keeps crashing is reloaded at most three times a minute: past that, the next
// reload waits for the oldest one to leave the minute, so a crash loop slows down but the window never stays blank.

export const RELOAD_DELAY_MS = 500;
export const MAX_RELOADS = 3;
export const RELOAD_WINDOW_MS = 60_000;

/** Electron's `render-process-gone` reasons worth a reload. "clean-exit" is a normal end, the others are not ours. */
const RECOVERABLE = new Set(["crashed", "oom", "killed", "abnormal-exit"]);

export type RecoveryPlan = { reload: false } | { reload: true; delayMs: number; reloads: number[] };

/** `reloads`: when the previous reloads happened (or are planned), in milliseconds. */
export function planRecovery(reason: string, reloads: readonly number[], now: number): RecoveryPlan {
  if (!RECOVERABLE.has(reason)) return { reload: false };
  const recent = reloads.filter((at) => now - at < RELOAD_WINDOW_MS);
  const oldest = recent.length >= MAX_RELOADS ? recent[recent.length - MAX_RELOADS] : undefined;
  const delayMs = oldest === undefined ? RELOAD_DELAY_MS : Math.max(RELOAD_DELAY_MS, oldest + RELOAD_WINDOW_MS - now);
  return { reload: true, delayMs, reloads: [...recent, now + delayMs] };
}
