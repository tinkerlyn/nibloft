import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLocaleResolver, t } from "@nibloft/shared";
import { renderToString } from "react-dom/server.browser";
import { MemoryRouter, Outlet } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { preloadPlace } from "../src/lib/screens";

/** What the session says, and the code that is still on its way. */
const at = vi.hoisted(() => ({ user: null as { id: string; role: string } | null, loading: false, come: {} as Record<string, () => void> }));
const onItsWay = vi.hoisted(() => (name: string) => new Promise<void>((resolve) => void (at.come[name] = resolve)));

// There is no server rendering of the app: its stores are read as in the browser.
vi.mock("react", async (original) => ({ ...(await original<object>()), useSyncExternalStore: (_: unknown, read: () => unknown) => read() }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ ...at, needsSetup: false, signingOut: false }) }));
vi.mock("../src/lib/offline-authorization", async (original) => ({ ...(await original<object>()), accountAuthorization: () => "active" }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {}, loadLocale: () => {}, applyLocale: () => {} }));
vi.mock("../src/pages/LoginPage", () => ({ LoginPage: () => <p>the sign-in page</p> }));
vi.mock("../src/pages/OauthAuthorizePage", () => ({ OauthAuthorizePage: () => <p>the consent page</p> }));
vi.mock("../src/places", async () => {
  await onItsWay("places");
  const nothing = () => null;
  return {
    AppShell: () => (
      <main>
        the frame <Outlet />
      </main>
    ),
    PageSkeleton: () => <p>grey shapes</p>,
    HomePage: () => <p>the home page</p>,
    ...Object.fromEntries(
      ["GuestHomePage", "PagePage", "FilePage", "WorkspacePage", "TrashPage", "LibraryPage", "RemindersPage", "TasksPage", "CapturePage"].map((name) => [
        name,
        nothing,
      ]),
    ),
  };
});
vi.mock("../src/pages/GraphPage", async () => (await onItsWay("graph"), { GraphPage: () => <p>the graph</p> }));

setLocaleResolver(() => "en");
beforeEach(() => void Object.assign(at, { user: { id: "alice", role: "member" }, loading: false }));

/** The first thing drawn of the app at an address, as React would put it on screen: with the loading states of Suspense. */
const draw = (path: string) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
/** React's mark for a loading state shown in the place of something, which then stays for 300 ms. */
const HELD = "<!--$?-->";

// The code of the app comes during the second test, for good.
it("doesn't wait for the app where it isn't needed: signed out, and on the consent page of a connected app", () => {
  expect(draw("/oauth/authorize")).toContain("the consent page");
  at.user = null;
  expect(draw("/login")).toContain("the sign-in page");
});

it("shows no loading state while the session is read and the code comes, then the frame with the place asked for", async () => {
  const nothingYet = (html: string) => {
    for (const early of [HELD, t("common.loading"), "the frame", "grey shapes"]) expect(html).not.toContain(early);
    return html;
  };
  at.loading = true;
  const reading = nothingYet(draw("/graph"));
  at.loading = false;
  // The same on screen: nothing changes until the app is there.
  expect(nothingYet(draw("/graph"))).toBe(reading);

  const loaded = preloadPlace("/graph");
  await vi.waitFor(() => at.come.places!());
  await preloadPlace("/");
  expect(draw("/")).toContain("the home page");
  // The frame alone would show grey shapes in it, held as long.
  expect(nothingYet(draw("/graph"))).toBe(reading);

  await vi.waitFor(() => at.come.graph!());
  await loaded;
  const html = draw("/graph");
  expect(html).toContain("the frame");
  expect(html).toContain("the graph");
  expect(html).not.toContain(HELD);
});
