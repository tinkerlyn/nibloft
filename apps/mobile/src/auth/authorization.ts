import type { AccountIdentity, PendingAuthorization, ServerProfile } from "../connection";
import type { ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { DEFAULT_REDIRECT_URI as SCHEME_CALLBACK } from "../connection/types";
import { pinnedUrl } from "../connection/urls";

export type AuthConnection = Pick<ConnectionClient, "connectServer" | "beginAuthorization" | "completeAuthorization">;
type AccountDisplay = NonNullable<ConnectionError["details"]["account"]>;
type PendingSignIn = { handle: PendingAuthorization; profile: ServerProfile; expectedAccount?: AccountIdentity };

export type FlowActivity = { id: string | null; cancelled: boolean; finishing: boolean };

export interface AuthBrowser {
  acquire(anchorTag: number): Promise<string>;
  start(id: string, authorizeUrl: string, redirectUri: string, ephemeral: boolean): Promise<string>;
  cancelBrowser(id: string): Promise<void>;
  cancel(id: string): Promise<boolean>;
  beginExchange(id: string): Promise<boolean>;
  release(id: string): Promise<void>;
  bringForward(id: string): Promise<boolean>;
}

export type AuthResult =
  | { kind: "signedIn"; account: AccountIdentity }
  | { kind: "identityMismatch"; profile: ServerProfile; expected: AccountIdentity; received?: AccountDisplay }
  | { kind: "confirmRedirect"; origin: string }
  | { kind: "confirmReplacement"; issuer: string; instanceId: string }
  | { kind: "error"; code: string }
  | { kind: "cancelled" };

export type AuthState =
  | AuthResult
  | { kind: "idle" }
  | { kind: "busy"; phase: "connecting" | "browser" | "finishing" }
  | { kind: "ready"; issuer: string }
  | { kind: "otherWindow"; cancellable: boolean };

export type SignInSource = { address: string } | { profile: ServerProfile; expectedAccount?: AccountIdentity; privateSession?: boolean };
export type SignInWindow = symbol;

interface StartSignIn {
  owner: SignInWindow;
  source: SignInSource;
  accounts: readonly AccountIdentity[];
  anchorTag: number;
}

interface AuthorizationBuild {
  appVersion?: string;
  allowLoopbackHttp?: boolean;
  allowCustomScheme?: boolean;
}

export function allowsCustomScheme(development: boolean): boolean {
  return development || process.env.EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME === "true";
}

export function browserRedirect(profile: ServerProfile, claimed: string | null, allowCustomScheme: boolean): string | undefined {
  const redirects = profile.descriptor.oauthClient?.redirectUris ?? [];
  if (claimed?.startsWith("https://") && redirects.includes(claimed)) return claimed;
  if (allowCustomScheme && redirects.includes(SCHEME_CALLBACK)) return SCHEME_CALLBACK;
}

const idle = { kind: "idle" } as const;
const available = { id: null, cancelled: false, finishing: false };
const otherWindow = { kind: "otherWindow", cancellable: true } as const;
const otherWindowFinishing = { kind: "otherWindow", cancellable: false } as const;
const cancelled = { kind: "cancelled" } as const;
const browserBusy = { kind: "error", code: "browser_busy" } as const;

function field(object: unknown, key: string): unknown {
  return object && typeof object === "object" && key in object ? (object as Record<string, unknown>)[key] : undefined;
}

export function codeFor(error: unknown): string {
  const code = field(error, "code");
  return typeof code === "string" ? code : "unknown";
}

function resultFor(error: unknown, reauth?: { profile: ServerProfile; expected?: AccountIdentity }): AuthResult {
  const code = codeFor(error);
  if (code === "cancelled") return cancelled;
  if (error instanceof ConnectionError) {
    if (error.code === "identity_mismatch" && reauth?.expected) {
      return { kind: "identityMismatch", profile: reauth.profile, expected: reauth.expected, received: error.details.account };
    }
    if (error.code === "redirect_confirmation" && error.details.target) {
      return { kind: "confirmRedirect", origin: error.details.target };
    }
    if (error.code === "server_identity_changed" && error.details.target && error.details.instanceId) {
      return { kind: "confirmReplacement", issuer: error.details.target, instanceId: error.details.instanceId };
    }
  }
  return { kind: "error", code };
}

function sameServer(account: AccountIdentity, profile: ServerProfile): boolean {
  return account.issuer === profile.issuer && account.instanceId === profile.instanceId;
}

function callbackAt(url: string, redirect: string): boolean {
  return url === redirect || url.startsWith(redirect + "?") || url.startsWith(redirect + "#");
}

function readState(url: URL): string | undefined {
  const values = url.searchParams.getAll("state");
  return values.length === 1 && values[0] ? values[0] : undefined;
}

function authorizeState(value: string, profile: ServerProfile, redirect: string, allowLoopbackHttp: boolean): string | undefined {
  try {
    const url = pinnedUrl(profile.issuer, value, allowLoopbackHttp);
    const redirects = url.searchParams.getAll("redirect_uri");
    if (!value.startsWith(url.protocol + "//") || redirects.length !== 1 || redirects[0] !== redirect) return undefined;
    return readState(url);
  } catch {
    return undefined;
  }
}

interface Request {
  owner: SignInWindow | null;
  controller: AbortController;
  id?: string;
  phase: "connecting" | "ready" | "browser" | "finishing";
  confirm?: (confirmed: boolean) => void;
  callback?: { redirect: string; state: string; deliver: (url: string | null) => void };
}

export class AuthorizationFlow {
  private states = new Map<SignInWindow, AuthState>();
  private subscribers = new Set<() => void>();
  private request?: Request;
  private activity: FlowActivity = available;
  private incoming?: AuthResult;

  constructor(
    private readonly connection: AuthConnection,
    private readonly browser: AuthBrowser,
    private readonly claimedRedirect: string | null,
    private readonly build: AuthorizationBuild = {},
  ) {}

  getState = (owner: SignInWindow): AuthState => {
    if ((this.request && this.request.owner !== owner) || (!this.request && this.activity.id)) {
      return this.request?.phase === "finishing" || this.activity.finishing || this.activity.cancelled ? otherWindowFinishing : otherWindow;
    }
    return this.states.get(owner) ?? idle;
  };

  subscribe = (subscriber: () => void): (() => void) => {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  };

  observe = (activity: FlowActivity): void => {
    this.activity = activity;
    if (activity.cancelled && this.request?.id && this.request.id === activity.id) this.stop(this.request);
    this.publish();
  };

  getIncoming = (): AuthResult | undefined => this.incoming;

  claimIncoming(owner: SignInWindow): void {
    if (!this.incoming) return;
    const result = this.incoming;
    this.incoming = undefined;
    this.setState(owner, result);
  }

  clear(owner: SignInWindow): void {
    if (this.request?.owner !== owner) this.setState(owner, idle);
  }

  close(owner: SignInWindow): void {
    if (this.request?.owner === owner) {
      this.request.owner = null;
      void this.cancel().catch(() => undefined);
    }
    this.states.delete(owner);
  }

  confirm(owner: SignInWindow): void {
    if (this.request?.owner === owner) this.request.confirm?.(true);
  }

  async cancel(): Promise<void> {
    const request = this.request;
    if (request?.phase === "finishing") return;
    const id = request ? request.id : this.activity.id;
    if (id) {
      if (!(await this.browser.cancel(id))) return;
    }
    if (request && this.request === request) this.stop(request);
  }

  async bringForward(): Promise<boolean> {
    const id = this.request?.id ?? this.activity.id;
    return id ? this.browser.bringForward(id) : false;
  }

  chooseMismatch(owner: SignInWindow, choice: "retry" | "add", anchorTag: number, accounts: readonly AccountIdentity[]): Promise<AuthResult> | undefined {
    const decision = this.getState(owner);
    if (decision.kind !== "identityMismatch") return;
    return this.start({
      owner,
      anchorTag,
      accounts,
      source: { profile: decision.profile, expectedAccount: choice === "retry" ? decision.expected : undefined, privateSession: true },
    });
  }

  chooseReplacement(owner: SignInWindow, anchorTag: number, accounts: readonly AccountIdentity[]): Promise<AuthResult> | undefined {
    const decision = this.getState(owner);
    if (decision.kind !== "confirmReplacement") return;
    return this.signIn({ owner, anchorTag, accounts, source: { address: decision.issuer } }, decision.instanceId);
  }

  start(input: StartSignIn): Promise<AuthResult> {
    return this.signIn(input);
  }

  private signIn({ owner, source, accounts, anchorTag }: StartSignIn, acceptReplacement?: string): Promise<AuthResult> {
    return this.run(owner, anchorTag, async (request, id) => {
      const expected = "profile" in source ? source.expectedAccount : undefined;
      if ("profile" in source && expected && !sameServer(expected, source.profile)) return { kind: "error", code: "reauth_server_changed" };
      const profile = await this.connection.connectServer("profile" in source ? source.profile.issuer : source.address, {
        signal: request.controller.signal,
        ...(acceptReplacement ? { acceptReplacement } : {}),
      });
      if (request.controller.signal.aborted) return cancelled;
      if (acceptReplacement && profile.instanceId !== acceptReplacement) return { kind: "error", code: "server_identity_changed" };
      if ("profile" in source && source.profile.instanceId !== profile.instanceId) return { kind: "error", code: "reauth_server_changed" };

      const redirect = browserRedirect(profile, this.claimedRedirect, this.build.allowCustomScheme ?? false);
      if (!redirect) {
        return { kind: "error", code: this.build.allowCustomScheme ? "custom_scheme_unavailable" : "unsupported_callback" };
      }

      request.phase = "ready";
      const confirmed = await new Promise<boolean>((resolve) => {
        request.confirm = resolve;
        this.setState(request.owner, { kind: "ready", issuer: profile.issuer });
      });
      request.confirm = undefined;
      if (!confirmed || request.controller.signal.aborted) return cancelled;

      this.phase(request, "connecting");
      const { authorizeUrl, handle } = await this.connection.beginAuthorization(profile, {
        redirectUri: redirect,
        appVersion: this.build.appVersion,
        ...(expected ? { expectedAccount: expected } : {}),
      });
      const state = authorizeState(authorizeUrl, profile, redirect, this.build.allowLoopbackHttp ?? false);
      let callback: string | null;
      try {
        if (request.controller.signal.aborted) return await this.discard(handle);
        if (!state) {
          await this.discard(handle);
          return { kind: "error", code: "authorize_configuration" };
        }
        const ephemeral = ("profile" in source && source.privateSession) || (!expected && accounts.some((account) => sameServer(account, profile)));
        callback = await this.awaitCallback(request, id, authorizeUrl, redirect, state, ephemeral);
      } catch (error) {
        await this.discard(handle);
        throw error;
      }
      if (!callback || request.controller.signal.aborted) return this.discard(handle);
      return this.exchange(request, id, { handle, profile, expectedAccount: expected }, callback);
    });
  }

  // This is the single entry point for URLs delivered outside the system browser session.
  async receiveCallback(url: string, coldStart = false): Promise<"unrelated" | "handled" | "showSignIn"> {
    const redirect = [this.claimedRedirect, SCHEME_CALLBACK].find((candidate) => candidate !== null && callbackAt(url, candidate));
    if (!redirect) return "unrelated";
    if (redirect === SCHEME_CALLBACK && !this.build.allowCustomScheme) return "handled";

    let state: string | undefined;
    try {
      state = url.includes("#") ? undefined : readState(new URL(url));
    } catch {
      // Some platforms deliver malformed URLs as raw strings. Treat them as having no state.
    }
    const request = this.request;
    const waiting = request?.callback;
    if (request?.id && waiting && state === waiting.state && redirect === waiting.redirect && !request.controller.signal.aborted) {
      request.callback = undefined;
      waiting.deliver(url);
      await this.browser.cancelBrowser(request.id).catch(() => undefined);
      return "handled";
    }
    // C01's pending handles only exist in the live runtime.
    if (!coldStart || request || this.activity.id || this.states.size !== 0 || this.incoming) return "handled";
    this.incoming = { kind: "error", code: "interrupted" };
    this.publish();
    return "showSignIn";
  }

  private async run(owner: SignInWindow, anchorTag: number, work: (request: Request, id: string) => Promise<AuthResult>): Promise<AuthResult> {
    if (this.request || this.activity.id) return browserBusy;
    const request: Request = { owner, controller: new AbortController(), phase: "connecting" };
    this.request = request;
    this.phase(request, "connecting");
    let outcome: AuthResult;
    try {
      const id = await this.browser.acquire(anchorTag);
      request.id = id;
      if (this.activity.id === id && this.activity.cancelled) this.stop(request);
      outcome = request.controller.signal.aborted ? cancelled : await work(request, id);
    } catch (error) {
      outcome = request.controller.signal.aborted ? cancelled : resultFor(error);
    } finally {
      if (request.id) await this.browser.release(request.id).catch(() => undefined);
      if (request.id && this.activity.id === request.id) this.activity = available;
      this.request = undefined;
    }
    this.setState(request.owner, outcome);
    return outcome;
  }

  private async awaitCallback(request: Request, id: string, authorizeUrl: string, redirect: string, state: string, ephemeral: boolean): Promise<string | null> {
    const incoming = new Promise<string | null>((deliver) => {
      request.callback = { redirect, state, deliver };
    });
    this.phase(request, "browser");
    try {
      return await Promise.race([this.browser.start(id, authorizeUrl, redirect, ephemeral), incoming]);
    } catch (error) {
      if (codeFor(error) === "cancelled") return null;
      throw error;
    } finally {
      request.callback = undefined;
    }
  }

  private async exchange(request: Request, id: string, pending: PendingSignIn, url: string): Promise<AuthResult> {
    let active: boolean;
    try {
      active = await this.browser.beginExchange(id);
    } catch (error) {
      await this.discard(pending.handle);
      throw error;
    }
    if (!active || request.controller.signal.aborted) return this.discard(pending.handle);
    this.phase(request, "finishing");
    try {
      const account = await this.connection.completeAuthorization(pending.handle, url);
      return { kind: "signedIn", account };
    } catch (error) {
      return resultFor(error, { profile: pending.profile, expected: pending.expectedAccount });
    }
  }

  private async discard(handle: PendingAuthorization): Promise<AuthResult> {
    await this.connection.completeAuthorization(handle, null).catch(() => undefined);
    return cancelled;
  }

  private stop(request: Request): void {
    request.controller.abort();
    request.confirm?.(false);
    request.callback?.deliver(null);
  }

  private phase(request: Request, phase: "connecting" | "browser" | "finishing"): void {
    request.phase = phase;
    this.setState(request.owner, { kind: "busy", phase });
  }

  private setState(owner: SignInWindow | null, state: AuthState): void {
    if (owner !== null) {
      if (state.kind === "idle") this.states.delete(owner);
      else this.states.set(owner, state);
    }
    this.publish();
  }

  private publish(): void {
    for (const subscriber of this.subscribers) subscriber();
  }
}
