import { afterEach, expect, it, vi } from "vitest";
import { withRecoverySession } from "../src/team-draft-recovery/client";

afterEach(() => vi.unstubAllGlobals());

it("rejects offline, cached, superseded and cross-account responses and honors the shared retry deadline", async () => {
  const values = new Map<string, string>();
  const network = { onLine: true };
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("location", { origin: "https://nibloft.example" });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const reply = (data: object, init?: ResponseInit) => new Response(JSON.stringify(data), init);
  const binding = {
    instanceId: "instance",
    teamId: "team",
    workspaceId: "space",
    scopeId: "172c64b0-6cc0-42bc-bce1-ed2395af2885",
    draftRef: "a7a5a64e-1631-4274-907c-c412766625da",
  };
  let principal = "account";
  let respond = () => reply({ state: "approved" }, { headers: { "cache-control": "private, no-store" } });
  const fetcher = vi.fn(async (path: string) => (path === "/api/auth/me?offline-access=1" ? reply({ user: { id: principal, role: "member" } }) : respond()));
  vi.stubGlobal("fetch", fetcher);
  const check = () => withRecoverySession("account", new AbortController().signal, (api) => api.check(binding));

  network.onLine = false;
  await expect(check()).rejects.toMatchObject({ status: 403 });
  expect(fetcher).not.toHaveBeenCalled();
  network.onLine = true;
  principal = "different";
  await expect(check()).rejects.toMatchObject({ status: 403 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  principal = "account";
  respond = () => reply({ state: "approved" }, { headers: { "x-nibloft-offline": "1", "cache-control": "private, no-store" } });
  await expect(check()).rejects.toMatchObject({ status: 403 });
  respond = () => {
    values.set("nibloft-session-change", "another-session");
    return reply({ state: "approved" }, { headers: { "cache-control": "private, no-store" } });
  };
  await expect(check()).rejects.toMatchObject({ status: 403 });

  // Simulate another tab persisting the wait, then a later 429 from the server with a longer deadline.
  const key = "nibloft-recovery-retry:/api/auth/draft-recovery/check";
  const retryAt = Date.now() + 45_000;
  values.set(key, String(retryAt));
  fetcher.mockClear();
  await expect(check()).rejects.toMatchObject({ status: 429, retryAt });
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(["/api/auth/me?offline-access=1"]);
  values.delete(key);
  respond = () => reply({}, { status: 429, headers: { "retry-after": "120" } });
  await expect(check()).rejects.toMatchObject({ status: 429 });
  expect(Number(values.get(key))).toBeGreaterThan(Date.now() + 100_000);
});
