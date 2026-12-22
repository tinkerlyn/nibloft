import type { ConnectionClient } from "../../connection/client";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { currentLocale, t } from "../../reuse/i18n";
import { recoveryMessages } from "../recovery/messages";

/** The account's data is gone from this iPad: with the server's confirmation of its deletion, or as far as this iPad knows only here. */
export type RemovalOutcome = "deleted" | "removed";

/**
 * Follows the account while its data and its entry are removed. Until the entry goes, a sign-in can find that the server
 * has the account again. Afterwards nothing here says so any more. `outcome` is undefined while the account is listed,
 * for example because it signed in again.
 */
export function followRemoval(connection: Pick<ConnectionClient, "getSnapshot" | "subscribe">, identity: AccountIdentity) {
  const key = accountKey(identity);
  const listed = () => connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === key);
  let confirmed = false;
  const read = () => {
    const entry = listed();
    if (entry) confirmed = (entry.deletionIntent === "confirmed" || !!entry.deletedElsewhere) && !entry.deletionDisproved;
  };
  read();
  const unsubscribe = connection.subscribe(read);
  return {
    outcome: (): RemovalOutcome | undefined => (listed() ? undefined : confirmed ? "deleted" : "removed"),
    stop: () => void unsubscribe(),
  };
}

export const removalMessage = (outcome: RemovalOutcome) => (outcome === "deleted" ? t("mobileDeletion.deleted") : recoveryMessages[currentLocale()].removed);
