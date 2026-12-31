import { CryptoDigestAlgorithm, digest, randomUUID } from "expo-crypto";
import type { DroppedFile } from "../../../modules/connection-keychain";
import type { AccountIdentity } from "../../connection/types";
import { stageFiles, type PickSource } from "../../database/files/staging";
import { newUuid } from "../../ink/sync/uuid";
import type { Replica } from "../../storage";
import { finishFilePurges } from "../../sync/catalog";
import { openCommentFiles } from "../native";
import { dropDraftFiles, keepCommentFiles } from "../uploads";

const replicaOf = async (identity: AccountIdentity) => (await openCommentFiles(identity)).replica as Replica;

/** Keeps files that are chosen now, or that were dropped or pasted, for a comment that is being written on this page. */
export async function addCommentFiles(identity: AccountIdentity, pageId: string, from: PickSource | readonly DroppedFile[], most: number) {
  const replica = await replicaOf(identity);
  return stageFiles(replica, from, most, (files) =>
    keepCommentFiles(replica, pageId, files, {
      userId: identity.userId,
      digest: async (text) => new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new TextEncoder().encode(text))),
      newKey: randomUUID,
      requestId: newUuid,
      now: Date.now,
    }),
  );
}

/** Nothing that was picked for a comment stays when it is not written. */
export async function forgetCommentFiles(identity: AccountIdentity, ids: readonly string[]) {
  const replica = await replicaOf(identity);
  await replica.write((tx) => dropDraftFiles(tx, ids));
  await finishFilePurges(replica);
}
