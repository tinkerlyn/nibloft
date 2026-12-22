# iPad Document snapshots and updates

Use a device access token. Discovery advertises `documents.snapshot`, `documents.updates` and `documents.changes` on mobile contract 2. Every route uses the fixed `/api/mobile/v1/documents` prefix. Documents include ordinary pages and row bodies.

## Read and catch up

Call `GET /api/mobile/v1/documents/snapshot?id=<page-id>`. The reply contains these fields.

| Field | Meaning |
| --- | --- |
| `id` | Page or row ID. |
| `incarnation` | The current S05 restore generation. |
| `revision` | SHA-256 of the full Yjs v1 update, in lowercase hex. Compare it for equality within a Document and generation. A delete changes this value even when the state vector stays the same. |
| `sequence` | The latest committed body position on the Document clock, as a decimal string. Zero means the Document has no recorded head yet. |
| `stateVector` | The server's current Yjs state vector. |
| `update` | A Yjs v1 update that contains the full state. |

Send the local `stateVector` and its `incarnation` in the query to request the difference. Apply the result through Yjs, including its delete set. Binary fields use canonical unpadded base64url. Take the room state when a browser has the Document open. It includes typing that is still pending the regular web save. The sequence tracks committed changes, so it can advance when that same state is saved. If the server stops before saving browser typing, a device update that refers to missing items needs the earlier updates before it can apply.

To check cached Documents, send `POST /api/mobile/v1/documents/changes` with `{ incarnation, documents: [{ id, sequence }] }`. The response is `{ incarnation, changed: [{ id, sequence }], unavailable: [id] }`. It compares the saved positions for up to 64 supplied IDs against the current heads. After reconnecting, probe the cached IDs in groups of up to 64 and fetch a snapshot for each changed ID. Advance its saved sequence only after applying that snapshot. Discard cached bodies for unavailable IDs and reconcile access. The route checks current access for each ID, even when its sequence matches. It works after any length of time offline within the same restore generation. Each Document has one head, which web and device saves update in place. Body saves leave the S05 catalog journal for structural changes.

## Submit updates

Send `POST /api/mobile/v1/documents/updates` with `{ id, incarnation, updates: [{ id, update }] }`. The outer ID names the page or row. Generate each inner ID as a lowercase UUIDv7 at queue time. Keep that ID and the original bytes until acknowledgment. Send prerequisite updates first. The server processes the batch in input order and commits it atomically. It returns `{ incarnation, outcomes: [{ id, outcome: "applied", revision }] }` in input order. Newly accepted updates carry the revision after the batch. A replay carries its original saved revision.

An immediate SQLite transaction rechecks the device, generation, edit grant, trash ancestry, page type and the target's lock. The server stages the updates in a private copy of the loaded room or stored snapshot. It checks encoding and missing dependencies per update and validates the resulting body projection once per changed batch. The database commits the merged Yjs state, derived data, delivery intent and S06 receipts together. After commit, the same turn applies the integrated delta to the loaded room and flushes it to browser peers. The Hocuspocus update origin skips the debounce for this publication. A queued browser save of those same bytes also skips the redundant store. If publication fails, the server removes the room and closes the WebSockets carrying it with code 4000. The browser reconnects, authenticates again, and merges any edits it still holds with the durable state. The server ignores queued saves from the discarded room.

The device account is recorded as `updatedBy` for the commit, including when that commit also saves pending browser typing. History versions credit the editors whose work accumulated since the last version, including device edits made while the room was closed.

Receipts reuse the S06 table, lineage, generation, retention cutoff and 30-day window, with the same five minutes of future clock tolerance. A Document key prefixes the UUID to keep it outside structured command dependencies. It binds the page ID and the exact binary update. A successful replay applies no additional body or effect writes. A new ID for bytes already present in the authoritative store records a receipt without saving the body again. If those bytes are only in the live room, the write stores them before acknowledging.

The authoritative data is Yjs. The server projects JSON for existing features and encodes the snapshot directly from Yjs, preserving unfamiliar XML nodes, marks and attributes as Yjs items. Deletions and conflicts use the regular Yjs rules. A browser history restore deletes the existing body items and inserts the restored version into the same room. When an offline device returns, inserts at surviving parent items can merge alongside restored content. Edits inside a deleted block can be hidden by that deletion. The browser and the device converge on the same resulting body.

## Strict updates (design, not yet implemented)

> **Not yet implemented.** This is the design for review. Nothing in this section is live, and discovery does not
> advertise it, until this note is removed.

Yjs has no move and no conflict: an update always applies. Two outcomes are acknowledged as `applied` although the
device's intent is lost:

- **Content that arrives deleted.** The device typed into a paragraph or text node that another client has since
  deleted or moved (a move is a delete and a copy: the browser's Backspace join deletes the second paragraph, and
  y-tiptap deletes a paragraph's second text node when it merges it into the first). The characters integrate as
  deleted items and show nowhere.
- **Content deleted unseen.** The device deletes a node (its join deletes the second paragraph and copies its text into
  the first) that another client has typed into since the device last read. The deletion takes the other client's
  characters with it, and the server collects them.

A device that asks for strict updates has such a batch refused, with nothing committed, unless the batch's own delete
sets name that content. Naming content says the device has seen it: it read the server's state and copied the content
elsewhere (a repair) or decided to drop it. A refused device reads, repairs and sends again.

### Request and discovery

Discovery advertises `operations.documents.strictUpdates: true`. Only then send `"strict": true` in the update
request, `{ id, incarnation, strict, updates }`; an older server refuses the unknown field with `400 invalid_input`.
Without the field, or with `false`, the route is unchanged: the server attaches no check and decodes nothing more. An
accepted strict batch gets the ordinary reply.

### The rule

While staging, the server collects for each fresh update:

- **arrives deleted**: content units the update inserts that are deleted when its transaction ends;
- **deletes**: content units that existed before the update's transaction and that the transaction deletes, whether the
  update's delete set names them or they go with a node it deletes.

A **content unit** is a sequence item (not a map entry) holding text (`ContentString`), an embed (`ContentEmbed`) or a
node (`ContentType`): characters, inline embeds, paragraphs, text nodes, list items, hard breaks and other atoms.
Formatting marks (`ContentFormat`), attributes (map entries, whatever their value) and deleted placeholders are not
content.

The batch is refused when a collected unit is not in the union of the delete sets of the request's fresh updates. The
rule in one sentence: a strict batch is taken only if it names everything it deletes and everything of its own that is
deleted on arrival.

- **Per batch.** A unit may be named by any fresh update of the request, before or after the one that deletes or
  inserts it. Updates taken earlier under their IDs add nothing: their delete sets are applied already, so they cannot
  name anything a fresh update deletes or brings in.
- **Names refer to what the server holds.** A delete set naming an item the server lacks leaves the update pending, as
  today (`409 document_dependencies_missing`). An edit and the repair naming its content therefore travel in one
  request, the edit first.

### Refusal

| Response | Meaning or action |
| --- | --- |
| `409 document_update_hides_content` | The body adds `id`, the first fresh update in input order with unnamed content, and `reason`: `arrives_deleted` (content it inserts arrives deleted) or `deletes_unnamed` (it deletes content the batch does not name); `deletes_unnamed` when one update does both. Read the difference from the state the updates were made on, repair, and send the same IDs and bytes again followed by the repair, in one request. |

The check runs inside the immediate transaction after staging and before the projection, so the body, receipts,
history, search text, Document head, changes journal, delivery intent and room stay as they were. The write is charged
like any batch with fresh IDs, since the server staged the Document. The refusal lists no items and carries no server
state: the device needs the snapshot difference to repair anyway, and the rule is deterministic over the state it reads,
so a device can check its repair before sending it. The message is user-visible text in all five languages
(`error.documentUpdateHidesContent`).

### Where the line is drawn

- **Attributes are not content.** Map entries lose last-writer-wins conflicts all the time: the web stamps `editedBy`,
  `editedByName` and `editedAt` on every edited block, and both sides write block attributes. Yjs deletes the losing
  value on arrival, and deletes a node's attributes with the node. Counting them would refuse ordinary concurrent
  editing. y-tiptap 3.3.1 and the document model write attributes with `setAttribute` and plain values (`ContentAny`);
  neither writes a Yjs type as an attribute value.
- **Formatting marks are not content** (decided). Yjs's own cleanup deletes redundant marks after remote edits, and a
  concurrent mark on moved text stays on the deleted original on the web too. A mark lost with a joined paragraph loses
  formatting, not text.
- **Everything else in a body is text or a node**: the projection accepts only elements, text nodes and strings.

### What the check relies on in Yjs 13.6.33

- `cleanupTransactions` emits `beforeObserverCalls` after sorting and merging `transaction.deleteSet` and before its
  `finally` collects garbage (`tryGcDeleteSet`). At that point the delete set lists every item the transaction deleted:
  those the update's delete set names (`readAndApplyDeleteSet`, `Item.delete`), the live children and attributes of a
  deleted node (`ContentType.delete`), items integrated under a deleted parent and map values that lost
  (`Item.integrate`). Each still has its content, `parent` and `parentSub`. `transaction.beforeState` tells which
  existed before.
- An item whose neighbour or parent the server has collected integrates as a `GC` struct (`Item.getMissing` leaves it
  without a parent and `Item.integrate` writes a `GC`) and never enters a delete set. So "arrives deleted" is read from
  the update's own structs, decoded once while its encoding is checked, against the staging store after the
  transaction: a range is deleted when the store holds a deleted item or a `GC` there.
- The decoder drops `parentSub` when an item has an origin, but the item's info byte keeps bit 6 for a map entry
  (`Item.write`). The decoder subclass that `assertUpdateEncoding` already uses records the info bytes.
- Only the update's own transaction counts (`Y.applyUpdate` marks it non-local). The formatting cleanup
  (`cleanupYTextAfterTransaction`) runs in later local transactions and deletes only marks.

A test pins each of these, so a Yjs upgrade that changes one fails the suite.

### Replays

A request whose updates were all taken earlier returns the saved receipts, strict or not, without staging. A request
that mixes taken and fresh updates stages and checks the fresh ones; when they are refused, nothing is committed and no
receipt is returned, the taken ones' included. Receipts bind the page and the bytes, not the mode: a batch refused in
strict mode can be sent without it and is then taken as today.

### Cost

The check reads only what the batch touches: the fresh updates' structs, and the staging store's items in the ranges
each transaction deletes (one binary search per range). It does not walk the Document. In the spike (staging only,
346 KB Document of 1,500 paragraphs, median of 15 runs), 16 typing updates took 2.84 ms without the check and 2.57 ms
with it (noise), and one update deleting 500 paragraphs 3.09 ms and 3.43 ms. Route measurements come with the
implementation. No migration and no new storage; the charge is unchanged.

### Liveness

Each round costs the device a send, a snapshot difference and the resend. A resend is refused again only if another
client adds content to what the batch deletes, or deletes what it types into, between the device's read and the server
staging the resend. A browser typing steadily into a paragraph the device joins can refuse it several times, but only
while each keystroke lands in that window: the first pause longer than a read and a send ends it. The spike pins it: a
browser typing after each of four reads refuses four rounds, and the fifth send is taken, in nine requests. With 30
requests a minute shared by the three routes, a device affords about ten rounds a minute; it should stop after a few in
a row and fall back.

### What strict mode does not catch

- **Edits that do not pass through this route.** A browser that moves a paragraph before it has received the device's
  typing deletes that typing afterwards, in its own update through the room. Browser typing still on its way when a
  device's join is taken arrives deleted through the room. Strict mode protects what the server holds when it stages
  the batch.
- **Typing left behind.** When another client moves the text around the device's typing without deleting its node, the
  typing stays where that text was. The browser's Enter after `Alpha` in `Alpha line`, with the device typing ` ipad`
  after `line`, gives `Alpha ipad` and ` line`.
- **Text twice.** Two clients that move the same text both write a copy; nothing unnamed is deleted.
- **Marks and attributes**, as above.
- **What a name means.** The server cannot tell a device that looked from one that names everything; naming is the
  device's statement.

### What a device must guarantee

- Send `strict` only where discovery advertises `strictUpdates`.
- After a refusal, read, then resend the refused updates unchanged (same IDs and bytes) followed by the repair, in one
  request.
- Name every content unit a repair accounts for: the characters it copies and also nodes. The iPad's move repairs
  (`MoveTracker`) name the characters a rescue or follow copies, which passes for typing and joins. A hard break, or a
  list item the iPad made, inside a node another client deleted is neither followed nor named, so it is refused again.
- Name content no repair can place, for example once it is kept as recovery text; otherwise the batch is refused every
  time.
- Stop after a few rounds in a row and fall back: send without `strict` (today's behaviour) or keep the edit as recovery
  text.

## Refusals and limits

| Response | Meaning or action |
| --- | --- |
| `401 session_revoked` | End the device session and reconcile access at the next sign-in. |
| `404 not_found` | The Document is missing, in the trash or unavailable at the requested access level. |
| `423 locked` | The Document's own lock prevents writes. A database's lock leaves its row bodies editable. |
| `409 unsupported_page_type` | Use the contract for the target's page type. |
| `409 mobile_generation_changed` | Take a fresh catalog and Document snapshot. Reconcile pending edits against the new generation before retrying. |
| `400 invalid_input` | Correct the envelope or base64url encoding. Use a canonical Yjs vector with its generation. |
| `400 invalid_document_update` | The update is malformed or the resulting Document cannot be projected. |
| `409 document_dependencies_missing` | Send the missing predecessor updates before this batch. Refresh the snapshot if necessary. |
| `409 document_update_id_reused` | A saved update ID belongs to different bytes or a different page. |
| `409 document_update_expired` | The update is outside the S06 replay window. Reconcile it against the current body. |
| `409 document_clock_skew` | Correct the device clock before retrying. |
| `413 payload_too_large` | Split the update batch or send a smaller request. A large state vector requires a full snapshot. |
| `413 document_too_large` | Try a difference from a recent state vector. If the reply is still too large, use the browser to work with the Document. |
| `429 too_many_requests` | Wait for the `Retry-After` delay. |
| `503 catalog_checkpoint_unavailable` | Retry after five seconds. Reuse the same IDs and bytes. |

The three routes share 30 requests per minute per device session, in addition to the general admission budget. Send one to 16 updates, up to 128 KiB per decoded update and 256 KiB combined. The update route caps JSON at 351,574 bytes. Change probes cap JSON at 16 KiB. Snapshot requests accept state vectors up to 4 KiB decoded. Replies allow up to 4 MiB of decoded update and state-vector bytes combined. The server processes full Yjs states up to 16 MiB and accepts updates to Documents nested at most 256 levels in the projection. Validation and access refusals leave the body, history and receipts unchanged.

Writes also share 32 units per minute per session and 64 units per minute per account across all its sessions. A batch with fresh IDs costs one unit for each started 512 KiB of estimated Document and update bytes, up to 32 units. The server uses the larger of the stored size and the estimated live room size, then adds the update bytes before encoding. A batch of saved receipts uses only the general request budget. A room publication or checkpoint failure can follow a successful commit. Retry with the same IDs to recover the receipts.

## Shared save effects

| Effect | Coverage in `test/mobile-documents.test.ts` |
| --- | --- |
| Yjs state, JSON projection and FTS search text | **updates browser search, projection, history, backlinks, reminders, stamps and button revisions** checks the browser content and search routes. |
| Edit timestamp and author, reminder index and history | The same test checks the stamp and reminder record and reads the saved version through the browser. **uses the same history interval** compares 25 device batches with 25 browser saves and checks the accumulated authors. **keeps the first version** covers a stored body before its first edit. |
| Mentions and push notifications | The same test drains the durable S06 delivery intent through the normal worker. The worker calls the web's `onStored` hook. Mention records deduplicate delivery. The worker claims a delivery before calling the external hook, so an interruption after the claim can leave delivery incomplete, as with other S06 effects. |
| Backlinks | The same test reads backlinks through the browser. They query the stored JSON. |
| Button definition index | The same test resolves a button and then verifies its revision changes when the configuration changes. |
| Document heads and the `sync_changes` journal | **reports web and peer body changes** verifies catch-up, access checks and an unchanged S05 catalog clock. **converges with an open browser** checks the Document head after a delete-only write. The existing `sync_changes` trigger sees the same page write. |
| Automation and webhook behavior | **keeps automation and webhook triggers on the same row operations as the browser** verifies that body writes leave row-triggered runs and webhook dispatch untouched. Automations use row additions, property changes, dates and schedules. Buttons run through the action routes. |

Device responses publish the independent Document high-water mark as `documentSeq` in the S05 generation sidecar. Startup compares it with the Document clock and rotates the restore generation if an older database lost a published body change. **survives an abrupt process exit** starts a separate server process, discards the live room without flushing the browser debounce, verifies the body and receipt after restart, then checks the reset with the older SQLite file.

## Live reads and presence

When discovery advertises `operations.documents.liveRead` and `livePath`, open the advertised WebSocket URL on the server's origin, using `wss:` for HTTPS. The path is `/collab?device=1`. The first decoded `device` query value selects device mode when it is `1`. Extra query parameters have no effect. Open one socket per Document and use the page or row ID as the Hocuspocus room name. Set the authentication token to `<access-token>.<incarnation>.<nonce>`, where `incarnation` is the S05 generation from the snapshot and `nonce` is 16 fresh random bytes in lowercase hex. Send credentials only in the authentication frame. Omit cookies and the HTTP Authorization header.

A valid device session with viewer rights can open an ordinary Document or row body. The browser's page grants, group grants, workspace inheritance and guest setting also apply here. A lock permits reads. Trashed Documents, including Documents with a trashed ancestor, are unavailable.

Initialize the live replica from an S07 snapshot and keep it separate from the local editor and its unacknowledged edits. Send one Yjs SyncStep1 with a state vector of up to 4 KiB. If the vector is larger, send an empty vector. The room sends the missing state and deletions. The server silently drops further SyncStep1 messages and all inbound SyncStep2 and Update messages before room processing. Browser edits and committed S07 writes reach live clients through the same room.

The room starts from the saved body and can include browser typing still waiting to be saved. If the replica contains local-only state or came from a discarded room, recreate it from a full snapshot before joining again. Yjs sync merges differences and cannot erase arbitrary local-only items. Keep pending edits in the local queue and send them through the S07 receipt route.

Live sync messages carry Yjs state, while the S07 snapshot supplies the revision and the committed sequence. Advance the saved sequence only after applying a snapshot. After disconnection, probe the saved sequence with `documents/changes` and fetch a new snapshot when required. For a room reset, take a full snapshot and rejoin with a fresh live replica. Servers without the live flags support polling through these same routes.

If discovery also advertises `presence`, send standard Yjs awareness after the initial sync with `user: { name, color }` and an optional `cursor: { anchor, head }` using Yjs relative positions into the shared body. Send no private fields or unsent Document content. Set the awareness client ID to 2³² plus the first six bytes of SHA-256 of the UTF-8 string `<access-token>:<nonce>`, read as an unsigned big-endian integer. With HocuspocusProvider 4.9, assign this ID to the live replica's `Y.Doc.clientID` before constructing the provider. The server accepts one valid JSON entry for that ID, with at most 4,096 encoded bytes per update and 20 updates per second per connection. It drops malformed or excess updates and relays accepted presence without inspecting individual fields. Presence is ephemeral and disappears when the socket closes or its awareness times out.

The server allows four concurrent room connections per device session, 12 per account, and 256 admitted sockets across the server. Connections waiting for authentication use a separate pool of 64, with eight per IPv4 address or IPv6 /64. IPv4-mapped addresses count as IPv4. Successful authentication, refusal, and pre-authentication closure release the pending place immediately. If the peer leaves the close handshake unanswered, the server terminates the transport after 250 milliseconds.

Admission allows 120 upgrades per address or prefix, 24 authentication attempts per session, and 60 per account in one-minute windows. Each session can start 12 syncs per minute. The initial authentication frame is limited to 512 bytes and the Hocuspocus address to 160 characters. Before admission, the WebSocket receiver caps a message at 4 KiB. After admission, it caps a message at 4,608 bytes. The cap applies to the whole message, including fragments. Oversized messages close the socket with code 1009. A Hocuspocus authentication denial is followed by a transport close. Open a new socket to try again.

The device must authenticate within 10 seconds. After admission the server uses the browser's Hocuspocus idle rule. Every 60 seconds it checks whether more than 60 seconds have passed since admission, the last forwarded room frame, or the last WebSocket control Pong, whichever is later. The server forwards the initial SyncStep1 if the room is ready, valid awareness updates, and QueryAwareness frames within budget. A SyncStep1 received during room loading waits for the room and uses the admission time for the idle check. A client without presence can send an empty QueryAwareness for the same room address every 25 seconds, up to four frames per minute. The keep-alive requires no response. Dropped frames do not extend either deadline.

| WebSocket or Hocuspocus response | Client action |
| --- | --- |
| `4000 revalidate` | Recheck access and fetch a full snapshot before retrying. This can follow a page move or a room reset. |
| `4000 document_unavailable` or authentication denial `document_unavailable` | Stop live reads and reconcile access. Try again when the Document becomes available. |
| `4000 mobile_generation_changed` or authentication denial `mobile_generation_changed` | Refresh the catalog and take a new snapshot. Reconcile pending edits before retrying. |
| `4000 access_token_expired`, `4000 session_ended`, or authentication denial `access_token_expired` | Use a refreshed access token and a fresh nonce. |
| `4000 session_expired`, `4000 session_revoked`, or the corresponding authentication denial | End live reads and sign in again before trying to regain access. |
| `4401 mixed_credentials`, `4401 unauthorized` or `4401 bad_token` | Correct the origin, headers or authentication frame before retrying. An HTTP bearer credential can also receive HTTP 403 before upgrade. |
| `4403` following authentication denial | Read the reason in the denial frame. `bad_token` requires a valid access token. `room_limit` requires closing a room. `awareness_id_in_use` requires a fresh nonce. `retry_in_60` requires waiting 60 seconds. Use the generation, session, and access actions above for the matching reasons. The default `permission-denied` means the server could not set up the room. Retry with backoff and check the snapshot route if it persists. |
| `4429 retry_in_60` | Wait at least 60 seconds before retrying. |
| `4429 pending_limit` | The address or server has too many sockets waiting for authentication. Back off and open a fresh socket when a pending place is available. |
| `4429 server_busy` | The server has 256 admitted sockets. Use backoff until an admitted place is available. |
| `4408 Connection Timeout` | Open a fresh socket if the Document is still open. Authenticate within 10 seconds and resume heartbeats. |
| `1000 provider_initiated` | The client closed the room. Reopen when the user needs live updates again. |
| `1009` | Correct the oversized WebSocket message before reopening. |
| `4205` | Reset the live replica from a full snapshot and open a fresh socket. |

The server closes the whole socket when the access token or session expires, the session is rotated or revoked, the account loses access, the page stops being a readable Document, or the restore generation changes. Access tokens last up to 12 minutes, so an open Document can expect to reconnect with a fresh access token at least every 12 minutes. Session deadlines have a timer even on a quiet socket. In-app changes trigger revalidation. For out-of-band changes the server checks credentials and incarnation every five seconds and Document access every 30 seconds.
