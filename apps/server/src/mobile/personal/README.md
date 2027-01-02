# Personal workflows

## Browser route inventory

Use a browser session on these routes. The device routes have their own scopes.

| Browser route | Device equivalent | Browser right |
| --- | --- | --- |
| GET /api/tasks | Replicated | Read the page. A task in a locked page is read-only. |
| POST /api/tasks/check | Queued | Edit the unlocked document. |
| GET /api/reminders and GET /api/reminders/ | Replicated | Own the reminder and read its page. |
| POST /api/reminders/:id/dismiss | Queued | Own the reminder. Mobile also checks current page access. |
| GET /api/reminders/push-key | None | Signed-in account. |
| POST /api/reminders/push-subscriptions | None | Signed-in account. |
| DELETE /api/reminders/push-subscriptions | None | Own the subscription. |
| GET /api/pages/:pageId/comments | Personal activity in the replica. Full threads through page reads. | Read a page or row that supports comments. |
| POST /api/pages/:pageId/comments | Queued | Comment on the page. An anchored thread needs a document. |
| POST /api/comments/threads/:threadId/replies | Queued | Comment on the page. |
| POST /api/comments/threads/:threadId/resolve | Queued | Comment on the page. |
| PATCH /api/comments/:id | Queued | Own the comment and still be able to comment on the page. |
| DELETE /api/comments/:id | Queued | Own the comment and still be able to comment on the page. |
| PUT and DELETE /api/comments/:id/reactions/:sign | Queued | Comment on the page. |
| GET /api/comments/files/:id | Online, in parts. The app keeps what it has shown. | Read the comment, once one has the file. |
| POST /api/pages/:pageId/comments/files | Queued with the comment, through the [upload in parts](../assets/README.md#files-of-comments). | Comment on the page. |
| DELETE /api/comments/files/:id | None. A file that no comment got goes after a day. | Own the file. No comment has it yet. |
| GET /api/comments/notifications | Replicated | Own the notification and read its page. |
| POST /api/comments/notifications/read | Queued | Own the notification. Mobile also checks current page access. |
| GET /api/notices | Replicated with `includeNotices` | Own the notice and read its page. |
| POST /api/notices/read, /done and /later | Queued | Own the notice. |
| PUT /api/pages/:id/watch | Queued as `page.watch` | Read the page or item. |
| PUT /api/views/:id/watch | Queued as `view.watch` | Open the view and its database. Stopping needs no right. |
| GET /api/account/watched-views | Online, on the browser's own route | Self account. Only views that the reader can open are listed. |
| GET and POST /api/pages/:id/watch/people | Online, on the browser's own route | Comment on the page or item. Only people the reader knows and who can read it are offered and added. |
| GET /api/pages/:id/watch | Online, on the browser's own route | Read the page or item. Only watchers the reader knows are named. |

Timer routes use the browser prefix `/api/plugins/timer`. The plugin must be enabled. Devices use `/api/mobile/v1/personal/timer` and device authentication. When `operations.personal.timerTracking` is true, the online-only routes use the same suffix and body as the browser.

| Browser method and suffix | Device delivery | Browser right |
| --- | --- | --- |
| GET /state | Online and replicated | Own the timer. |
| PUT /state | Queued start, stop, pause and resume | Own the timer and supply its current revision. |
| GET /prefs | Replicated | Own the preferences. |
| PUT /prefs | Queued | Own the preferences. |
| GET /trackers | Online only | Own the tracker list. |
| PUT /trackers/:id | Online only | Own the tracker and edit the database. |
| DELETE /trackers/:id | Online only | Own the tracker. |
| GET /databases | Online only | Edit the listed databases. |
| GET /databases/:id/columns | Online only | Edit the database. |
| POST /databases/:id/columns | Online only | Edit the database structure. |
| GET /context/:databaseId | Online only | Read the context and edit the tracker database. |
| GET /trackers/:id/options/:propertyId | Online only | Edit the tracker database and read the related data. |
| POST /trackers/:id/options/:propertyId | Online only | Edit the tracker and relation databases. |
| POST /log | Queued | Own the tracker and edit the database. |
| DELETE /log/:rowId | Online only | Own the logged entry and edit the database. |
| GET /trackers/:id/totals | Online only | Own the tracker and edit the database. |
| GET /trackers/:id/history | Online only | Own the tracker and edit the database. Returns the recent saved entries still visible to the account. |
| GET /template-spaces | Online only | Member or administrator. Lists eligible workspaces. |
| POST /templates/:kind | Online only | Member or administrator with permission to create in the workspace. |

Fastify's generated HEAD routes follow the browser GET rights and are outside device scope.

## Device routes

All routes start with `/api/mobile/v1/personal`. Use a device access token. Discovery contract 4 advertises `personal.tasks`, `personal.reminders`, `personal.comments`, `personal.commentPages`, `personal.commentWrites`, `personal.commentFormats`, `personal.commentReactions`, `personal.commentFiles`, `personal.commentFileWrites`, `personal.notifications`, `personal.notices`, `personal.watchedViews`, `personal.timer` and `personal.timerSync`. The `commentWrites` flag advertises `comment.create`, `comment.edit` and `comment.delete` on `/commands`, `commentFormats` their `format` and the route `/comments/people`, `commentReactions` advertises `comment.react` there, `commentFiles` the route `/comments/file`, and `commentFileWrites` the `files` of `comment.create`, `comment.reply` and `comment.edit` with the upload target `commentFile`. Timer availability follows the built-in plugin. Admission is self-account. Page and database commands check the live grant in their write transaction.

| Method and suffix | Request | Result |
| --- | --- | --- |
| POST /snapshot | `{ limit?, cursor?, includeTimer?: true }`. Omit the cursor to start. | Personal page. |
| POST /changes | `{ cursor, baseline?, limit?, includeTimer?: true }`. Include the baseline with a completed cursor. | Personal page. |
| GET /tasks/assignees | `pageId` query, optional `If-None-Match` header. | Page-authorized directory and revision, or 304. |
| POST /comments/pages | `{ incarnation, pages: [{ id, sequence? }] }` | Changed heads and unavailable page IDs. |
| GET /comments/page | `id`, `incarnation`, optional `cursor` and `limit` query | One page of thread fragments. |
| GET /comments/file | `id` query. For a picture `w=640` for its smaller copy, else a `Range` header of at most 2 MiB. | The bytes. |
| GET /comments/people | `pageId` query, optional `If-None-Match` header. | `{ revision, users: [{ id, name }] }`: whom the browser's "@" offers in a comment there, or 304. For whoever may comment on the page. As in the browser, somebody who may only read it gets 403, and anybody else the answer for a page that doesn't exist. |
| POST /commands | `{ incarnation, commands }` | S06 command outcomes. |
| GET /timer/state | No body. | `{ state }` from the Timer plugin. |
| POST /timer/start | `{ incarnation, command }`. Use `timer.start`. | S06 command outcomes with one entry. |
| POST /timer/stop | `{ incarnation, command }`. Use `timer.stop`. | S06 command outcomes with one entry. |
| POST /timer/log | `{ incarnation, command }`. Use `timer.log`. | S06 command outcomes with one entry. |
| POST /timer/pause | `{ incarnation, command }`. Use `timer.pause`. | S06 command outcomes with one entry. |
| POST /timer/resume | `{ incarnation, command }`. Use `timer.resume`. | S06 command outcomes with one entry. |
| POST /timer/prefs | `{ incarnation, command }`. Use `timer.prefs.set`. | S06 command outcomes with one entry. |

### Snapshot and changes

Each page is `{ cursor: { stream: "personal", generation, position }, more, changes, limited, tasksTruncated }`. A frozen batch gives every page the same logical cutoff. While `more` is true, continue on the same route with the returned cursor and omit the baseline. Stage the pages locally. Apply the full batch and save its completed cursor together. A pending position can be retried while the batch is staged. The final page releases the staging slot. If the final reply is lost, retry from the last fully applied cursor or start a fresh snapshot. A completed cursor survives a server restart and stays tied to the device session.

An upsert is `{ op: "upsert", frame: { kind, id, pageId, value, fingerprint, target? } }`. Use `kind` and `id` together as the key. The replica includes threads the account started, replied in, was mentioned in, or received a notification for. A thread frame carries its anchor, quote and resolution. A comment frame carries one comment and its thread ID. Events carry `{ id, threadId, kind, commentId, createdAt }`. Event kinds are `new_comment`, `reply`, `mention`, `resolve` and `reopen`. A mention event goes to the notified account. A comment deletion removes its comment frame and associated events. Migration captures existing comments, mentions and each currently resolved thread.

Task and reminder values use the browser projections. Tasks include the active and recent-done lists. Reminder values contain `remindAt` and the due flag at the cutoff. Notifications cover the latest 50 items in the browser Inbox before personal dismissals. A read or dismiss affects the same account across its devices.

Open task frames carry `order: { updatedAt, position }` beside `value`, the browser's sort key for its Tasks list. `updatedAt` is the page's last change in epoch milliseconds and `position` is the task's rank in that page. Sort pages by their `updatedAt`, newest first, with the page ID as the tie-break, then tasks by `position`; that gives the browser's order. Checked tasks have no `order` and sort by `checkedAt`, newest first, as in the browser. A save anywhere in a page with open tasks changes `updatedAt`, so the next poll sends that page's open task frames again. Every page of the stream, including a changes reply that skips the projection, says in `tasksTruncated` whether the browser's open list stopped at 2,000 tasks. It is `false` when the tasks category is `limited`. Older servers send neither field: keep each page's last known task order and treat a missing `tasksTruncated` as unknown. Older apps ignore both.

Task frames keep `value.date` and `value.mentionsMe` and add `assignees: { userIds, groupIds }` beside `value`. These are explicit mentions on the task's first line. Group membership still contributes to `mentionsMe`. Resolve labels through the same directory as the editor's @ picker. The frame carries IDs and omits the inline labels of users and groups outside that directory. Task and reminder text shows live titles for page references the reader can open. An unreadable reference contributes a space. Treat a missing `assignees` on an older server as unknown.

Save each frame's fingerprint as opaque data. For the next changes call, choose a fixed ordering for the applied frames. Decode each fingerprint from base64url, concatenate the 32-byte values in that order and base64url-encode the bytes without padding. A `{ op: "remove", mask }` operation, when present, comes first. The mask is base64url without padding. Its low bit addresses the first frame in that baseline. A changed entry can be removed and upserted under the same key. Purge derived data for entries removed from the final replica. Losing a grant removes every affected frame in the next complete delta.

The S05 restore generation governs cursor validation and command execution. A personal high-water mark shares the catalog's sidecar checkpoint so a database file rollback that only lost personal writes also rotates the generation.

A completed cursor binds the account's locale, task mention visibility, applied fingerprints and a digest of the readable titles for referenced pages. The server refreshes up to 500 pending task index entries before checking the shortcut. A bounded cache keeps reference IDs and private replica and grant clocks for each cursor. If the cache misses or the replica clock moves, the poll may project the whole personal replica. The extra work can affect timing while identical authorized data gives the same cursor. Quiet polls can reuse the account's own mention visibility digest until SQLite records another write. The SQLite write counter only invalidates that cache. Changes to the account's readable directory can change the cursor. A rename, revoked access or Trash can change reference text on the next poll and invalidates a staged batch carrying the old projection.

When discovery advertises `operations.personal.savedSearches`, use `includeSavedSearches: true` to include saved searches in a snapshot or a changes request that starts a batch. Include their fingerprints in the same baseline. A saved-search change can reset a staged batch that includes them and leaves task-only cursors valid. Omit the option while continuing a staged batch.

When discovery advertises `operations.personal.spaceFeatures`, use `includeSpaceFeatures: true` in the same way to be told which features are on in the account's spaces: one frame `spaceFeatures` with `spaces: [{ id, features: [{ id, name }], trackers? }]`, and no such frame if there is none. Only members of a space are told, as by the browser's list of spaces. A feature that is off, not allowed by a policy or not available on the server is left out, without a word about why. `trackers` are those of "Product management", each with the ids of its databases by what they are for (`items`, `projects`, …); names and icons are in the catalog. A database in the trash or moved to another space is left out. An ID can name a database that the device's catalog doesn't have yet. A switch or a change to these trackers reaches a device with its next `changes`, and resets a staged batch that includes the frame.

If a category exceeds its work, frame or byte budget, `limited` includes `{ category, reason: "projection_limit" }` and the other categories still advance. The comments limit means some threads were left out. Within its budget, the stream keeps the most recently active readable threads. Read older or unusually large threads through the page routes. Apply the removal mask and keep applying deltas.

### Every kind of notice

When discovery advertises `operations.personal.notices`, use `includeNotices: true` in a snapshot or a changes request that starts a batch, and leave it out while continuing one. The replica then has one `notice` frame for each notice of the browser's inbox, whatever its kind (`DeviceNotice` in `packages/shared/src/notices.ts`), and no `notification` frames. Without the option nothing changes: the stream carries `notification` and `reminder` frames as before. A completed cursor belongs to the choice it was made with.

A `notice` holds what the browser says of it, read with the account's rights at that moment: names only of people whom the reader may know, and nothing at all of a page they can't read. `page` has the title, icon and key, the database an item is in (`databaseId`), and by what the reader reaches an item (`source`): its database, or a project shared with them. A device has no list of all items, and hides a notice once neither the page nor its `source` is in its catalog.

The frames carry times (`came`, `laterUntil`, `doneAt`) and `read`; the device works out with `noticeState` which list a notice is in, so nothing is sent when one comes back from "later". Reminders that aren't done stay `reminder` frames, with `laterUntil`, `databaseId` and `source` where they have them; done ones are `notice` frames of the kind `reminder`. A device is sent the latest 300 that are open or put off and the latest 50 that are done (`DEVICE_NOTICES`). If there are more open ones, `limited` names the category `notifications`.

`kind`, the `sign` of a reaction and the `color` of an option may be ones that a device doesn't know yet, and a notice may say more than it knows. Keep such a frame as it came: its fingerprint belongs to the baseline, and an update may know it.

### Comments on offline pages

Use `POST /comments/pages` with the last sequence for each cached page. A changed head appears in `{ incarnation, changed: [{ id, sequence }], unavailable: [id] }`. Every supplied page is checked for live access, including those with a matching sequence. Remove cached threads and drop the stored sequence for every unavailable page. Probe that page without a sequence when it becomes available again. Trash and restore may leave the sequence unchanged. Unchanged heads are omitted and need no thread read.

Use `GET /comments/page` for each changed page. Send its ID and the current incarnation. The response is `{ id, incarnation, sequence, threads, cursor }`. A thread's comments can span replies. Merge thread fragments by thread and comment ID. Send `cursor` with the same ID and incarnation until it is null, then save the sequence alongside the applied threads. If a head changes during paging, `409 personal_comments_changed` asks the client to restart that page. Heads are opaque and include the device's live role and the shared restore generation.

An editable comment has `target.fields.body.revision` on both its replica frame and its comment-page item. The target is null when the reader cannot change that comment.

A comment has `files` (`{ id, filename, mimeType, size, url, width, height }`) and `reactions` (`{ sign, people: [{ id, name }] }`) when it has any, on its replica frame, too. A reaction given or taken back, and a new name of somebody who gave one, change the page's head.

`GET /comments/file` gives a file to whoever is given the comment that has it. `404 not_found` is the answer for a file of a comment that this account isn't given, for one that no comment has, even for the person who sent it, and for one that doesn't exist. The entity tag is the file's ID in quotes, for `If-Range`; the bytes of an ID never change.

### Commands

Use the S06 envelope for every command, including a lowercase UUIDv7, `base` and `dependsOn`. Commands can read signed base revisions from the snapshot's `target.fields`. The usual field ordering and retention rules apply. Send the exact original envelope after a lost reply. Create, reply, edit and delete apply once per account, including across device sessions. Account command receipts use the S06 retention window. Timer run keys have the longer lifetime described below. The device that made a write gets its saved outcome on retry. Another device for the same account receives revisions signed for that session.

| Type | Payload | Base field | Live right |
| --- | --- | --- | --- |
| `task.check` | `{ id, pageId, key, text, checked, today? }`. Use `true` to complete and `false` to reopen. `today` is the device's day of the tap, `YYYY-MM-DD`: a repeating task's next day counts from it, however late the command arrives. One more than two days ahead of the server's day counts as the server's. | `checked` | Editor on an unlocked document. |
| `task.setDueDate` | `{ id, pageId, key, date, timeZone? }` | `dueDate` | Editor on an unlocked, readable document outside Trash. |
| `task.setAssignees` | `{ id, pageId, key, userIds, groupIds }` | `assignees` | Editor on an unlocked, readable document outside Trash. |
| `comment.create` | `{ id: threadId, pageId, commentId, body, format?, files? }`. Supply lowercase UUIDs for the new thread and first comment. | Empty. The outcome includes `commentId`. | Commenter on a page that accepts browser comments. |
| `comment.reply` | `{ id: threadId, body, format?, files? }` | Empty. The outcome includes `commentId`. | Commenter. |
| `comment.resolve` | `{ id: threadId, resolved }` | `resolved` | Commenter. |
| `comment.edit` | `{ id: commentId, body, format?, files? }` | `body` | Own the comment and still be able to comment on the page. |
| `comment.react` | `{ id: commentId, sign, given }` | Empty. | Commenter. |
| `comment.delete` | `{ id: commentId }` | Empty. | Own the comment and still be able to comment on the page. |
| `reminder.dismiss` | `{ id }` | `dismissed` | Own the reminder and read its page. |
| `notification.read` | `{ id }` | `read` | Own the notification and read its page. |
| `notification.dismiss` | `{ id }` | `dismissed` | Own the notification and read its page. |
| `notices.read`, `notices.done` | `{ id: "notices", ids }`, up to 1,000 | Empty. | Own the notices. An ID of anybody else's changes nothing, and the answer doesn't say so. |
| `notices.later` | `{ id: "notices", ids, until }`. `null` brings them back. | Empty. | The same. What was put off, brought back or read after the command was made stays; one that was only read is still put off if `until` hasn't passed. |
| `page.watch` | `{ id: pageId, watching }` | Empty. The outcome includes `watching`, what counts now. | Read the page or item. Refused alike whether it doesn't exist or can't be read. |
| `view.watch` | `{ id: viewId, databaseId, watching }`, with the database that the view is of | Empty. The outcome includes `watching`, what counts now. | To watch: open the view, and its database is the one named. Refused alike otherwise; one that needs the page it is shown on is refused as `validation`. Stopping is answered alike for any ID. |

The commands for notices and watching have no base, and the same one again changes nothing. The time in the command's ID says when the person did it: a notice that came, came back or came due after that is left alone, and so is a later decision about watching (of a view, stopping leaves nothing behind, so an older "watch" that arrives after it counts). So a device can send them again as they were, also after another sign-in.

`comment.create` accepts page-level threads on pages, database rows, and synced-block pages, as the browser does. An `anchor` or `quote` field returns `400 invalid_input`. To reply before the first sync, use the new thread ID in the reply and include the create command ID in `dependsOn`. A reply reopens a resolved thread. To resolve a newly created or replied-to thread, use that command as the dependency for the `resolved` base.

`comment.react` says how a reaction of this account is to be: given or not. One that is so already is applied without a change, so a replay is safe in any device session. It can name the comment of a `comment.create` by the ID that was chosen for it, with that command in `dependsOn`. A comment that is gone, or whose page this account may not comment on, answers `no_permission`.

Trim comment bodies before queueing and require 1–10,000 characters after trimming. Write mentions as `<@userId>`. `format` is `"plain"` or `"markdown"` (`@nibloft/shared/comment-format`), only for a server with `commentFormats`. Without it a new comment is plain and an edit keeps the format the comment has. `files` has the ids of all files of the comment, ten at most, only for a server with `commentFileWrites`; an edit without it leaves them as they are. When one is not there for this account and page, the command is refused with `comment_file_missing` and nothing is written: send that file again and then the comment under a new command ID. Validate the envelope and payload before queueing because a malformed command rejects the entire batch with `400 invalid_input`. Split serialized request bodies by UTF-8 bytes as well as by count. Fifty maximum-size bodies exceed the 256 KiB batch limit.

Show a queued comment with the signed-in account's name and avatar and the local time of creation as `createdAt`. Replace those provisional values with the server's author and timestamp when the comment arrives in the replica or comment-page read.

Fold edits into a create or reply before its first send. After sending, preserve the original envelope for retries and read the comment's `target.fields.body.revision` from the replica or comment page before sending a separate edit. A `{ commandId }` body base pointing to a create or reply yields `validation` because the outcome describes the thread. A queued delete can depend on the create when it already knows the comment ID. `comment.delete` returns the deleted comment ID with empty target fields. Deleting the first comment leaves any replies in the original thread. Deleting the last comment removes the thread.

A create replay stays applied while the thread survives and the account can still comment on its page. A reply replayed from another device session returns the thread's current state. If the thread is gone, reply replay returns `no_permission` and create replay returns `target_deleted`. Resolve has a device-session receipt. Replaying a resolve on a different device session can return `conflicted` or `validation`; refresh the thread and use that session's current revision if resolution is still needed.

Notification dismissal is a personal Inbox preference for the mobile projection. The browser continues to list the notification with its read state. Use a fresh base when reconciling a conflict.

### Editing tasks

Enable the controls independently using `operations.personal.taskSetDueDate` and `operations.personal.taskSetAssignees`. Take `id`, `pageId` and `value.key` from the same task frame. Use the corresponding signed field revision from `target.fields`. The two fields return a floating date string or null and an object with sorted `userIds` and `groupIds`, respectively. A null target or missing field revision means the device has no base for that edit.

- Set `date` to `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm` and send the device's IANA `timeZone` as observed at the edit. The document stores the wall date and time. Reminder scheduling uses that zone, including the browser's earlier instant for a repeated clock time and forward adjustment for a skipped time. All-day reminders count back from 09:00. An existing reminder keeps its owner and reuses its offset when the new date supports it. An offset outside the new set defaults to zero. A new date inserts an unreminded mention at the end of the task line.
- Set `date` to null to remove the current date mention and its reminder. If the line has more dates, the browser's first-date rule promotes the next one.
- Send both assignee arrays for a replacement. Empty arrays remove all explicit assignees. Keep the IDs of existing mentions the user wants to retain, including IDs missing from the directory. Kept mentions keep their node, position, ID and attributes. New mentions go at the end of the line and must be in the browser's @ directory, including its guest rules. Assignment changes affect the browser's My Tasks filter and the personal replica. Existing mention rules notify only newly mentioned readers and skip the author.
- Send the exact original envelope after a lost reply. The receipt is scoped to the device session. Replay checks the current page instance, grant, Trash and lock state before returning the saved outcome. The directory can change after an applied write without changing its receipt. Another device gets updated values in its stream and must use its own signed base for a new edit. Reusing an ID with different input in the same session returns `id_reused`.
- A malformed payload returns `400 invalid_input`. Bad or foreign bases, mismatched IDs, an invalid time zone, or an unknown or unavailable assignee return `refused` with `validation`. Insufficient access, locked documents, and documents in Trash return `no_permission`, `locked`, and `target_trashed`. A stale signed base returns `conflicted` with the current task fields. If the key no longer identifies a task, the new commands return empty current fields. Refresh the replica and let the user review a proposed retry with a new command ID.

Each exact base contains an HMAC-SHA-256 of the field value and Yjs line identity, scoped to the task and field and keyed by the server secret. The identity binds the task and first block to the full line, item attributes and the latest Yjs completion update. A browser check followed by a reopen invalidates all three task bases even if the visible values match again. The signed `checked` field also binds the reader's rendered task text. The server issues editable proofs once it has indexed the line identity and compares them against the live document in the write transaction. Treat the signed bases as opaque tokens.

A browser date or assignee edit that restores the prior content on the same line leaves the original base usable. Any edit to the task's own text makes its date and assignee bases stale. After a change to `APP_SECRET`, the server refuses submitted bases signed with the old secret as `validation`. Refresh the replica and show the queued intent for review before retrying with a new base.

A queued `task.check` with a pre-upgrade base or changed task text goes to Changes not sent for review. This includes changed rendering after a reference is renamed, trashed or no longer readable. An old signed check submitted directly to the server returns `conflicted` with the current fields. A due-date or assignee edit can still apply when only the rendered title changes. A check with an otherwise current base and mismatched payload text returns `refused` with `validation`. The browser check reports HTTP 409 with `task_changed`. Applied document changes record a history version with the device editor and publish the stored update to any open browser room.

When discovery has `operations.personal.taskAssigneeDirectory === true`, request `GET /tasks/assignees?pageId=<id>` with the device bearer. The page must be an editable, unlocked document outside Trash. The result is `{ revision, users: [{ id, name }], groups: [{ id, name }] }` and an `ETag`. Candidates follow the browser editor's directory, including its administrator, member and guest visibility rules. The payload contains display labels and IDs. It omits contact details and group membership lists.

Cache a successful result under the account, device session and page for offline use. Revalidate it with `If-None-Match` on reconnect. The server checks authorization before returning a 304. Update the cache on 200, and discard it when the session or page access is lost. An unavailable directory still allows the client to keep the explicit IDs it received in the task frame.

Queue edits to the same task in the intended order. Use `base: { <field>: { commandId } }` with the prior command's ID in `dependsOn`, or wait for a fresh replica. An applied task write supplies `checked`, `dueDate` and `assignees` for the next command. A dependent `task.check` still needs the task's current projected text, so refresh before sending it after an assignee edit that changes the text. Independent commands using the same pre-edit bases can conflict. A failed dependency blocks its successors.

Completing an open repeat schedules it from the later of `today` and the then-current due day. Set the date first if completion should use the new day. Changing or clearing the date on an already completed repeat leaves its scheduled reopening day intact, as editing the date in the browser does. When the scheduled day arrives, the browser advances any remaining date mention to that day and updates its reminder. Reopening manually clears the pending repeat day.

### Timer

When discovery has `operations.personal.timerSync === true`, add `includeTimer: true` to the initial snapshot and to every changes request that starts a batch with a completed cursor and baseline. Omit it when continuing a staged batch. Save the Timer frame in the same fingerprint baseline as the other frames. A Timer upsert has `kind: "timer"`, `id: "timer"`, `pageId: null`, and `value: { state, prefs }`. The state is the browser's saved state, including `rev`. Use `target.fields.prefs.revision` for preferences. The frame uses browser defaults for accounts with no saved values. Disabling Timer removes the frame from the next delta and resets a pending Timer batch. Revalidate discovery after removal and drop queued Timer actions if the plugin is unavailable. Older clients omit `includeTimer`. Older servers can advertise `personal.timer` without `personal.timerSync`.

Post each Timer command to its specific route with the replica cursor's `generation` as `incarnation`. Use the usual S06 `id`, `base` and `dependsOn` fields and preserve the original envelope until the result is known.

| Route suffix | Command | Payload | Base | Successful target |
| --- | --- | --- | --- | --- |
| `/timer/start` | `timer.start` | `{ id: commandId, input: { baseRev, state } }` with a running state | `{}` | `fields.state.value` |
| `/timer/stop` | `timer.stop` | `{ id: commandId, input: { baseRev, state } }` with an idle state | `{}` | `fields.state.value` |
| `/timer/pause` | `timer.pause` | `{ id: commandId, input: { baseRev, runningMs } }` | `{}` | `fields.state.value` |
| `/timer/resume` | `timer.resume` | `{ id: commandId, input: { baseRev, pausedMs } }` | `{}` | `fields.state.value` |
| `/timer/prefs` | `timer.prefs.set` | `{ id: "timer", input: patch }` | `{ prefs: revision }` | `fields.prefs.value` and `fields.prefs.revision` |
| `/timer/log` | `timer.log` | `{ id: commandId, input }` with the browser log payload and no `entryId` | `{}` | `fields.rowId.value` |

Preferences patches may include `sound`, `notify`, `autoStartBreaks`, `autoStartFocus`, and `askBeforeSaving` as booleans. `idleMinutes` is an integer from 0 to 1440. In the optional `durations` object, `focus`, `short`, `long`, `rounds`, and `countdown` are integers with minimum 1 and maxima of 240, 120, 240, 12, and 1440 respectively. Duration values are in minutes and `rounds` is a count. Omitted values retain the current browser settings. Preference edits use one revision for the whole object. The first accepted write from a shared base wins, even when patches touch different fields. Browser preferences writes have their usual patch behavior and advance that revision. Use the same device session's latest signed `prefs` revision or use `{ prefs: { commandId } }` and include that earlier preference command ID in `dependsOn`.

When a duration patch changes the defaults, a saved idle Timer that follows the previous defaults adopts the new durations in the same write. Its state revision advances, and its `writeId` is the preferences command ID. Use the resulting revision from the next replica delta. A state command queued behind that preferences patch can use the predicted next revision and include the preferences command ID in `dependsOn`.

Pause requires a running state. Send the additional time spent running since the base state's `runningSince` as nonnegative integer `runningMs`. The server adds it to `runningSince` to find the instant for the browser pause function. That function folds the interval into `phaseElapsed` and clears `runningSince`. Resume requires a paused state. Send the time spent paused since the base state's `pausedAt` as nonnegative integer `pausedMs`. Older states use `updatedAt` when `pausedAt` is absent, with the anchor floored at `sessionStart`. The server adds `pausedMs` to that anchor, retains accumulated elapsed time and starts a new running interval. These are manual transitions within the current session and phase.

If a Pomodoro or countdown reaches the phase boundary before the user pauses, send the phase change first. Use `timer.stop` to save a finished countdown or a stopped session. Use `timer.start` with the next running phase's state to continue a Pomodoro, then send any pause against that write's new revision and include its ID in `dependsOn`. For a phase that should wait at its boundary, start it at the boundary and pause it with `runningMs: 0`. A pause at or past the current phase's end returns `refused` with reason `validation`.

Measure locally initiated intervals on the device's monotonic clock. When adopting a remote state, estimate the elapsed time at observation as `max(0, estimatedServerTime - anchor)`, using the response's HTTP `Date` as a clock reference. Add monotonic time from observation to the action. Snapshot the duration at the action and use that value on every send, including after offline delays. The server uses the saved timeline. Transport delay and device wall-clock corrections do not change the supplied interval. The duration and resulting browser timestamps must fit within 0–8,640,000,000,000,000 ms. An instant more than five minutes ahead of the server clock in a device start, pause or resume returns `refused` with reason `validation`. UUIDv7 command IDs still use the S06 replay and clock-skew rules.

For each state command, take `baseRev` from the saved state. To queue a transition behind a local state write, use its predicted next revision and include its ID in `dependsOn`. Each accepted state write increments `rev` by one and stores the command ID as `writeId`. A stale state revision returns `conflicted` with `current.fields.state.value`. A stale preferences revision returns `conflicted` with `current.fields.prefs`. Reconcile to the supplied state or preferences before deciding whether to queue a new edit with a fresh ID. The wrong source state or a malformed base returns `refused` with reason `validation`; a malformed request envelope returns `400 invalid_input`.

For pause, resume, and preferences, replays in the same session return the saved outcome. The account keeps applied command IDs for the S06 retention window. A matching envelope replayed through another session can recover the applied target with revisions signed for that session, subject to the normal dependency checks. Reusing an applied ID with different input returns `id_reused`. A Timer write produces a single saved state or preference update under retries. Device writes and browser writes use the same storage and send the usual Timer live events to the account's browser tabs. Members, administrators, and admitted guests can change their own Timer.

For logs the command ID becomes the entry ID. One entry ID creates at most one row per account, including across device sessions. The optional input `runKey` identifies the same run across clients as `sessionStart:trackerId` or `sessionStart:trackerId:focus:round`. A browser state-write suffix does not participate in this key. The server commits the run key with the row and uses the same standard row creation, default templates and row-added automations for all clients. With an explicit `retry: true` in the envelope, a client can reevaluate a known access, lock, deletion or validation refusal using the same command ID and payload. The server preserves an applied replay and still verifies its generation and live access. Database structure locks keep columns and views read-only while rows can still be logged. A device can supply the original `databaseId` to fence logs when a tracker is retargeted.

With `operations.personal.timerLogDestination: true`, send `input.destination` as `{ accountId, databaseId, workspaceId }` alongside `input.trackerId`. Freeze these fields when authorizing the draft. An optional legacy `input.databaseId` must match the binding. The server verifies the signed-in account, database editor grant, original workspace, current tracker/database pair, team membership where applicable, and Timer policy. It repeats these checks in the row write transaction and before returning an applied replay or reusing a saved run. An inaccessible destination returns `no_permission`, and a changed database, workspace or tracker binding returns `definition_edited`. After confirming authorization for the original destination online, use the same envelope with `retry: true` to reevaluate a refusal. Keep revoked or unverified drafts locked against copying, export, discard and replay. Other personal operations use their own authorization.

Older clients can still send unbound logs. Keep a bound draft locked when the discovery flag is absent or false. A bound request can reuse a saved run only when its recorded workspace and tracker match. Runs saved before destination provenance was recorded can still be deduplicated by legacy requests.

The `operations.personal.timerLogRenewal` capability means the server keeps Timer run keys when it prunes command receipts. A `run:` record is retained until the user is deleted. An explicitly reviewed expired log may use a fresh command ID with the same run key. Both browser and device logs resolve that key to the same row, including when a device did not receive the first response. For keys pruned before this upgrade, a device can provide the original command UUID to find the row in the user's last 200 Timer logs. A key and history record that have both been pruned can no longer identify the original row.

If two iPads renew the same old run whose key was pruned before this upgrade, the iPad with the original command ID can recover the old row from history. If the iPad without that ID renews first, it may create a second row before the original history record can be found.

The `operations.personal.timerLogReuseNotice` capability means a device log that reuses a saved row with different stored values returns `reused: true` and the database and row IDs in the signed outcome fields. It also returns `trashed: true` when the saved row is in the Trash. The saved row is kept. The browser response still contains the row ID.

### Limits and refusals

The default replica page has 100 operations. Request up to 200. Each reply sends at most 512 KiB of operations. The snapshot body allows 1 KiB, changes 700 KiB, comment heads 16 KiB, command batches 256 KiB and Timer writes 24 KiB. Command batches hold up to 50 commands. Comment head probes accept up to 64 pages. Comment page reads accept up to 100 comments or thread fragments per reply and send at most 512 KiB.

Comment activity checks live page access before applying the 2,400-thread projection limit. It allows up to 12,000 frames and 8 MiB. Task projection checks up to 20,000 candidates, uses the browser's active and recent-done limits, and allows up to 4 MiB. Reminders check up to 2,000 candidates. Reminders and notifications each allow up to 2 MiB. The server holds up to one partial replica batch per device, two per account and 16 per process, for five minutes. Serving the final page or returning a reset releases its staging slot. Each device can start 12 replica batches per minute and shares the normal device request budget. A throttle returns `429 too_many_requests` with `Retry-After`.

- `400 invalid_input` covers an altered, foreign, or incorrectly paired cursor, an invalid baseline, and malformed input.
- `401 session_revoked` ends replication and replay for that device. Discard its staged data.
- `409 personal_reset` includes a reason. For `access_changed` or `batch_unavailable`, discard the partial batch and retry from the last fully applied cursor or start a snapshot. For `generation_changed`, reconcile queued edits and take a new snapshot.
- `409 commands_reset` refuses writes from an old generation.
- `503 personal_checkpoint_unavailable` means the checkpoint write failed. Retry after the response's `Retry-After`.
- S06 returns a typed outcome for each command. A missing grant returns `no_permission`, a known removed target can return `target_deleted`, and locks return `locked`. The server rechecks access before returning a stored outcome that includes target state.
- `no_permission` means the account lacks the current comment grant or another author owns the comment. Drop the pending write and refresh access. Purge cached comments when the page is no longer readable.
- `target_deleted` on create replay means the server created the thread and it has since been removed or its page trashed. Drop the optimistic thread and refresh the page. A missing edit or delete target also returns `target_deleted`. Drop the pending change and refresh the page. A fresh create on a permanently deleted page returns `no_permission`.
- `validation` on a well-formed create on a supported page means a thread or comment ID collided or was retired. If the discussion is still needed, retry with fresh thread, comment, and command IDs. For other validation errors, correct the input before queueing a new command.
- `conflicted` on an edit supplies the current readable body and revision. Show the current body alongside the pending edit and use its revision with a new command ID if the author chooses to apply the edit again.
- `id_reused` means the command ID already belongs to a different envelope. Replay the original envelope or assign a new ID to a new edit. Page locks allow all three comment commands, as on the browser routes.

## Recipient seam

Import `personalEventRecipients(db, event)` from this area. For reminders, pass `{ kind: "reminder", pageId, userId }`. For comments, pass `{ kind: "comment", pageId, threadId, authorId, mentioned, reply, skip }`, with the ids of the people the comment mentions. It returns an account-to-reason map using live page access. Mentions take precedence over thread participation, and the author is excluded. The browser's notification writer and reminder sender already use this function. Thread resolution updates the replica and has no notification fanout. Delivery and client registration stay with the push area.

## Sidebar reminder badge

Discovery advertises `operations.personal.reminderBadge`. Set `reminderBadge: true` on snapshot and changes requests for a `reminderBadge` count on the final response of the batch. It counts due reminders and unread mentions or replies exactly as the browser sidebar does, at the time of the read. The count includes only notifications and reminders that account can see now. It also works when some reminder frames exceed the projection limit. Keep the final count alongside the applied batch. It is not part of the baseline fingerprints. Existing personal cursors continue to work.

The badge uses a separate read after the replica transaction, with current session and page access. The server reuses the per-account count until the personal sequence or relevant grants change, the journal floor moves, the next reminder becomes due, or the sync generation changes.
