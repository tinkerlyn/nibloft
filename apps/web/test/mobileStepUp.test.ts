import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_LOCALE, LOCALES, setLocaleResolver, t, type MobileStepUpActionClass } from "@nibloft/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { MobileStepUpPage } from "../src/pages/MobileStepUpPage";

vi.mock("../src/pages/LoginPage", () => ({ LoginPage: () => null }));
vi.mock("../src/lib/branding", () => ({
  BrandLogo: () => null,
  useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }),
}));

function render(actionClass?: MobileStepUpActionClass, complete = false, effect?: string) {
  const flow = "fixture-flow";
  const client = new QueryClient();
  if (actionClass) client.setQueryData(["mobile-step-up", flow], { actionClass, deviceName: "<iPad> of Avery", effect });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(
        MemoryRouter,
        {
          initialEntries: [`/oauth/mobile-step-up?flow=${flow}${complete ? "&complete=1" : ""}`],
        },
        createElement(MobileStepUpPage),
      ),
    }),
  );
}

afterEach(() => setLocaleResolver(() => DEFAULT_LOCALE));

it.each(LOCALES)("shows the recorded iPad, the exact action class, Approve and Cancel in %s", (locale) => {
  setLocaleResolver(() => locale);
  const actions = [
    ["account-security", "oauth.mobile.stepUpAccountSecurity"],
    ["account-deletion", "oauth.mobile.stepUpAccountDeletion"],
    ["administration-users", "oauth.mobile.stepUpAdministrationUsers"],
    ["administration-settings", "oauth.mobile.stepUpAdministrationSettings"],
  ] as const;
  for (const [actionClass, sentence] of actions) {
    const markup = render(actionClass);
    expect(markup).toContain("<bdi>&lt;iPad&gt; of Avery</bdi>");
    expect(markup).toContain(`<p>${t(sentence)}</p>`);
    expect(markup).toContain(t("oauth.mobile.stepUpApprove"));
    expect(markup).toContain(t("common.cancel"));
    for (const [other, otherSentence] of actions) if (other !== actionClass) expect(markup).not.toContain(t(otherSentence));
  }
});

it("keeps the same consent details and Cancel option after returning from SSO", () => {
  const markup = render("administration-settings", true);
  expect(markup).toContain(t("oauth.mobile.stepUpAdministrationSettings"));
  expect(markup).toContain(t("common.cancel"));
});

it.each(LOCALES)("shows the exact operator effect as text during the browser ceremony in %s", (locale) => {
  setLocaleResolver(() => locale);
  const effect = "Send mail through <relay.example>.";
  for (const complete of [false, true]) {
    const markup = render("administration-settings", complete, effect);
    expect(markup).toContain(t("oauth.mobile.stepUpOperatorRequest"));
    expect(markup).toContain('<p dir="auto">Send mail through &lt;relay.example&gt;.</p>');
    expect(markup).not.toContain(effect);
    expect(markup).not.toContain(t("oauth.mobile.stepUpAdministrationSettings"));
  }
});

it("does not offer approval while the registered device and action details are loading", () => {
  const markup = render();
  expect(markup).toContain(t("common.loading"));
  expect(markup).not.toContain(t("oauth.mobile.stepUpApprove"));
});
