# iPad replica storage

**Deletion requires explicit discard when unsent work exists.** `delete(identity)` checks for pending Document edits, authored staging files, upload holds and any registered feature work. Resolve or export that work before calling `delete(identity, { discardUnsent: true })`. The latter also covers a replica whose pending work cannot be checked.

The account flow supplies the exact canonical HTTPS discovery origin, lowercase hexadecimal instance ID and opaque server-issued account ID. Account IDs use the ASCII identifier alphabet `[A-Za-z0-9_-]` with a maximum of 128 bytes. Reject other spellings, including Unicode variants, host trailing dots and noncanonical ports. Keep credentials in Keychain.

```text
Library/Application Support/Replica-v1/
  install-id
  accounts/<namespace>/
    identity.json
    replica.sqlite
    replica.sqlite-wal, replica.sqlite-shm
    initialized
    originals/<sha256>
    authored/<sha256>
    staging/<random-id>
    caches/
  tombstones/<namespace>/
  quarantine/<namespace>/
  probes/
```

The namespace is the full SHA-256 digest of the JSON array of those exact identity values in fixed order. Only opaque keys are indexed. SQLite independently verifies the tuple in `identity.json`. If the marker is missing or damaged, the opener uses the derived directory key and any readable SQLite identity to rebuild it. If the SQLite identity belongs to another account, the opener parks the misplaced replica in that account's quarantine and opens a fresh replica for the requested account. The native lease is exclusive across runtimes. Invalidation fences queued file calls and releases leases after running file calls finish. An older runtime's release cannot release a newer runtime's lease. Native filesystem calls for separate namespaces can run concurrently.

Sign-out stops account producers before calling delete. Delete fences new work, drains accepted work and checks for unsent data before it persists a tombstone. The tombstone remains until removal of that namespace and any quarantine finishes. Startup and foreground resume retry tombstones independently and report failed keys. Other accounts can open while a deletion is stalled. Register feature-owned pending work before creating it, using the same registration for deletion checks and salvage. A failed check blocks ordinary deletion.

## Protection and backup

The Swift bridge creates protected folders and files in Application Support and checks their effective attributes through Foundation. It uses `NSFileProtectionCompleteUntilFirstUserAuthentication` (Class C). The account directory's class applies to files SQLite creates in it, including WAL, SHM and the setup rollback journal. The opener checks database and sidecar attributes before writing feature data. Class C requires the first unlock after a boot and allows subsequent locked-device background access. `Complete` loses access on relock.

Expo SQLite SDK 58 supports an explicit directory and separate async connections. Swift supplies protection, backup resource values, digest verification, same-volume rename and durability barriers. The simulator checks file protection and backup attributes through Foundation. Physical verification of the directory class and sidecar inheritance remains on the hardware checklist.

| Content | Device and iCloud backup policy |
| --- | --- |
| SQLite DB, WAL, SHM and account identity | Included. Local Document updates and later journals share this SQLite database with derived state. |
| Verified server originals | Excluded, including offline-pinned downloads. They can be fetched again after authorization. |
| Published authored originals and their digest markers | Included. The file becomes eligible at publication and eligibility stays while an authored owner or pending upload holds it. When the last one lets go and only downloads (`download:`) or custom icons (`custom-icon:`) still own the file, `collectBlob` excludes it again and removes its marker. |
| Install marker, staging, probes and regenerable caches | Excluded. Bring an authored asset into backup by publishing it with a pending upload ID. Opening the replica removes cover upload bodies (`caches/cover-<uuid>`) older than the longest cover transfer (20 minutes), which iPadOS can leave behind when it ends the app mid-upload. |
| Quarantine and deletion tombstones | Included to retain potentially unsent work and preserve deletion intent. The original items' backup attributes travel with a quarantine rename. |

`open()` reports `restoredFromBackup` when the install marker differs from the ID inside SQLite. An unreadable or malformed marker is regenerated and existing replicas also report `installMarkerLost`. Both reports persist per account until the sync layer calls `await replica.acknowledgeRestore()` after reconciliation. Each subsequent marker change requires reconciliation again. Backups run on the operating system's schedule. R02 revalidates the original account, grants and restore generation before showing restored data or replaying writes.

[Expo SQLite SDK 58](https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/) · [Expo FileSystem SDK 58](https://docs.expo.dev/versions/v58.0.0/sdk/filesystem/) · [Apple file protection](https://developer.apple.com/documentation/uikit/encrypting-your-app-s-files) · [Apple backup resource values](https://developer.apple.com/documentation/foundation/urlresourcekey/isexcludedfrombackupkey)

## Read, write and observe

```ts
import { appendDocumentUpdate, putCursor } from "../storage";
import { replicaStorage } from "../storage/expo";

const replica = await replicaStorage.open({
  canonicalOrigin: "https://app.nibloft.com",
  instanceId,
  accountId,
});

const unsubscribe = replica.subscribe(({ changes }) => {
  if (changes.some(({ table }) => table === "document_updates")) refreshDocument();
});

await replica.write(function* (tx) {
  yield* appendDocumentUpdate(tx, { pageId, operationId: serverUpdateId, bytes: remoteUpdate, origin: "remote" });
  yield* putCursor(tx, { stream: "document", scope: pageId, cursor: nextCursor, position: serverSequence, restoreGeneration });
});

const updates = await replica.read("SELECT bytes FROM document_updates WHERE page_id = ? ORDER BY sequence", [pageId]);
unsubscribe();
await replica.close();
```

Use one static, prepared statement with bound values per call. Feature mutations use bare feature-owned table names. Base-table writes go through the owning helpers. Read-only `WITH RECURSIVE` queries are supported, and SQLite enforces `query_only` on reader queries and writer-transaction CTE reads.

The write callback is a synchronous generator that composes SQL helpers with `yield*`. The queue runs each yielded SQL step inside `BEGIN IMMEDIATE`. A failed step aborts the transaction, including when SQLite already rolled it back, and runs synchronous generator cleanup. Handle calls inside these callbacks fail with `nested-write`. Read and write errors reject the returned promises. Prepare input, perform network I/O and transfer files outside callbacks. `readSnapshot` holds a stable reader transaction for multi-query reads. Keep it short and paginate large reads. `close()` drains accepted work and releases both connections. A driver call that never completes holds its queue and close until the runtime exits.

The connections are independent and enable foreign keys, memory-backed temporary storage, secure deletion and a 2.5-second busy timeout. The writer uses WAL and `synchronous=FULL` for a sync on commit. On iPadOS, `fullfsync=ON` asks SQLite to use `F_FULLFSYNC` to flush drive caches, and `checkpoint_fullfsync=ON` does the same for checkpoints. This adds storage latency to each commit. Keep small logical edits together and measure the cost on device. Notifications fire after durable commit in handle order.

Auto-checkpoint runs at 1,000 WAL pages, and `checkpoint()` is passive. At the 8 MiB soft limit, writes continue and `readSnapshot(work, { onRefreshRequested })` signals the callback once for that snapshot. The caller can let the current read finish or return a page early and start a fresh snapshot. The store queues a truncating checkpoint once the pressured reader releases, before the next snapshot can begin. At the 128 MiB hard limit, new writes reject with `wal-reader-limit` if a reader still pins WAL pages. A transaction already admitted can exceed the threshold. Batch large imports to bound transaction size.

A write that deletes text the iPad may no longer keep calls `oweLogScrub(tx)`. Its commit queues `scrubLog()`: a truncating checkpoint on the writer, outside any transaction, with no busy wait, that cuts the WAL to zero bytes so it keeps no earlier version of a deleted row. A reader holding a snapshot makes it return busy; the scrub then stays owed (`replica_log_scrub`) and runs again as the replica's next read ends, holding the reader lane as after WAL pressure, whether the reader was the replica's own or another connection's (and even when that read ended while the scrub was still finishing). That retry has a cost while another connection holds a snapshot: every read ends by waiting for the writer lane, so a read issued during a 300 ms write took 300 ms in a probe (0.07 to 0.10 ms without an owed scrub), and an idle read 0.05 ms instead of 0.006 ms. The app opens no such connection: with only its own reader, the retry after that read succeeds and later reads do not wait. It also runs at the next write that owes one, the next explicit `scrubLog()`, opening the replica or closing it. `scrubLog()` reads the marker on the reader first and takes a turn on the writer only when a scrub is owed. A run of writes whose caller pays the scrub itself at its end owes it with `oweLogScrub(tx, { later: true })`: those commits queue none (the search removal worker, which deletes retired entries one page per write), and a kill before the end leaves it owed for opening.

[SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite synchronous and checkpoint settings](https://www.sqlite.org/pragma.html#pragma_synchronous)

## Schema, sync and recovery

`PRAGMA user_version` is the release-order position in the migration ledger. Each feature appends its migrations from its own directory to `replicaMigrations`. Use the next contiguous ID inside the owner's range. Each migration is checksummed over its exact statement list. The golden checksum test pins every published statement, including whitespace. Append a migration for post-release fixes. Preserve pending work in transactional table rewrites and verify the copy before dropping a source table.

| Feature | IDs |
| --- | --- |
| R01 replica base | 1–99 |
| R02 journal and replay | 100–199 |
| R03 authorized catalog and sidebar | 200–299 |
| R04 downloads | 300–399 |
| R05 search | 400–499 |
| D02 database replica | 500–599 |
| Document store | 600–699 |
| Ink and surface store | 700–799 |
| Library and graph | 800–899 |
| Push | 900–999 |
| Account preferences | 1000–1099 |
| Timer | 1100–1199 |
| Personal workflows | 1200–1299 |
| Annotations | 1400–1499 |

The native version probe uses system SQLite with immutable access to the DB or private copies of the DB and WAL. The system and Expo SQLite builds coexist under separate symbols. Run the system probe only with the namespace lease held and its normal Expo connections closed. The probe reads the committed version and a newer version yields `update-app`. Pending migrations and history rows commit as one unit. Disk full, locked files and busy connections are transient errors. The integrity gate quarantines SQLite corruption and applied migration history that disagrees with the app. A failed new migration rolls back and can be retried on the previous replica. `quick_check` scans the B-tree on startup, so measure cold opens with a large working replica on hardware.

`salvageQuarantined(identity)` checks identity and reads a protected scratch image with `query_only`. It returns recoverable unacknowledged Document updates, verified authored originals and authored staging files. It divides failed rowid ranges down to individual unreadable IDs and reports recovered and unreadable counts per table. When damage obscures table bounds or filters, counts have `exact: false` and unreadable slots can include gaps. Feature tables should use positive rowids with an independent upper bound such as `AUTOINCREMENT` when available. Tables with neither a readable bound nor a readable end use a bounded recovery scan. Digest markers in `authored/` and readable blob-registry rows independently identify originals to verify. Salvage leaves the quarantine files untouched.

Register a feature once on the same manager that serves the application:

```ts
replicaStorage.registerUnsentWork({
  owner: "R02",
  query: "SELECT 1 FROM sync_intents WHERE acknowledged = 0 LIMIT 1",
  salvage: [{ table: "sync_intents", columns: ["id", "payload"], where: "acknowledged = 0" }],
});
```

The registration can follow construction and must precede the first feature-owned intent. The query yields a row when work must be kept. Each salvage table uses the shared `salvageRows` helper and appears in `featureWork[owner][table]`. R02 uses the result to build an authorized export. Consume returned paths before retry or discard. `retryQuarantined(identity)` re-attempts the normal integrity and migration gates and returns a failing replica to quarantine. Deletion of unreadable work requires explicit discard.

`putCursor` stores the opaque token, its monotonic stream position, restore generation and surface epoch. To advance, first apply the covered data in the same write. Repeating the same token at the same position is a no-op. `resetStream(tx, scope)` clears the cursor for a different generation or epoch and establishes the new fence. It keeps existing projections and unsent rows. R02 restricts access and replay during resnapshot, replaces stale downloaded projections, and reconciles pending work before resuming.

Snapshots hold bytes and a state vector. Update rows use a stable operation ID, a monotonic local sequence, an origin and an acknowledgment flag. A row the Document editor wrote also has `written` (Document migration 608), which says what its bytes wrote and stays with them; it is `NULL` for every other row. `compactDocument(tx, pageId)` reads and merges the previous Yjs snapshot and every current log row in the same write. It then deletes only covered acknowledged rows. Use a durable S07 receipt to acknowledge a local edit. Before a local row is first sent, `replaceLocalDocumentUpdates` can merge adjacent unacknowledged local rows into one row at the first row's sequence. After a refusal, `renumberLocalDocumentUpdate` gives a pending local row a new operation ID and `prependLocalDocumentUpdate` puts a new row ahead of a page's pending local rows, which keep their IDs, bytes, `written` and order. The Document journal in `document/edit` uses them. Apply optimistic projection and outbox intent in one write when R02 adds its tables. A statement error aborts the batch. Replay can use one operation per transaction where failures need isolation.

## Originals and search

Create staging with `createStaging({ authored: true })` for a local asset or `createStaging()` for a download. Append bounded chunks and resume at `stagingSize(id)`. Keep the staging ID, digest, size and pending upload ID together in the caller's record. `publishBlob(id, { hash, size, owner, pendingUploadId, hold })` verifies SHA-256 and size, flushes a staged copy, renames it to its immutable destination and flushes the directory before it commits the registry, owner, holds and publication marker. It retains the staging file through commit even when the hash already exists. Startup removes a redundant stage only when a committed marker identifies a verified original. Uncommitted stages remain retryable after interruptions. File work uses a separate queue so hashing can run alongside edit commits.

For cover selection, `createAuthoredFile()` records a provisional copy before the picker writes it. The selected source remains in Files, so an interrupted copy can be discarded. The stage becomes unsent work only when its journal entry and blob ownership commit. If the picker finishes after its replica closes or its provisional marker disappears, it removes that copy. Startup removes abandoned provisional copies, unregistered originals left by interrupted publication, and bare stages older than one day with no download, page, draft, or publication reference. Each queued or held cover counts separately toward the account budget, including two drafts that reference the same image on disk. A cover is held for review after four transient preparation failures. The first three delays are 15, 30, and 60 seconds, extended when the server requests a longer wait. Retry starts a new attempt budget for the same draft.

`replica_blob_status` computes ownership and hold counts. `holdBlob` and `releaseBlobHold` affect only the supplied holder and its offline or recent reason. Publishing with a pending upload ID creates a distinct `pending_upload` hold. Release it through `confirmBlobUpload(tx, hash, uploadId, receipt)` after the authorized server response or `abandonBlobUpload(tx, hash, uploadId, reason)` when the user has locally deleted the owning content before upload. Abandonment records its reason and should commit alongside the feature's deletion of the owning content. Verify the digest again before uploading. Release owners in the feature transaction and call `collectBlob(hash)` after commit. Collection requires zero owners and zero holds. Retrying collection can finish an interrupted unlink. For grant loss, R02 purges the resource's projection, cursor, journal and search entries in its write and removes its staging and caches as part of the authorized revoke flow. `removeCaches()` drops the regenerable cache tree. Blob and cache calls return promises. `originalPath(hash)` resolves to the registered path or `null`, and rejects like the other blob calls after close.

Search uses external-content FTS5 with a case-insensitive, diacritic-folding trigram tokenizer. It finds substrings in English, French, German, Spanish and Italian and matches CJK substrings of at least three Unicode characters without a segmenter. R05 owns the bounded scan for shorter terms and query ranking. German `ß` and `ss` remain distinct. The trigram index can take substantial space on large corpora. Triggers keep FTS in step with content rows, and `purgeSearchPage(tx, pageId)` removes every indexed entry for the page inside the grant-loss write.

[FTS5 tokenizer, external content and secure-delete](https://www.sqlite.org/fts5.html)

## Verification

The portable corpus runs under Node and in embedded Release Hermes with Expo SQLite. Use official Node 22.16 or later in the Node 22 line, or Node 24.3 or later in the Node 24 line. The Metro graph verifies that test-only Node modules stay outside the bundle. Release tests read the durability settings back on both live connections and exercise native lease invalidation.

```sh
pnpm --filter @nibloft/mobile test
pnpm --filter @nibloft/mobile typecheck
pnpm --filter @nibloft/mobile ios:prebuild
NIBLOFT_SIMULATOR_UDID=<assigned-udid> pnpm --filter @nibloft/mobile ios:smoke
NIBLOFT_SIMULATOR_UDID=<assigned-udid> pnpm --filter @nibloft/mobile ios:runtime-tests
NIBLOFT_SIMULATOR_UDID=<assigned-udid> node apps/mobile/test/storage/kill-simulator.mjs
```

The SIGKILL fixture proves WAL recovery, incomplete-transaction rollback and the old-app schema gate on a live WAL. SIGKILL leaves the OS page cache intact, so it cannot establish that `fsync` protects against power loss. Results are in `apps/mobile/.ios-build/runtime-result.json` and `storage-kill-result.json`. The benchmark uses 256-byte appends without FTS triggers and measures the simulator's host SSD.

### To verify on passcode-protected hardware

- Class C on account directories and WAL/SHM generated by SQLite.
- Before-first-unlock rejection, relocked access and background transfer scheduling.
- Excluded files and restored-replica detection after a device backup and restore.
- Real `F_FULLFSYNC` latency and the H1 end-to-end gesture target on the M1 iPad Air.

[Node SQLite API](https://nodejs.org/docs/latest-v22.x/api/sqlite.html)
