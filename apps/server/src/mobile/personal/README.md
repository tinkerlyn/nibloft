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
| POST /api/pages/:pageId/comments | None | Comment on the page. An anchored thread needs a document. |
| POST /api/comments/threads/:threadId/replies | Queued | Comment on the page. |
| POST /api/comments/threads/:threadId/resolve | Queued | Comment on the page. |
| PATCH /api/comments/:id | None | Own the comment and still be able to comment on the page. |
| DELETE /api/comments/:id | None | Own the comment and still be able to comment on the page. |
| GET /api/comments/notifications | Replicated | Own the notification and read its page. |
| POST /api/comments/notifications/read | Queued | Own the notification. Mobile also checks current page access. |

Timer routes use the browser prefix `/api/plugins/timer`. The plugin must be enabled.

| Browser method and suffix | Device equivalent | Browser right |
| --- | --- | --- |
| GET /state | Online | Own the timer. |
| PUT /state | Queued start and stop | Own the timer and supply its current revision. |
| GET /prefs | None | Own the preferences. |
| PUT /prefs | None | Own the preferences. |
| GET /trackers | None | Own the tracker list. |
| PUT /trackers/:id | None | Own the tracker and edit the database. |
| DELETE /trackers/:id | None | Own the tracker. |
| GET /databases | None | Edit the listed databases. |
| GET /databases/:id/columns | None | Edit the database. |
| POST /databases/:id/columns | None | Edit the database structure. |
| GET /context/:databaseId | None | Read the context and edit the tracker database. |
| GET /trackers/:id/options/:propertyId | None | Edit the tracker database and read the related data. |
| POST /trackers/:id/options/:propertyId | None | Edit the tracker and relation databases. |
| POST /log | Queued | Own the tracker and edit the database. |
| DELETE /log/:rowId | None | Own the logged entry and edit the database. |
| GET /trackers/:id/totals | None | Own the tracker and edit the database. |
| POST /templates/:kind | None | Member or administrator with permission to create in the workspace. |

Fastify's generated HEAD routes follow the browser GET rights and are outside device scope.

## Device routes

All routes start with `/api/mobile/v1/personal`. Use a device access token. Discovery contract 2 advertises `personal.tasks`, `personal.reminders`, `personal.comments`, `personal.commentPages`, `personal.notifications` and `personal.timer`. Timer availability follows the built-in plugin. Admission is self-account. Each command checks the live page or database grant in its write transaction.

| Method and suffix | Request | Result |
| --- | --- | --- |
| POST /snapshot | `{ limit?, cursor? }`. Omit the cursor to start. | Personal page. |
| POST /changes | `{ cursor, baseline?, limit? }`. Include the baseline with a completed cursor. | Personal page. |
| POST /comments/pages | `{ incarnation, pages: [{ id, sequence? }] }` | Changed heads and unavailable page IDs. |
| GET /comments/page | `id`, `incarnation`, optional `cursor` and `limit` query | One page of thread fragments. |
| POST /commands | `{ incarnation, commands }` | S06 command outcomes. |
| GET /timer/state | No body. | `{ state }` from the Timer plugin. |
| POST /timer/start | `{ incarnation, command }`. Use `timer.start`. | S06 command outcomes with one entry. |
| POST /timer/stop | `{ incarnation, command }`. Use `timer.stop`. | S06 command outcomes with one entry. |
| POST /timer/log | `{ incarnation, command }`. Use `timer.log`. | S06 command outcomes with one entry. |

### Snapshot and changes

Each page is `{ cursor: { stream: "personal", generation, position }, more, changes, limited }`. A frozen batch gives every page the same logical cutoff. While `more` is true, continue on the same route with the returned cursor and omit the baseline. Stage the pages locally. Apply the full batch and save its completed cursor together. A pending position can be retried while the batch is staged. The final page releases the staging slot. If the final reply is lost, retry from the last fully applied cursor or start a fresh snapshot. A completed cursor survives a server restart and stays tied to the device session.

An upsert is `{ op: "upsert", frame: { kind, id, pageId, value, fingerprint, target? } }`. Use `kind` and `id` together as the key. The replica includes threads the account started, replied in, was mentioned in, or received a notification for. A thread frame carries its anchor, quote and resolution. A comment frame carries one comment and its thread ID. Events carry `{ id, threadId, kind, commentId, createdAt }`. Event kinds are `new_comment`, `reply`, `mention`, `resolve` and `reopen`. A mention event goes to the notified account. A comment deletion removes its comment frame and associated events. Migration captures existing comments, mentions and each currently resolved thread.

Task and reminder values use the browser projections. Tasks include the active and recent-done lists. Reminder values contain `remindAt` and the due flag at the cutoff. Notifications cover the latest 50 items in the browser Inbox before personal dismissals. A read or dismiss affects the same account across its devices.

Save each frame's fingerprint as opaque data. For the next changes call, choose a fixed ordering for the applied frames. Decode each fingerprint from base64url, concatenate the 32-byte values in that order and base64url-encode the bytes without padding. A `{ op: "remove", mask }` operation, when present, comes first. The mask is base64url without padding. Its low bit addresses the first frame in that baseline. A changed entry can be removed and upserted under the same key. Purge derived data for entries removed from the final replica. Losing a grant removes every affected frame in the next complete delta.

The S05 restore generation governs cursor validation and command execution. A personal high-water mark shares the catalog's sidecar checkpoint so a database file rollback that only lost personal writes also rotates the generation.

A completed cursor binds the personal replica clock, the account's grant revision, locale and applied fingerprints. The server refreshes up to 500 pending task index entries before checking the shortcut. A delta with unchanged inputs and no time transition returns without projecting the replica. A change runs a bounded comparison.

If a category exceeds its work, frame or byte budget, `limited` includes `{ category, reason: "projection_limit" }` and the other categories still advance. The comments limit means some threads were left out. Within its budget, the stream keeps the most recently active readable threads. Read older or unusually large threads through the page routes. Apply the removal mask and keep applying deltas.

### Comments on offline pages

Use `POST /comments/pages` with the last sequence for each cached page. A changed head appears in `{ incarnation, changed: [{ id, sequence }], unavailable: [id] }`. Every supplied page is checked for live access, including those with a matching sequence. Remove cached threads and drop the stored sequence for every unavailable page. Probe that page without a sequence when it becomes available again. Trash and restore may leave the sequence unchanged. Unchanged heads are omitted and need no thread read.

Use `GET /comments/page` for each changed page. Send its ID and the current incarnation. The response is `{ id, incarnation, sequence, threads, cursor }`. A thread's comments can span replies. Merge thread fragments by thread and comment ID. Send `cursor` with the same ID and incarnation until it is null, then save the sequence alongside the applied threads. If a head changes during paging, `409 personal_comments_changed` asks the client to restart that page. Heads are opaque and include the device's live role and the shared restore generation.

### Commands

Use the S06 envelope for every command, including a lowercase UUIDv7, `base` and `dependsOn`. Commands can read signed base revisions from the snapshot's `target.fields`. The usual field ordering and retention rules apply. Send the exact original payload after a lost reply. A reply reopens a resolved thread as the browser does. One command ID creates one reply and one set of notifications per account, including across device sessions. Reply and Timer log keys use the S06 retention window. Reusing an accepted reply ID with a different payload yields `id_reused`.

| Type | Payload | Base field | Live right |
| --- | --- | --- | --- |
| `task.check` | `{ id, pageId, key, text, checked, today? }`. Use `true` to complete and `false` to reopen. | `checked` | Editor on an unlocked document. |
| `comment.reply` | `{ id: threadId, body }` | Empty. The outcome includes `commentId`. | Commenter. |
| `comment.resolve` | `{ id: threadId, resolved }` | `resolved` | Commenter. |
| `reminder.dismiss` | `{ id }` | `dismissed` | Own the reminder and read its page. |
| `notification.read` | `{ id }` | `read` | Own the notification and read its page. |
| `notification.dismiss` | `{ id }` | `dismissed` | Own the notification and read its page. |

Task completion uses the browser recurrence rule. The document retains its next repeat day, and the reminder is updated when the document date moves. Notification dismissal is a personal Inbox preference for the mobile projection. The browser continues to list the notification with its read state. Use a fresh base when reconciling a conflict.

For Timer commands, set `payload.id` to the command ID and use an empty base. For start and stop, send `payload.input: { baseRev, state }` using the browser's Timer state payload. Start requires the running state. Stop requires the idle state. The saved `writeId` is the command ID. The outcome returns `target.fields.state.value`. A stale Timer revision yields a conflict with its current state.

For a log, use the browser's log payload without `entryId` as `payload.input`. The command ID becomes the entry ID. The outcome returns `target.fields.rowId.value`. One entry ID creates at most one row per account, including across device sessions. Mobile and browser logs share row creation, default templates and row-added automation delivery.

### Limits and refusals

The default replica page has 100 operations. Request up to 200. Each reply sends at most 512 KiB of operations. The snapshot body allows 1 KiB, changes 684 KiB, comment heads 16 KiB, command batches 256 KiB and Timer writes 24 KiB. Command batches hold up to 50 commands. Comment head probes accept up to 64 pages. Comment page reads accept up to 100 comments or thread fragments per reply and send at most 512 KiB.

Comment activity checks live page access before applying the 2,400-thread projection limit. It allows up to 12,000 frames and 8 MiB. Task projection checks up to 20,000 candidates and uses the browser's active and recent-done limits. Reminders check up to 2,000 candidates. Tasks, reminders and notifications each allow up to 2 MiB. The server holds up to one partial replica batch per device, two per account and 16 per process, for five minutes. Serving the final page or returning a reset releases its staging slot. Each device can start 12 replica batches per minute and shares the normal device request budget. A throttle returns `429 too_many_requests` with `Retry-After`.

- `400 invalid_input` covers an altered, foreign, or incorrectly paired cursor, an invalid baseline, and malformed input.
- `401 session_revoked` ends replication and replay for that device. Discard its staged data.
- `409 personal_reset` includes a reason. For `access_changed` or `batch_unavailable`, discard the partial batch and retry from the last fully applied cursor or start a snapshot. For `generation_changed`, reconcile queued edits and take a new snapshot.
- `409 commands_reset` refuses writes from an old generation.
- `503 personal_checkpoint_unavailable` means the checkpoint write failed. Retry after the response's `Retry-After`.
- S06 returns a typed outcome for each command. A missing grant returns `no_permission`, a known removed target can return `target_deleted`, and locks return `locked`. The server rechecks access before returning a stored outcome that includes target state.

## Recipient seam

Import `personalEventRecipients(db, event)` from this area. For reminders, pass `{ kind: "reminder", pageId, userId }`. For comments, pass `{ kind: "comment", pageId, threadId, authorId, body, reply, skip }`. It returns an account-to-reason map using live page access. Mentions take precedence over thread participation, and the author is excluded. The browser's notification writer and reminder sender already use this function. Thread resolution updates the replica and has no notification fanout. Delivery and client registration stay with the push area.
