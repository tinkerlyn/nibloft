// After a redeploy, a tab still running the previous version asks for built files (the chunks of lazily loaded
// screens) that are gone. The tab gets the new version by reloading, once: not in a loop if the new version fails
// as well, and not when the failure is only that the server can't be reached.

const KEY = "nibloft:stale-chunk-reload";
/** A second automatic reload is not made within this time of the first. */
const QUIET_MS = 60_000;

export type StaleChunkOutcome = "reloaded" | "too-soon" | "offline";

export interface StaleChunkDeps {
  now: () => number;
  online: () => boolean;
  /** Whether the server answers, which tells a missing file (new version) from no connection. */
  reachable: () => Promise<boolean>;
  storage: () => Pick<Storage, "getItem" | "setItem"> | null;
  reload: () => void;
}

const defaults: StaleChunkDeps = {
  now: () => Date.now(),
  online: () => navigator.onLine,
  reachable: () =>
    fetch("/api/health", { cache: "no-store" }).then(
      (response) => response.ok,
      () => false,
    ),
  storage: () => {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  },
  reload: () => window.location.reload(),
};

/** Whether an error is a built file that could not be loaded (the wording differs by browser). */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /dynamically imported module|importing a module script failed|ChunkLoadError|Loading (CSS )?chunk .* failed/i.test(message);
}

function lastReload(storage: Pick<Storage, "getItem">): number {
  try {
    return Number(storage.getItem(KEY)) || 0;
  } catch {
    return 0;
  }
}

/**
 * Reloads the tab to get the new version, if that is the right thing to do: never twice in a short time, never
 * without being able to remember it (that could loop), and never when the server can't be reached.
 */
export async function recoverFromStaleChunk(deps: StaleChunkDeps = defaults): Promise<StaleChunkOutcome> {
  if (!deps.online()) return "offline";
  const storage = deps.storage();
  if (!storage || deps.now() - lastReload(storage) < QUIET_MS) return "too-soon";
  if (!(await deps.reachable())) return "offline";
  try {
    storage.setItem(KEY, String(deps.now()));
  } catch {
    return "too-soon";
  }
  deps.reload();
  return "reloaded";
}

let running: Promise<StaleChunkOutcome> | null = null;

/** The same as recoverFromStaleChunk, for the real browser, and only once at a time. */
export function reloadForNewVersion(): Promise<StaleChunkOutcome> {
  running ??= recoverFromStaleChunk().finally(() => (running = null));
  return running;
}

/** Vite tells the page when a lazily loaded file failed to load. The error still reaches the screen that asked for it. */
export function watchForStaleChunks() {
  window.addEventListener("vite:preloadError", () => void reloadForNewVersion());
}
