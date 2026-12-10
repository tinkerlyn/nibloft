# Mobile File annotations

The discovery flag is `operations.annotations.reconcile`. The negotiated contract stays at 2.
All routes require a device bearer token. Use the catalog's current `incarnation` and the
original file's `{ id, sha256 }` from the [asset manifest](../assets/README.md) or an annotation read. Annotation IDs
are UUIDs. The file's ID and digest identify the immutable PDF to which the device anchored
its changes. Ordinary Document attachments and other assets are outside this API.

## Reads

Call `GET /api/mobile/v1/annotations?pageId=<id>&incarnation=<generation>`.
The optional `limit` is 1–256 and defaults to 256. The server also limits a page to about
4 MiB. A read hashes and records an unstamped legacy original when needed, using the asset
manifest's hash budget. Annotation reads allow 120 requests per minute per device session,
with a separate 60-per-minute budget shared by the two write routes. The instance-wide
device limit also applies. Successful pages contain the following fields.

| Field | Meaning |
| --- | --- |
| `status`, `mode` | `"page"` and either `"full"` or `"delta"`. |
| `incarnation`, `file` | The restore generation and the File body's `{ id, sha256 }`. |
| `head` | The upper sequence bound for this File and this read, held fixed through pagination. |
| `annotations` | Live `FileAnnotation` values including `rev`, in sequence order. |
| `deleted` | In a delta, deleted annotations as `{ id, revision }` in sequence order. |
| `next` | The continuation token, or `null` on the last page. |
| `cursor` | A checkpoint for the next delta, or `null` while `next` is present. |

Continue a read by passing `next` alongside `pageId` and `incarnation`. Start a delta
with `since=<cursor>` from a completed read. Consume all pages before advancing the checkpoint.
Replace the local projection on a completed full read. Merge a delta by ID and revision and
remove the entries in `deleted`. Reads coalesce changes to the latest state of each ID. An
edit made while paging can move an ID beyond the current upper bound. The next delta carries
the newer revision. Use the opaque checkpoint, since the numeric head alone grants no read position.

Both tokens are signed for the account, device session, incarnation, File page and PDF identity.
A token copied between those scopes is refused with `400 invalid_cursor`. A changed PDF on the
same page returns `{ status: "reset", incarnation, reason: "file_changed" }`. A read whose
position predates the retained deletions returns the same reset shape with `reason: "cursor_pruned"`.
In both cases discard the staged pages and start a fresh full read. An old incarnation returns
`409 mobile_generation_changed`. Refresh the catalog before continuing.

To fetch one live annotation, pass `annotationId=<uuid>` alongside `pageId` and
`incarnation`. Omit `since` and `next`. The response is
`{ status: "annotation", incarnation, file, annotation }` with a `FileAnnotation` or
`null` for a missing or deleted ID.

## Commands

| Method and route | JSON request | JSON response |
| --- | --- | --- |
| `POST /api/mobile/v1/annotations` | `{ pageId, incarnation, file, command }` | `{ incarnation, outcome }` |
| `POST /api/mobile/v1/annotations/batch` | `{ pageId, incarnation, file, commands }` | `{ incarnation, outcomes }` |

A command contains a lowercase UUIDv7 `id`, a target UUID `annotationId` and a `type`.
Assign the annotation ID when the local annotation is created. Mint the command UUIDv7
when first attempting to send the command, and persist the exact request and ID before
sending it. This keeps time spent offline before the first send out of the replay window.

A `create` has the browser PUT's `value` with `kind`, `color`, `anchor` and optional
`comment`. A `change` has a positive integer `baseRev` and the browser PATCH's `value`
with any of `color`, `anchor` and `comment`. A `delete` has only the IDs, type and positive
`baseRev`. Send the revision in `baseRev` and the PDF digest in `file.sha256`. All commands
in a batch share the same page, incarnation and PDF. A request can carry up to 16 commands
and 4 MiB of JSON. Browser ink and anchor validation also applies.

A response carries one result per input, in order. The total serialized `current` values
across a response are limited to 4,048,576 bytes, leaving room for the result envelopes
within 4 MiB. A stale-base outcome always carries `id`, `annotationId` and `rev`, the
revision at the first conflict. If the live value fits, the outcome includes `current`
with its own revision. Otherwise the outcome carries `reRead: true`, including when the
annotation has since been deleted. Fetch it with the targeted read described above.

| Outcome | What the device does |
| --- | --- |
| `applied` | Final for the command. Record `annotationId`, `revision` and `deleted` and remove the command from the outbox. An identical change at the current revision can keep that revision. |
| `stale_base` | Final for the command. Merge against `current` or fetch the annotation when `reRead` is set. Send any reconciled edit under a new command ID with the live base. |
| `target_deleted` | Final for the command. Remove the target from the local projection. A retained tombstone includes its `current` ID, revision and deletion time. Creating a deliberate replacement requires a fresh annotation ID and command ID. |
| `file_changed` | Final for the command. Fetch the new original and reconcile the anchor before sending a new command ID. |
| `file_unavailable` | Final for the command. If the original becomes available, confirm its identity and send any remaining intent under a new command ID. |
| `no_permission`, `locked`, `target_trashed` | Final for the command. Recheck the page, file and base after access or lifecycle state changes, and use a new command ID if the edit is still intended. |
| `id_in_use` | Final for the command. For a deliberate create on this file, reconcile first and choose a fresh annotation ID and command ID. |
| `id_reused` | The submitted payload is refused for this command ID. Retry the original exact payload for its receipt, or reconcile and mint a new ID for a different edit. |
| `session_mismatch` | The command cannot be replayed from this session. Reconcile from a read before deciding to send a new command ID. |
| `expired` | The command UUIDv7 is outside the 30-day window, even if it was never sent. Read current state before retrying uncertain work. Mint a new command ID for any remaining intent and keep the annotation's own ID. |
| `clock_skew` | No receipt is stored. Correct the device clock and use a freshly minted command ID with the same annotation ID after reconciling any earlier attempt. |
| `validation` | Final for the command. Correct the invalid value and send it under a new command ID. |

Viewers can read. Commenters can create and change or delete their own annotations. Editors
and owners can change or delete any annotation. The same rules apply to guests and directly
shared File rows. A locked File remains readable.

The server checks whether the original exists in storage and revalidates the live session,
generation, page rights, lock, trash and stored file identity in one immediate transaction.
New commands and their receipts commit together. Expected per-command refusals allow subsequent
commands in the batch to run. An unexpected database error rolls back the batch.

Keep the exact command and ID when a reply is lost. Applied and refused receipts replay their
first outcome. Conflict receipts keep only the command ID, annotation ID and first revision.
The original session can see the live value on replay while it still has access to the page
and original. A retry from a new session is refused without applying anything, even after the
first session row is removed. Receipts follow S06's 30-day window and five-minute future skew.
After rollover, the generation checkpoint prevents replay against a restored copy.

Browser tombstones retain their original 90-day lifetime. The server keeps IDs purged after
this migration for the attachment's lifetime. The retired-ID record keeps the attachment and
annotation IDs. Attachment deletion cascades to these records.
The server has no records of IDs purged before the migration. A nonzero-base operation against
any missing ID is fenced regardless of when it was deleted.

The browser also refuses a PUT with a nonzero base against a missing annotation, a PUT reusing a
known purged ID. A browser or API-token PUT can preserve the SHA-256 of an older anchor. A
PUT supplying the current stored digest for a missing original reports `file_unavailable`.
Device commands require the current original identity.
