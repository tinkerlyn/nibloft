// Signing the window in through the system browser (docs/DESKTOP.md, "Signing in"). Identity providers such as
// Google refuse sign-in inside an app's embedded browser, so the web app asks the app (`signInWithBrowser` on the
// bridge) and the app:
//
// 1. listens on 127.0.0.1, on a port the system picks, for this one sign-in (RFC 8252, loopback redirect);
// 2. opens `<server>/oauth/authorize?client_id=nibloft-desktop&…` in the system browser, built only from the
//    connected server's saved address and values made here: a page supplies nothing of it;
// 3. waits for the browser to come back to `http://127.0.0.1:<port>/callback` with a code, after the person signed in
//    and approved on the server's page;
// 4. exchanges the code with its PKCE verifier at `<server>/api/auth/desktop/token`, through the window's own network
//    session, so that the session cookie the server sets lands in the window's cookie jar, and writes the jar to disk;
// 5. shows `next` in the window and brings the window to the front.
//
// One sign-in at a time; a new one ends the previous one. It ends after five minutes, when the person cancels, and
// when the window changes server, closes or the app quits. Ending it also stops an exchange under way, and whatever an
// exchange may still have put in the cookie jar is removed: a sign-in cancelled is never signed in afterwards. Nothing of it (port, state, verifier) reaches a page.
// Electron is not imported here: everything that touches it is passed in, so the tests drive the whole flow.

import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { DesktopBrowserSignInResult } from "@nibloft/shared/desktop";

import { LISTENER_HEADERS, type SignInPageKind } from "./page.js";

export type SignInResult = DesktopBrowserSignInResult;
type FailCode = Extract<SignInResult, { ok: false }>["code"];

export const DESKTOP_CLIENT_ID = "nibloft-desktop";
/** The server's session cookie: the one the exchange sets, and the one removed after a sign-in ended mid-exchange. */
export const SESSION_COOKIE = "nibloft_session";
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
export const EXCHANGE_TIMEOUT_MS = 20_000;
/** The token endpoint answers `{"ok":true}`; anything much longer is not a Nibloft server's answer. */
export const MAX_EXCHANGE_RESPONSE_BYTES = 16 * 1024;

export interface BrowserSignInDeps {
  /** Hands the sign-in page's address to the system browser. */
  openExternal(url: string): Promise<void>;
  /** A request through the window's network session, cookies included (`session.defaultSession.fetch`). */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Writes the window session's cookies to disk (`session.defaultSession.cookies.flushStore()`). */
  flushCookies(): Promise<void>;
  /** Removes the session cookie of the server at `origin` from the window's jar, after a sign-in ended mid-exchange. */
  discardSession(origin: string): Promise<void>;
  /** The connected server's origin now, null on the picker. */
  currentOrigin(): string | null;
  /** Shows the page at `url` in the window and brings the window to the front. */
  signedIn(url: string): void;
  /** The page the browser tab shows at the end. */
  page(kind: SignInPageKind): string;
  randomBytes(size: number): Buffer;
  /** Shown on the approval page. */
  device: { name: string; platform: string; appVersion: string };
  timeoutMs?: number;
  exchangeTimeoutMs?: number;
  log?(message: string): void;
}

const b64url = (bytes: Buffer) => bytes.toString("base64url");
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** The origin of an http(s) address that is nothing but an origin, or null. */
export function serverOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  return url.origin === value ? url.origin : null;
}

/**
 * Where to go once signed in: a path of the server, as the server's own `safeNext` decides, "/" for anything else
 * ("//host" and "/\host" lead to other sites, and so does anything absolute).
 */
export function safeNext(next: unknown, origin: string): string {
  if (typeof next !== "string" || next.length > 2048 || !/^\/(?![/\\])/.test(next) || /[\\\r\n\t]/.test(next)) return "/";
  try {
    const url = new URL(next, origin);
    return url.origin === origin ? url.pathname + url.search + url.hash : "/";
  } catch {
    return "/";
  }
}

/** The sign-in page's address in the browser: the server's approval page for this app, and nothing a page chose. */
export function authorizeUrl(origin: string, params: { redirectUri: string; challenge: string; state: string; device: BrowserSignInDeps["device"] }): string {
  const url = new URL("/oauth/authorize", origin);
  url.searchParams.set("client_id", DESKTOP_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("code_challenge", params.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("device_name", params.device.name);
  url.searchParams.set("platform", params.device.platform);
  url.searchParams.set("app_version", params.device.appVersion);
  return url.href;
}

/** Reads at most `max` bytes of a response's body; more is an error. */
export async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Response too large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("Response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Equal strings, compared in constant time for strings of the same length. */
function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** One sign-in under way. */
class Flow {
  private server: http.Server | null = null;
  private port = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settled = false;
  private accepted = false;
  private readonly state: string;
  private readonly verifier: string;
  /** Stops the exchange when the sign-in ends: Cancel, another server, the window closing, the app quitting. */
  private readonly ended = new AbortController();
  readonly result: Promise<SignInResult>;
  private resolve!: (result: SignInResult) => void;

  private readonly deps: BrowserSignInDeps;
  readonly origin: string;
  private readonly next: string;

  constructor(deps: BrowserSignInDeps, origin: string, next: string) {
    this.deps = deps;
    this.origin = origin;
    this.next = next;
    this.verifier = b64url(deps.randomBytes(32));
    this.state = b64url(deps.randomBytes(32));
    this.result = new Promise((resolve) => (this.resolve = resolve));
  }

  get redirectUri(): string {
    return `http://127.0.0.1:${this.port}/callback`;
  }

  async begin(): Promise<void> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    server.on("clientError", (_error, socket) => socket.destroy());
    this.server = server;
    try {
      // Listening before the browser opens: the browser can't come back before the app is there.
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => resolve());
      });
    } catch (error) {
      this.deps.log?.(`Sign-in through the browser: can't listen on 127.0.0.1: ${(error as Error).message}`);
      return this.finish({ ok: false, code: "failed" });
    }
    if (this.settled) return this.close();
    this.port = (server.address() as AddressInfo).port;
    this.timer = setTimeout(() => this.finish({ ok: false, code: "timeout" }), this.deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    const url = authorizeUrl(this.origin, { redirectUri: this.redirectUri, challenge: s256(this.verifier), state: this.state, device: this.deps.device });
    try {
      await this.deps.openExternal(url);
    } catch (error) {
      this.deps.log?.(`Sign-in through the browser: can't open the browser: ${(error as Error).message}`);
      this.finish({ ok: false, code: "failed" });
    }
  }

  cancel(): void {
    this.finish({ ok: false, code: "cancelled" });
  }

  private finish(result: SignInResult): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.ended.abort();
    this.resolve(result);
    // A tab still waiting for its page gets it first (`respond`); otherwise the listener goes now.
    if (!this.accepted) this.close();
  }

  private close(): void {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.close();
    server.closeAllConnections();
  }

  private respond(res: http.ServerResponse, status: number, page?: SignInPageKind): void {
    const headers: Record<string, string> = { ...LISTENER_HEADERS, Connection: "close" };
    if (!page) {
      res.writeHead(status, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
      res.end(status === 404 ? "Not found" : "Bad request");
      return;
    }
    res.writeHead(status, { ...headers, "Content-Type": "text/html; charset=utf-8" });
    res.end(this.deps.page(page));
  }

  /** Ends the sign-in with a page in the tab, then closes the listener and every connection. */
  private conclude(res: http.ServerResponse, result: SignInResult, page: SignInPageKind): void {
    this.accepted = true;
    this.finish(result);
    res.once("finish", () => this.close());
    res.once("close", () => this.close());
    this.respond(res, result.ok ? 200 : 400, page);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.settled || this.accepted) return this.respond(res, 400);
    // The browser names this address exactly. Any other name (a DNS name pointing here, DNS rebinding) is not it.
    if (req.headers.host !== `127.0.0.1:${this.port}`) return this.respond(res, 400);
    if (req.method !== "GET") return this.respond(res, 404);
    const raw = req.url ?? "";
    if (!raw.startsWith("/callback?") && raw !== "/callback") return this.respond(res, 404);
    const query = new URLSearchParams(raw.slice("/callback".length + 1));
    const one = (name: string) => {
      const values = query.getAll(name);
      return values.length === 1 ? values[0] : values.length === 0 ? undefined : null;
    };
    const state = one("state");
    const iss = one("iss");
    const code = one("code");
    const error = one("error");
    // Anything malformed, and any request without this sign-in's state, is answered and ignored: a stray request can't
    // end someone's sign-in.
    if (!state || !iss || code === null || error === null || (code === undefined) === (error === undefined)) return this.respond(res, 400);
    if (!sameSecret(state, this.state)) return this.respond(res, 400);
    if (iss !== this.origin) {
      this.deps.log?.("Sign-in through the browser: the answer names another server.");
      return this.conclude(res, { ok: false, code: "failed" }, "failed");
    }
    if (error !== undefined) {
      return error === "access_denied"
        ? this.conclude(res, { ok: false, code: "denied" }, "cancelled")
        : this.conclude(res, { ok: false, code: "failed" }, "failed");
    }
    this.accepted = true;
    if (this.deps.currentOrigin() !== this.origin) return this.conclude(res, { ok: false, code: "cancelled" }, "failed");
    const exchanged = await this.exchange(code!);
    if (this.settled || this.deps.currentOrigin() !== this.origin) {
      // Ended meanwhile: nothing is shown in the window, and the answer may still have set a cookie before the request
      // stopped, so it goes.
      await this.discard();
      return this.conclude(res, { ok: false, code: "cancelled" }, "cancelled");
    }
    if (!exchanged) return this.conclude(res, { ok: false, code: "failed" }, "failed");
    this.deps.signedIn(this.origin + this.next);
    this.conclude(res, { ok: true }, "done");
  }

  private async exchange(code: string): Promise<boolean> {
    try {
      const res = await this.deps.fetch(`${this.origin}/api/auth/desktop/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ code, codeVerifier: this.verifier, redirectUri: this.redirectUri }),
        // The answer comes from the server itself, never from wherever it might send the request on.
        redirect: "error",
        credentials: "include",
        signal: AbortSignal.any([this.ended.signal, AbortSignal.timeout(this.deps.exchangeTimeoutMs ?? EXCHANGE_TIMEOUT_MS)]),
      });
      const text = await readCapped(res, MAX_EXCHANGE_RESPONSE_BYTES);
      if (!res.ok) {
        this.deps.log?.(`Sign-in through the browser: the server refused the code (HTTP ${res.status}).`);
        return false;
      }
      if ((JSON.parse(text) as { ok?: unknown }).ok !== true) return false;
    } catch (error) {
      this.deps.log?.(`Sign-in through the browser: the exchange failed: ${(error as Error).message}`);
      return false;
    }
    // Chromium writes cookies to disk a little later: an app quit right after signing in would come back signed out.
    try {
      await this.deps.flushCookies();
    } catch (error) {
      this.deps.log?.(`Sign-in through the browser: couldn't save the session to disk: ${(error as Error).message}`);
    }
    return true;
  }

  private async discard(): Promise<void> {
    try {
      await this.deps.discardSession(this.origin);
    } catch (error) {
      this.deps.log?.(`Sign-in through the browser: couldn't remove the session of a cancelled sign-in: ${(error as Error).message}`);
    }
  }
}

/** The app's one sign-in through the browser at a time. */
export class BrowserSignIn {
  private flow: Flow | null = null;

  private readonly deps: BrowserSignInDeps;

  constructor(deps: BrowserSignInDeps) {
    this.deps = deps;
  }

  get active(): boolean {
    return this.flow !== null;
  }

  /** The listener's port while a sign-in waits, for the tests. */
  get redirectUri(): string | null {
    return this.flow?.redirectUri ?? null;
  }

  /** Starts a sign-in to the server at `origin` (the connected one), ending any other. Settles when it ends. */
  start(origin: string, next: unknown): Promise<SignInResult> {
    this.cancel();
    const checked = serverOrigin(origin);
    if (!checked) return Promise.resolve(fail("failed"));
    const flow = new Flow(this.deps, checked, safeNext(next, checked));
    this.flow = flow;
    void flow.result.then(() => {
      if (this.flow === flow) this.flow = null;
    });
    void flow.begin();
    return flow.result;
  }

  /** Ends the sign-in under way, if any: Cancel in the page, another server, the window closing, the app quitting. */
  cancel(): void {
    this.flow?.cancel();
    this.flow = null;
  }
}

const fail = (code: FailCode): SignInResult => ({ ok: false, code });
