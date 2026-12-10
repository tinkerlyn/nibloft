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
| Document heads and desktop change journal | **reports web and peer body changes** verifies catch-up, access checks and an unchanged S05 catalog clock. **converges with an open browser** checks the Document head after a delete-only write. The existing desktop trigger sees the same page write. |
| Automation and webhook behavior | **keeps automation and webhook triggers on the same row operations as the browser** verifies that body writes leave row-triggered runs and webhook dispatch untouched. Automations use row additions, property changes, dates and schedules. Buttons run through the action routes. |

Device responses publish the independent Document high-water mark as `documentSeq` in the S05 generation sidecar. Startup compares it with the Document clock and rotates the restore generation if an older database lost a published body change. **survives an abrupt process exit** starts a separate server process, discards the live room without flushing the browser debounce, verifies the body and receipt after restart, then checks the reset with the older SQLite file.

## Live read seam

`requireDocument(tx, userId, pageId)` and `readDocumentState(tx, collab, pageId, vector?)` are exported from this area. Use them with device admission and the S05 generation check inside the same read transaction. The state reader takes an existing Hocuspocus room's live state or opens a temporary Yjs document from SQLite. A future subscription can bind to the same room by its page ID and capture the starting state in the same synchronous turn. Repeat authorization after any wait for a room to load. `collab.publishStoredDocument` publishes committed state to ordinary room listeners, including delete-only updates. S07a owns socket admission, read-only transport and presence.
