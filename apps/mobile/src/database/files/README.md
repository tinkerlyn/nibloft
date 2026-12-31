# Files added to database file cells and to items

This page is about file cells. What differs for the section "Files" of an item's page is under [that heading](#the-section-files).

A file cell's editor adds files from Files or Photos, up to ten per choice, with the browser's limits: at most 50
attachments per cell (the shared cell schema) and the server's upload limit (`MAX_UPLOAD_MB`, 50 MB unless the
administrator changes it). Discovery does not advertise the upload limit, so the iPad learns it from the server's
`413 { maxBytes }` answer to the start request. The server allows any media type for attachments, as in the browser. Adding needs a server
that advertises `operations.assets.fileCellUpload`. An older server keeps the list without the Add buttons and says
where to add files.

The parts that comments use, too ([their files](../../discussion/README.md)): `staging.ts` copies what is picked, dropped or pasted into
the replica's stages, and `staged.ts` sends one kept file over the upload routes, from wherever it stopped.

## What happens to a chosen file

1. **Kept.** The picker copies the file into a provisional stage of the account's replica file store
   (`AttachmentFiles.swift`). `FileCellUploads.keep` publishes the bytes and writes the `database_file_uploads` row in one
   transaction (`publishBlob`), with both request IDs of the device upload routes generated up front. An unpublished copy
   is only a picker copy and is removed. The cell shows the file at once as waiting, offline too.
2. **Uploaded.** One pass at a time sends each kept file through the device upload routes
   ([server docs](../../../../server/src/mobile/assets/README.md)): start, 1 MiB slices, finalize. The stage ID is saved
   after the start reply so an interrupted upload continues at the server's offset.
3. **Prepared.** Finalize saves a private preparation. Its receipt supplies the future attachment ID and the iPad
   keeps its original bytes pending until publication.
4. **Queued.** `DatabaseModel.setCells` queues a `row.setCells` with the cell's current value (local edits included) plus
   the attachment and the preparation ID. Its `project` step records the command ID on the kept file in the same transaction, and only while it
   records none, so the attachment reaches the cell once. The `live` check retries when the cell changed between reading
   it and queueing the edit, so a removal made meanwhile is not undone.
5. **Settled.** The server publishes the attachment in the transaction that appends it to the cell. When the edit leaves the outbox (accepted and confirmed by the
   projection, or discarded from Changes not sent), the foreign key removes the kept file's row and its trigger releases
   the bytes.

Before uploading, and again before queueing, the pass refreshes the database so it checks the file against the server's
rows and properties. A file for a row created offline waits until the row's creation is no longer pending.

## Interruptions

| Killed or cut off                           | What the next pass does                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------- |
| before the upload starts                    | starts with the saved request ID                                                      |
| after the start, before its reply was saved | repeats the start request; the server returns the same stage                          |
| in the middle of the upload                 | asks for the stage's status and continues at the server's offset                      |
| after finalize, reply lost                  | the stage is gone, so it repeats the start request and recovers the private receipt    |
| after the receipt was recorded              | checks that the preparation still exists, then queues the cell edit                  |
| after the cell edit was queued, reply lost  | the outbox replays the edit; the server's receipt recognises it                       |
| the server's stage expired (24 hours)       | starts a new upload with new request IDs                                              |

Chunk stages belong to the device session. A new session for the same account can recover an existing preparation
with the original start request ID and metadata in the same server incarnation. Drafts created before private staging
can still send their kept bytes through the new protocol. A historically published attachment retains its existing visibility.

Lost replies and unreachable servers wait 5 seconds, doubling up to 10 minutes, or as long as the server asks.

## The editor while files upload

The editor stays open while files upload, and its Done applies only the person's own changes. A file cell's draft keeps
its starting value, and saving applies the difference to the cell's live value (`mergeFileDraft`): files removed in the
editor are removed, files the draft added are added, and a file that reached the cell meanwhile, from this iPad's upload
or from a browser, stays. While the editor is open, the draft follows the cell: when a file
reaches the cell, the draft is rebased on it, so the editor lists it at once and removing it is an ordinary draft edit that
Done applies and Cancel drops. A draft saved by an earlier version, which kept only a fingerprint of its starting value,
cannot follow the cell: it lists a queued file separately, and removing that file edits the cell directly.

## Refusals

A refused file is not shown in the cell. **Changes not sent** lists it with the row's title, the property's name and what
to do. Retry starts again with new request IDs; Discard removes the kept bytes.

| Reason                 | When                                                              |
| ---------------------- | ----------------------------------------------------------------- |
| `too_large`            | larger than the server's limit (only Discard)                     |
| `storage_limit`        | the destination or instance has reached its storage quota         |
| `no_permission`        | the person can no longer edit the database                        |
| `row_unavailable`      | the row was deleted or is no longer shared                        |
| `property_unavailable` | the property was deleted or no longer holds files                 |
| `too_many_files`       | the cell already holds 50 attachments (only Discard)              |
| `damaged_copy`         | the kept copy is missing or changed (only Discard)                |
| `locked`               | the local model knows the row is locked                           |
| `refused`              | any other refusal, or five failed attempts to queue the cell edit |

The server checks row locks and edit access at preparation and again at publication. A row locked after the file was
chosen shows a refusal in Changes not sent. A locked
database locks its structure, not its cells.

## Refused cell edits

A cell edit the server refused after it was queued (a browser changed the cell later, the row was locked) is listed with
its file, not in the generic list of refused edits, and never offers Replace. **Add again** detaches the kept file from
the refused edit, discards the edit, and queues a new one against the cell as it is now, with the same `live` check:
files a browser added stay, files it removed stay removed, and a cell that filled up meanwhile refuses the file as
`too_many_files`. **Discard** discards the edit, and its kept bytes go with it. Neither runs while the account is leaving
the iPad. Held files are read from the replica alone (`readHeldFiles`, `useHeldFileEdits`), so they are listed this way
before the upload runtime opens and on a server without resumable uploads; until that first read, no cell edit is listed
with Replace.

When publication is refused because storage capacity dropped after preparation, the held file shows the storage
guidance and offers **Retry** and **Discard**. Retry uses a new cell command and reuses the private preparation
while it is available. The file stays in Changes not sent across app restart. Discard removes the iPad's kept
copy. The unpublished server preparation stays private until its normal expiry. Older servers without the
response header show the general held-file message and Add again.

## The section "Files"

An item's page can list the files attached to it (`page/FilesSection.tsx`, `docs/TRACKER_CONTRACTS.md`, C4.5 and C4.6). It needs a
server that advertises `operations.assets.pageFiles`.

- **The list** is the server's answer for this person, kept in `database_page_files` with the digest (`files`) that the row's frame
  had when it was asked for. It is asked for when the section comes onto the screen, when the iPad is online again and when the
  frame has another digest: `LiveCopies` already asks for changes of a copy on the screen, so nothing is polled for the files. The
  list goes as soon as no copy of a database on this iPad has its row (`forgetUnreadablePageFiles`), and with the page.
- **Adding** uses the same queue as cells, `database_file_uploads`, with an empty `property_id`. The upload's target is
  `attachment`: finalizing attaches the file, there is no cell edit, and one transaction takes the kept copy out and the file into
  the list (`FileCellUploads.settle`).
- **Renaming and deleting** wait in `database_file_changes`, at most one per file, the last (`page/changes.ts`). Each is one
  request with a stored idempotency key, so a lost answer is asked for again and nothing happens twice. A change of a file that is
  itself still waiting names the kept file and is moved to the attachment when that is settled.
- **Refusals** are listed under **Changes not sent** with a sentence that names the file. When a text shows a file that was to be
  deleted (409), its section asks right away if it is on the screen, otherwise **Delete anyway** is offered there.
- **Lost access** holds these changes back like every other edit (`policy/pending.ts`), and sharing the unsent work lists them as
  `fileChanges`.
- **Known faults.** If the answer to the last upload request is lost and the file is removed on the iPad before it is asked for
  again, the file stays on the server. The mark "in the text" changes when the list is read the next time.

## Opening a file

A file that isn't on this iPad yet is downloaded by the tap and opens then, in a cell's editor and in the section "Files" alike
(`useFilePreview.ts`). Offline the tap says that it needs a connection.

A file of a cell, of a page or of a comment is opened in the system's viewer only when the ending of its name is on the list in
`FileOpening.swift` (`modules/nibloft-core`): pictures, PDF, films, sound, office documents, plain text and tables. The viewer goes by
that ending, and it does more than show some of the others: it loads the web page that a `.webloc` names and runs its scripts.
Whatever else can be read as text is shown as text, so a link file says its address, and a web page or an SVG its source. The rest
gets the system's sheet to save or share it. Nothing is opened in another app without a choice there. A new kind belongs on the list
only after it was tried with an address inside it: `test/database/file-opening.test.ts` has the kinds that were.

## Private data

Kept bytes live only in the account's replica file store. They are removed when the refusal or the unsent cell edit is
discarded, when the file is removed before it is queued, when the cell edit settles, and with the account's replica when
the account leaves the iPad. Sign-out and account deletion count kept files that are not queued yet as unsent work
(`pendingFileCellWork`, registered in `sync/native.ts`); queued ones are counted with the outbox. Sharing the unsent work
(`account/recovery/flow.ts`) lists authorized files with their name, row title and property name and adds their bytes as
`FileCell-<hash>.<ext>`. When those bytes are gone, the entry stays and the export is incomplete. A row with a kept file,
and its database, are not evicted under storage pressure until the file is sent or discarded.

When the replica learns that edit access expired or was revoked, it locks pending work for the affected destination.
Locked Files drafts keep their bytes across app restarts and viewer rejoin. Preview, export, replay and discard
require restored edit access.

Whatever deletes a kept file's outbox row frees its bytes: the foreign key removes the kept row and the trigger queues
the purge. Account recovery's scrub is the exception in timing: it clears the purge queue in the same write, so the bytes
of a file whose edit was already applied stay until recovery finishes and removes the replica.
