import { expect, it, vi } from "vitest";
import { browserAuth } from "../../modules/browser-auth";
import { anchoredSecurityBrowser } from "./browser";

vi.mock("../../modules/browser-auth", () => ({
  browserAuth: {
    acquire: vi.fn(async () => "window"),
    start: vi.fn(async () => "closed"),
    cancelBrowser: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  },
}));

it.each([undefined, "pending-state"])("keeps the web browser session for normal account pages and step-up", async (state) => {
  const signal = new AbortController().signal;
  const url = "https://example.test/account/security";
  const redirect = "nibloft://oauth/callback";
  await anchoredSecurityBrowser(1)(signal, (browser) => browser.open(url, redirect, signal, state));
  expect(browserAuth.start).toHaveBeenLastCalledWith("window", url, redirect, false);
});
