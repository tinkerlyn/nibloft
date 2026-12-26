import { VIDEO_PROVIDER_NAMES, videoSource } from "@nibloft/shared";
import { brandingNow } from "../lib/branding";
import { embedProviders } from "./registry";

/** An embed provider of an enabled plugin, as checked by the server (apps/server/src/embeds.ts). */
export interface EmbedProvider {
  name: string;
  icon?: string;
  match: string[];
  src?: string;
  origins: string[];
  height?: number;
  ratio?: string;
  permissions?: string[];
}

/** How to show an address in a frame. */
export interface Embed extends Pick<EmbedProvider, "name" | "icon" | "height" | "ratio" | "permissions"> {
  src: string;
}

/** What a provider may ask for on top of what every embed may do. Checked here too: this ends up in the frame. */
const PERMISSIONS = ["camera", "microphone", "display-capture"];

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** The named parts of an address, when it follows `pattern`: "example.org/{kind:a|b}/{id}?v={video}". What comes after is ignored. */
function matchAddress(pattern: string, url: URL): Map<string, string> | null {
  const [path = "", query = ""] = pattern.split("?");
  const [host, ...segments] = path.split("/");
  if (host !== url.host) return null;
  const given = url.pathname.split("/").slice(1);
  const parts = [
    ...segments.map((expected, i) => [expected, given[i]] as const),
    ...[...new URLSearchParams(query)].map(([key, expected]) => [expected, url.searchParams.get(key)] as const),
  ];
  const values = new Map<string, string>();
  for (const [expected, actual] of parts) {
    if (!actual) return null;
    const [, name, words] = /^\{(\w+)(?::(.+))?\}$/.exec(expected) ?? [];
    if (!name ? expected !== "*" && expected !== actual : words ? !words.split("|").includes(actual) : !/^(?!\.+$)[\w.=~-]+$/.test(actual)) return null;
    if (name) values.set(name, actual);
  }
  return values;
}

/** The frame for an address, from the first of these providers that knows it. Never this site, nor an origin its provider didn't declare. */
export function embedFor(raw: string, providers: EmbedProvider[]): Embed | null {
  const url = parseUrl(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password) return null;
  // Video sites are listed in packages/shared/src/video.ts, for the Video block and the iPad too.
  // The plugin's former list also read "youtu.be/id&t=90", "watch?v=id?t=90" and "dai.ly/id/", which saved pages may hold.
  const [path = "", ...query] = url.href.split(/[?&]/);
  const address = `${path.replace(/\/$/, "")}?${query.join("&")}`;
  const video = videoSource(address, globalThis.location?.hostname, brandingNow().peertubeOrigins);
  if (video?.kind === "player") return { name: VIDEO_PROVIDER_NAMES[video.provider], src: video.embedUrl };
  for (const { match, src: template, origins, name, icon, height, ratio, permissions } of providers) {
    const values = match.map((pattern) => matchAddress(pattern, url)).find((found) => found);
    if (!values) continue;
    const src = template?.replace(/\{(\w+)\}/g, (_, key: string) => (key === "address" ? encodeURIComponent(url.href) : (values.get(key) ?? ""))) ?? url.href;
    const frame = parseUrl(src);
    if (frame?.protocol !== "https:" || !origins.includes(frame.origin) || frame.origin === globalThis.location?.origin) continue;
    return { name, icon, src, height, ratio, permissions: permissions?.filter((permission) => PERMISSIONS.includes(permission)) };
  }
  return null;
}

/**
 * The frame for an address in a page of this space, from the plugins that are on and allowed there. On a public page
 * (undefined), from the providers sent with the page.
 */
export const findEmbed = (
  url: string,
  { workspaceId, pageId, published = [] }: { workspaceId: string | null | undefined; pageId?: string; published?: EmbedProvider[] },
) => embedFor(url, workspaceId === undefined ? published : embedProviders(workspaceId, pageId));
