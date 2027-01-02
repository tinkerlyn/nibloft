// Where somebody is once they used an invitation: on the page they were invited to, without the start page in between.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setLocaleResolver } from "@nibloft/shared";
import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { preloadPlace } from "../src/lib/screens";
import type { TinyNode } from "./tinyDom";

const at = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  Object.assign(window, { location: { pathname: "/invite/some-token" } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { user: null as { id: string; role: string } | null, accepted: {} as object, tell: new Set<() => void>() };
});
vi.mock("../src/lib/session", () => ({
  useSession: () => ({
    user: useSyncExternalStore(
      (changed) => (at.tell.add(changed), () => at.tell.delete(changed)),
      () => at.user,
    ),
    loading: false,
    needsSetup: false,
    signingOut: false,
    // Asks the server. Then somebody is signed in, and the app draws other places.
    refresh: async () => {
      await new Promise((done) => setTimeout(done, 15));
      at.user = { id: "gina", role: "guest" };
      at.tell.forEach((changed) => changed());
    },
  }),
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string) =>
    path.endsWith("/accept") ? at.accepted : path.startsWith("/invitations/") ? { email: "gina@example.test", guest: true, pageTitle: "Website" } : {},
}));
vi.mock("../src/lib/offline-authorization", async (original) => ({ ...(await original<object>()), accountAuthorization: () => "active" }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }), BrandLogo: () => null }));
vi.mock("../src/lib/i18n", () => ({ setLocale: async () => {}, loadLocale: () => {}, applyLocale: () => {} }));
vi.mock("../src/places", async () => {
  const { Outlet } = await import("react-router-dom");
  const nothing = () => null;
  return Object.fromEntries([
    ["AppShell", () => <Outlet />],
    ...[
      "PageSkeleton",
      "HomePage",
      "GuestHomePage",
      "PagePage",
      "FilePage",
      "WorkspacePage",
      "TrashPage",
      "LibraryPage",
      "InboxPage",
      "TasksPage",
      "CapturePage",
    ].map((name) => [name, nothing]),
  ]);
});

setLocaleResolver(() => "en");
let root: Root;
let shown: TinyNode;
const been: string[] = [];
function Been() {
  const { pathname } = useLocation();
  useEffect(() => void been.push(pathname), [pathname]);
  return null;
}
beforeEach(async () => {
  Object.assign(at, { user: null, accepted: {} });
  been.length = 0;
  await preloadPlace("/");
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

async function acceptInvitation() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/invite/some-token"]}>
          <Been />
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const settle = async () => {
    for (let step = 0; step < 8; step += 1) await act(() => new Promise((done) => setTimeout(done, 5)));
  };
  await settle();
  const form = shown.all().find((node) => node.nodeName.toLowerCase() === "form")!;
  const key = Object.keys(form).find((name) => name.startsWith("__reactProps"))!;
  // Not waited for: in a browser the app is drawn in between, too.
  await act(async () => void (form as unknown as Record<string, { onSubmit: (event: unknown) => void }>)[key]!.onSubmit({ preventDefault() {} }));
  await settle();
}

it("is the page that was shared", async () => {
  at.accepted = { pageId: "website" };
  await acceptInvitation();
  expect(been).toEqual(["/invite/some-token", "/page/website"]);
});

it("is the start page where the server names none", async () => {
  await acceptInvitation();
  expect(been).toEqual(["/invite/some-token", "/"]);
});
