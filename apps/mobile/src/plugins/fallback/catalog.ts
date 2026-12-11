import { record } from "../../connection/errors";
import { assertActive, controlResponseLimit, exchangeHttp, json, successful, type WireTransport } from "../../connection/http";
import type { ProfileConnection } from "../../connection/types";

const identifier = /^[a-z][a-z0-9_]{1,39}$/;

export type PluginCatalog = readonly {
  id: string;
  name: string;
  enabled: boolean;
  blocks: readonly string[];
}[];

export function pluginsForProfile(entry: ProfileConnection | undefined) {
  return entry?.state === "server_identity_changed" ? undefined : entry?.profile.plugins;
}

export function readPluginCatalog(input: unknown): PluginCatalog | undefined {
  if (!Array.isArray(input)) return;
  const plugins: PluginCatalog[number][] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const { id, name, enabled, blocks } = record(entry);
    if (typeof id !== "string" || !identifier.test(id) || seen.has(id) || typeof enabled !== "boolean") return;
    if (typeof name !== "string" || name.length > 100 || !Array.isArray(blocks)) return;
    const blockIds = blocks.map((block) => (typeof block === "string" ? block : record(block).id));
    if (!blockIds.every((block): block is string => typeof block === "string" && identifier.test(block))) return;
    seen.add(id);
    plugins.push({ id, name, enabled, blocks: blockIds });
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
