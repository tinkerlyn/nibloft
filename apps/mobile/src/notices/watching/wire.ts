import type { ConnectionClient } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { watchInfoSchema, type WatchInfo } from "../../reuse/notices";

/** The browser's own route for who watches a page (`GET /api/pages/:id/watch`), which the server admits devices to. */
export async function watchersOnServer(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity, pageId: string): Promise<WatchInfo> {
  const answer = await (await connection.pinAccount(identity)).request(`/api/pages/${encodeURIComponent(pageId)}/watch`, { maxResponseBytes: 1024 * 1024 });
  const parsed = watchInfoSchema.safeParse(answer.notModified ? undefined : answer.data);
  if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
  return parsed.data;
}
