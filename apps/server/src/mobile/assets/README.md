# Mobile assets

Discovery advertises `operations.assets.manifest` for manifests and downloads. It advertises
`operations.assets.resumableUpload` separately. The negotiated contract stays at 2. Every
route below uses a device bearer token and the fixed prefix `/api/mobile/v1/assets`.

| Method | Route | Input |
| --- | --- | --- |
| GET | `/manifest` | Query has `incarnation`, `pageId` and optional `after`. |
| POST | `/manifest` | JSON has `incarnation` and `pages`, an array of 1–16 objects with `pageId` and optional `after`. |
| GET, HEAD | `/download` | Query has `incarnation` and `id`. Accepts `Range` and `If-Range`. |
| POST | `/uploads` | JSON declares the file and its destination. Returns 201 for an open stage or 200 for a completed replay. |
| GET | `/uploads` | Query has `incarnation` and `stageId`. |
| PATCH | `/uploads` | Query also has the decimal `offset`. Send an `application/octet-stream` body. |
| POST | `/uploads/finalize` | JSON has `incarnation`, `stageId` and `requestId`. |

## Manifests and downloads

Both manifest routes return `{ incarnation, pages }`. Each page is
`{ pageId, assets, nextAfter }` with up to 32 assets in ID order. Use `nextAfter` as `after`
until it is null. A single unreadable page gets 404. If an individual requested page
hits a 4xx refusal, the batch puts `{ pageId, status, error, message }` at that page's
position and continues. A throttled page includes `retryAfter` in seconds.
The manifest scans the saved Document,
including attachment links, the original PDF of a File page, attachment-backed covers
and icons, and Files cells. A database's manifest also includes Files cells of its
live rows. The manifest of an item also lists the files of its section "Files" when a
layout of its database has one. It scans the database's cells once per request and rechecks page and file
access before replying. A row's own manifest includes its own body and cells. A reference grants no
file access. The caller must be able to open the attachment's owning page in the browser.

An available asset is `{ id, size, sha256, mediaType, filename, downloadUrl }`. A missing
or unverified original appears as `{ id, size, mediaType, filename, unavailable: true, reason: "object_unavailable" }`.
For annotation
sync, use the attachment `id` and original `sha256` together. The server exports
`assetIdentity`, and the shared package exports `mobileAssetIdentitySchema` and
`MobileAssetIdentity`. The ID is the same one used by the browser's PDF reader.
The original file is immutable under its attachment ID. The server reads any legacy
file without a SHA-256 from the store once and saves its digest in the attachment row.
This streams the whole file and costs one object read per missing digest. The server
coalesces overlapping hashes for the same object. A device can start up to eight legacy
hash reads per minute. At most four requests can hash legacy assets at once on the server,
with at most two per account across devices.
Subsequent requests use the saved digest. On 429, repeat the manifest after the indicated
delay. It can reuse any digests computed before the refusal.

The signed-in device fetches the relative `downloadUrl` with its bearer header.
The URL carries no credentials. Downloads stream through the server, including when
object-store redirects are enabled for browsers. The strong ETag is `"sha256-{sha256}"`.
Resume with a single byte range and the last ETag in `If-Range`. A matching range gets
206, an out-of-bounds range gets 416 and a mismatched validator gets 200 with the full
file. The response retains the browser's content-disposition, MIME allowlist, sandbox
and no-sniff headers. HEAD applies the same checks and sends the same headers without
the file body. Mobile responses use private, no-store caching. The server serves the
stored original without rehashing it on each download. Reassemble all ranges and verify
the full file against the manifest SHA-256 before caching it.

## Staging and replay

Start with `{ incarnation, requestId, target, filename, size, sha256, mediaType }`.
Set `target` to `{ kind: "attachment", pageId }` or
`{ kind: "filePage", destination }`. The File destination uses the browser's File
page fields for a workspace root, parent page or database row. File pages require
`application/pdf` and the browser's PDF validation. Ordinary attachments use the
same upload-size and file-serving rules as the browser.

A start or status response is `{ stageId, offset, size, expiresAt, maxChunkBytes }`.
Expiry is Unix time in milliseconds. Use a fresh lowercase UUIDv7 for each logical
start and finalize. Retry a request with the same ID and input after a lost reply.
Start returns its original stage and initial offset while the upload is open. If a
start is replayed after success, it returns `200 { status: "complete", result }`. The
result is the saved finalization result. Fetch current status before resuming.
The server writes and flushes chunks one at a time per stage. The acknowledged offset
only advances after the flush. After a restart, retry at the recorded offset. The
server discards any unacknowledged bytes before appending.
Sending the same bytes again at an already acknowledged offset returns the current
offset. A gap, overlap or changed replay gets `409 asset_upload_offset` with the
current offset. A finalize before all bytes arrived returns `409 asset_upload_incomplete`
with the current `offset` and keeps the stage. Resume at that offset and retry finalize
with the same request ID.

Finalize checks permissions again after storing the verified bytes and before
publication. A bad size or digest gets `422 asset_upload_mismatch`. A lost grant,
invalid PDF or mismatch discards the stage. A PDF inspection that could not finish
returns `503 pdf_validation_unavailable` with `Retry-After`. The stage stays open.
Retry finalize with the same request ID after the delay. A successful attachment or File page response is
`{ pageId, asset }`. The attachment or File page and receipt commit in one SQLite
transaction. A retry while the resulting page remains readable returns the saved
result. A retry of a terminal refusal returns the saved error. The S06 receipt table
and its 30-day replay window also cover these results, with an asset-specific key
prefix. Changing input for a request ID returns `409 id_reused`.

## Limits, cleanup and restore

Each account can keep four stages across its devices and reserve twice the configured
maximum upload size in total. Individual stages use the configured upload maximum.
Chunks are at most 1 MiB. Stages expire 24 hours after creation. Startup and a
one-minute cleanup sweep remove expired, revoked and old-generation stages and their
private local spools. Both storage backends use a local spool. The final file uses
the configured attachment backend. The spool is outside the set of backed-up
attachment objects.

Per-session budgets per minute are 30 manifests of one page (GET), 15 manifest batches of up to 16
pages (POST), which is 240 pages, 120 downloads, 30 starts, 60 status requests, 180 chunks and
30 finalizations. Budget or capacity refusals return `429 too_many_requests` with `Retry-After`. The session's usual request
budget still applies. Upload requests and manifest batches have explicit body
limits. A concurrent chunk or finalize may return `409 asset_upload_busy`. The app
can retry the same request. An expired or foreign stage returns 404. If its local data is lost, the
server returns `409 asset_stage_unavailable`. Start another upload in that case.

Every route checks the catalog `incarnation`. A stale one gets
`409 mobile_generation_changed`. Start a new catalog snapshot and reconcile pending
uploads. Attachment inserts and deletes advance the S05 journal. Manifests, downloads
and finalizations that publish an attachment or File page publish that journal's durable watermark before replying.
This lets the restore check detect a database rollback past an asset the device saw.
File page creation follows the catalog's normal page and row projection rules.
Existing catalog frames carry structural metadata. Refresh the
manifest after applying document, page metadata or row data that references assets,
and after reconnect. The S05 removal mask signals loss of a catalog page. Purge
the manifests and cached asset references derived from that page. Keep shared bytes
only while another authorized manifest still references the asset. A fresh manifest
may omit a removed or inaccessible attachment. A download made after revocation is
refused even if the device has the earlier URL or ETag.

## Files cells

Discovery advertises `operations.assets.fileCellUpload: true` when the server supports private preparation and publication
through `row.setCells`. Use the same resumable upload routes with
`target: { kind: "fileCell", workspaceId, databaseId, rowId, propertyId }`. The actor needs current editor access
to the unlocked row at each upload step. The property must be a Files column in the named database.

Finalize returns `{ pageId, fileUpload: { id, attachmentId } }`. The `id` is the UUIDv7 of the start request.
The receipt reserves storage for the prepared original. It provides no download URL. Readers, manifests, shares,
exports and backups receive the file only after publication. If the finalize reply is lost, retry finalize with
the same request ID, or repeat start to recover the preparation. A newly signed-in device for the same account
can recover the same preparation with the original start request ID and matching input in the same incarnation.
An unfinished chunk stage still belongs to the original device session.

Publish with [`row.setCells`](../commands/README.md), setting `payload.fileUploadId` to the preparation ID and
including the attachment ID in the one Files cell being written. Use the usual field base and dependencies.
After checking the account, workspace, row, column and current grant, the server appends the file to the cell
and publishes the attachment in the same transaction. An already committed preparation cannot append the
file again, including after a restore that kept the commit. Uncommitted preparations may only be published in their
original incarnation. Preparations expire 30 days after the start request ID's timestamp.

Require the capability before starting an upload and the private receipt before queuing publication. If the flag
is missing or false, keep existing Files cells readable and leave mobile additions disabled. A server with the
capability never puts a plain `attachment` upload into a cell: on an item it goes to the section "Files".

## The section "Files" of an item

With `operations.assets.pageFiles: true`, a plain upload with `target: { kind: "attachment", pageId }` may name an
item. Each step asks for the editor role on that page and refuses a locked one with `423`, as the browser's upload does.

`GET /api/pages/:id/attachments` gives the section's list and `PATCH` and `DELETE` of
`/api/pages/:id/attachments/:fileId` rename and delete, all three with the browser's answers and checks. Writes take the
`X-Nibloft-Generation` and `Idempotency-Key` headers of the
[online writes](../parity/content-admin/README.md#requests-and-retries). Deleting a file that a text shows gets
`409 file_in_text` or `409 file_in_other_text`, until the request says `?used=1`.

The `row` frame of the database projection has `files`, a short digest of the ids and names in that list, for databases
with a layout that shows it. When it differs from the one the kept list was read with, ask for the list again. It says
nothing of the mark "in the text", which follows at the next reading.

## Files of comments

With `operations.personal.commentFileWrites: true`, an upload may have `target: { kind: "commentFile", pageId, key }`, where `key` is
a random UUID of the device. Each step asks whether the account may comment on the page, as the browser's upload does; for a page it
can't read the answer is the one for a page that doesn't exist. Finalize answers `{ pageId, commentFile: { id } }`. The id is
`commentFileIdOf` of the SHA-256 of `commentFileSeed(userId, key)` (`@nibloft/shared`), so the device knows it beforehand, and the same
key is the same file however often it is sent. The file waits for a comment that names it in `files`
([commands](../personal/README.md#commands)); only its sender can use it, on this page. After a day without one it is deleted, and a
later upload with the same key brings it back.

## Cover images

When `operations.assets.coverUpload` is true, use `POST /api/mobile/v1/covers/upload?pageId=<id>&incarnation=<generation>` with one multipart `file` part. The page must be live and unlocked and the account needs editor access. The route uses the browser upload size limit and checks the actual bytes of PNG, JPEG, GIF, WebP or AVIF files. A successful response is `{ cover, credit: null, copied: true }`. The upload creates a pending attachment and leaves the current cover intact. Use its URL as the `cover` in [the cover command](../commands/README.md#permanent-delete-page-appearance-and-row-copies). Without an operation ID (below), retrying an upload can produce a new pending attachment. The route refuses a file above `MAX_UPLOAD_MB` with `413 too_large`; discovery announces that limit in bytes as `operations.assets.coverUploadMaxBytes`. Unattached and otherwise unreferenced uploads expire after 30 days, and cleanup considers up to 100 per pass. Each device can have up to 16 pending attachments. The server returns `429 cover_draft_limit` at capacity. Attaching a cover frees its slot. Attached covers follow browser cleanup when replaced or removed.

When `operations.assets.coverGallery` is true, read `GET /api/mobile/v1/covers/sources` for enabled libraries and built-in gradients. Search with `GET /api/mobile/v1/covers/search?source=<library>&q=<term>&page=<number>`. Choose a library image through `POST /api/mobile/v1/covers/photo?pageId=<id>&incarnation=<generation>` with `{ source, id }`. This uses the browser's library settings, copy rules, image checks and size cap. Apply the result through `page.setCover`. A copied photo has the same pending lifetime as an upload. A linked photo retains the library URL. Gradients only need the `gradient:<name>` value.

For an attached cover, use its ID from `/api/attachments/<id>` with `GET /api/mobile/v1/assets/download?id=<id>&incarnation=<generation>`. The asset manifest for the page also lists the cover when attached. Save it alongside the authorized page for offline display and remove it when the page or grant is removed. Download requires current read access to the attachment's page. A gradient renders locally. A linked photo uses the library URL and depends on the client or library cache for offline display.

### Replaying a cover preparation

When `operations.assets.coverReplay` is true, both preparation routes take an optional `operationId` query field, a
lowercase UUIDv7. The iPad uses the ID of the queued cover command, which it keeps with the draft. Send the same ID
with the same input after a lost reply, a restart or an app kill:

- An exact replay (same device session, same page and the same bytes, or the same library photo) returns the original
  `{ cover, credit, copied }` without a second attachment or pending slot. The bytes are uploaded again, since the
  route compares their SHA-256.
- The same ID with changed input returns `409 id_reused`.
- Once the draft expired before it was attached, or when the ID itself is older than the 30-day draft lifetime and
  no draft has it, the route returns `410 cover_draft_expired`. Choose the picture again under a new ID.
- After the draft was attached or deleted, the ID is no longer known and a request with it runs as a fresh one.

The record is three columns of the pending draft row (`operation_id`, `operation_hash`, `operation_result`, migration
`0032.01_s19_cover_operations`), so it lives exactly as long as the draft: the attach trigger, the attachment's
deletion and the expiry pass remove it, and the 16-drafts-per-device limit bounds it. The lookup names the device
session and the account, so another device or account never finds it, learns nothing about it and cannot block it;
the same ID there is a different operation. Before answering, a replay passes the checks of a fresh request in the
same transaction: the session and account (`recheckMobileAccess`), the catalog generation, editor access to the page,
its lock, and the pending limit, where the replayed draft keeps its own slot. A copied library photo is replayed
without asking the library again; a linked photo creates no draft and is simply chosen again.

## Custom icons

When `operations.assets.customIcons` is true, `GET /api/mobile/v1/icons` lists the server's custom page icons: the
same library the browser's icon picker shows, newest first. The answer is `{ icons, truncated }`
(`mobileCustomIconList` in the shared package). Each entry is `{ id, name, mediaType, size, sha256 }`, or
`{ id, name, unavailable: true }` when the server could not read the icon's file this time (missing, unreadable or
not a regular file). A device keeps any copy of an unavailable icon it already has and leaves out one it never had;
the entry is not a deletion. The list carries at most `mobileCustomIconLimit` (1000) icons, the newest ones, and sets
`truncated` when the library holds more; a device then keeps cached images of icons missing from the list, since they
may only be older than it reaches. A page uses an icon through `page.setIcon` with the value `icon:<id>`.

The server hashes icon files for the list four at a time and remembers each digest while the file's size and
modification time stay the same, so a cold cache never holds more than four icons (1 MiB each at most) in memory.

Read the bytes with `GET` or `HEAD /api/mobile/v1/icons/image?id=<id>`. The answer carries the image's media type,
`X-Content-Type-Options: nosniff` and the ETag `"sha256-<hash>"`. An unknown ID, an icon deleted in the browser
and an icon whose file cannot be read all return `404`; a malformed ID returns `400 invalid_input`. Both routes are
rate limited per device session: 30 lists and 120 images a minute. The image limit matches attachment downloads
and stays well under the session's overall allowance, so a device that used it up can still sync. Both routes check
the session again after reading files, and the image route checks that the icon still exists, so a device revoked or
an icon deleted during the read gets nothing.

The rule is the browser's. Every signed-in account sees every icon, page-only guests included, so the device routes
declare an account scope with the browser's guest policy (`GET /api/icons` and `/api/icons/:id/image`). They need a
current device session: a revoked device, a disabled account and a guest after guests are turned off get
`401 session_revoked`; browser cookies and personal API tokens are not device credentials. Unlike the browser's image
route, which public pages use, the device image route needs a session. Uploading and deleting icons stay in the
browser, where only the uploader or an administrator can delete one.

Keep the list and the images for offline use, and fetch images only when something needs to draw them, never the
whole library at once. Compare `sha256` to decide whether a cached image is still current, drop cached images whose
IDs leave an untruncated list, and stop fetching at the first `429` until the time it gives. The iPad fetches the list
when the account connects and when the picker opens, at most once a minute, and at most 50 images a minute: page
icons on screen, recently used icons and the picker's Custom tab cells scrolled into view. Until an image is on the
device, and offline, the picker shows a picture placeholder in its place and the icon can still be chosen.

The expiry pass scans cover URLs, document bodies, database cell values and history in batches of at most 64 rows. It yields between reads and checks a 3 ms budget after each row. The existing attachment index serves file search, and the orphan sweep checks for missing attachment records. Scanning the existing fields in batches avoids the write and backfill costs of a reference index.

Temporary SQLite triggers record inserted and edited page and history rows during the pass on the server connection. The pass rechecks those rows and each draft's deadline with the write lock held, in transactions of at most four drafts. The recheck accepts up to 256 distinct changed rows and 4 MiB of reference fields in total. A changed row above 4 MiB, a set of changes above either limit, a commit on another connection, or a schema change defers the remaining drafts to the next pass.

A constraint failure rolls back its batch. The pass retries that batch one draft at a time. If a draft still fails, expiry logs the SQLite error code and moves its deadline one hour ahead so that newer drafts can be processed. Overlapping calls share the running pass and its original expiry cutoff.

Drafts stay in SQLite until the transaction commits. A restart during the scan leaves them for the next pass. After commit, the pass reclaims the deleted originals using the orphan cleaner's backup hold. Cached image variants wait for the hourly sweep. Startup and regular sweeps also reclaim bytes left by an interrupted deletion.

Run the [cover expiry benchmark](../../../bench/mobile-cover-expiry.ts) with `pnpm --filter @nibloft/server exec tsx bench/mobile-cover-expiry.ts`. It reports event-loop gaps and write transaction times for 100 drafts, 50,000 pages and 200,000 history versions. Write transactions measured 1.22–37.82 ms on ordinary pages and 1.77–22.89 ms during 600 KB page saves. The review measured 9–22 ms for commits alone. Rechecking 256 ordinary changed rows took 0.47 ms at the median and 10.92 ms at the 95th percentile. At 4 MiB of changed data those numbers were 3.93 ms and 13.52 ms. These are elapsed times on the benchmark machine.

Use `EDIT_BODY_BYTES=600000 RATES=1000,300` to measure repeated saves of one large page. One row is still read and matched at once, so the 3 ms scan budget can be exceeded by a large row. The review measured gaps of 31–52 ms with 21.7 MB bodies. Use `LARGE_ROW_BYTES=21700000 PASSES=3 RATES=0` for that fixture.
