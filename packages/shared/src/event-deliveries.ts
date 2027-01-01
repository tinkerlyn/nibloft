/** A reaction to a change that the server gave up on, as administrators see it: nothing of what changed, nor where. */
export interface GivenUpDelivery {
  id: number;
  /** What should have happened, in words ("Notices"). */
  handler: string;
  /** When the change was made. */
  at: string;
  attempts: number;
  givenUpAt: string;
  /** One of `DELIVERY_REASONS`, or a text of the handler or the kind of its error. */
  error: string | null;
}

/** Who should say more of some web links and doesn't answer, as administrators see it: nothing of the links, nor whose they are. */
export interface FailingLinkProvider {
  id: string;
  name: string;
  /** When it failed first, without an answer since. */
  since: string;
  /** In a row. */
  attempts: number;
  nextAt: string;
  /** As in `GivenUpDelivery`. */
  error: string | null;
}

/**
 * `restored`: it was waiting to go outside when a backup was made. `interrupted`: the server stopped each time. Of link providers
 * only, `slow_down`: it asked to be left alone for a while, `bad_answer`: what it says makes no sense.
 */
export const DELIVERY_REASONS = ["restored", "interrupted", "timeout", "no_handler", "slow_down", "bad_answer"] as const;
export type DeliveryReason = (typeof DELIVERY_REASONS)[number];
