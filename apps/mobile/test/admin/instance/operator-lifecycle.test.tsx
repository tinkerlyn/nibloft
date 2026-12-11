import { beforeEach, expect, it, vi } from "vitest";
import type { AdminSectionProps } from "../../../src/admin/sections";
import { executeOperator, operatorRequest, type OperatorAccess } from "../../../src/admin/instance/operator";

import type { RequestOptions } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import type { AccountRequest } from "../../../src/security/request";

const mocks = vi.hoisted(() => ({
  listeners: [] as ((state: string) => void)[],
  current: "active",
  states: [] as unknown[],
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useRef: (initial: unknown) => ({ current: initial }),
  useLayoutEffect: (effect: () => void) => effect(),
  useState: (initial: unknown) => {
    const cell = [typeof initial === "function" ? (initial as () => unknown)() : initial, (next: unknown) => mocks.states.push(next)];
    return cell;
  },
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return mocks.current;
    },
    addEventListener: (_type: string, listener: (state: string) => void) => {
      mocks.listeners.push(listener);
      return {
        remove: () => {
          mocks.listeners = mocks.listeners.filter((current) => current !== listener);
        },
      };
    },
  },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  View: "View",
}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key }) }));
vi.mock("../../../src/account/preferences/SettingsUI", () => ({}));
vi.mock("../../../src/admin/instance/ui", () => ({ Actions: "Actions" }));

beforeEach(() => {
  mocks.listeners.length = 0;
  mocks.states.length = 0;
  mocks.current = "active";
});

function props(execute: OperatorAccess["execute"], lifetime = new AbortController()) {
  return {
    session: { signal: lifetime.signal },
    operator: { admission: { requestStepUp: 1, families: {} }, execute },
  } as unknown as AdminSectionProps;
}

it("a completed operator request is not reported as cancelled when the app backgrounds as the reply arrives", async () => {
  const { useOperatorPanel } = await import("../../../src/admin/instance/OperatorUI");
  const executed = vi.fn();
  const panel = useOperatorPanel(
    props(async () => {
      executed();
      // The server has executed the request (SCIM token rotated). The app backgrounds before the continuation runs.
      transition("background");
      return { token: "scim_created" };
    }),
  );
  const outcome = await panel.execute(operatorRequest("POST /api/admin/sso/scim-token"), new AbortController().signal).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  expect(executed).toHaveBeenCalledOnce();
  expect(outcome).toEqual({ value: { token: "scim_created" } });
});

function transition(state: string) {
  mocks.current = state;
  for (const listener of [...mocks.listeners]) listener(state);
}

it("returns the confirmed result even if the sheet lifetime ends as execution completes", async () => {
  const { useOperatorPanel } = await import("../../../src/admin/instance/OperatorUI");
  const owner = new AbortController();
  const panel = useOperatorPanel(
    props(async () => {
      owner.abort();
      return true;
    }),
  );
  await expect(panel.execute(operatorRequest("GET /api/admin/backup"), owner.signal)).resolves.toBe(true);
});

async function startBrowserScenario() {
  const { prepareOperatorDispatch, useOperatorPanel } = await import("../../../src/admin/instance/OperatorUI");
  const authority = new AbortController();
  const browser = Promise.withResolvers<string | null>();
  const issuer = "https://nibloft.example";
  const redirect = "https://nibloft.com/ipad/callback";
  const proof = "x".repeat(42) + "A";
  const callback = redirect + "?iss=" + encodeURIComponent(issuer) + "&state=" + proof + "&code=" + proof;
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const admission = { requestStepUp: 1, families: { mail: true } } as const;
  const dispatched = vi.fn();
  const rediscover = vi.fn(async () => admission as typeof admission | undefined);
  const open = vi.fn(() => browser.promise);
  let liveAdmission: typeof admission | undefined = admission;
  let elapsed = 0;
  let demoted = false;
  const readRole = vi.fn(async () => {
    if (demoted) throw new ConnectionError("forbidden", { status: 403, serverCode: "forbidden" });
    return { status: 200, notModified: false, data: {} };
  });
  const session = { assertOnline: vi.fn(), request: readRole as AccountRequest };
  const request = vi.fn(async (path: string, options?: RequestOptions) => {
    if (path.endsWith("/start")) {
      return {
        status: 200,
        notModified: false,
        data: { authorizationUrl: issuer + "/api/auth/mobile-step-up/request?flow=" + proof, effect: "Update relay.", expiresAt },
      };
    }
    if (path.endsWith("/exchange")) return { status: 200, notModified: false, data: { actionClass: "operator-request", expiresAt } };
    await options?.beforeSend?.();
    dispatched(path, options?.method);
    return { status: 200, notModified: false, data: { ok: true } };
  });
  const panel = useOperatorPanel(
    props(
      (plan, review, signal) =>
        executeOperator(
          {
            issuer,
            redirect,
            admission,
            prepareDispatch: (signal) => prepareOperatorDispatch(session, rediscover, signal),
            currentAdmission: () => liveAdmission,
            elapsed: () => elapsed,
            request: request as AccountRequest,
            online: () => true,
            crypto: { randomToken: () => proof, pkceChallenge: async () => proof },
            withBrowser: (_signal, work) => work({ open, beginExchange: async () => true }),
          },
          plan,
          review,
          signal,
        ),
      authority,
    ),
  );
  const pending = panel.execute(operatorRequest("PUT /api/admin/mail", { provider: "resend" }), new AbortController().signal);
  // Observe the result even in tests that arrange a refusal before awaiting it.
  void pending.catch(() => undefined);
  await vi.waitFor(() => expect(mocks.states.at(-1)).toMatchObject({ summary: "Update relay." }));
  (mocks.states.at(-1) as { decide: (confirmed: boolean) => void }).decide(true);
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  return {
    pending,
    request,
    rediscover,
    readRole,
    dispatched,
    signOut: () => authority.abort(),
    expire: () => {
      elapsed = 300_001;
    },
    demote: () => {
      demoted = true;
    },
    removeLiveAdmission: () => {
      liveAdmission = undefined;
    },
    finishBrowser: (closed = false) => browser.resolve(closed ? null : callback),
  };
}

it("keeps an open browser approval through background and dispatches once on return", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.finishBrowser();
  await vi.waitFor(() => expect(run.request.mock.calls.some(([path]) => path.endsWith("/exchange"))).toBe(true));
  expect(run.dispatched).not.toHaveBeenCalled();
  expect(run.rediscover).not.toHaveBeenCalled();
  transition("active");
  await expect(run.pending).resolves.toEqual({ ok: true });
  expect(run.rediscover).toHaveBeenCalledOnce();
  expect(run.readRole).toHaveBeenCalledExactlyOnceWith("/api/admin/settings", { signal: expect.any(AbortSignal) });
  expect(run.dispatched).toHaveBeenCalledExactlyOnceWith("/api/admin/mail", "PUT");
});

it("checks expiry again after a grant waits in the background", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.finishBrowser();
  await vi.waitFor(() => expect(run.request.mock.calls.some(([path]) => path.endsWith("/exchange"))).toBe(true));
  expect(run.dispatched).not.toHaveBeenCalled();
  run.expire();
  transition("active");
  await expect(run.pending).rejects.toMatchObject({ code: "timeout" });
  expect(run.dispatched).not.toHaveBeenCalled();
});

it("does not execute after sign-out while the browser is in the background", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.signOut();
  run.finishBrowser();
  transition("active");
  await expect(run.pending).rejects.toMatchObject({ code: "cancelled" });
  expect(run.dispatched).not.toHaveBeenCalled();
});

it("does not dispatch when the administrator was demoted during browser approval", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.demote();
  run.finishBrowser();
  transition("active");
  await expect(run.pending).rejects.toMatchObject({ code: "forbidden", details: { status: 403 } });
  expect(run.dispatched).not.toHaveBeenCalled();
});

it("does not dispatch if fresh discovery withdrew admission", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.rediscover.mockResolvedValueOnce(undefined);
  run.finishBrowser();
  transition("active");
  await expect(run.pending).rejects.toMatchObject({ code: "invalid_request" });
  expect(run.dispatched).not.toHaveBeenCalled();
});

it("checks live discovery once more at dispatch", async () => {
  const run = await startBrowserScenario();
  run.removeLiveAdmission();
  run.finishBrowser();
  await expect(run.pending).rejects.toMatchObject({ code: "invalid_request" });
  expect(run.dispatched).not.toHaveBeenCalled();
});

it("reports an aborted system browser as a request that was not sent", async () => {
  const run = await startBrowserScenario();
  transition("background");
  run.finishBrowser(true);
  await expect(run.pending).rejects.toMatchObject({ code: "cancelled" });
  expect(run.dispatched).not.toHaveBeenCalled();
});
