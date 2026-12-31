# Native push

S13 serves the iPad install and event API. The [mobile push contract](../../../../../packages/mobile-push-contract/README.md) defines signatures, time limits, and the app’s direct relay enrolment. The [relay threat model](../../../../../docs/mobile/push-relay.md) describes what each party learns.

## Self-hosted setup

Set `APP_URL` to the canonical HTTPS origin of the Nibloft server. Set `MOBILE_PUSH_RELAY_ORIGIN` to the exact HTTPS origin the publisher provides for the signed iPad build. For an independently signed build, use the HTTPS relay that serves that build’s APNs topic and environment. The default is off. In Compose, set both variables in `.env` and recreate the Nibloft container. The server needs outbound HTTPS access to the operator-selected relay. The iPad also needs direct access to its pinned relay. Keep the Nibloft server clock synchronised with NTP.

The server generates one Ed25519 sender key for its issuer and instance ID. Keep the hidden `.mobile-push-*.pem` file in the server’s persistent data directory with its owner-only permissions. Built-in backups exclude that file and clear the native push tables in the database copy. A restored backup requires fresh consent. An independent clone must generate its own key. Changing the issuer, relay origin, or sender key also requires fresh consent and a new installation key. The app can directly revoke the old binding at its pinned relay. An old capability lapses within seven days.

Mobile discovery includes `operations.push = { registration: true, contractVersion: 1, relayOrigin }` after a successful relay version probe. A startup or failed probe can leave the flag absent until the next probe, within about 30 seconds. The iPad independently pins the publisher relay and compares its origin with the advertised origin before enrolment. Treat an absent flag as remote push unavailable and continue foreground sync and local reminders. To turn the integration off for the instance, unset the variable and restart.

## iPad API

All routes start with `/api/mobile/v1/push`. Requests use an HTTPS connection to the pinned Nibloft instance and a live `nibloft-ipad` session bearer. The scope registry admits device credentials on the caller’s own account. Reads use account `viewer`, and POST, PATCH and DELETE use account `full`. Guest sessions are eligible while guests are enabled and have live access to the event’s page. Each response uses `Cache-Control: no-store`. Times are UTC Unix seconds and deadlines are exclusive. Send strict JSON, at most 2,048 UTF-8 bytes. The POST, PATCH and DELETE routes have a per-session budget of 30 requests per minute.

| Method and path | Request and result |
| --- | --- |
| `GET /registration` | `{ status, available, categories }`, and with `?v=2` also `sends`, the kinds that the relay takes. When the session has an installation it also includes `installationId`, `receipt` and `renewAt`. |
| `POST /registration/prepare` | `{ installationId }` returns the P01 registration intent. Generate the installation key after the user consents and iPadOS authorizes notifications. Store the private key in the Keychain with a `ThisDeviceOnly` accessibility class. Restoring a backup to another iPad then requires a new key and enrolment. An intent lives 10 minutes. A different session cannot claim that installation key. A session must remove its previous installation before reserving another key. |
| `PATCH /registration` | `{ installationId, categories }` replaces the category choices and returns registration state. The list starts empty. Valid values are `reminder_due`, `comment_reply`, `mention`, `assigned` and `watched`. Set choices before or after commit. An empty array pauses all categories. |
| `POST /registration/commit` | Send the P01 commit body and `Nibloft-Push-Signature` header after proving the challenge to the relay. The server accepts verified work with HTTP 202 `{ status: "pending" }` and `Retry-After: 2`. Repeat the same signed commit after the delay to receive HTTP 200 and its P01 receipt. Keep the signed commit until you have the receipt. |
| `DELETE /registration` | `{ installationId }` returns 204. Local consent and pending entries are cleared immediately. Also send the app-signed revoke at the pinned relay, including when signing out or after iPadOS turns off notifications. Use a fresh installation key to enrol again. |
| `POST /pending` | `{ installationId }` returns `{ events: [...] }`, newest first. Each unread event has `eventHandle` (or `null`), `kind`, `occurredAt`, and `destination`. |
| `POST /resolve` | `{ installationId, eventHandle }` returns one event in the same shape. A reminder destination contains `{ pageId, reminderId }`. A comment destination contains `{ pageId, threadId, commentId }`. A direct or group page mention contains `{ pageId, mentionId }`, with the page as the navigation destination. A notice contains `{ pageId, noticeId }`, and `threadId` if it is about a comment. |

Apps read these answers strictly. What came with the kinds `assigned` and `watched` is therefore only in the answers to `GET /registration`, `POST /pending` and `POST /resolve` with `?v=2`: these kinds, `sends`, `databaseId` in the destination of a row (which opens as an item of that database), and `again: true` for what was put off until later and came back. Without it an app gets what it got before.

A person can change the choice of an iPad in the browser, too: `GET /api/account/push` lists the iPads on which they switched on notifications, `PUT /api/account/push/:id` changes some of the kinds. The app compares `categories` with those it last knew and takes over what was changed there. Switching an iPad on is done on it alone.

Read registration state before renewal. `preparing` means enrolment is unfinished. `active` includes the receipt and `renewAt`, the first second with less than four days left. Use the same installation key, the current capability ID as `replaces`, and P01’s foreground renewal scheduler. `stale` means the capability is unknown, revoked, or awaiting recovery. `lapsed` means the known lease has expired. Either can use the same installation key and a new challenge. `unregistered` means the session has no current binding. APNs invalid-target feedback clears the affected installation and returns this state. Use fresh consent and a fresh key if the user re-enables it.

When iPadOS reports a different APNs token, run the foreground enrolment challenge again with the same installation key, the new token and the active capability ID as `replaces`. Keep the topic and environment pinned to the build. A successful commit rotates the lease. Send the token only to the pinned relay.

An exact commit retry by the same live device can recover its receipt until the lease ends, the binding is revoked, or renewal supersedes it. Keep retrying the signed commit under the P01 maintenance rules while redemption is uncertain. If the relay consumes the grant and loses its response, recover through P01's app revoke and new-key flow.

### Response codes

| Status | When it occurs | Client action |
| --- | --- | --- |
| `400` | A body route received malformed JSON, duplicate fields, or data outside the route schema. Commit can also return the relay's `time_out_of_window` or `payload_rejected` with `relayTime`. | Correct the body. For a clock error, show a temporary setup failure and retry on a later foreground. |
| `401` | Any route received missing, expired, or ended device credentials. | Follow S02 refresh or reconnect rules. |
| `404` | Prepare found a key claimed by another session, a retired key, or a different key already reserved for this session. PATCH or pending found no matching registration. Pending requires a completed enrolment. Resolve found no visible event for this installation. Commit found no matching unexpired intent or exact receipt, or could not verify the installation signature. A session for a different client receives 404 on every route. | For commit recovery use P01’s definitive-absence path. For a missing event, show pending. For a different key on this session, remove the old registration before using the new key. |
| `409 registration_limit` | Prepare found eight live leases or enrolment intents for this account, or the instance is at its installation storage cap. | Show the device limit and let the user remove an unused registration. Retry later if the instance cap remains full. |
| Other commit `409` | The relay refused the grant, including `installation_limit` when the APNs target has too many installations. | Follow the named P01 outcome. |
| `413` | A body exceeded 2,048 UTF-8 bytes. | Send a body within the limit. |
| `429` | A device request budget is exhausted. | Wait for `Retry-After` when present, then retry. |
| `503 unavailable` | Prepare or commit could not use push for this instance. | Continue local reminders and foreground sync. Retry after the response's `Retry-After`. |

After a push and on foreground, fetch pending alerts using the profile which owns the installation. Use the handle only to select an entry or to resolve its destination. A push can beat the relay response, so pending may already show the corresponding event without its handle. If a valid session has the wrong installation or account, or access or the source event is gone, resolution returns the same 404 as an unknown handle. Invalid or ended credentials follow S02 admission errors regardless of the handle. Foreground personal sync remains the source for older reminders and notifications.

## Queue and lifecycle

| Limit | Value |
| --- | --- |
| Installation rows | 8 live leases or enrolment intents per account. The 5,000-row instance cap includes stale bindings and temporary revoke tombstones. |
| Unsent events | 64 reminder rows and 64 rows of all other kinds per account. Instance-wide, 5,000 unsent rows per lane, 10,000 total. Full lanes can drop new native rows. Browser notifications continue. |
| Settled history | 128 per account and 10,000 per instance in each lane. The oldest settled records are pruned to fit these limits. |
| Delivery and history | Submit within five minutes of the local event. The relay deadline is normally 240 seconds after the first send. Pending entries are retained for up to 24 hours within the history limits. |
| Background passes | Up to 16 sends, 6 redemptions, 6 revokes, and 2 feedback checks per pass. The worker starts a pass at most once per second and serializes passes. A relay HTTP call has a 3-second timeout. |
| Retry | Back off from 2 seconds up to 2 minutes and honor the relay’s longer retry delay. Sends keep their original random idempotency key and deadline across transient failures. An explicit `time_out_of_window` permits one correction using the returned relay time and the same key. |

Native alerts cover comment replies, mentions in comments, page body text and group mentions in page bodies, and the [notices about items](../../../../../docs/TRACKER_CONTRACTS.md#watching-and-notices): assigned to somebody, and changes of what they watch. The existing browser comment and page mention notification records define the audience and also enqueue native events in the same SQLite transaction. Page and group mentions exclude the author and people without live page access, including on trashed pages. The due-reminder job uses the same S11 recipient function before recording a native event. The worker rechecks session lifetime, consent, audience and page access before sending. Both pending and resolve recheck the account’s live access. Reminders go first. A queued alert of any kind but a due reminder, or one accepted in the preceding minute, coalesces later alerts of the same kind for that installation. Coalesced events still appear in pending. Pending also covers events that arrived while an opted-in capability was stale or lapsed.

A notice that was put off until later comes back as a `reminder_due` alert when that time is reached. The worker looks for these every five seconds. One that was missed for more than five minutes, because the server was stopped, sends no alert and is in Notifications all the same.

The relay says in its discovery which kinds it takes. To one from before `assigned` and `watched` the server sends the first three only. The other events are in the pending list all along, and are sent if the relay is brought up to date within their five minutes. The server looks every 30 seconds, so a newer relay needs no setting and no restart here.

The server calls relay discovery and nonce GET routes and sends signed redeem, send, feedback, and sender-revoke POSTs. A send body contains exactly the capability ID, a random per-event idempotency key, a fixed category, and the deadline. The relay generates the event handle. All destination data stays in Nibloft. Database transactions finish before the worker calls the relay. Each enrollment is backed by the signed app commit and an APNs challenge receipt handled at the relay. The server requests a 6.5-day lease. The relay accepts leases between six and seven days, so keeping both clocks synchronised also protects enrolment and feedback.

A session revoke, expiry, sign-out, account disable or deletion ends consent locally and queues a sender revoke. A revoke cancels outstanding relay work for the installation. A revoke tombstone carries no account or session ID. After the relay confirms, the local tombstone prevents reuse of the key for 24 hours. A banner already accepted by APNs can still appear after opt-out. Removing a category stops future submissions, including unsent queued entries. The app should ignore late hints for categories the user turned off.
