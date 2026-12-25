import { LOCALES, setLocaleResolver, tIn, type SetupStatus } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SetupAssistantCard, SetupAssistantPage } from "../src/pages/SetupAssistant";

// The page's own language module needs a browser; the tests choose the language themselves.
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

const HOST = "ai.example.test";
const status = (provider?: string): SetupStatus => ({
  appUrl: "https://notes.example.test",
  passkeys: true,
  filesBucket: null,
  mail: false,
  sso: null,
  backups: false,
  plugins: { enabled: 0, total: 1 },
  assistant: { installed: true, enabled: false, provider },
  members: 1,
  invitations: 0,
  allowGuests: true,
});

/** The step's page as text, with the server's answer, or while it is still awaited. */
function show(step: string, answer?: SetupStatus) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  if (answer) client.setQueryData(["admin", "setup"], answer);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/admin/setup?step=${step}`]}>
        <SetupAssistantPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'");
}

afterEach(() => setLocaleResolver(() => "en"));

it.each(LOCALES)("asks for a key only when the server has no AI provider of its own (%s)", (locale) => {
  setLocaleResolver(() => locale);
  const own = tIn(locale, "setupWizard.assistant.intro");
  const provided = tIn(locale, "setupWizard.assistant.introProvider", { host: HOST });
  expect(provided).toContain(HOST);
  expect(provided).toContain("AI_PROVIDER_");
  expect(provided).not.toMatch(/Anthropic|Ollama/);

  expect(show("assistant", status())).toContain(own);
  expect(show("assistant", status())).not.toContain("AI_PROVIDER_");
  expect(show("assistant", status(HOST))).toContain(provided);
  expect(show("assistant", status(HOST))).not.toContain(own);
});

it("doesn't ask for a key before the server has answered", () => {
  const waiting = show("assistant");
  expect(waiting).toContain(tIn("en", "setupWizard.assistant.title"));
  expect(waiting).not.toContain(tIn("en", "setupWizard.assistant.intro"));
  // The other steps don't depend on the answer.
  expect(show("mail")).toContain(tIn("en", "setupWizard.mail.intro"));
});

it("gives the notice about finishing the setup a line of its own on a phone, not a sliver beside its button", () => {
  const client = new QueryClient();
  client.setQueryData(["onboarding"], { setup: true });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SetupAssistantCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(html).toContain("data-setup-card");
  expect(html).toMatch(/<div class="min-w-48 flex-1[^"]*"><p class="font-semibold">/);
});
