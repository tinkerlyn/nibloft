import { connection } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import type { Replica } from "../storage";
import { replicaStorage } from "../storage/expo";
import { openAccountSync } from "../sync/native";
import { CommentFiles } from "./files";

const opened = new WeakMap<Replica, CommentFiles>();

/** The pictures and files of an account's comments, one for each opened replica. */
export async function openCommentFiles(identity: AccountIdentity): Promise<CommentFiles> {
  await openAccountSync(identity);
  const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
  const known = opened.get(replica);
  if (known) return known;
  const files = new CommentFiles(replica, {
    async read(id, part, signal) {
      const result = await (await connection.pinAccount(identity)).readCommentFile(id, part, signal);
      return result.notModified ? { status: result.status } : result;
    },
  });
  opened.set(replica, files);
  return files;
}
