import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DESKTOP_CLIENT_ID, t, type Branding, type NibloftDesktopBridge } from "@nibloft/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserSignInAvailable, browserSignInMessage, cancelBrowserSignIn, signInWithBrowser } from "../src/lib/desktop";
import { LoginPage } from "../src/pages/LoginPage";
import { OauthAuthorizePage } from "../src/pages/OauthAuthorizePage";

const branding = vi.hoisted(() => ({ current: { name: "Nibloft", customName: false, logoUrl: null } as Branding }));
vi.mock("../src/lib/branding", () => ({
  BrandLogo: () => null,
  useBranding: () => branding.current,
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { email: "owner@example.test" }, refresh: async () => {} }) }));
vi.mock("../src/lib/session-actions", () => ({ signOut: vi.fn() }));
vi.mock("../src/lib/queries", () => ({ useWorkspaces: () => ({ data: [] }) }));
vi.mock("../src/lib/offline", () => ({ hasExpiredOfflineSession: () => false }));

const CHALLENGE = "A".repeat(43);

function desktopParams(extra: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: DESKTOP_CLIENT_ID,
    redirect_uri: "http://127.0.0.1:53682/callback",
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: CHALLENGE,
    state: "desktop-state",
    device_name: "Work laptop",
    platform: "darwin",
    app_version: "0.3.0",
    ...extra,
  });
}

function render(url: string, element: Parameters<typeof createElement>[0], setup?: unknown) {
  const client = new QueryClient();
  if (setup) client.setQueryData(["setup-status"], setup);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client, children: createElement(MemoryRouter, { initialEntries: [url] }, createElement(element)) }),
  );
}

function bridge(extra: Partial<NibloftDesktopBridge> = {}): NibloftDesktopBridge {
  return {
    platform: "darwin",
    appVersion: "0.3.0",
    getUpdateState: vi.fn(),
    onUpdateState: vi.fn(() => () => {}),
    checkForUpdate: vi.fn(),
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(),
    ...extra,
  } as unknown as NibloftDesktopBridge;
}

afterEach(() => {
  vi.unstubAllGlobals();
  branding.current = { name: "Nibloft", customName: false, logoUrl: null };
});

it.each([false, true])("shows the origin and literal sign-in message with a decorative accent (desktop: %s)", (desktop) => {
  vi.stubGlobal("window", {
    location: { origin: "https://notes.example.test" },
    ...(desktop && { nibloftDesktop: bridge({ signInWithBrowser: vi.fn() }) }),
  });
  branding.current = { ...branding.current, name: "Studio", customName: true, accentColor: "#2458a6", signInMessage: "<b>Welcome</b> https://example.test/" };
  const markup = render("/login", LoginPage, { mail: true, passkeys: null, sso: { label: "Provider", passwordLogin: true } });
  expect(markup).toContain('style="background-color:#2458a6"');
  expect(markup).toMatch(/aria-hidden="true" class="[^"]*forced-colors:hidden[^"]*"[^>]*data-sign-in-accent/);
  expect(markup).toContain("https://notes.example.test");
  expect(markup).toContain("&lt;b&gt;Welcome&lt;/b&gt; https://example.test/");
  expect(markup).not.toContain('href="https://example.test/');
  expect(markup).toContain('type="password"');
  expect(markup).toContain('href="/forgot"');
  expect(markup).toContain(t("branding.poweredBy"));
  expect(markup).toContain(desktop ? "data-sso-browser" : 'href="/api/auth/sso/start?next=%2F"');
});

it("keeps the existing sign-in appearance when the optional metadata is missing or invalid", () => {
  vi.stubGlobal("window", {});
  expect(render("/login", LoginPage)).not.toContain("data-sign-in-branding");
  branding.current = { ...branding.current, accentColor: "url(https://example.test/)", signInMessage: "hello\nworld" };
  expect(render("/login", LoginPage)).not.toContain("data-sign-in-branding");
});

describe("the desktop app's approval page", () => {
  it("always asks, with the account, the computer and the warning", () => {
    const markup = render("/oauth/authorize?" + desktopParams(), OauthAuthorizePage);
    expect(markup).toContain("data-oauth-desktop-form");
    expect(markup).toContain(t("oauth.desktop.title", { name: "Nibloft" }));
    expect(markup).toContain("owner@example.test");
    expect(markup).toContain("Work laptop");
    expect(markup).toContain(t("oauth.desktop.warning"));
    expect(markup).toContain(t("oauth.desktop.continue"));
    expect(markup).toContain(t("oauth.desktop.cancel"));
    expect(markup).toContain(t("oauth.desktop.notYou"));
    // The return address on this computer isn't shown, and nothing else of the iPad's or other apps' pages.
    expect(markup).not.toContain("127.0.0.1");
    expect(markup).not.toContain("data-oauth-mobile-form");
    expect(markup).not.toContain(t("oauth.thirdPartyApp"));
  });

  it.each([
    ["localhost", { redirect_uri: "http://localhost:53682/callback" }],
    ["https", { redirect_uri: "https://127.0.0.1:53682/callback" }],
    ["another path", { redirect_uri: "http://127.0.0.1:53682/evil" }],
    ["a query", { redirect_uri: "http://127.0.0.1:53682/callback?x=1" }],
    ["a low port", { redirect_uri: "http://127.0.0.1:80/callback" }],
    ["another site", { redirect_uri: "https://evil.example/callback" }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["no state", { state: "" }],
    ["no device name", { device_name: "" }],
  ])("refuses a request with %s", (_name, extra) => {
    const markup = render("/oauth/authorize?" + desktopParams(extra), OauthAuthorizePage);
    expect(markup).toContain("data-oauth-invalid");
    expect(markup).not.toContain("data-oauth-desktop-form");
  });

  it("refuses repeated parameters", () => {
    const params = desktopParams();
    params.append("redirect_uri", "http://127.0.0.1:1234/callback");
    expect(render("/oauth/authorize?" + params, OauthAuthorizePage)).toContain("data-oauth-invalid");
    const state = desktopParams();
    state.append("state", "other");
    expect(render("/oauth/authorize?" + state, OauthAuthorizePage)).toContain("data-oauth-invalid");
  });
});

describe("the sign-in page in the desktop app", () => {
  const sso = { sso: { label: "Google", passwordLogin: true }, passkeys: null };

  it("sends single sign-on through the browser in apps that can", () => {
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: vi.fn(), cancelBrowserSignIn: vi.fn() }) });
    const markup = render("/login", LoginPage, sso);
    expect(markup).toContain("data-sso-browser");
    expect(markup).not.toContain("/api/auth/sso/start");
    expect(markup).toContain(t("login.browser.link"));
    // Password sign-in stays in the window.
    expect(markup).toContain('type="password"');
  });

  it("offers the browser even without single sign-on", () => {
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: vi.fn() }) });
    const markup = render("/login", LoginPage, { sso: null, passkeys: null });
    expect(markup).toContain(t("login.browser.link"));
    expect(markup).toContain('type="password"');
  });

  it("keeps the old in-window flow for older desktop apps and in browsers", () => {
    vi.stubGlobal("window", { nibloftDesktop: bridge() });
    let markup = render("/login", LoginPage, sso);
    expect(markup).toContain('href="/api/auth/sso/start?next=%2F"');
    expect(markup).not.toContain("data-sso-browser");
    expect(markup).not.toContain(t("login.browser.link"));
    vi.stubGlobal("window", {});
    markup = render("/login", LoginPage, sso);
    expect(markup).toContain('href="/api/auth/sso/start?next=%2F"');
    expect(markup).not.toContain(t("login.browser.link"));
  });
});

describe("the bridge calls", () => {
  it("feature-tests the method, not the bridge", () => {
    vi.stubGlobal("window", {});
    expect(browserSignInAvailable()).toBe(false);
    vi.stubGlobal("window", { nibloftDesktop: bridge() });
    expect(browserSignInAvailable()).toBe(false);
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: "yes" as never }) });
    expect(browserSignInAvailable()).toBe(false);
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: vi.fn() }) });
    expect(browserSignInAvailable()).toBe(true);
  });

  it("passes next, and turns a failure of the bridge into failed", async () => {
    const start = vi.fn(async () => ({ ok: true }) as const);
    const cancel = vi.fn();
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: start, cancelBrowserSignIn: cancel }) });
    expect(await signInWithBrowser("/page/1")).toEqual({ ok: true });
    expect(start).toHaveBeenCalledWith({ next: "/page/1" });
    cancelBrowserSignIn();
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.stubGlobal("window", { nibloftDesktop: bridge({ signInWithBrowser: vi.fn(async () => Promise.reject(new Error("Refused"))) }) });
    expect(await signInWithBrowser("/")).toEqual({ ok: false, code: "failed" });
    vi.stubGlobal("window", { nibloftDesktop: bridge() });
    expect(await signInWithBrowser("/")).toEqual({ ok: false, code: "failed" });
    expect(() => cancelBrowserSignIn()).not.toThrow();
  });

  it("words each outcome", () => {
    expect(browserSignInMessage({ ok: true })).toBeNull();
    expect(browserSignInMessage({ ok: false, code: "cancelled" })).toBeNull();
    expect(browserSignInMessage({ ok: false, code: "timeout" })).toBe(t("login.browser.timeout"));
    expect(browserSignInMessage({ ok: false, code: "denied" })).toBe(t("login.browser.denied"));
    expect(browserSignInMessage({ ok: false, code: "busy" })).toBe(t("login.browser.busy"));
    expect(browserSignInMessage({ ok: false, code: "failed" })).toBe(t("login.browser.failed"));
  });
});
