import type { ClientPluginInfo } from "@nibloft/shared";
import type { EmbedProvider } from "../plugins/embeds";

/** What `GET /api/plugins` answers: it differs by account (embed providers, the `plugins` policy) and by language. */
export interface PluginList {
  /** An older server sends no embed providers, and visitors without an account get none. */
  plugins: (ClientPluginInfo & { embeds?: EmbedProvider[] })[];
  modulesOff?: string[];
}
export interface KeptPlugins extends PluginList {
  etag: string;
  /** Where the policy of a space last let a plugin draw, as "space:plugin": offline, that policy can't be asked for. */
  drawnIn: string[];
}

/**
 * The last list of plugins of an account, for its next start and for offline use. In localStorage, by account, like its
 * waiting edits and what it was refused, and not with the service worker's copies: it can be read at once, also where no
 * worker runs. It goes at sign-out and when another account signs in (offline.ts). Read and write it only while
 * `canUseOfflineOwner(accountId)`.
 */
const PREFIX = "nibloft-plugins:";

/** What the app reads of each plugin without asking whether it is there. */
const isPlugin = (p: Partial<ClientPluginInfo> | null) => typeof p?.id === "string" && [p.blocks, p.propertyTypes, p.formulaFunctions].every(Array.isArray);

export function readKeptPlugins(accountId: string): KeptPlugins | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(PREFIX + accountId) ?? "null") as KeptPlugins | null;
    if (kept && typeof kept.etag === "string" && Array.isArray(kept.plugins) && kept.plugins.every(isPlugin) && Array.isArray(kept.drawnIn)) return kept;
  } catch {
    // As if nothing was kept.
  }
  return undefined;
}

export function keepPlugins(accountId: string, kept: KeptPlugins) {
  try {
    localStorage.setItem(PREFIX + accountId, JSON.stringify(kept));
  } catch {
    // No room: the next start has the list from before, or none.
  }
}

/** Removes the lists of all accounts, or of all but one. */
export function forgetPlugins(except?: string) {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX) && key !== PREFIX + except) localStorage.removeItem(key);
  } catch {
    // Nothing could be kept either.
  }
}
