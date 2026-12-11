# Account deletion on iPad

The Account screen opens a native form sheet. The sheet and export use the same snapshot query for queued and Not Sent commands and unacknowledged or detached Document updates. Settled conflicts are excluded. Export saves these commands and updates without purging the replica. Pending upload holds and authored staging files are counted separately. The export does not contain those files or other feature queues, such as preferences. The person acknowledges that work before confirming.

The email comparison trims surrounding whitespace and folds ASCII letters. The app pins the account and its local sign-in revision when the sheet opens. Every attempt runs the shared browser step-up helper in forced mode for `account-deletion`.

The catalog journals the intent before DELETE. If the reply is lost, the app checks the same account's device session. Confirmation can come from the DELETE response or a deletion-specific revocation. A valid probe clears the intent only when it started at least two request timeouts after dispatch. Launch, the deadline timer, foregrounding and reconnect check the outcome without sending another DELETE. Other terminal authentication outcomes go to regular export-or-discard recovery. An unreachable server leaves the intent pending and export available. Signing out or signing in again clears the pending intent through the account's normal lifecycle.

The catalog records whether the DELETE response itself confirmed deletion. Only that response authorizes discarding the work reviewed in the sheet. When a session check confirms deletion, any unsent work goes to the existing export-or-discard choice, including edits made while the result was pending. A restart preserves this distinction. When there is no unsent work, a confirmation from either source removes the replica automatically.

When native push registration lands, remove the deleted account's registration through the confirmed account purge in `finishDeletedAccount`.
