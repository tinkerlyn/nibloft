import { record } from "../../connection/errors";
import { assertActive, controlResponseLimit, exchangeHttp, json, successful, type WireTransport } from "../../connection/http";
import type { ProfileConnection } from "../../connection/types";

const identifier = /^[a-z][a-z0-9_]{1,39}$/;

export type PluginCatalog = readonly {
  id: string;
  name: string;
  enabled: boolean;
  blocks: readonly string[];
  /** Absent in a list kept by an earlier version of the app. */
  propertyTypes?: readonly { id: string; name: string; icon: string }[];
  formulaFunctions?: readonly { name: string; help: string }[];
}[];

export function pluginsForProfile(entry: ProfileConnection | undefined) {
  return entry?.state === "server_identity_changed" ? undefined : entry?.profile.plugins;
}

/** The entries that have all these texts. What a plugin adds to columns and formulas is offered, not relied on. */
function texts<K extends string>(value: unknown, keys: readonly K[]): Record<K, string>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const fields = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const entry = keys.map((key) => [key, fields[key]] as const);
    return entry.every(([, text]) => typeof text === "string" && text.length <= 300) ? [Object.fromEntries(entry) as Record<K, string>] : [];
  });
}

export function readPluginCatalog(input: unknown): PluginCatalog | undefined {
  if (!Array.isArray(input)) return;
  const plugins: PluginCatalog[number][] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const { id, name, enabled, blocks, propertyTypes, formulaFunctions } = record(entry);
    if (typeof id !== "string" || !identifier.test(id) || seen.has(id) || typeof enabled !== "boolean") return;
    if (typeof name !== "string" || name.length > 100 || !Array.isArray(blocks)) return;
    const blockIds = blocks.map((block) => (typeof block === "string" ? block : record(block).id));
    if (!blockIds.every((block): block is string => typeof block === "string" && identifier.test(block))) return;
    seen.add(id);
    plugins.push({
      id,
      name,
      enabled,
      blocks: blockIds,
      propertyTypes: texts(propertyTypes, ["id", "name", "icon"]).filter((type) => identifier.test(type.id) && type.name),
      formulaFunctions: texts(formulaFunctions, ["name", "help"]).filter((fn) => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(fn.name)),
    });
  }
  return plugins;
}

/** Supplement mobile discovery with the installed plugin metadata the web already exposes. */
export async function discoverPlugins(transport: WireTransport, issuer: string, signal?: AbortSignal): Promise<PluginCatalog | undefined> {
  try {
    const response = await exchangeHttp(transport, {
      url: issuer + "/api/plugins",
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs: 2_000,
      maxResponseBytes: controlResponseLimit,
      signal,
    });
    if (successful(response.status)) return readPluginCatalog(record(json(response)).plugins);
  } catch {
    assertActive(signal);
  }
}
