import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { connect, constants, sensitiveHeaders, type ClientHttp2Session, type ClientHttp2Stream, type ClientSessionOptions } from "node:http2";
import type { MintedToken, RelayStore, TokenState } from "./store.js";
import type { ApnsRoute } from "@nibloft/mobile-push-contract";
import { routeKey, type Lane, type ProviderRequest, type ProviderResult, type RouteCredentials } from "./types.js";

export const APNS_ORIGINS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
} as const;

export type PoolOptions = {
  streams: Record<Lane, number>;
  timeoutMs: number;
  now: () => number;
  monotonic: () => number;
  store: RelayStore;
  /** Test seam. Production uses the fixed Apple origins and system certificate validation. */
  connect?: (route: ApnsRoute, origin: string, options: ClientSessionOptions) => ClientHttp2Session;
  connectionFailed: (route: ApnsRoute, lane: Lane) => void;
};

const REUSE_MS = 45 * 60_000;
const APNS_TOKEN_LIFETIME_MS = 60 * 60_000;

class ProviderToken {
  private readonly key;
  private readonly credential: string;
  private readonly route: string;

  constructor(
    private readonly credentials: RouteCredentials,
    private readonly options: PoolOptions,
  ) {
    this.key = createPrivateKey(credentials.privateKey);
    if (this.key.asymmetricKeyType !== "ec" || this.key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("APNs credentials require a P-256 private key");
    }
    this.credential = createHash("sha256")
      .update(credentials.teamId)
      .update(credentials.keyId)
      .update(createPublicKey(this.key).export({ type: "spki", format: "der" }))
      .digest("base64url");
    this.route = routeKey(credentials);
  }

  private state(): TokenState {
    return this.options.store.tokens(this.route, this.credential);
  }

  private save(state: TokenState) {
    this.options.store.saveTokens(this.route, this.credential, state);
  }

  private age(token: MintedToken): number {
    const elapsed = this.options.monotonic() - token.monotonicAt;
    return elapsed < 0 ? Infinity : Math.max(elapsed, this.options.now() - token.issuedAt);
  }

  private mint(): MintedToken {
    const issuedAt = this.options.now();
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: this.credentials.keyId })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: this.credentials.teamId, iat: Math.floor(issuedAt / 1000) })).toString("base64url");
    const input = `${header}.${claims}`;
    const signature = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" });
    return { value: `bearer ${input}.${signature.toString("base64url")}`, issuedAt, monotonicAt: this.options.monotonic() };
  }

  get(relayMs: number): string {
    const state = this.state();
    if (state.previous && (state.preferPreviousUntil ?? 0) > relayMs && this.age(state.previous) < APNS_TOKEN_LIFETIME_MS) {
      return state.previous.value;
    }
    if (state.current && this.age(state.current) < REUSE_MS) return state.current.value;
    const current = this.mint();
    this.save({ current, previous: state.current, renewedAfterExpiry: !state.current && state.renewedAfterExpiry });
    return current.value;
  }

  refreshAfterExpiration(used: string | undefined) {
    const state = this.state();
    if (state.current?.value === used) {
      this.save({ current: this.mint(), renewedAfterExpiry: true });
    } else if (state.previous?.value === used) {
      this.save({ current: state.current, renewedAfterExpiry: state.renewedAfterExpiry });
    }
  }

  rejectRenewal(used: string | undefined): boolean {
    const state = this.state();
    if (!used || !state.renewedAfterExpiry || state.current?.value !== used) return false;
    // Mint again at the route's next probe, when the clock or credentials may have recovered.
    this.save({ renewedAfterExpiry: true });
    return true;
  }

  confirm(used: string | undefined) {
    const state = this.state();
    if (used && state.renewedAfterExpiry && state.current?.value === used) this.save({ ...state, renewedAfterExpiry: false });
  }

  fallBack(used: string | undefined, relayMs: number): boolean {
    const state = this.state();
    if (!state.previous || state.previous.value === used || this.age(state.previous) >= APNS_TOKEN_LIFETIME_MS) return false;
    this.save({ ...state, preferPreviousUntil: relayMs + APNS_TOKEN_LIFETIME_MS - this.age(state.previous) });
    return true;
  }
}

type Session = {
  http2: ClientHttp2Session;
  active: number;
  ready: boolean;
  authenticated: boolean;
  lastStreamId?: number;
};

class RoutePool {
  private current?: Session;
  private readonly retiring = new Set<Session>();
  private active = 0;
  private closed = false;

  constructor(
    private readonly route: ApnsRoute,
    private readonly lane: Lane,
    private readonly options: PoolOptions,
  ) {}

  prepare(): boolean {
    if (this.closed) return false;
    if (!this.current && this.retiring.size < 2) this.open();
    const session = this.current;
    if (!session?.ready || session.http2.closed || session.http2.destroyed) return false;
    const remoteMax = session.http2.remoteSettings.maxConcurrentStreams ?? 1;
    const limit = session.authenticated ? remoteMax : Math.min(1, remoteMax);
    return session.active < limit && this.active < this.options.streams[this.lane];
  }

  private open() {
    const origin = APNS_ORIGINS[this.route.environment];
    const options = { minVersion: "TLSv1.2", maxSessionMemory: 4, maxHeaderListPairs: 32, peerMaxConcurrentStreams: 1 } as const;
    let http2: ClientHttp2Session;
    try {
      http2 = this.options.connect?.(this.route, origin, options) ?? connect(origin, options);
    } catch {
      this.options.connectionFailed(this.route, this.lane);
      return;
    }
    const session: Session = { http2, active: 0, ready: false, authenticated: false };
    this.current = session;
    const timeout = setTimeout(() => http2.destroy(), this.options.timeoutMs);
    timeout.unref();
    http2.on("error", () => {});
    http2.once("remoteSettings", () => {
      session.ready = true;
      clearTimeout(timeout);
    });
    http2.on("goaway", (_code, lastStreamId) => {
      session.lastStreamId = lastStreamId;
      this.retire(session);
    });
    http2.once("close", () => {
      clearTimeout(timeout);
      this.retiring.delete(session);
      if (this.current === session) this.current = undefined;
      if (!session.ready && !this.closed) this.options.connectionFailed(this.route, this.lane);
    });
  }

  private retire(session: Session) {
    if (this.current !== session) return;
    this.current = undefined;
    this.retiring.add(session);
    session.http2.close();
  }

  rotate() {
    if (this.current) this.retire(this.current);
  }

  close() {
    this.closed = true;
    this.current?.http2.destroy();
    for (const session of this.retiring) session.http2.destroy();
  }

  /** Called after prepare has a slot and while the delivery generation fence is held. */
  send(request: ProviderRequest, deadlineMs: number, providerToken: string): Promise<ProviderResult> | undefined {
    const session = this.current;
    if (!session) return Promise.resolve({ kind: "unprocessed" });
    let stream: ClientHttp2Stream;
    const body = JSON.stringify(request.payload);
    const headers = {
      ":method": "POST",
      ":path": `/3/device/${Buffer.from(request.deviceToken, "base64url").toString("hex")}`,
      "content-type": "application/json",
      authorization: providerToken,
      "apns-id": request.apnsId,
      ...request.headers,
      [sensitiveHeaders]: [":path", "authorization", "apns-id", "apns-expiration", "apns-collapse-id"],
    };
    if (this.options.now() >= deadlineMs) return undefined;
    try {
      stream = session.http2.request(headers);
    } catch {
      this.retire(session);
      return Promise.resolve({ kind: "unprocessed" });
    }

    session.active++;
    this.active++;
    return new Promise((resolve) => {
      let status: number | undefined;
      let retryAfter: string | undefined;
      let responseBody = "";
      let complete = false;
      const timeout = setTimeout(() => {
        this.retire(session);
        stream.close(constants.NGHTTP2_CANCEL);
      }, this.options.timeoutMs);
      stream.on("error", () => {});
      stream.on("response", (headers) => {
        status = headers[":status"];
        retryAfter = typeof headers["retry-after"] === "string" ? headers["retry-after"] : undefined;
        if (status === 200) session.authenticated = true;
        if (status === 200) resolve({ kind: "response", status, providerToken });
      });
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (responseBody.length + chunk.length > 2048) stream.close(constants.NGHTTP2_CANCEL);
        else responseBody += chunk;
      });
      stream.on("end", () => {
        complete = true;
      });
      stream.on("close", () => {
        clearTimeout(timeout);
        session.active--;
        this.active--;
        if (status !== undefined) {
          const response = readResponse(complete ? responseBody : "");
          if (status !== 403 && response.reason !== "BadTopic") session.authenticated = true;
          if (status >= 500 || (status === 400 && response.reason === "IdleTimeout")) this.retire(session);
          resolve({ kind: "response", status, retryAfter, providerToken, ...response });
          return;
        }
        const unprocessed =
          stream.id === undefined ||
          stream.rstCode === constants.NGHTTP2_REFUSED_STREAM ||
          (session.lastStreamId !== undefined && stream.id > session.lastStreamId);
        if (!unprocessed) this.retire(session);
        resolve({ kind: unprocessed ? "unprocessed" : "ambiguous" });
      });
      try {
        stream.end(body);
      } catch {
        stream.close(constants.NGHTTP2_CANCEL);
      }
    });
  }
}

function readResponse(body: string): { reason?: string; invalidatedAtMs?: number } {
  if (!body) return {};
  try {
    const response = JSON.parse(body);
    if (response === null || typeof response !== "object") return {};
    return {
      reason: typeof response.reason === "string" ? response.reason : undefined,
      invalidatedAtMs: Number.isSafeInteger(response.timestamp) && response.timestamp >= 0 ? response.timestamp : undefined,
    };
  } catch {
    return {};
  }
}

export class ApnsPool {
  private readonly pools = new Map<string, Record<Lane, RoutePool>>();
  private readonly tokens = new Map<string, ProviderToken>();

  constructor(routes: readonly RouteCredentials[], options: PoolOptions) {
    for (const route of routes) {
      const id = routeKey(route);
      if (this.pools.has(id)) throw new Error("Duplicate APNs route");
      const jwt = new ProviderToken(route, options);
      this.tokens.set(id, jwt);
      this.pools.set(id, {
        alert: new RoutePool(route, "alert", options),
        challenge: new RoutePool(route, "challenge", options),
      });
    }
  }

  prepare(route: string, lane: Lane): boolean {
    return this.pools.get(route)?.[lane].prepare() ?? false;
  }

  authorize(route: string, relayMs: number) {
    return this.tokens.get(route)!.get(relayMs);
  }

  send(route: string, lane: Lane, request: ProviderRequest, deadlineMs: number, providerToken: string) {
    return this.pools.get(route)![lane].send(request, deadlineMs, providerToken);
  }

  refresh(route: string, used: string | undefined) {
    this.tokens.get(route)!.refreshAfterExpiration(used);
  }

  rejectRenewal(route: string, used: string | undefined): boolean {
    return this.tokens.get(route)!.rejectRenewal(used);
  }

  confirm(route: string, used: string | undefined) {
    this.tokens.get(route)!.confirm(used);
  }

  fallBack(route: string, used: string | undefined, relayMs: number): boolean {
    return this.tokens.get(route)!.fallBack(used, relayMs);
  }

  rotate(route: string) {
    const pools = this.pools.get(route);
    pools?.alert.rotate();
    pools?.challenge.rotate();
  }

  private stopRoute(route: string) {
    const pools = this.pools.get(route);
    pools?.alert.close();
    pools?.challenge.close();
  }

  close() {
    for (const route of this.pools.keys()) this.stopRoute(route);
  }
}
