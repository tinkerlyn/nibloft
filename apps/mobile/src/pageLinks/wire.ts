import type { ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { pageLinksSchema, webLinksSchema } from "../reuse/pageLinks";
import type { LinkLists } from "./store";

type Connection = Pick<ConnectionClient, "pinAccount">;
type Checks<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

async function ask<T>(connection: Connection, identity: AccountIdentity, path: string, checks: Checks<T>): Promise<T> {
  const answer = await (await connection.pinAccount(identity)).request(path, { maxResponseBytes: 1024 * 1024 });
  const parsed = checks.safeParse(answer.notModified ? undefined : answer.data);
  if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
  return parsed.data;
}

/** The browser's own routes, which the server admits devices to: both say only what this account may read. */
export async function linksOnServer(connection: Connection, identity: AccountIdentity, pageId: string): Promise<LinkLists> {
  const page = `/api/pages/${encodeURIComponent(pageId)}`;
  const [web, pages] = await Promise.all([
    ask(connection, identity, `${page}/web-links`, webLinksSchema),
    ask(connection, identity, `${page}/page-links`, pageLinksSchema),
  ]);
  return { web: web.links, links: pages.links, linkedFrom: pages.linkedFrom };
}
