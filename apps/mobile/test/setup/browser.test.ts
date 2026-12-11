import { expect, it, vi } from "vitest";
import { browserActionEnabled, eligibleTourRole, firstSignInTour, readPendingTour, setupBrowserUrl, tourPresentation } from "../../src/setup/browser";

it("opens bootstrap on the chosen self-hosted server", () => {
  expect(setupBrowserUrl(" notes.example.test/nibloft/ ", "setup")).toBe("https://notes.example.test/nibloft/setup");
});

it("hands the tour to the workspace root on the same origin and prefix", () => {
  expect(setupBrowserUrl("https://notes.example.test/nibloft", "tour")).toBe("https://notes.example.test/nibloft/");
});

it.each([
  "",
  "http://notes.example.test",
  "nibloft://setup",
  "https://user@notes.example.test",
  "notes.example.test?redirect=evil",
  "notes.example.test/#tour",
])("does not open a browser for an invalid or insecure server address (%s)", (address) => expect(setupBrowserUrl(address, "setup")).toBeUndefined());

it("permits loopback HTTP only in the development fixture", () => {
  expect(setupBrowserUrl("http://127.0.0.1:8000", "setup")).toBeUndefined();
  expect(setupBrowserUrl("http://127.0.0.1:8000", "setup", true)).toBe("http://127.0.0.1:8000/setup");
});

it("offers the browser action only for a safe target and an available connection", () => {
  expect(browserActionEnabled("https://example.test/setup", false)).toBe(true);
  expect(browserActionEnabled("https://example.test/setup", true)).toBe(false);
  expect(browserActionEnabled(undefined, false)).toBe(false);
});

it("offers the tour on the first sign-in for that account and skips recovery", () => {
  const account = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "person" };
  expect(firstSignInTour(account, [], false)).toBe(true);
  expect(firstSignInTour(account, [account], false)).toBe(false);
  expect(firstSignInTour(account, [], true)).toBe(false);
  expect(firstSignInTour(account, [{ ...account, issuer: "https://other.example.test" }], false)).toBe(true);
});

it("offers the tour only to a member or administrator with pending server state and the advertised route", () => {
  expect(eligibleTourRole("admin")).toBe(true);
  expect(eligibleTourRole("member")).toBe(true);
  expect(eligibleTourRole("guest")).toBe(false);
  expect(eligibleTourRole(undefined)).toBe(false);
  expect(tourPresentation(false, true, "online", true)).toBeUndefined();
  expect(tourPresentation(true, undefined, "online", true)).toBeUndefined();
  expect(tourPresentation(true, false, "online", true)).toBeUndefined();
  expect(tourPresentation(true, true, "online", true)).toEqual({ online: true });
  expect(tourPresentation(true, true, "offline", true)).toEqual({ online: false });
  expect(tourPresentation(true, true, "online", false)).toEqual({ online: false });
});

it("checks tour state only for an admitted operation and a current non-guest", async () => {
  const role = vi.fn(async () => "guest");
  const state = vi.fn<() => Promise<unknown>>(async () => ({ tour: true }));
  await expect(readPendingTour(false, role, state)).resolves.toBe(false);
  expect(role).not.toHaveBeenCalled();
  await expect(readPendingTour(true, role, state)).resolves.toBe(false);
  expect(state).not.toHaveBeenCalled();
  role.mockResolvedValue("member");
  await expect(readPendingTour(true, role, state)).resolves.toBe(true);
  for (const payload of [undefined, { tour: false }, { tour: "true" }]) {
    state.mockResolvedValueOnce(payload);
    await expect(readPendingTour(true, role, state)).resolves.toBe(false);
  }
});
