import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PluginsAdmin } from "../src/pages/PluginsAdmin";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

it("names each switch after what it turns on, in no language of its own", () => {
  const client = new QueryClient();
  const plugin = { id: "map", name: "Map", description: "", version: "1.0.0", enabled: true, builtin: true, settings: [], values: {}, error: null };
  client.setQueryData(["admin", "plugins"], { plugins: [plugin], broken: [] });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PluginsAdmin />
    </QueryClientProvider>,
  );
  expect(/<input[^>]*role="switch"[^>]*>/.exec(html)![0]).toContain('aria-label="Map"');
});
