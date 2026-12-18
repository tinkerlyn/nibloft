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
const update = { available: true, dismissed: false, latest: { version: "9.9.9" } };
vi.mock("../src/components/UpdateNotice", () => ({ useUpdateStatus: (admin: boolean) => ({ data: admin ? update : undefined }) }));
const updateWarning = () => t("update.available", { version: "9.9.9" });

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

async function footer(id: string, role: PublicUser["role"] = "member") {
  const { SidebarFooter } = await import("../src/components/SidebarFooter");
  const user = { id, name: "Amara Osei", avatarUrl: "/avatar", role } as PublicUser;
  return renderToStaticMarkup(
    <MemoryRouter>
      <SidebarFooter user={user} showTrash />
    </MemoryRouter>,
  );
}

/** What the app shell puts at the top of the sidebar: the header, unless this account hid it in this browser. */
async function header(id: string) {
  const { SidebarBrand } = await import("../src/components/SidebarBrand");
  const { useSidebarBranding } = await import("../src/lib/sidebarBranding");
  function Slot() {
    return useSidebarBranding(id) ? <SidebarBrand /> : null;
  }
  return renderToStaticMarkup(
    <MemoryRouter>
      <Slot />
    </MemoryRouter>,
  );
}

it("puts the logo and the name side by side in a header above the shortcuts, and only the person in the account button", async () => {
  const head = await header("a");
  expect(head).toMatch(/<a [^>]*href="\/"[^>]*>.*data-sidebar-brand.*<img [^>]*src="\/favicon.svg"[^>]*size-8.*>Nibloft<\/span>/);
  expect(head).toContain("data-sidebar-brand-header");
  const account = await footer("a");
  expect(account).toMatch(/<button [^>]*aria-label="Amara Osei · My account"[^>]*>.*src="\/avatar".*Amara Osei.*<\/button>/);
  expect(account).not.toMatch(/data-sidebar-brand|favicon|Nibloft/);
  expect(account).not.toContain('href="/"');
});

it("keeps the header a plain link to Home: pointer and focus ring, but no card on hover, press or at rest", async () => {
  const link = (await header("a")).match(/<a [^>]*href="\/"[^>]*>/)![0];
  expect(link).toContain("cursor-pointer");
  expect(link).toContain("focus-visible:outline-2");
  expect(link).not.toMatch(/(?:hover|active|focus):(?:bg|border|shadow|ring)|(?:^|[\s"])(?:bg|border|shadow|ring)-/);
});

it("hides the header per account in this browser, persisted across reloads, and keeps the account menu's actions and warnings", async () => {
  const { setSidebarBranding } = await import("../src/lib/sidebarBranding");
  setSidebarBranding("a", false);
  expect(await header("a")).toBe("");
  expect(saved.get("nibloft-sidebar-branding:a")).toBe("0");
  expect(await header("b")).toContain("data-sidebar-brand");
  vi.resetModules();
  expect(await header("a")).toBe("");
  const off = await footer("a", "admin");
  expect(off).toContain(`aria-label="Amara Osei · My account · ${updateWarning()}"`);
  for (const fragment of ['src="/avatar"', "Amara Osei", updateWarning(), 'href="/account"', 'href="/admin"', 'href="/trash"', t("auth.logout")]) {
    expect(off).toContain(fragment);
  }
  (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", true);
  expect(await header("a")).toContain("data-sidebar-brand");
  expect(saved.size).toBe(0);
});

it("uses the instance name and logo, retaining attribution even with browser storage blocked and the header hidden", async () => {
  vi.stubGlobal("localStorage", undefined);
  const original = { ...instance };
  try {
    Object.assign(instance, { customName: true, name: "Study & Co", logoUrl: "/api/branding/logo?v=abcd" });
    const on = await header("a");
    expect(on).toContain("Study &amp; Co");
    expect(on).toContain('src="/api/branding/logo?v=abcd"');
    expect(await footer("a")).toContain(t("branding.poweredBy"));
    (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", false);
    expect(await header("a")).toBe("");
    const off = await footer("a");
    expect(off).not.toMatch(/Study|data-sidebar-brand|branding\/logo/);
    expect(off).toContain(t("branding.poweredBy"));
    expect(await header("b")).toContain("Study &amp; Co");
  } finally {
    Object.assign(instance, original);
  }
});

it.each([
  { appName: "", logoUrl: null },
  { appName: "Study & Co", logoUrl: null },
  { appName: "", logoUrl: "/api/branding/logo?v=abcd" },
  { appName: "Study & Co", logoUrl: "/api/branding/logo?v=abcd" },
])("previews the header above the account row and the sign-in card for $appName and $logoUrl", async ({ appName, logoUrl }) => {
  const original = { ...instance };
  try {
    Object.assign(instance, { customName: !!appName, name: appName || "Nibloft", logoUrl });
    (await import("../src/lib/sidebarBranding")).setSidebarBranding("a", false);
    const { BrandingAdmin } = await import("../src/pages/BrandingAdmin");
    const preview = renderToStaticMarkup(<BrandingAdmin />).split("data-branding-preview")[1]!;
    const [row, card] = preview.split("data-branding-sign-in");
    expect(row).toMatch(/data-sidebar-brand.*src="\/avatar".*Amara Osei/);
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
