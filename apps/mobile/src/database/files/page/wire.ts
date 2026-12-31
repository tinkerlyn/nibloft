import type { ConnectionClient, RequestOptions } from "../../../connection/client";
import { ConnectionError } from "../../../connection/errors";
import type { AccountIdentity } from "../../../connection/types";
import { storageChanged } from "../../../policy/member-storage";
import { pageFilesSchema, type PageFiles } from "../../../reuse/page-files";

export type OnlineWrite = NonNullable<RequestOptions["contentWrite"]>;
type Sending = { signal?: AbortSignal; beforeSend?: RequestOptions["beforeSend"] };
export type PageFilesWire = {
  list(pageId: string, sending: Sending): Promise<PageFiles>;
  rename(pageId: string, fileId: string, filename: string, contentWrite: OnlineWrite, sending: Sending): Promise<void>;
  remove(pageId: string, fileId: string, used: boolean, contentWrite: OnlineWrite, sending: Sending): Promise<void>;
};

const at = (pageId: string, fileId?: string) =>
  `/api/pages/${encodeURIComponent(pageId)}/attachments${fileId === undefined ? "" : "/" + encodeURIComponent(fileId)}`;

/** The browser's own routes for the section "Files", which the server admits devices to (`operations.assets.pageFiles`). */
export function pageFilesWire(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): PageFilesWire {
  const remote = () => connection.pinAccount(identity);
  return {
    async list(pageId, sending) {
      const answer = await (await remote()).request(at(pageId), { ...sending, maxResponseBytes: 8 * 1024 * 1024 });
      const parsed = pageFilesSchema.safeParse(answer.notModified ? undefined : answer.data);
      if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
      return parsed.data;
    },
    async rename(pageId, fileId, filename, contentWrite, sending) {
      await (await remote()).request(at(pageId, fileId), { ...sending, method: "PATCH", body: { filename }, contentWrite });
    },
    async remove(pageId, fileId, used, contentWrite, sending) {
      await (
        await remote()
      )
        .request(at(pageId, fileId) + (used ? "?used=1" : ""), { ...sending, method: "DELETE", contentWrite })
        .finally(() => storageChanged(identity));
    },
  };
}
