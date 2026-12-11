# iPad catalog changes

`POST /api/mobile/v1/catalog/changes` uses a device access token. Discovery advertises `operations.changes.deltas` under catalog contract version 2. Version 2 changes the S04 page tree sort fields and the watermark. Start with a new snapshot when upgrading a version 1 catalog. The server requires contract 2 and keeps `/api/mobile/v1` as its fixed route prefix. This is a read operation with a JSON request body. S03 classifies POST as a write method, so the route declares the full self-account scope. Guests have that scope on their own account, with the read-only browser database query as the POST guest policy.

## Starting and applying a batch

1. After applying a complete [catalog snapshot](../catalog/README.md), send its `watermark`. After a successful catch-up, send the last fully applied `cursor` instead. Send `fingerprintVersion: 1` on every request. Include an optional numeric `limit` from 1 to 500. The default is 500.
2. The server returns the applied watermark and an empty batch when there are no applicable events. If it responds with `409 catalog_changes_retry` and `baseline_required`, repeat the request with a `baseline` for the same applied catalog. A device can also send the baseline in the first request.
3. For the baseline, choose a fixed ordering of the locally applied frames. Hash the canonical bytes defined below with SHA-256. Concatenate the 32-byte digests in that order and encode the bytes as unpadded base64url. Include every frame exactly once, including spaces, Favorites, recents and the sidebar. Preserve this local ordering through all pages of the batch.
4. Stage `changes` in order. A `remove` operation, when present, comes first. Its unpadded base64url `mask` has one bit per baseline frame, starting with the low bit of each byte. A set bit removes the frame at that position. An `upsert` carries a snapshot frame and replaces the same entry key. Entry keys are type and ID for pages and spaces, type and page ID for Favorites and recents, and the type alone for the sidebar.
5. While `more` is true, submit the returned `cursor` with an optional new limit and omit the baseline. This cursor is a position within the staged batch. `watermark` is null until the final response. Atomically apply the full staged batch and save its final cursor and watermark. A changed frame may be removed and reinserted under the same key. After applying the batch, purge derived data for keys that actually left the projection.

The common envelope has `cursor: { stream, generation, position }` and `more`. The catalog stream is named `catalog` and uses the snapshot incarnation as its generation. Positions are opaque and signed for the account, device session, stream and generation. They survive access-token refresh for that session. A cursor can be retried with the same or a different limit. A completed cursor survives process restart with the same app secret and generation. A different device, account or altered cursor receives `400 invalid_input`. A watermark contains a signed frame count scoped to the account, so the same account can resume from that watermark after a new device session. Carry the fields through exactly as issued.

## Fingerprint version 1

Begin with the ASCII bytes `v1:`. Encode the complete frame object including each key and each null value. The following prefixes and decimal digits are ASCII.

| Value | Bytes |
| --- | --- |
| Null | `n` |
| Integer | `i`, the signed base-ten integer, then `;`. Zero is `0`. Use no leading zeros or plus sign. |
| String | `s`, the decimal count of its UTF-8 bytes, then `:` and the UTF-8 bytes. Preserve the decoded Unicode scalar sequence, including combining marks. |
| Array | `a`, the decimal item count, then `:` and each encoded item in array order. |
| Object | `o`, the decimal field count, then `:` and each encoded key string followed by its encoded value. Sort keys in ASCII order. |

Hash these bytes with SHA-256. A slash or quote is an ordinary decoded character. JSON escaping, object key order, whitespace and Unicode normalization are outside the encoding. The server echoes `fingerprintVersion` on successful responses and returns a typed refusal for an unsupported version. [Shared implementation](../../../../../packages/shared/src/mobile-changes.ts) · [Swift-readable vectors](../../../test/fixtures/mobile-changes-fingerprint-v1.json)

## Authorization and removals

The journal is server-side. The database transaction rechecks the device and reads the journal clock and projection from the same SQLite view of the data. A probe checks the caller’s spaces, grant ancestry and account events in the retained journal. Structural events can affect shares below the changed page. The check follows live and journaled hierarchy edges in both directions. Frame-local changes are filtered by live read access, trash and the caller's own row references. The response to an unrelated edit is identical to the response before the edit.

A surviving page whose parent is missing starts a new root, as it does in the snapshot projection. Migration `0005.02` records every permanent delete, and signed contract-2 watermarks are issued after the migration has run. The server follows the deleted parent's recorded edge when the delete is inside the window. An earlier delete is already reflected in the applied catalog.

The server keeps a private scan checkpoint for a device session and its exact applied watermark. When a probe finds no applicable events, subsequent probes start from that checkpoint. SQLite persists progress after at least 256 scanned sequence numbers, and the server caches more recent scan positions in memory. An active session can continue past a pruned public watermark if its checkpoint covers the missing history. The server also keeps the highest discarded visit sequence per account and the highest discarded sequence for all other events. With a live checkpoint, this lets a session cross a pruned gap consisting entirely of other accounts' visits. An unverified pruned interval requires a snapshot. Checkpoints never transfer to a different device session or restore generation.

Migration `0005.01` records structural changes and direct-share rank and removal events. Migration `0005.02` stores scan checkpoints, summarizes discarded visits and preserves deletion edges for rows and other journaled parents.

The comparison uses the same visibility, hierarchy, ordering and personal references as a fresh snapshot. Each currently authorized frame either matches a baseline fingerprint or is an upsert. Every unmatched baseline position is marked for removal. This covers descendants after an ancestor move or unshare, changes in personal row references, and ordering changes outside the subtree. Removal masks address the caller's own submitted positions. Every ID, title and parent link in an upsert comes from the current authorized projection. The server retains only the bounded delta for paging and uses the submitted fingerprints during comparison.

A partial batch can continue after events scoped solely to another account. A potentially relevant event invalidates the batch before another staged frame is sent. The client discards the partial batch and retries from the last fully applied cursor or snapshot watermark. A batch that expired, was replaced on the same device, or belonged to a previous process also requires this retry. When guests are disabled, the session layer returns `401 session_revoked`. Treat a revoked or expired session as a reason to clear staged data, stop replay, and reconcile local access on the next sign-in.

## Resets and limits

| Response | Client action |
| --- | --- |
| `409 catalog_changes_retry` with `baseline_required` | Send the last applied catalog's fingerprints. |
| `409 catalog_changes_retry` with `batch_changed` or `batch_unavailable` | Discard staged pages and retry from the last applied position. |
| `409 catalog_changes_reset` with `generation_changed` | Reconcile pending edits against the new generation and take a fresh snapshot. |
| `409 catalog_changes_reset` with `cursor_pruned` | Take a fresh snapshot. The retained journal and session checkpoint cannot cover the unscanned interval. |
| `409 catalog_changes_reset` with `cursor_ahead` | Take a fresh snapshot. The requested sequence is above the maximum. |
| `409 catalog_changes_reset` with `change_too_large` | Take a fresh snapshot. The server exceeded a reconciliation or delta limit before emitting a batch. |
| `409 catalog_snapshot_only` with `catalog_too_large` or `projection_budget` | Pause delta retries. Refresh by snapshot no more often than the `Retry-After` delay, currently five minutes. After a successful refresh, probe again to see if incremental sync is available. |
| `409 unsupported_catalog_fingerprint` | Use the returned `fingerprintVersion` when supported, or update the app. |
| `400 invalid_input` for a completed cursor from an earlier session | Fall back to the last applied watermark for the same account. |
| `429 too_many_requests` | Retry after the response's `Retry-After` delay. |
| `503 catalog_checkpoint_unavailable` | Keep the applied state and retry the request after five seconds. |

There is no wall-clock expiry for a completed cursor. A device can be offline for as long as its session remains usable and its last proven scan position stays within the retained sequence window for the same generation. The journal keeps the newest 200,000 sequence numbers, pruning every 1,000 insertions. An account's offline duration therefore depends on writes to the whole instance. The floor is `coalesce(min(seq) - 1, 0)`.

The comparison accepts up to 60,000 baseline frames, at most 2,560,000 base64url characters. The server authenticates and checks the baseline’s exact encoded length before decoding. Accounts with more than 60,000 frames, more than 160,000 caller candidate visits, or more than one million visits above their readable roots use paced snapshots. Ordinary database rows and the total size of the instance do not set the budget. The ancestor walk deduplicates common private paths. The delta allows up to 10,000 upserts with a total of 4 MiB of serialized upsert operations and one removal mask. Each reply holds up to the requested number of operations and at most 512 KiB of serialized operations. The work to prepare the delta is synchronous on the SQLite connection. Continuations read the already bounded response in process memory. The [benchmark](../../../bench/mobile-changes.md) records the costs of comparison and paging.

A partial batch lasts five minutes. Each device can retain one partial batch, each account two across devices, and each server process sixteen. Finished pages are retryable until the partial batch expires or is replaced. Each account gets 10 comparisons per minute across its devices. A probe that detects no relevant changes uses no comparison allowance, even if it carries a baseline. A failed watermark publication returns the comparison allowance and leaves any existing batch in place. A device with more frames than the supported baseline size needs a fresh snapshot when the probe requests a baseline.

## Restore generation and writes

`sync_instance.incarnation` is the authoritative generation. A full Nibloft backup marks its SQLite copy to rotate the incarnation on startup. Every installation of that archive rotates before handling requests, including when restoring to a new machine. The stable discovery instance ID remains in the backup.

For database-file rollbacks, the server records the startup journal clock and the highest subsequently published catalog watermark in a sidecar named `nibloft.db.mobile-generation` beside the database. Nibloft backup ZIPs exclude it. On startup, a lower database sequence or a different incarnation than the sidecar causes rotation. This catches restoring an older database while keeping the sidecar. A corrupt checkpoint rotates the generation and is recreated. An existing directory at the checkpoint path prevents startup and is reported by name. Unknown fields from later server versions are preserved on the same generation. If a watermark write fails, the server logs the cause once per failure episode and returns a retryable `503`. An initialized database also rotates when the checkpoint is missing. After a full data-folder or filesystem rollback, start once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`. [Deployment restore procedure](../../../../../docs/DEPLOYMENT.md#restoring-sync-generations)

S07 publishes the independent Document clock as `documentSeq` in the same sidecar. Startup checks both clocks. S08 files must add their own published high-water mark. The catalog sequence detects rollback only for work covered by its own journal.

Server writers, including S06 commands, should import `assertMobileGeneration(db, presented)` from `src/mobile/changes/index.ts`. Present the generation from the device's applied catalog. Call the assertion in the same SQLite transaction as the write, ahead of any receipt handling or mutation. A mismatch raises `409 mobile_generation_changed` and the transaction must leave the write unapplied.

## Sidebar opt-in

With `sidebarVersion: 1`, fingerprint the entire extended page frame as usual. Boolean values encode as the ASCII byte `t` or `f`. The `revisions` object is on the upsert operation, outside its entry. It does not enter the fingerprint. The legacy projection ignores sidebar-only events. Scan checkpoints are kept separately for each projection. See [offline sidebar edits](../catalog/README.md#offline-sidebar-edits) for bulk initialization and checkpoint behavior.
