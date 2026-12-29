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

/** `restored`: it was waiting to go outside when a backup was made. `interrupted`: the server stopped each time. */
export const DELIVERY_REASONS = ["restored", "interrupted", "timeout", "no_handler"] as const;
export type DeliveryReason = (typeof DELIVERY_REASONS)[number];
