import { t } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { keys } from "../src/lib/queries";
import { PagePage } from "../src/pages/PagePage";

vi.mock("../src/lib/branding", () => ({}));
// A static rendering has no store to subscribe to: each is read as it stands.
vi.mock("react", async (original) => ({ ...(await original<object>()), useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }), getSessionUser: () => null, sessionStamp: () => "me" }));
vi.mock("../src/plugins/registry", () => ({ useAppPluginsVersion: () => 0, usePluginPropertyTypes: () => [], usePlugins: () => ({ data: [] }) }));

/** The page at /page/unseen, when asking for it failed like this and nothing of it is on the device. */
async function open(failure: ApiError) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  await client.prefetchQuery({ queryKey: keys.page("unseen"), queryFn: () => Promise.reject(failure) });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/page/unseen"]}>
        <Routes>
          <Route path="/page/:id" element={<PagePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const escaped = (text: string) => renderToStaticMarkup(<>{text}</>);

it("says that a page never opened here isn't available offline, not that it doesn't exist", async () => {
  const html = await open(new ApiError(0, "offline", t("offline.unavailable")));
  expect(html).toContain(escaped(t("page.offline")));
  expect(html).toContain(escaped(t("page.offlineHelp")));
  expect(html).toContain(escaped(t("surfaceSync.retry")));
  expect(html).not.toContain(escaped(t("page.notFound")));
});

it.each([403, 404])("says that the page isn't found when the server answers %i", async (status) => {
  const html = await open(new ApiError(status, "not_found", "No"));
  expect(html).toContain(escaped(t("page.notFound")));
  expect(html).not.toContain(escaped(t("page.offline")));
});
