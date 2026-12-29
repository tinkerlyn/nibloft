import type { ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { containsUrl, parseWebUrl } from "../connection/urls";
import { keyMatchesSchema, parseItemKey } from "../reuse/database";
import type { SearchHit } from "./query";

/** The web's address of an item by its key: /item/WEB-12, alone or on a server. */
const ITEM_HREF = /^(?:https?:\/\/[^/?#]+)?\/item\/([^/?#]+)\/?(?:[?#].*)?$/i;

/** The key an address names, as it is written there. */
export function itemKeyOf(href: string): string | undefined {
  const written = ITEM_HREF.exec(href)?.[1];
  if (!written) return;
  try {
    return decodeURIComponent(written);
  } catch {
    return written;
  }
}

/** Whether the address belongs to this server. One of another server may name another item: the browser opens it. */
export function onServer(href: string, issuer: string): boolean {
  if (href.startsWith("/")) return true;
  try {
    return containsUrl(issuer, parseWebUrl(href));
  } catch {
    return false;
  }
}

/** An address that opens the app at an item: nibloft://item/WEB-12, or nibloft://open?url=https://…/item/WEB-12. */
export function itemAddress(url: string): string | undefined {
  const own = /^nibloft:\/\/\/?item\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(url);
  if (own) return "/item/" + own[1]!;
  if (!/^nibloft:\/\/open\?/i.test(url)) return;
  const targets = new URL(url).searchParams.getAll("url");
  return targets.length === 1 && /^https?:/i.test(targets[0]!) && itemKeyOf(targets[0]!) !== undefined ? targets[0] : undefined;
}

export type ItemMatch = { id: string; databaseId: string; workspaceId?: string; shown: string; title: string; icon: string | null; path: string[] };
/** `partial`: the server wasn't asked, or didn't answer. It may know others. */
export type FoundItems = { matches: ItemMatch[]; partial?: true };

export const ofCopy = ({ id, databaseId, key, title, icon, path }: SearchHit): ItemMatch => ({ id, databaseId: databaseId!, shown: key ?? "", title, icon, path });

/** What the browser's GET /api/items/by-key/:key answers this account, refusals included. */
export async function itemsOnServer(connection: ConnectionClient, identity: AccountIdentity, key: string, signal: AbortSignal): Promise<ItemMatch[]> {
  try {
    const answer = await connection.forAccount(identity).request("/api/items/by-key/" + encodeURIComponent(key), { signal, maxResponseBytes: 1024 * 1024 });
    const parsed = keyMatchesSchema.safeParse(answer.notModified ? undefined : answer.data);
    if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
    return parsed.data
      .matches.map(({ id, databaseId, databaseTitle, workspaceId, title, icon, path, shown }) => ({
        id,
        databaseId,
        workspaceId,
        shown,
        title,
        icon,
        path: path.length || databaseTitle === null ? path : [databaseTitle],
      }));
  } catch (error) {
    // No item, and one this account can't read.
    if (error instanceof ConnectionError && error.details.status === 404) return [];
    throw error;
  }
}

/** So long the copy waits for the server, which knows the databases that aren't on this iPad too. */
export const serverPause = 1_500;

/**
 * The items with a key. The server has the last word while it answers; without it, the copies on this iPad say what they
 * have. A text that isn't a key finds nothing, like the key of an item that doesn't exist or can't be read. Aborting the
 * `controller` ends the request.
 */
export async function findItems(
  key: string,
  {
    here,
    ask,
    pause = serverPause,
    controller = new AbortController(),
  }: {
    here: (key: string) => Promise<ItemMatch[]>;
    ask?: (key: string, signal: AbortSignal) => Promise<ItemMatch[]>;
    pause?: number;
    controller?: AbortController;
  },
): Promise<FoundItems> {
  const wanted = parseItemKey(key)?.key;
  if (!wanted) return { matches: [] };
  if (!ask) return { matches: await here(wanted), partial: true };
  let timer: Parameters<typeof clearTimeout>[0];
  const answer = ask(wanted, controller.signal).then(
    (matches): FoundItems => ({ matches }),
    () => undefined,
  );
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, pause);
  });
  try {
    const first = await Promise.race([answer, late]);
    if (first) return first;
    const matches = await here(wanted);
    // Nothing here: whatever the server takes, it alone can say.
    return matches.length ? { matches, partial: true } : ((await answer) ?? { matches, partial: true });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
