import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  accountManagementUrl,
  endPolicySession,
  refreshClientPolicy,
  startPolicySession,
  trackWorkspacePolicy,
  waitForClientPolicy,
  watchAccountManagementFocus,
  workspacePolicy,
} from "../src/lib/client-policy";

const appUrl = "https://notes.example.test/account/profile";
const destination = "https://accounts.example.test/manage";
const fetchPolicy = vi.fn<typeof fetch>();
const page = Object.assign(new EventTarget(), { location: new URL(appUrl) });
const userAgent = { value: "Mozilla/5.0 (iPhone) Safari/605.1" };
const ui = { visibilityState: "visible" };
const respond = (accountLink?: unknown, usedBytes = 1) =>
  Response.json({ revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: { usedBytes, reservedBytes: 0 }, accountManagementUrl: accountLink });
const browser = (bridge?: { externalAccountManagement?: boolean }, top: EventTarget = page) =>
  Object.assign(page, { top, nibloftDesktop: bridge });

beforeEach(() => {
  userAgent.value = "Mozilla/5.0 (iPhone) Safari/605.1";
  ui.visibilityState = "visible";
  vi.stubGlobal("window", browser());
  vi.stubGlobal("navigator", { onLine: true, get userAgent() { return userAgent.value; } });
  vi.stubGlobal("document", ui);
  vi.stubGlobal("fetch", fetchPolicy.mockReset());
});

afterEach(() => {
  endPolicySession();
  vi.unstubAllGlobals();
});

it.each([undefined, null, 123, "javascript:alert(1)", "https://accounts.example.test/#fragment", `${appUrl}?next=/`, "https://notes.example.test:8443/manage"])(
  "omits a missing or invalid account link (%j)",
  async (value) => {
    fetchPolicy.mockResolvedValueOnce(respond(value));
    startPolicySession("alice", false);
    await waitForClientPolicy();
    expect(accountManagementUrl("alice")).toBeUndefined();
  },
);

it("never picks a link from workspace policy or a different or ended session", async () => {
  const leave = trackWorkspacePolicy("own");
  try {
    fetchPolicy.mockImplementation(async (path) => path === "/api/auth/me/policy" ? respond() : respond(destination));
    startPolicySession("alice", false);
    await waitForClientPolicy();
    expect(accountManagementUrl("alice")).toBeUndefined();
    fetchPolicy.mockResolvedValueOnce(respond(destination));
    await refreshClientPolicy();
    expect(accountManagementUrl("alice")).toBe(destination);
    expect(accountManagementUrl("bob")).toBeUndefined();
    startPolicySession("guest", true);
    expect(accountManagementUrl("guest")).toBeUndefined();
    endPolicySession();
    expect(accountManagementUrl()).toBeUndefined();
  } finally {
    leave();
  }
});

it("offers the same fixed link to web, phone PWA and capable desktop, and hides it in other shells", async () => {
  fetchPolicy.mockResolvedValueOnce(respond(destination));
  startPolicySession("alice", false);
  await waitForClientPolicy();
  expect(accountManagementUrl("alice")).toBe(destination);
  browser(undefined, new EventTarget());
  expect(accountManagementUrl("alice")).toBeUndefined();
  userAgent.value = "Mozilla/5.0 Electron/45.8.1";
  browser();
  expect(accountManagementUrl("alice")).toBeUndefined();
  browser({});
  expect(accountManagementUrl("alice")).toBeUndefined();
  browser({ externalAccountManagement: true });
  expect(accountManagementUrl("alice")).toBe(destination);
});

it("refreshes the account and tracked workspace on a visible focus return using the existing request pipeline", async () => {
  let usedBytes = 1;
  fetchPolicy.mockImplementation(async (url) => respond(url === "/api/auth/me/policy" ? destination : undefined, usedBytes));
  startPolicySession("alice", false);
  const leave = trackWorkspacePolicy("own");
  const stop = watchAccountManagementFocus(refreshClientPolicy);
  try {
    await waitForClientPolicy();
    expect(workspacePolicy("own")?.storage?.usedBytes).toBe(1);
    usedBytes = 2;
    ui.visibilityState = "hidden";
    page.dispatchEvent(new Event("focus"));
    expect(fetchPolicy).toHaveBeenCalledTimes(2);
    ui.visibilityState = "visible";
    page.dispatchEvent(new Event("focus"));
    page.dispatchEvent(new Event("focus"));
    await waitForClientPolicy();
    expect(fetchPolicy.mock.calls.map(([url]) => url)).toEqual([
      "/api/auth/me/policy", "/api/auth/workspaces/own/policy",
      "/api/auth/me/policy", "/api/auth/workspaces/own/policy",
    ]);
    expect(workspacePolicy("own")?.storage?.usedBytes).toBe(2);
    endPolicySession();
    page.dispatchEvent(new Event("focus"));
    expect(fetchPolicy).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    leave();
  }
});
