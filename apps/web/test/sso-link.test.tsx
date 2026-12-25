import { t, type SsoLinkStatus } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { SsoLink } from "../src/components/SsoLink";
import { api } from "../src/lib/api";

vi.mock("../src/lib/api", () => ({ api: vi.fn() }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
const status: SsoLinkStatus = {
  provider: { label: "Example Provider", issuer: "https://provider.example.test", revision: "server-revision" },
  linked: false,
  localSession: true,
  twoFactor: true,
  review: null,
};

function render(data: SsoLinkStatus | null, returning = "") {
  const client = new QueryClient();
  client.setQueryData(["sso-link", "current-user"], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StaticRouter location={`/account/security${returning}`}>
        <SsoLink userId="current-user" />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

it("offers linking only when SSO is configured and the account has a local browser session", () => {
  expect(render(null)).toBe("");
  expect(render({ ...status, localSession: false })).toContain(t("sso.link.localSession"));
  const start = render(status);
  expect(start).toContain(t("sso.link.continue", { provider: status.provider.label }));
  expect(start).toContain(t("sso.link.code"));
  expect(start).not.toContain(t("sso.link.confirm"));
  expect(render({ ...status, linked: true })).toContain(t("sso.link.linked"));
  expect(api).not.toHaveBeenCalled();
});

it("shows the identity and an explicit confirmation after the provider return", () => {
  const review = render({
    ...status,
    review: { confirmation: "pending", issuer: status.provider.issuer, subject: "<provider-subject>", email: null, expiresAt: 30_000 },
  }, "?ssoLink=review");
  expect(review).toContain(status.provider.issuer);
  expect(review).toContain("&lt;provider-subject&gt;");
  expect(review).toContain(t("sso.link.confirm"));
  expect(review).toContain(t("common.cancel"));
  expect(review).not.toContain(t("account.currentPassword"));
  expect(render(status, "?ssoLink=review")).toContain(t("sso.link.expired"));
  expect(api).not.toHaveBeenCalled();
});
