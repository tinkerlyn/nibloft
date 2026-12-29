import { ConnectionError } from "../connection/errors";
import {
  MOBILE_ASSET_DOWNLOADS_PER_MINUTE,
  MOBILE_ASSET_MANIFEST_BATCHES_PER_MINUTE,
  MOBILE_DOCUMENT_CHANGES_PER_MINUTE,
  MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE,
} from "../reuse/contracts";

/**
 * The requests of the download queue, by the allowance the server counts them in. `texts` and `lists`: the bodies and
 * the file lists of many pages in one request. `text` and `list`: those of one page, which an open pane asks for.
 * `alone`: a page in the background that a bulk answer can't carry; it uses the open page's route, so few of them go.
 */
export type Lane = "texts" | "lists" | "text" | "list" | "alone" | "files" | "checks";

/**
 * What the background asks for in a minute. Never more than the server takes, so that a refusal is the exception; where
 * an open page or its editor uses the same allowance, a part is left for it.
 */
const perMinute: Record<Lane, number> = {
  texts: MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE,
  lists: MOBILE_ASSET_MANIFEST_BATCHES_PER_MINUTE,
  text: Infinity,
  list: Infinity,
  alone: 6,
  files: MOBILE_ASSET_DOWNLOADS_PER_MINUTE - 20,
  checks: MOBILE_DOCUMENT_CHANGES_PER_MINUTE - 10,
};
/** The server's minute starts when the first request arrives, a little after it left. */
const window = 61_000;
const firstPause = 2_000;
const longestPause = 60_000;
/** A bulk answer that came this fast leaves room for twice as many pages in the next. */
const quick = 5_000;
/** Failures in a row after which the download says that something is the matter. */
const troubled = 3;

/** Thrown for work that waits for its lane. Nothing is the matter with the page: it is asked for later. */
export class LaneClosed extends Error {}

/** An error that says nothing about the page asked for: the server is busy, broken or out of reach. */
export const isPassing = (error: unknown): error is ConnectionError =>
  error instanceof ConnectionError && (["throttled", "offline", "timeout", "server_error"].includes(error.code) || error.details.status === 429);

/** Closed for `pause`, which ends at `until`. `fits`: how many pages go in one request, after one took too long. */
type State = { made: number[]; until: number; pause: number; failures: number; refused: boolean; fits: number };

export class Lanes {
  private lanes = new Map<Lane, State>();

  constructor(private readonly now: () => number) {}

  private state(lane: Lane) {
    let state = this.lanes.get(lane);
    if (!state) this.lanes.set(lane, (state = { made: [], until: 0, pause: 0, failures: 0, refused: false, fits: Infinity }));
    return state;
  }

  /** When the lane takes a request again; 0 for now. `paced`: a request of the background, which also keeps to its pace. */
  next(lane: Lane, paced = true) {
    const state = this.state(lane);
    const now = this.now();
    // A clock put back must not close a lane for the time it was put back by. The pause then starts again, at most.
    state.until = Math.min(state.until, now + state.pause);
    state.made = state.made.filter((at) => at > now - window && at <= now);
    const pace = paced && state.made.length >= perMinute[lane] ? state.made[state.made.length - perMinute[lane]]! + window : 0;
    const at = Math.max(pace, state.until);
    return at > now ? at : 0;
  }

  /** Records a request as it leaves. */
  take(lane: Lane) {
    this.state(lane).made.push(this.now());
  }

  answered(lane: Lane) {
    const state = this.state(lane);
    state.failures = 0;
    state.refused = false;
  }

  /** How many of at most `most` pages go in the lane's next request. */
  batch(lane: Lane, most: number) {
    return Math.min(most, this.state(lane).fits);
  }

  /** A request for `pages` pages was answered after `took` ms. */
  delivered(lane: Lane, pages: number, took: number) {
    const state = this.state(lane);
    if (took < quick && pages >= state.fits) state.fits *= 2;
  }

  /** A request for `pages` pages took too long: half of them next time, so that any connection gets on. */
  tooLong(lane: Lane, pages: number) {
    this.state(lane).fits = Math.max(1, Math.floor(pages / 2));
  }

  /** Closes the lane after a failed request: for as long as the server says, or for twice as long as the last time. */
  failed(lane: Lane, error: ConnectionError) {
    const state = this.state(lane);
    state.failures++;
    state.refused = error.code === "throttled" || error.details.status === 429;
    const pause = Math.min(longestPause, firstPause * 2 ** Math.min(state.failures - 1, 10));
    state.pause = error.details.retryAfterMs !== undefined ? Math.max(1_000, error.details.retryAfterMs) : pause;
    state.until = this.now() + state.pause;
  }

  /** The connection is back, or somebody asked to try again. What the server refused stays closed for its time. */
  reopen() {
    for (const state of this.lanes.values()) {
      if (state.refused) continue;
      state.until = 0;
      state.failures = 0;
    }
  }

  /** Requests of the background keep failing, for another reason than that there were too many. */
  get troubled() {
    return [...this.lanes.values()].some(({ failures, refused }) => !refused && failures >= troubled);
  }
}

/**
 * One request for the work of many pages: sent once every page has asked, or has left because it needs nothing. Each
 * page gets its own answer.
 */
export class Gathering<Request extends { pageId: string }, Answer> {
  private asked: { request: Request; resolve: (answer: Answer) => void; reject: (error: unknown) => void }[] = [];

  constructor(
    private waiting: number,
    private readonly send: (requests: Request[]) => Promise<ReadonlyMap<string, Answer | Error>>,
  ) {}

  ask(request: Request) {
    return new Promise<Answer>((resolve, reject) => {
      this.asked.push({ request, resolve, reject });
      this.leave();
    });
  }

  leave() {
    if (--this.waiting || !this.asked.length) return;
    const { asked } = this;
    this.send(asked.map(({ request }) => request)).then(
      (answers) => {
        for (const { request, resolve, reject } of asked) {
          const answer = answers.get(request.pageId);
          if (answer === undefined) reject(new LaneClosed());
          else if (answer instanceof Error) reject(answer);
          else resolve(answer);
        }
      },
      (error: unknown) => {
        for (const { reject } of asked) reject(error);
      },
    );
  }
}
