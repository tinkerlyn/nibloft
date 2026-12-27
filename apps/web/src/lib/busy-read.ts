import { ApiError } from "./api";

/** How often a read that a busy server refused is tried again before the person is asked to, and after what pause at most. */
const TRIES = 3;
const LONGEST_PAUSE = 60_000;

/** The server is there, but busy with other requests. */
export const isBusy = (error: unknown): error is ApiError => error instanceof ApiError && (error.status === 429 || error.status === 503);
const askedToWait = (error: unknown) => (isBusy(error) && error.retryAt ? Math.max(0, error.retryAt - Date.now()) : 0);

/**
 * For the queries of databases: a busy server is asked again a few times, each time later, and never before the time it
 * names itself (Retry-After). The extra part varies, so that everyone it refused doesn't come back at once.
 */
export const busyRetry = {
  retry: (failures: number, error: Error) => isBusy(error) && failures < TRIES && askedToWait(error) <= LONGEST_PAUSE,
  retryDelay: (failures: number, error: Error) => askedToWait(error) + 2000 * 2 ** failures * (0.75 + Math.random() / 2),
};

/**
 * How often to ask for changes after an answer or a failure: less often after a refusal that says nothing about access,
 * and not at all while there is only that refusal to show, with its button.
 */
export function pollingAfter(ms: number, { error, data }: { error: unknown; data: unknown }): number | false {
  if (!(error instanceof ApiError) || ![422, 429, 503].includes(error.status)) return ms;
  return data === undefined ? false : Math.max(ms, 60_000);
}

/** The database is gone or isn't shared any more. No other failure says so: what is on screen then stays. */
export const isLost = (error: unknown) => error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
