import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MOBILE_CLIENT_ID, t } from "@nibloft/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { OauthAuthorizePage } from "../src/pages/OauthAuthorizePage";

vi.mock("../src/lib/branding", () => ({
  BrandLogo: () => null,
  useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }),
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { email: "owner@example.test" } }) }));
vi.mock("../src/lib/session-actions", () => ({ signOut: vi.fn() }));
vi.mock("../src/lib/queries", () => ({ useWorkspaces: () => ({ data: [] }) }));

const officialName = "Nibloft for iPad";

function renderConsent(clientId: string, name: string, redirectUri: string) {
  const official = clientId === MOBILE_CLIENT_ID;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: "A".repeat(43),
    state: "consent-test",
    device_name: "Test iPad",
  });
  const client = new QueryClient();
  client.setQueryData(official ? ["oauth-mobile-client", redirectUri] : ["oauth-client", clientId, redirectUri], {
    name,
    redirectHost: new URL(redirectUri).host,
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(MemoryRouter, { initialEntries: ["/oauth/authorize?" + params] }, createElement(OauthAuthorizePage)),
    }),
  );
}

describe("OAuth consent identity", () => {
  it("uses the official device approval only for the preconfigured client ID", () => {
    const markup = renderConsent(MOBILE_CLIENT_ID, officialName, "https://nibloft.com/ipad/callback");
    expect(markup).toContain(t("oauth.title", { name: officialName }));
    expect(markup).toContain("data-oauth-mobile-form");
    expect(markup).not.toContain(t("oauth.thirdPartyApp"));
  });

  it.each([officialName, "Nіbloft for iPad", "Nibloft fоr iPad", "Nibl0ft for iPad", "iPad Nibloft", "Nibloft for iPhone"])(
    "labels dynamic client %s as third-party and shows its callback host",
    (name) => {
      const host = "agent.example.test:8443";
      const markup = renderConsent("dynamic-client-id", name, `https://${host}/callback`);
      expect(markup).toContain(t("oauth.thirdPartyApp"));
      expect(markup).toContain(t("oauth.redirect", { host }));
      expect(markup).toContain(name);
      expect(markup).not.toContain("data-oauth-mobile-form");
    },
  );
});
