import type { AccountIdentity } from "../connection/types";
import type { ReminderSource } from "./delivery";

// Wire the personal replica here once its iPad projection can provide a current, readable snapshot.
export function reminderSource(_account: AccountIdentity): ReminderSource {
  return { read: async () => [], subscribe: () => () => undefined };
}
