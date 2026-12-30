import type { ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { linkedPagesSchema, type ItemMark } from "../reuse/links";

/** What the server says of a page. `databaseId`: for the row of a database, which opens in it. */
export type ServedPage = { title: string; databaseId?: string; item?: ItemMark };
/** By their ids; null for one that is gone or not for this reader, which look alike. */
export type ServedPages = ReadonlyMap<string, ServedPage | null>;

const LONGEST_ID = 64;

/** `GET /api/pages/:id/links?ids=`: what the browser is told about the links of a page. */
export async function linkedPagesOnServer(
  connection: Pick<ConnectionClient, "forAccount">,
  identity: AccountIdentity,
  pageId: string,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<ServedPages> {
  // The server refuses a whole request for one id that is none.
  const asked = ids.filter((id) => id.length <= LONGEST_ID);
  if (!asked.length) return new Map(ids.map((id) => [id, null]));
  const path = `/api/pages/${encodeURIComponent(pageId)}/links?ids=${asked.map(encodeURIComponent).join()}`;
  const answer = await connection.forAccount(identity).request(path, { signal, maxResponseBytes: 1024 * 1024 });
  const parsed = linkedPagesSchema.safeParse(answer.notModified ? undefined : answer.data);
  if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
  const { pages, items } = parsed.data;
  const served = new Map<string, ServedPage | null>(ids.map((id) => [id, null]));
  for (const { id, kind, parentId, title } of pages) {
    const item = Object.hasOwn(items, id) ? items[id] : undefined;
    if (served.has(id)) served.set(id, { title, ...(kind === "row" && parentId && { databaseId: parentId }), ...(item && { item }) });
  }
  return served;
}
