import { type Branding, type PublicUser, t } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const instance: Branding = { name: "Nibloft", logoUrl: null, customName: false };
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === "admin" ? { appName: instance.customName ? instance.name : "" } : instance,
  }),
  useQueryClient: () => ({}),
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "a", name: "Amara Osei", avatarUrl: "/avatar" } }) }));
vi.mock("../src/lib/session-actions", () => ({ signOut: vi.fn() }));
vi.mock("../src/components/SidebarLayout", () => ({ useCloseSidebar: () => vi.fn() }));
vi.mock("../src/components/UpdateNotice", () => ({ useUpdateStatus: () => ({}) }));
vi.mock("../src/pages/SyncPage", () => ({ syncErrorText: () => "Check sync" }));

const saved = new Map<string, string>();
beforeEach(() => {
  saved.clear();
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function footer(id: string) {
  const { SidebarFooter } = await import("../src/components/SidebarFooter");
  const user = { id, name: "Amara Osei", avatarUrl: "/avatar", role: "member" } as PublicUser;
  return renderToStaticMarkup(
    <MemoryRouter>
      <SidebarFooter user={user} showTrash syncLinks={[{ lastError: "offline" } as import("../src/pages/SyncPage").SyncLink]} />
    </MemoryRouter>,
  );
}

it("keeps the mark inside the account button, persists per account across reloads and preserves actions and warnings", async () => {
  const on = await footer("a");
  expect(on).toMatch(/<button [^>]*aria-label="Amara Osei · My account · Check sync · Nibloft"[^>]*>.*data-sidebar-brand.*src="\/favicon.svg".*<\/button>/);
  expect(on).not.toContain('href="/"');
  const { setSidebarBranding } = await import("../src/lib/sidebarBranding");
  setSidebarBranding("a", false);
  expect(await footer("a")).not.toContain("data-sidebar-brand");
  expect(await footer("b")).toContain("data-sidebar-brand");
  vi.resetModules();
  const off = await footer("a");
  expect(off).not.toContain("Nibloft");
  for (const fragment of ['src="/avatar"', "Amara Osei", "Check sync", 'href="/account"', 'href="/sync"', 'href="/trash"', t("auth.logout")]) {
    expect(off).toContain(fragment);
  }
  (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", true);
  expect(await footer("a")).toContain("data-sidebar-brand");
  expect(saved.size).toBe(0);
});

it("uses the instance name and logo, retaining attribution even with browser storage blocked and branding hidden", async () => {
  vi.stubGlobal("localStorage", undefined);
  const original = { ...instance };
  try {
    Object.assign(instance, { customName: true, name: "Study & Co", logoUrl: "/api/branding/logo?v=abcd" });
    const on = await footer("a");
    expect(on).toContain("Study &amp; Co");
    expect(on).toContain('src="/api/branding/logo?v=abcd"');
    expect(on).toContain(t("branding.poweredBy"));
    (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", false);
    const off = await footer("a");
    expect(off).not.toMatch(/Study|data-sidebar-brand|branding\/logo/);
    expect(off).toContain(t("branding.poweredBy"));
    expect(await footer("b")).toContain("Study &amp; Co");
  } finally {
    Object.assign(instance, original);
  }
});

it.each([
  { appName: "", logoUrl: null },
  { appName: "Study & Co", logoUrl: null },
  { appName: "", logoUrl: "/api/branding/logo?v=abcd" },
  { appName: "Study & Co", logoUrl: "/api/branding/logo?v=abcd" },
])("previews the compact account row and sign-in card for $appName and $logoUrl", async ({ appName, logoUrl }) => {
  const original = { ...instance };
  try {
    Object.assign(instance, { customName: !!appName, name: appName || "Nibloft", logoUrl });
    (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", false);
    const { BrandingAdmin } = await import("../src/pages/BrandingAdmin");
    const preview = renderToStaticMarkup(<BrandingAdmin />).split("data-branding-preview")[1]!;
    const [row, card] = preview.split("data-branding-sign-in");
    expect(row).toMatch(/src="\/avatar".*Amara Osei.*data-sidebar-brand/);
    expect(row).not.toContain(t("branding.poweredBy"));
    for (const section of [row, card]) {
      expect(section).toContain(`src="${logoUrl ?? "/favicon.svg"}"`);
      expect(section).toContain(appName ? "Study &amp; Co" : "Nibloft");
    }
    expect(card).toContain(t("branding.poweredBy"));
    expect(preview).not.toContain("<button");
  } finally {
    Object.assign(instance, original);
  }
});
