import type { Task, WriteTransaction } from "../../../src/storage";
import type { Launch } from "./session-fixture";

export type BodyFault = {
  /**
   * Where the write breaks: before its nth step since the body's part began (a statement, or the turn in which the page
   * applies the body), or as it commits.
   */
  at: number | "commit";
  /** How often: once by default. */
  times?: number;
  /** Runs in the turn of each break, as `d.kill()` for a process that dies there. */
  broken?: () => void;
  /** Runs once the page has applied the body, in the turn that did. */
  applied?: () => void;
};

/**
 * Breaks the write that stores a newer body through the open page (the edit README, "A body stored under an open page"):
 * the disk fails at one step of it, and everything it wrote is rolled back. Returns what it saw.
 */
export function breakBodyWrite(d: Launch, { at, times = 1, broken, applied }: BodyFault) {
  const seen = { broken: 0, applied: false, steps: 0 };
  let body = false;
  const { journal } = d.drafts;
  const queueBody = journal.queueBody.bind(journal);
  journal.queueBody = (pageId, group, admit) =>
    queueBody(
      pageId,
      {
        ...group,
        store: function* (tx) {
          body = true;
          return yield* group.store(tx);
        },
        apply: () => {
          const rows = group.apply();
          seen.applied = true;
          applied?.();
          return rows;
        },
      },
      admit,
    );
  const replica = d.replica as unknown as { write: <T>(work: (tx: WriteTransaction) => Task<T>) => Promise<T> };
  const write = replica.write.bind(replica);
  replica.write = <T>(work: (tx: WriteTransaction) => Task<T>) =>
    write(function* (tx) {
      body = false;
      let step = 0;
      const pass = (point: number | "commit") => {
        if (!body || point !== at || seen.broken >= times) return;
        seen.broken++;
        broken?.();
        throw new Error("disk I/O error");
      };
      const task = work(tx);
      try {
        let next = task.next();
        while (!next.done) {
          if (body) pass(step++);
          next = task.next(yield next.value);
        }
        if (body) seen.steps = step;
        pass("commit");
        return next.value;
      } finally {
        task.return(undefined as T);
      }
    });
  return seen;
}

/**
 * The steps to break the write at, in parts of about eight, for a sweep of tests: by default every eighth and the commit,
 * with `NIBLOFT_BODY_STEPS=1` every one.
 */
export const PARTS = process.env.NIBLOFT_BODY_STEPS === "1" ? [0, 1, 2, 3, 4, 5, 6, 7] : [0];
export const stepsOf = (steps: number, part: number): BodyFault["at"][] => [
  ...Array.from({ length: steps }, (_, at) => at).filter((at) => at % 8 === part),
  ...(part ? [] : (["commit"] as const)),
];
