import type { ApnsRoute, ApnsTarget, CapabilityState, PendingEnrollment } from "@nibloft/mobile-push-contract";

export type Lane = "alert" | "challenge";
export type Capability = CapabilityState & {
  /** Present while active. Binding and token are immutable for this capability ID. */
  target?: ApnsTarget;
  /** When the relay registered this token for this generation, in Unix seconds. */
  registeredAt: number;
  suspended?: boolean;
  /** An observed lease end remains terminal after a wall-clock correction. */
  leaseEnded?: boolean;
};
export type AttemptRef = { instanceHandle: string; installationId: string; nonce: string };
export type CapabilityRef = { instanceHandle: string; capabilityId: string };
export type InvalidToken = CapabilityRef & { observedAt: number; invalidatedAtMs?: number };

/** The enrolment adapter has already logged the policy failure. Delivery must pause without handing off work. */
export class EnrollmentUnavailable extends Error {}

/**
 * Capability and attempt lookups and token retirement run inside a synchronous RelayStore transaction.
 * Retirement compares the exact capability generation and erases its token. Return true only if it changed.
 * Revoke and rotation must write enrolment state and call cancellation in the same store transaction.
 */
export interface EnrollmentDelivery {
  /** Check that the shared operator policy is readable before scheduling work. */
  checkPolicy?(): void;
  readCapability(instanceHandle: string, capabilityId: string): Capability | undefined;
  readAttempt(ref: AttemptRef): PendingEnrollment | undefined;
  retireInvalidToken(feedback: InvalidToken): boolean;
}

export type ProviderRequest = {
  headers: Record<string, string>;
  payload: object;
  deviceToken: string;
  apnsId: string;
};
export type ProviderResult =
  | { kind: "response"; status: number; reason?: string; invalidatedAtMs?: number; retryAfter?: string; providerToken?: string }
  | { kind: "unprocessed" | "ambiguous" };

export type RouteSettings = ApnsRoute & {
  /** Set only after the publisher has confirmed the route and provider setup against APNs. */
  confirmTokenErrors?: boolean;
};

export type RouteCredentials = RouteSettings & {
  teamId: string;
  keyId: string;
  privateKey: string;
};

export const routeKey = ({ topic, environment }: ApnsRoute) => `${environment}/${topic}`;
