import { LOCALES, setLocaleResolver, t, tIn, type SsoMailboxStatus } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SsoMailbox } from "../src/components/SsoMailbox";
import { api } from "../src/lib/api";
import { isDesktopApp } from "../src/lib/desktop";

vi.mock("../src/lib/api", () => ({ api: vi.fn() }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/desktop", () => ({ isDesktopApp: vi.fn(() => false) }));

const status: SsoMailboxStatus = {
  provider: { label: "Example Provider", issuer: "https://provider.example.test", revision: "server-revision" },
  email: "jen@example.test",
  verified: false,
  mailEnabled: true,
  linkSent: false,
};
const names = { provider: status.provider.label, email: status.email };
/** As it stands in the markup. */
const shown = (text: string) => renderToStaticMarkup(<>{text}</>);

function render(data: SsoMailboxStatus | null, returning = "") {
  const client = new QueryClient();
  client.setQueryData(["sso-mailbox", "current-user"], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StaticRouter location={`/account/profile?confirmMailbox=1${returning}`}>
        <SsoMailbox userId="current-user" />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.mocked(isDesktopApp).mockReturnValue(false);
  vi.unstubAllGlobals();
  setLocaleResolver(() => "en");
});

it("offers a new sign-in only to an account with an SSO identity whose mailbox isn't proven", () => {
  expect(render(null)).toBe("");
  expect(render({ ...status, verified: true })).toBe("");
  const offer = render(status);
  expect(offer).toContain(shown(t("sso.mailbox.help", names)));
  expect(offer).toContain(shown(t("sso.mailbox.start", names)));
  expect(offer).not.toContain('type="password"');
  expect(api).not.toHaveBeenCalled();
});

it("says that the server can't send e-mail instead of offering it", () => {
  for (const locale of LOCALES) {
    setLocaleResolver(() => locale);
    const off = render({ ...status, mailEnabled: false });
    expect(off).toContain(shown(tIn(locale, "sso.mailbox.mailOff")));
    expect(off).not.toContain("<button");
  }
});

it("shows what became of the request after the provider's answer", () => {
  const sent = render({ ...status, linkSent: true });
  expect(sent).toContain(shown(t("sso.mailbox.sent", names)));
  expect(sent).toContain(shown(t("sso.mailbox.start", names)));
  for (const [reason, key] of [
    ["failed", "sso.mailbox.failed"],
    ["other_identity", "sso.mailbox.otherIdentity"],
    ["mail_failed", "sso.mailbox.mailFailed"],
  ] as const) {
    const failed = render({ ...status, linkSent: true }, `&mailbox=${reason}`);
    expect(failed).toContain(shown(t(key)));
    expect(failed).not.toContain(shown(t("sso.mailbox.sent", names)));
  }
  expect(render(status, "&mailbox=toString")).toBe(render(status));
});

it("sends the desktop app's window to the system browser", () => {
  vi.stubGlobal("window", { location: { origin: "https://nibloft.example.test" } });
  vi.mocked(isDesktopApp).mockReturnValue(true);
  const desktop = render(status);
  expect(desktop).toContain("https://nibloft.example.test/account/profile?confirmMailbox=1");
  expect(desktop).toContain(shown(t("sso.mailbox.openBrowser", names)));
  expect(desktop).not.toContain(shown(t("sso.mailbox.start", names)));
});
