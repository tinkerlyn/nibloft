import {
  capabilityReceiptSchema,
  classifyCommitRetry,
  enrollmentGrantSchema,
  enrollmentReceiptBytes,
  enrollmentStartedSchema,
  nonceIssuedSchema,
  parsePushBody,
  pushSigningBytes,
  registrationIntentSchema,
  toBase64url,
  type ApnsEnrollmentPayload,
  type ApnsRoute,
  type CapabilityReceipt,
  type ChallengeUse,
  type EnrollmentStart,
  type PushAlertKind,
  type PushSigningInput,
  type RegistrationIntent,
} from "./contract";
import { failure, registration, type PushRequest } from "./protocol";

type Signed = { body: string; signature: string };
type Start = {
  step: "start";
  nonce: string;
  nextWindow: number;
  deadline: number;
  tokenHash: string;
  replaces: string | null;
  sentAt?: number;
  accepted?: boolean;
};
type Proof = { step: "proof"; signed: Signed; nonce: string; deadline: number; tokenHash: string };
type Commit = { step: "commit"; signed: Signed; tokenHash: string; refusedCapabilityId?: string | null };
type Attempt = Start | Proof | Commit;
export type PushStatus =
  | "off"
  | "active"
  | "finishing"
  | "paused"
  | "denied"
  | "quiet"
  | "serverUnavailable"
  | "versionUnavailable"
  | "buildUnavailable"
  | "relayMismatch"
  | "deviceLimit"
  | "installationLimit"
  | "attention"
  | "consentAgain"
  | "setupFailed";

export type PushState = {
  categories: PushAlertKind[];
  /** Those the server had when this iPad last asked. What differs from it was chosen since, here or in the browser. */
  known?: PushAlertKind[];
  /** The kinds that were on when notifications were switched off as a whole. */
  before?: PushAlertKind[];
  /** The kinds that this server doesn't send to this iPad yet: it or its relay is older. */
  notYet?: PushAlertKind[];
  /** 1: a choice made before there were pushes about assigned items has got them. */
  defaults?: 1;
  installationId?: string;
  sender?: string;
  sessionId?: string;
  receipt?: CapabilityReceipt;
  lastCommit?: Signed;
  tokenHash?: string;
  intent?: RegistrationIntent;
  attempt?: Attempt;
  status?: PushStatus;
  retryAt?: number;
  blockedBuild?: string;
  nonceWindows?: number;
  lastRenewalAt?: number;
  lastRecoveryAt?: number;
  initialAttempts?: number;
  initialHourAt?: number;
  challenges?: ChallengeUse[];
  recovery?: "refused";
};

/** No signed start could have used this reservation before a sender was pinned. */
export function needsReplacementKey(state: PushState) {
  return state.recovery === "refused" && !state.sender;
}

export type StateStore = { read(): Promise<PushState>; write(state: PushState): Promise<void> };
export type InstallationCrypto = {
  sign(bytes: string): Promise<string>;
  hmac(secret: string, bytes: string): Promise<string>;
};

export type EnrollmentDeps = {
  store: StateStore;
  server: PushRequest;
  relay: PushRequest;
  crypto: InstallationCrypto;
  route: ApnsRoute;
  instanceId: string;
  now(): number;
  bind(sender: string, installationId: string): Promise<void>;
};

function retryAt(now: number, seconds: number, fallback: number) {
  return now + Math.max(fallback, seconds);
}

/** Defines the exact bytes that are journaled before any commit request. */
async function sign(crypto: InstallationCrypto, input: PushSigningInput): Promise<Signed> {
  const signature = await crypto.sign(toBase64url(pushSigningBytes(input)));
  return { body: JSON.stringify(input.body), signature };
}

export class Enrollment {
  constructor(private readonly deps: EnrollmentDeps) {}

  async prepare(state: PushState) {
    const { server, store, instanceId } = this.deps;
    const now = this.deps.now();
    const response = await server("POST", registration + "/prepare", JSON.stringify({ installationId: state.installationId }));
    if (response.status !== 200) return this.reject(state, response, "prepare");
    const result = parsePushBody(registrationIntentSchema, response.body);
    if (!result.success || result.data.installationId !== state.installationId || result.data.instanceId !== instanceId) {
      await store.write({ ...state, status: "setupFailed", retryAt: now + 60 });
      return;
    }
    const intent = result.data;
    if (state.sender && state.sender !== intent.instanceHandle) {
      await store.write({ ...state, status: "consentAgain" });
      return;
    }
    await this.deps.bind(intent.instanceHandle, intent.installationId);
    await store.write({ ...state, sender: intent.instanceHandle, intent, status: state.status === "paused" ? "paused" : "finishing", retryAt: undefined });
  }

  private target(state: PushState, attempt: Start, token: string): EnrollmentStart {
    return {
      instanceHandle: state.intent!.instanceHandle,
      installationId: state.intent!.installationId,
      nonce: attempt.nonce,
      target: { ...this.deps.route, deviceToken: token },
      replaces: attempt.replaces,
    };
  }

  async start(state: PushState, token: string, tokenHash: string) {
    const { relay, store } = this.deps;
    const now = this.deps.now();
    if (!state.intent || state.intent.expiresAt <= now) {
      await this.prepare({ ...state, attempt: undefined });
      return;
    }
    const previous = state.attempt?.step === "start" ? state.attempt : undefined;
    if (previous && (previous.tokenHash !== tokenHash || previous.deadline <= now)) {
      const firstEnrollmentRetry = !state.receipt && previous.accepted && previous.tokenHash === tokenHash;
      await store.write({
        ...state,
        attempt: undefined,
        intent: undefined,
        status: state.status === "paused" ? "paused" : "finishing",
        retryAt: Math.max(now, previous.nextWindow, firstEnrollmentRetry ? (previous.sentAt ?? now) + 600 : 0),
      });
      return;
    }
    if (previous?.accepted) return;
    let attempt = previous;
    if (!attempt) {
      const response = await relay("GET", "/v1/nonce");
      const nonce = parsePushBody(nonceIssuedSchema, response.body);
      if (response.status !== 200 || !nonce.success) return this.reject(state, response, "nonce");
      const remaining = nonce.data.expiresAt - nonce.data.relayTime;
      if (remaining <= 0 || remaining > 120) {
        await store.write({ ...state, retryAt: now + 30 });
        return;
      }
      attempt = {
        step: "start",
        nonce: nonce.data.nonce,
        tokenHash,
        replaces: state.receipt?.capabilityId ?? null,
        nextWindow: now + Math.max(1, remaining - 90 + 1),
        deadline: now + 120,
      };
      // Persist the token fingerprint, never the token, before contacting the relay.
      state = { ...state, attempt };
      await store.write(state);
    }
    const signed = await sign(this.deps.crypto, { action: "enrollment-start", body: this.target(state, attempt, token) });
    if (attempt.sentAt === undefined) {
      // Count an uncertain send against the shared budget until its outcome establishes otherwise.
      attempt = { ...attempt, sentAt: now };
      state = {
        ...state,
        attempt,
        challenges: [...(state.challenges ?? []).filter(({ at }) => at > now - 3600), { at: now, instanceHandle: state.intent!.instanceHandle }],
      };
      await store.write(state);
    }
    const response = await relay("POST", "/v1/enrollment/start", signed.body, signed.signature);
    const started = parsePushBody(enrollmentStartedSchema, response.body);
    if (response.status !== 202 || !started.success || started.data.nonce !== attempt.nonce) return this.reject(state, response, "start");
    const initialHourAt = (state.initialHourAt ?? 0) > now - 3600 ? state.initialHourAt : now;
    const initialAttempts = initialHourAt === now ? 1 : (state.initialAttempts ?? 0) + 1;
    await store.write({
      ...state,
      attempt: { ...attempt, accepted: true, deadline: Math.min(attempt.deadline, (attempt.sentAt ?? now) + 120) },
      retryAt: undefined,
      nonceWindows: undefined,
      lastRenewalAt: state.receipt ? (attempt.sentAt ?? now) : state.lastRenewalAt,
      initialHourAt,
      initialAttempts,
    });
  }

  async receiveChallenge(state: PushState, challenge: ApnsEnrollmentPayload, token: string, tokenHash: string) {
    const attempt = state.attempt;
    if (
      attempt?.step !== "start" ||
      attempt.sentAt === undefined ||
      !state.intent ||
      attempt.deadline <= this.deps.now() ||
      attempt.tokenHash !== tokenHash ||
      challenge.nonce !== attempt.nonce ||
      challenge.installationId !== state.installationId
    )
      return false;
    const target = this.target(state, attempt, token);
    const receipt = await this.deps.crypto.hmac(challenge.secret, toBase64url(enrollmentReceiptBytes(target)));
    const signed = await sign(this.deps.crypto, {
      action: "enrollment-proof",
      body: {
        instanceHandle: target.instanceHandle,
        installationId: target.installationId,
        nonce: attempt.nonce,
        receipt,
      },
    });
    await this.deps.store.write({ ...state, attempt: { step: "proof", signed, nonce: attempt.nonce, deadline: attempt.deadline, tokenHash } });
    return true;
  }

  async proof(state: PushState & { attempt: Proof }) {
    const { relay, store } = this.deps;
    const { attempt, intent } = state;
    const now = this.deps.now();
    if (!intent || attempt.deadline <= now || intent.expiresAt <= now) {
      await store.write({ ...state, attempt: undefined, intent: undefined, retryAt: now + 30 });
      return;
    }
    const response = await relay("POST", "/v1/enrollment/proof", attempt.signed.body, attempt.signed.signature);
    if (response.status !== 200) return this.reject(state, response, "proof");
    const result = parsePushBody(enrollmentGrantSchema, response.body);
    if (!result.success || result.data.nonce !== attempt.nonce) {
      await store.write({ ...state, retryAt: now + 30 });
      return;
    }
    const signed = await sign(this.deps.crypto, {
      action: "registration-commit",
      body: {
        instanceHandle: intent.instanceHandle,
        installationId: intent.installationId,
        instanceId: intent.instanceId,
        intentId: intent.intentId,
        grant: result.data.grant,
      },
    });
    await store.write({ ...state, attempt: { step: "commit", signed, tokenHash: attempt.tokenHash }, retryAt: undefined });
  }

  async commit(state: PushState & { attempt: Commit }) {
    const { server, store } = this.deps;
    const { attempt } = state;
    const now = this.deps.now();
    const response = await server("POST", registration + "/commit", attempt.signed.body, attempt.signed.signature);
    const result = parsePushBody(capabilityReceiptSchema, response.body);
    const decision = classifyCommitRetry(
      response.status === 200 && result.success ? { kind: "receipt", receipt: result.data } : { kind: "http_error", status: response.status },
      { installationId: state.installationId!, instanceHandle: state.sender!, refusedCapabilityId: attempt.refusedCapabilityId ?? null },
    );
    if (decision.outcome === "receipt") {
      await store.write({
        ...state,
        receipt: decision.receipt,
        lastCommit: attempt.signed,
        tokenHash: attempt.tokenHash,
        attempt: undefined,
        intent: undefined,
        retryAt: undefined,
        status: "active",
      });
      return;
    }
    if (decision.outcome === "refused") {
      await store.write({ ...state, attempt: undefined, intent: undefined, recovery: "refused", status: "finishing", retryAt: undefined });
      return;
    }
    if (attempt.refusedCapabilityId !== undefined || response.status === 202) {
      await store.write({ ...state, retryAt: retryAt(now, failure(response).retrySeconds, response.status === 202 ? 2 : 30) });
      return;
    }
    return this.reject(state, response, "commit");
  }

  private async reject(state: PushState, response: Awaited<ReturnType<PushRequest>>, step: "nonce" | "prepare" | "start" | "proof" | "commit") {
    const { code, retrySeconds, relayTime } = failure(response);
    const now = this.deps.now();
    const store = this.deps.store;
    switch (code) {
      case "nonce_invalid":
      case "attempt_spent": {
        const attempt = state.attempt?.step === "start" ? state.attempt : undefined;
        const windows = (state.nonceWindows ?? 0) + 1;
        const remaining = windows >= 3 ? 60 : code === "nonce_invalid" && relayTime !== undefined ? 1 : 30;
        await store.write({
          ...state,
          attempt: undefined,
          nonceWindows: windows >= 3 ? undefined : windows,
          challenges: code === "nonce_invalid" && attempt ? state.challenges?.filter(({ at }) => at !== attempt.sentAt) : state.challenges,
          retryAt: Math.max(now + remaining, attempt?.nextWindow ?? 0),
        });
        return;
      }
      case "capability_mismatch": {
        const refusedCapabilityId = state.attempt?.step === "start" ? state.attempt.replaces : (state.receipt?.capabilityId ?? null);
        const attempt = state.lastCommit
          ? { step: "commit" as const, signed: state.lastCommit, tokenHash: state.tokenHash ?? "", refusedCapabilityId }
          : undefined;
        await store.write({ ...state, attempt, recovery: attempt ? undefined : "refused", retryAt: undefined });
        return;
      }
      case "route_unavailable":
      case "installation_limit":
      case "registration_limit":
        await store.write({
          ...state,
          attempt: undefined,
          intent: undefined,
          status: code === "route_unavailable" ? "versionUnavailable" : code === "installation_limit" ? "installationLimit" : "deviceLimit",
          retryAt: code === "registration_limit" ? now + 60 : undefined,
        });
        return;
      case "enrollment_rejected":
        await store.write({ ...state, attempt: undefined, intent: undefined, recovery: "refused", retryAt: undefined });
        return;
      case "time_out_of_window":
      case "payload_rejected":
        await store.write({ ...state, status: "setupFailed", attempt: undefined, intent: undefined, retryAt: now + 60 });
        return;
      case "unavailable":
        await store.write({ ...state, status: "serverUnavailable", retryAt: retryAt(now, retrySeconds, 5) });
        return;
      default:
        if (response.status === 404 && step === "prepare") {
          await store.write({ ...state, recovery: "refused", retryAt: undefined });
        } else if (response.status === 401 || response.status === 429 || response.status >= 500 || step === "start" || step === "proof" || step === "commit") {
          await store.write({ ...state, retryAt: retryAt(now, retrySeconds, 30) });
        } else {
          await store.write({ ...state, status: "setupFailed", retryAt: retryAt(now, retrySeconds, 60) });
        }
    }
  }
}

export function asProof(state: PushState) {
  return state.attempt?.step === "proof" ? { ...state, attempt: state.attempt } : undefined;
}

export function asCommit(state: PushState) {
  return state.attempt?.step === "commit" ? { ...state, attempt: state.attempt } : undefined;
}
