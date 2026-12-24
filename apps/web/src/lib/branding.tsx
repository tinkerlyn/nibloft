import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_APP_NAME, setAppName, setWeekStart, t, type Branding } from "@nibloft/shared";

// The instance's own name and logo ("Administration › Branding"). The server writes them in the page (a meta tag),
// so that they are known before anything renders; the app then keeps them up to date from /api/branding.

const DEFAULT: Branding = { name: DEFAULT_APP_NAME, customName: false, logoUrl: null };
const DEFAULT_ICON = "/favicon.svg";

function fromPage(): Branding | null {
  const content = document.querySelector<HTMLMetaElement>('meta[name="nibloft-branding"]')?.content;
  if (!content) return null;
  try {
    const b = JSON.parse(content) as Branding;
    return typeof b?.name === "string" ? b : null;
  } catch {
    return null;
  }
}

let current: Branding = fromPage() ?? DEFAULT;
setAppName(current.customName ? current.name : null);
setWeekStart(current.weekStart);

/** The name and logo as known now (before the first answer of /api/branding, those of the page). */
export const brandingNow = () => current;

function setLink(rel: string, href: string, type?: string) {
  let link = document.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!link) {
    link = document.createElement("link");
    link.rel = rel;
    document.head.appendChild(link);
  }
  link.href = href;
  if (type) link.type = type;
  else link.removeAttribute("type");
}

/** Shows a name and logo everywhere: texts (through t()), the browser tab, its icon. */
function applyBranding(b: Branding) {
  const before = current;
  current = b;
  setAppName(b.customName ? b.name : null);
  setWeekStart(b.weekStart);
  if (document.title === before.name || document.title === DEFAULT_APP_NAME) document.title = b.name;
  document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]')?.setAttribute("content", b.name);
  if (b.logoUrl !== before.logoUrl || b.logoUrl) {
    // The browser finds the image's type itself.
    setLink("icon", b.logoUrl ?? DEFAULT_ICON, b.logoUrl ? undefined : "image/svg+xml");
    setLink("apple-touch-icon", b.logoUrl ?? "/apple-touch-icon.png");
  }
}

export const brandingKey = ["branding"];

/** The instance's name and logo; components using it render again when administrators change them. */
export function useBranding(): Branding {
  const query = useQuery({
    queryKey: brandingKey,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/branding", { credentials: "omit", cache: "no-store", redirect: "error", signal });
      if (response.headers.has("x-nibloft-offline")) return current;
      if (!response.ok) throw new Error(t("common.errorStatus", { status: response.status }));
      const { branding: b } = (await response.json()) as { branding: Branding };
      signal.throwIfAborted();
      // Before the components render with it, so that their texts say the new name.
      if (JSON.stringify(b) !== JSON.stringify(current)) applyBranding(b);
      return b;
    },
    initialData: current,
    // The page can be an offline shell. Recheck on mount, foreground and reconnect.
    initialDataUpdatedAt: 0,
    staleTime: 30_000,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
  return query.data ?? current;
}

/** After administrators change the name or logo: everything shows the new ones at once. */
export function useSetBranding() {
  const qc = useQueryClient();
  return (update: Branding | ((branding: Branding) => Branding)) => {
    void qc.cancelQueries({ queryKey: brandingKey });
    const b = typeof update === "function" ? update(current) : update;
    applyBranding(b);
    // The components showing them render again, with texts from t() that say the new name.
    qc.setQueryData(brandingKey, b);
  };
}

/** The instance's logo (Nibloft's without one). */
export function BrandLogo({ className = "", size }: { className?: string; size?: number }) {
  const { logoUrl } = useBranding();
  return (
    <img
      src={logoUrl ?? DEFAULT_ICON}
      alt=""
      className={`object-contain ${className}`}
      style={size ? { width: size, height: size } : undefined}
      data-brand-logo
    />
  );
}
