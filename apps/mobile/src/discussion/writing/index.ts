import { connection } from "../../connection";
import { accountKey, profileKey, type AccountIdentity } from "../../connection/types";
import { itemSearch } from "../../document/edit/items";
import { newUuid } from "../../ink/sync/uuid";
import { findItems, itemsOnServer, ofCopy } from "../../search/itemLinks";
import type { SyncEngine } from "../../sync/engine";
import { openAccountDatabaseModel } from "../../sync/native";

/** What writes comments. Loaded when a discussion is opened that somebody may write in, not when the app starts. */
export { CommentField, type CommentFieldHandle } from "./CommentField";
export { CommentDrafts } from "./drafts";
export { addCommentFiles, forgetCommentFiles } from "./files";

/**
 * The item that a key names for this account, if it is just one, as for a key in an address: the server says, else the copies
 * on this iPad. Undefined when the server wasn't there to say of a key that none of them has.
 */
export async function pageOfKey(engine: SyncEngine, identity: AccountIdentity, key: string): Promise<string | null | undefined> {
  const { accounts, profiles } = connection.getSnapshot();
  const online = accounts.find((entry) => accountKey(entry.identity) === accountKey(identity))?.state === "online";
  const known = profiles.find((entry) => profileKey(entry.profile) === profileKey(identity))?.profile.descriptor.operations.database?.itemKeys === true;
  const { matches, partial } = await findItems(key, {
    here: async (wanted) => (await engine.itemsByKey(wanted)).map(ofCopy),
    ask: online && known ? (wanted, signal) => itemsOnServer(connection, identity, wanted, signal) : undefined,
  });
  if (matches.length === 1) return matches[0]!.id;
  return partial && !matches.length ? undefined : null;
}

/** What "@" needs of the account. */
export function mentionAccount(engine: SyncEngine, identity: AccountIdentity) {
  return {
    userId: identity.userId,
    newId: newUuid,
    people: (pageId: string) => engine.commentPeople.load(pageId),
    items: () => itemSearch(() => openAccountDatabaseModel(identity)),
  };
}
