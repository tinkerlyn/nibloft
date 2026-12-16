import { MOBILE_STEP_UP_DECLINED, type MobileStepUpActionClass } from "../reuse/security";
import { mobileApiPrefix } from "../connection/client";
import type { ConnectionCrypto } from "../connection/authorization";
import { ConnectionError } from "../connection/errors";
import { abortable, assertActive } from "../connection/http";
import { pinnedUrl, requestAddress } from "../connection/urls";
import { oneParam, securityCallbackQuery } from "./browserCallback";
import { readSecurityJson, type AccountRequest } from "./request";

const path = `${mobileApiPrefix}/account/step-up`;
const lifetimeMs = 5 * 60_000;

export type SecurityBrowser = {
  open(url: string, redirect: string, signal: AbortSignal, state?: string): Promise<string | null>;
  beginExchange(): Promise<boolean>;
};

export type WithSecurityBrowser = <T>(signal: AbortSignal, run: (browser: SecurityBrowser) => Promise<T>) => Promise<T>;

type StepUpOptions = {
  actionClass?: Extract<MobileStepUpActionClass, "account-security" | "account-deletion">;
  force?: boolean;
  issuer: string;
  redirect: string | undefined;
  request: AccountRequest;
  crypto: ConnectionCrypto;
  withBrowser: WithSecurityBrowser;
  elapsed: () => number;
  allowLoopbackHttp?: boolean;
};

export async function withStepUp<T>(options: StepUpOptions, signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  assertActive(signal);
  const { issuer, redirect, request, crypto, withBrowser, elapsed, allowLoopbackHttp, actionClass = "account-security", force } = options;
  if (!force) {
    try {
      return await action(signal);
    } catch (error) {
      if (!(error instanceof ConnectionError) || error.details.actionClass !== actionClass) throw error;
    }
  }
  assertActive(signal);
  if (!redirect) throw new ConnectionError("callback_mismatch");

  await withBrowser(signal, async (browser) => {
    const verifier = crypto.randomToken();
    const state = crypto.randomToken();
    const started = elapsed();
    const challenge = { actionClass, redirectUri: redirect, state, codeChallengeMethod: "S256", codeChallenge: await crypto.pkceChallenge(verifier) };
    const { authorizationUrl, expiresAt } = await readSecurityJson<{ authorizationUrl: string; expiresAt: string }>(request, path + "/start", {
      method: "POST",
      body: challenge,
      signal,
    });
    if (!Number.isFinite(Date.parse(expiresAt))) throw new ConnectionError("malformed");
    const page = requestAddress(issuer, "/oauth/mobile-step-up", allowLoopbackHttp ?? false);
    const authorization = pinnedUrl(issuer, authorizationUrl, allowLoopbackHttp ?? false);
    if (authorization.pathname !== page.pathname) throw new ConnectionError("authorization_failed");

    const deadline = new AbortController();
    const remaining = () => lifetimeMs - (elapsed() - started);
    const checkDeadline = () => {
      assertActive(signal);
      if (remaining() <= 0) throw new ConnectionError("timeout", { delivery: "unsent" });
    };
    const stop = () => deadline.abort();
    const timer = setTimeout(stop, Math.max(0, remaining()));
    signal.addEventListener("abort", stop, { once: true });
    try {
      assertActive(signal);
      checkDeadline();
      const callback = await abortable(browser.open(authorization.href, redirect, deadline.signal, state), deadline.signal);
      assertActive(deadline.signal);
      if (!callback) throw new ConnectionError("cancelled");
      const query = securityCallbackQuery(callback, redirect);
      if (!query) throw new ConnectionError("callback_mismatch");
      if (oneParam(query, "state") !== state) throw new ConnectionError("state_mismatch");
      if (oneParam(query, "iss") !== issuer) throw new ConnectionError("issuer_mismatch");
      if (oneParam(query, "error") === MOBILE_STEP_UP_DECLINED && !query.has("code")) throw new ConnectionError("cancelled");
      const code = oneParam(query, "code");
      if (!code || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(code) || query.has("error")) throw new ConnectionError("authorization_failed");
      if (!(await browser.beginExchange())) throw new ConnectionError("cancelled");
      assertActive(deadline.signal);
      checkDeadline();
      const grant = await readSecurityJson<{ actionClass: string; expiresAt: string }>(request, path + "/exchange", {
        method: "POST",
        body: { code, codeVerifier: verifier, redirectUri: redirect },
        signal: deadline.signal,
      });
      if (grant.actionClass !== actionClass || grant.expiresAt !== expiresAt) throw new ConnectionError("authorization_failed");
      checkDeadline();
      assertActive(deadline.signal);
    } catch (error) {
      if (!signal.aborted && deadline.signal.aborted) throw new ConnectionError("timeout");
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  });

  // The server owns the grant. A second challenge or a failed retry needs another user action.
  assertActive(signal);
  return action(signal);
}
