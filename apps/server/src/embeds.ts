import { z } from "zod";

/**
 * Embed providers declared in plugin manifests ("embeds"), checked when the plugin loads. They are data only: the web app
 * (apps/web/src/plugins/embeds.ts) matches addresses against them and builds the frame's address. See docs/PLUGINS.md.
 */

/** The origin written in `text` ("https://grafana.example.org"), or null when it isn't exactly an https origin. */
export function siteOrigin(text: string): string | null {
  const url = /^https:\/\/[^\s/?#@\\]+\/?$/i.test(text) ? URL.parse(text) : null;
  return url && /^(?:[a-z\d.-]+|\[[a-f\d:]+\])$/.test(url.hostname) ? url.origin : null;
}

/** The sites of an `embedSites` setting, one per line (or separated by spaces); null for each that isn't an https origin or is this server's. */
export function readSites(text: string, appUrl: string): (string | null)[] {
  const own = URL.parse(appUrl)?.origin;
  const sites = text.split(/\s+/).filter(Boolean).map(siteOrigin);
  return [...new Set(sites.map((site) => (site === own ? null : site)))];
}

// "{id}" is one part of the address, "{kind:track|episode}" one of these words, "*" anything.
const PART = String.raw`(?:[\w.~@-]+|\*|\{[a-z]\w*(?::[\w-]+(?:\|[\w-]+)*)?\})`;
const PATTERN = new RegExp(String.raw`^[a-z\d-]+(?:\.[a-z\d-]+)+(?::\d+)?(?:/${PART})*(?:\?[\w-]+=${PART}(?:&[\w-]+=${PART})*)?$`);
const TEMPLATE = /^https:\/\/[a-z\d.-]+(?::\d+)?(?:\/(?:[\w.~@/?&=%+:,;-]|\{[a-z]\w*\})*)?$/;
const names = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]!);

const embedProviderSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    name: z.string().min(1).max(60),
    icon: z.string().max(8).optional(),
    /** Addresses it recognises: a host, then parts of the path and of the query. */
    match: z.array(z.string().max(200).regex(PATTERN, "not an address pattern")).min(1).max(20),
    /** Address of the player; without it, the address itself is shown. */
    src: z.string().max(500).regex(TEMPLATE, "not an https address whose host is written out").optional(),
    /** Every origin its frames load from. The frame's address must be on one of them. */
    origins: z
      .array(z.string().transform((text, ctx) => siteOrigin(text) ?? (ctx.addIssue("not an https origin"), z.NEVER)))
      .min(1)
      .max(10),
    height: z.int().min(50).max(2000).optional(),
    ratio: z
      .string()
      .regex(/^[1-9]\d{0,3}\/[1-9]\d{0,3}$/)
      .optional(),
    /** Added to what every embed may do. */
    permissions: z.array(z.enum(["camera", "microphone", "display-capture"])).optional(),
  })
  .superRefine(({ match, src, origins }, ctx) => {
    const starts = src ? [src.replaceAll(/[{}]/g, "")] : match.map((pattern) => `https://${pattern.split(/[/?]/)[0]}`);
    if (!starts.every((start) => origins.includes(URL.parse(start)?.origin ?? ""))) ctx.addIssue("the frame's address isn't on one of its origins");
    const known = match.map((pattern) => ["address", ...names(pattern)]);
    const unknown = names(src ?? "").find((name) => !known.every((list) => list.includes(name)));
    if (unknown) ctx.addIssue(`{${unknown}} isn't in every "match" pattern`);
    if (match.some((pattern) => names(pattern).includes("address"))) ctx.addIssue("{address} is the whole address and can't be part of a pattern");
  });
export type EmbedProvider = z.infer<typeof embedProviderSchema>;

/** The valid providers of a manifest; the others are left out, each with a warning. */
export function readEmbeds(input: unknown, warn: (message: string) => void): EmbedProvider[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) return (warn('"embeds" must be a list'), []);
  return input.flatMap((entry, i) => {
    const { data, error } = embedProviderSchema.safeParse(entry);
    if (data) return [data];
    const reason = error.issues.map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(": ")).join("; ");
    warn(`embed provider ${JSON.stringify((entry as { id?: unknown } | null)?.id ?? i)} refused: ${reason}`);
    return [];
  });
}

/** An allowed site as a provider: its addresses are shown as they are. */
export function siteProvider(origin: string): EmbedProvider {
  const { host } = new URL(origin);
  return { id: "site", name: host, match: [host], origins: [origin] };
}
