import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type ButtonConfig } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ButtonEditor } from "../src/buttons/ButtonEditor";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", role: "member" } }), getSessionUser: () => ({ id: "alice" }) }));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy: () => ({ features: {} }) }));

const config: ButtonConfig = {
  label: "Suggest",
  color: "default",
  form: { title: "An idea?", fields: [{ id: "f1", label: "Idea", type: "text", required: true }] },
  steps: [],
} as unknown as ButtonConfig;

function render(formsOff?: boolean) {
  const link = { token: "token", url: "https://example.test/f/token", hasPassword: false, expiresAt: null, expired: false, stale: false, canRepublish: true };
  const client = new QueryClient();
  client.setQueryData(["button-public-link", "page", "button"], { ...link, formsOff });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ButtonEditor
        initial={config}
        rowDatabaseId={null}
        pageId="page"
        defaultLabel="Button"
        publicSource={{ workspaceId: "space", pageId: "page", blockId: "button" }}
        onSave={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
}

it("doesn't offer the link of a form nobody can fill in, as the space it writes to turned forms off", () => {
  const off = render(true);
  expect(off).toContain(t("policy.publicFormsOff"));
  expect(off).toContain(t("button.publicRemove"));
  expect(off).not.toContain("data-public-form-url");
  // Older servers don't say.
  for (const html of [render(false), render()]) {
    expect(html).not.toContain(t("policy.publicFormsOff"));
    expect(html).toContain("data-public-form-url");
  }
});
