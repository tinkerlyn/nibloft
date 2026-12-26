import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type InstanceSettings } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { SectionErrorBoundary } from "../src/components/SectionErrorBoundary";
import { SettingsLayout } from "../src/components/SettingsLayout";
import { api } from "../src/lib/api";
import { capabilitiesKey } from "../src/lib/capabilities";
import { PageTypesAdmin } from "../src/pages/PageTypesAdmin";
import { expand, text } from "./machineKeysTree";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/api")>()), api: vi.fn() }));

const settings = { auditRetentionDays: 365, pageTypes: { file: true } } as unknown as InstanceSettings;
beforeEach(() => void vi.mocked(api).mockReset());

/** A section as React leaves it after an error in what it shows (the tests run without a DOM to do it in). */
function failed(error: unknown) {
  const boundary = new SectionErrorBoundary({ children: "the section", resetOn: "activity" });
  boundary.state = { ...boundary.state, ...SectionErrorBoundary.getDerivedStateFromError(error) };
  return boundary;
}

it("a section that can't be drawn says so in its place", () => {
  expect(new SectionErrorBoundary({ children: "the section", resetOn: "activity" }).render()).toBe("the section");
  const shown = text(expand(failed(new TypeError("undefined is not an object")).render()));
  expect(shown).toContain(t("settings.sectionFailed"));
  expect(shown).toContain(t("offline.reload"));
});

it("opening another section tries again", () => {
  const { state } = failed(new Error("broken"));
  expect(SectionErrorBoundary.getDerivedStateFromProps({ children: null, resetOn: "activity" }, state)).toBeNull();
  expect(SectionErrorBoundary.getDerivedStateFromProps({ children: null, resetOn: "users" }, state)).toMatchObject({ failed: false, resetOn: "users" });
});

it("a file that fails to load is left to the boundary that reloads the tab", () => {
  const error = new TypeError("Failed to fetch dynamically imported module: https://example.test/assets/x.js");
  expect(() => failed(error).render()).toThrow(error);
});

it("the settings areas put each section behind the boundary, apart from the menu", () => {
  const drawn = vi.spyOn(SectionErrorBoundary.prototype, "render").mockReturnValue("boundary");
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <SettingsLayout
        title="Administration"
        base="/admin"
        sections={[{ id: "activity", icon: "x", label: () => "Activity" }]}
        current="activity"
        navLabel="Menu"
      >
        <p>content</p>
      </SettingsLayout>
    </MemoryRouter>,
  );
  drawn.mockRestore();
  expect(html).toContain("Activity");
  expect(html).toContain("boundary");
  expect(html).not.toContain("content");
});

it("page types reads the settings the other sections left in the cache", () => {
  const client = new QueryClient();
  client.setQueryData(["admin", "settings"], settings);
  client.setQueryData(capabilitiesKey, { supported: ["file"], creatable: ["file"] });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PageTypesAdmin />
    </QueryClientProvider>,
  );
  expect(html).toMatch(/role="switch"[^>]*checked/);
});

it("page types leaves the settings in the cache as the other sections read them", async () => {
  vi.mocked(api).mockResolvedValue({ settings });
  const client = new QueryClient();
  client.setQueryData(capabilitiesKey, { supported: ["file"], creatable: ["file"] });
  const seen: { queryFn?: unknown }[] = [];
  const watch = vi.spyOn(client, "defaultQueryOptions");
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PageTypesAdmin />
    </QueryClientProvider>,
  );
  for (const [options] of watch.mock.calls) if (JSON.stringify(options.queryKey) === '["admin","settings"]') seen.push(options);
  expect(await (seen[0]!.queryFn as () => Promise<unknown>)()).toEqual(settings);
});
