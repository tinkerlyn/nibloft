import { afterEach, expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../connection/errors";
import type { AccountRequest } from "./request";
import { receiveSecurityCallback, watchSecurityCallback } from "./browserCallback";
import { withStepUp, type SecurityBrowser, type WithSecurityBrowser } from "./stepUp";

const issuer = "https://security.example";
const redirect = "https://nibloft.com/ipad/callback";
const authorizationUrl = issuer + "/oauth/mobile-step-up?flow=test";
const expiresAt = "2026-12-10T12:05:00.000Z";
const code = "c".repeat(42) + "A";
const denied = () => apiError(403, { error: "step_up_required", actionClass: "account-security" });

function setup() {
  let elapsed = 0;
  let state = "";
  let next = 0;
  let grant = false;
  const callback = () => new URL(`${redirect}?state=${state}&iss=${encodeURIComponent(issuer)}&code=${code}`);
  const request = vi.fn(async (path: string, options: { body?: { state?: string } }) => {
    if (path.endsWith("/start")) {
      state = options.body?.state ?? "";
      return { status: 200, notModified: false, data: { authorizationUrl, expiresAt } };
    }
    grant = true;
    return { status: 200, notModified: false, data: { actionClass: "account-security", expiresAt } };
  });
  const browser = {
    open: vi.fn<SecurityBrowser["open"]>(async () => callback().href),
    beginExchange: vi.fn(async () => true),
  } satisfies SecurityBrowser;
  const withBrowser: WithSecurityBrowser = async (_signal, work) => work(browser);
  const scope = new AbortController();
  const action = vi.fn(async () => {
    if (!grant) throw denied();
    return "done";
  });
  const options: Parameters<typeof withStepUp>[0] = {
    request: request as AccountRequest,
    issuer,
    redirect,
    withBrowser,
    crypto: { randomToken: () => `nonce-${++next}`, pkceChallenge: async (value: string) => "challenge-for-" + value },
    elapsed: () => elapsed,
  };
  return {
    options,
    scope,
    request,
    browser,
    action,
    callback,
    run: () => withStepUp(options, scope.signal, action),
    expireGrant: () => {
      grant = false;
    },
    elapse: (ms: number) => {
      elapsed += ms;
    },
  };
}

afterEach(() => vi.useRealTimers());

it("uses fresh PKCE, exchanges a matching callback and retries the original action once", async () => {
  const { run, request, action, browser } = setup();
  await expect(run()).resolves.toBe("done");
  expect(action).toHaveBeenCalledTimes(2);
  expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/mobile/v1/account/step-up/start", "/api/mobile/v1/account/step-up/exchange"]);
  expect(request.mock.calls[0][1].body).toEqual({
    redirectUri: redirect,
    state: "nonce-2",
    codeChallenge: "challenge-for-nonce-1",
    codeChallengeMethod: "S256",
    actionClass: "account-security",
  });
  expect(request.mock.calls[1][1].body).toEqual({ code, codeVerifier: "nonce-1", redirectUri: redirect });
  expect(browser.beginExchange).toHaveBeenCalledOnce();
});

it("forces an account challenge before acting and keeps the normal browser and retry policy", async () => {
  const { options, run, request, action, browser, scope } = setup();
  options.force = true;
  await expect(run()).resolves.toBe("done");
  expect(browser.open).toHaveBeenCalledWith(authorizationUrl, redirect, expect.any(AbortSignal), "nonce-2");
  expect(request.mock.calls[0][1]).toMatchObject({ method: "POST", body: { actionClass: "account-security", redirectUri: redirect, state: "nonce-2" } });
  for (const [, options] of request.mock.calls) expect(options).not.toHaveProperty("singleAttempt");
  expect(action).toHaveBeenCalledExactlyOnceWith(scope.signal);
});

it("uses the existing grant until the server challenges again after expiry", async () => {
  const { run, browser, action, expireGrant, elapse, request } = setup();
  await run();
  await run();
  expect(action).toHaveBeenCalledTimes(3);
  expect(browser.open).toHaveBeenCalledOnce();
  expireGrant();
  elapse(5 * 60_000);
  await run();
  expect(browser.open).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[2][1].body?.state).toBe("nonce-4");
});

it("never opens a second ceremony for a retry that is challenged again", async () => {
  const { run, browser, action } = setup();
  action.mockRejectedValue(denied());
  await expect(run()).rejects.toMatchObject({ details: { actionClass: "account-security" } });
  expect(action).toHaveBeenCalledTimes(2);
  expect(browser.open).toHaveBeenCalledOnce();
});

it.each([
  ["ordinary forbidden", apiError(403, { error: "forbidden", actionClass: "account-security" })],
  ["unrecognised class", apiError(403, { error: "step_up_required", actionClass: "unknown" })],
  ["another action class", apiError(403, { error: "step_up_required", actionClass: "account-deletion" })],
  ["an administration challenge", apiError(403, { error: "step_up_required", actionClass: "administration-settings" })],
  ["non-403 response", apiError(400, { error: "step_up_required", actionClass: "account-security" })],
  ["uncertain delivery", new ConnectionError("timeout", { delivery: "unknown" })],
])("never starts or retries the action for %s", async (_name, error) => {
  const { run, browser, action, request } = setup();
  action.mockRejectedValue(error);
  await expect(run()).rejects.toBe(error);
  expect(action).toHaveBeenCalledOnce();
  expect(browser.open).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("needs a callback supported by this build and advertised by the server", async () => {
  const { run, options, request } = setup();
  options.redirect = undefined;
  await expect(run()).rejects.toMatchObject({ code: "callback_mismatch" });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["a foreign issuer", (url: URL) => url.searchParams.set("iss", "https://elsewhere.example"), "issuer_mismatch"],
  ["a foreign state", (url: URL) => url.searchParams.set("state", "unmatched"), "state_mismatch"],
  ["duplicate state", (url: URL) => url.searchParams.append("state", url.searchParams.get("state")!), "state_mismatch"],
  ["duplicate issuer", (url: URL) => url.searchParams.append("iss", issuer), "issuer_mismatch"],
  ["duplicate code", (url: URL) => url.searchParams.append("code", code), "authorization_failed"],
  [
    "a different path",
    (url: URL) => {
      url.pathname += "/";
    },
    "callback_mismatch",
  ],
  [
    "a fragment",
    (url: URL) => {
      url.hash = "other";
    },
    "callback_mismatch",
  ],
  ["an error plus a code", (url: URL) => url.searchParams.set("error", "step_up_declined"), "authorization_failed"],
  ["an invalid code", (url: URL) => url.searchParams.set("code", "untrusted"), "authorization_failed"],
] as const)("rejects %s without exchanging or retrying", async (_name, edit, error) => {
  const { run, callback, browser, action, request } = setup();
  browser.open.mockImplementation(async () => {
    const url = callback();
    edit(url);
    return url.href;
  });
  await expect(run()).rejects.toMatchObject({ code: error });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(browser.beginExchange).not.toHaveBeenCalled();
});

it("cancels without acting when the browser is closed and can try again", async () => {
  const { run, browser, action, request } = setup();
  browser.open.mockResolvedValueOnce(null);
  await expect(run()).rejects.toMatchObject({ code: "cancelled" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  await expect(run()).resolves.toBe("done");
});

it("treats a matched decline as cancellation and does not exchange", async () => {
  const { run, callback, browser, action, request } = setup();
  browser.open.mockImplementationOnce(async () => {
    const url = callback();
    url.searchParams.delete("code");
    url.searchParams.set("error", "step_up_declined");
    return url.href;
  });
  await expect(run()).rejects.toMatchObject({ code: "cancelled" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it("ends a lost callback at the deadline, aborts the browser, and permits a fresh flow", async () => {
  vi.useFakeTimers();
  const { run, browser, action, request, elapse } = setup();
  let browserSignal: AbortSignal | undefined;
  browser.open.mockImplementationOnce(async (_url, _redirect, signal) => {
    browserSignal = signal;
    return new Promise(() => {});
  });
  const waiting = expect(run()).rejects.toMatchObject({ code: "timeout" });
  await vi.advanceTimersByTimeAsync(0);
  elapse(5 * 60_000);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await waiting;
  expect(browserSignal?.aborted).toBe(true);
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  await expect(run()).resolves.toBe("done");
});

it("discards a callback arriving just after the monotonic deadline", async () => {
  const { run, browser, action, request, callback, elapse } = setup();
  browser.open.mockImplementationOnce(async () => {
    elapse(5 * 60_000);
    return callback().href;
  });
  await expect(run()).rejects.toMatchObject({ code: "timeout" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it("does not act when the account leaves the panel even if the native browser completes", async () => {
  const { run, scope, browser, action, request, callback } = setup();
  browser.open.mockImplementationOnce(async () => {
    scope.abort();
    return callback().href;
  });
  await expect(run()).rejects.toMatchObject({ code: "cancelled" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it.each(["https://elsewhere.example/oauth/mobile-step-up?flow=other", issuer + "/other-page", issuer + "/oauth/mobile-step-up#other"])(
  "keeps the browser on the step-up page of the selected issuer",
  async (authorizationUrl) => {
    const { run, request, action, browser } = setup();
    request.mockResolvedValueOnce({ status: 200, notModified: false, data: { authorizationUrl, expiresAt } });
    await expect(run()).rejects.toBeInstanceOf(ConnectionError);
    expect(action).toHaveBeenCalledOnce();
    expect(browser.open).not.toHaveBeenCalled();
  },
);

it("requires the native browser to yield the exchange lock", async () => {
  const { run, browser, action, request } = setup();
  browser.beginExchange.mockResolvedValueOnce(false);
  await expect(run()).rejects.toMatchObject({ code: "cancelled" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it("rejects a failed or mismatched exchange without acting", async () => {
  const { run, action, browser, request } = setup();
  request.mockImplementationOnce(async () => ({ status: 200, notModified: false, data: { authorizationUrl, expiresAt } }));
  browser.open.mockResolvedValueOnce(`${redirect}?state=nonce-2&iss=${encodeURIComponent(issuer)}&code=${code}`);
  request.mockRejectedValueOnce(apiError(400, { error: "invalid_step_up" }));
  await expect(run()).rejects.toMatchObject({ details: { serverCode: "invalid_step_up" } });
  expect(action).toHaveBeenCalledOnce();

  const other = setup();
  other.request.mockImplementationOnce(async (_path, options) => {
    other.browser.open.mockResolvedValueOnce(`${redirect}?state=${options.body?.state}&iss=${encodeURIComponent(issuer)}&code=${code}`);
    return { status: 200, notModified: false, data: { authorizationUrl, expiresAt } };
  });
  other.request.mockResolvedValueOnce({ status: 200, notModified: false, data: { actionClass: "account-deletion", expiresAt } });
  await expect(other.run()).rejects.toMatchObject({ code: "authorization_failed" });
  expect(other.action).toHaveBeenCalledOnce();
});

it("dispatches only the exact live callback and drops delivery after cleanup", () => {
  const receive = vi.fn();
  const cleanup = watchSecurityCallback({ redirect, state: "expected", receive });
  expect(receiveSecurityCallback(redirect + "?state=old")).toBe(false);
  expect(receiveSecurityCallback(redirect + "?state=expected&state=expected")).toBe(false);
  expect(receiveSecurityCallback(redirect + "/?state=expected")).toBe(false);
  expect(receiveSecurityCallback(redirect + "?state=expected")).toBe(true);
  expect(receive).toHaveBeenCalledOnce();
  cleanup();
  expect(receiveSecurityCallback(redirect + "?state=expected")).toBe(false);
});

it("does not share state, action or grants between two simultaneous account panels", async () => {
  const first = setup();
  const other = setup();
  let foreignCallback: string | undefined;
  first.browser.open.mockImplementationOnce(async () => {
    foreignCallback = first.callback().href;
    return null;
  });
  await expect(first.run()).rejects.toMatchObject({ code: "cancelled" });
  other.options.crypto.randomToken = () => "another-state";
  other.browser.open.mockImplementationOnce(async () => foreignCallback ?? null);
  await expect(other.run()).rejects.toMatchObject({ code: "state_mismatch" });
  expect(first.action).toHaveBeenCalledOnce();
  expect(other.action).toHaveBeenCalledOnce();
  expect(first.request).toHaveBeenCalledOnce();
  expect(other.request).toHaveBeenCalledOnce();
  await expect(other.run()).resolves.toBe("done");
});

it("limits callback length before processing its query", async () => {
  const { run, callback, browser, action, request } = setup();
  browser.open.mockImplementationOnce(async () => callback().href + "&data=" + "a".repeat(8192));
  await expect(run()).rejects.toMatchObject({ code: "callback_mismatch" });
  expect(action).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});
