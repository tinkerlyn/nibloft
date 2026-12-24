import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type AuditEvent } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AuditLogAdmin } from "../src/pages/AuditLogAdmin";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

it("shows the full machine key name in the activity log", () => {
  const client = new QueryClient();
  const event: AuditEvent = {
    id: "event",
    createdAt: "2026-01-01T00:00:00.000Z",
    actor: null,
    action: "settings.changed",
    target: { type: "settings", id: "machine_keys:key", label: "machine-keys:Console: staging: EU" },
    details: null,
    ip: null,
  };
  client.setQueryData(["admin", "audit", { category: "", actorId: "", q: "", from: "", to: "" }], {
    pages: [{ events: [event], next: null }],
    pageParams: [""],
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AuditLogAdmin />
    </QueryClientProvider>,
  );
  expect(html).toContain(t("audit.section.machine-keys", { id: "Console: staging: EU" }));
});
