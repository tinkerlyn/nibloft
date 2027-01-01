# Scoped backups

A scoped backup is a private content archive for one account or one team. A team archive holds the shared spaces
with an explicit ownership record for that team. An account archive, a personal backup, holds:

- the hidden account workspace, with Home and its descendants, and
- every ordinary space the account owns, the starter "Personal space" included, also when it is shared. What other
  people wrote there is part of it.

It never holds a space that belongs to a team, even one the account created or administers, nor a space owned by
someone else, whatever the account's role there.

## Who owns a space

The owner is the one that storage and policies already count for (`workspaceScope` in
[policy.ts](../apps/server/src/policy.ts)):

1. the team or account in the space's ownership record, if it has one;
2. otherwise its creator, while they are still one of its direct owners;
3. otherwise its longest-standing direct owner.

So a space with several owners is in the personal backup of one of them, not of each. A space without a direct owner or
a record is in nobody's. Ownership is read again for every capture: a space that is handed over or moved to a team
is left out of the next one, and a change while a capture runs makes it fail with `source_changed`. Captures made
before keep what they hold, and can still be verified and reopened: a drill imports into a disposable server and
touches neither the live spaces nor who can open them.

The server verifies the account workspace's creator and sole direct owner. An ambiguous account workspace, a page
hierarchy crossing a workspace boundary, or an ownership record naming an account that is no longer a direct owner of
that space blocks capture. Correct the record or the membership, then ask for a new one.

## Other people in a personal backup

The archive has page content, without authors: it holds no names, email addresses, sessions, credentials, members,
shares or roles of anyone, and mentions of people are left out. Text and files that people wrote themselves are kept as
they are. An import makes the person importing the author of every page and gives access to nobody else.

Each workspace is a ZIP of its own. A link, relation, rollup, synced block, linked view or file whose source is in
another space is left out, also when that space is in the same backup, and the manifest reports it.

An ID column is kept as the texts it shows ("TASK-12"). After an import it is an ordinary text column, or a number column
if it has no prefix: it no longer counts, and new rows get nothing in it. Not in the archive are its counters, what it
counts by ("Number per"), the keys rows had before, and the numbers of rows deleted for good. An ID column with the same
name as another column is left out. A [backup of the instance](DEPLOYMENT.md#verified-instance-backup-and-restore-drills)
has all of it.

What a column is for ("One entry only" and its use by a feature) is not in the archive either: an imported database has
the columns and values without it.

How the pages of a database's rows are arranged is not in the archive either, nor in a ZIP export: after an import they
are standard pages. The archive holds the rows as tables, without views, relations between them and formulas, so the
conditions would ask about columns that an import doesn't have. A backup of the instance has it.

Which relation gives access to the rows of a database (`access_columns`, not in use yet) is a right, so it is not in the
archive either: an imported database, like a copied one, gives access through none.

Which [features](PLUGINS.md#features-for-spaces) are on in a space, their settings there and its
[trackers](DATABASES.md#trackers) are not in the archive: an imported space starts without any. A backup of the instance
has them.

The [web links](DATABASES.md#web-links) and the [links to pages](DATABASES.md#pages) that were added to a row or a page are not in the
archive either, like the links between rows and comments. A backup of the instance has them.

The record of who changed which cell of a database row, and when, is not in the archive: it names people and rows of
other spaces. Nor are the events made from it for whatever reacts to a change. Rows made by an import start with a record of
their own. A backup of the instance has both.

## Who can refuse it

The account, instance and current team membership policies can each disable `personalBackups`. One team that disables it
blocks the whole personal backup of its members, whatever their other teams allow, until they leave it or it allows them
again. The policies are checked when a backup is requested, when it runs and before it is published. The account must
also be active and have a private workspace. Team backup authority is independent of page grants. The machine’s
scope and the destination grant determine whether it can run a job: a key of that exact account or team, or an instance
key that was given `scoped-backups:run`. Its caller receives job status and has no
page or archive read capability through the job routes. See [Machine backups](API.md#machine-backups).

## Configuring destinations

A self-hosted server takes its destinations from the file named in `BACKUP_DESTINATIONS_FILE`: S3-compatible storage for
accounts and teams, WebDAV for teams, each with its own credentials. See
[Backup destinations for accounts and teams](DEPLOYMENT.md#backup-destinations-for-accounts-and-teams) for the format.
Every destination listed there can also run the [restore drill](SCOPED-RESTORE.md). Off by default.

The file can [change while the server runs](DEPLOYMENT.md#changing-the-file-while-the-server-runs), and can limit S3
storage to [public addresses](DEPLOYMENT.md#storage-that-other-people-choose). A program that looks after the
destinations of many accounts and teams needs one machine key: an instance key with
[`scoped-backups:run`](API.md#one-key-for-all-accounts-and-teams).

## Worker integration

The rest of this page is for integrations that build the server themselves, and for people working on this code.
[`configuredBackupDestinations`](../apps/server/src/machine/configured-backup-destinations.ts) turns the file above into
these same bindings, and again each time the file changes: `machineBackups` may return a list that stays, or a function
that gives the destinations that count now. For S3-compatible storage, pass
[`backupDestinationBindings(bindings)`](../apps/server/src/machine/backup-destination-binding.ts)
as `buildApp`'s `machineBackups` factory. Bind each target to an exact account or team and supply its live grant
check and private storage settings. The factory connects [`scopedBackupDataPlane`](../apps/server/src/scoped-backup.ts)
to the live database, collaboration flush and data directory. It uses private scratch outside the live data
directory. See [Deployment](DEPLOYMENT.md#opt-in-machine-backup-jobs) for provider permissions, storage limits and
generation changes.

The binding packages the artifact directory in one ZIP and transfers it into private destination staging.
It downloads the staging object, checks the complete bytes against the original ZIP and opens the readback
in disposable scratch. The scoped adapter then verifies the exact scope, member set, sizes and SHA-256 digests.
It checks the source again and calls the worker's `beforePublish()` to recheck the lease, initiating key,
exact scope, source incarnation, destination generation and live grant. The storage driver publishes the
verified readback with an atomic create-only PUT under the opaque capture ID and checks the final object bytes.
The published object contains the artifact directory's members at its root. The job record holds the trusted
scoped verification data. Both private readback and staging are disposable. A publication with an uncertain
outcome follows the worker's held-job procedure.

A different storage integration can implement `ScopedBackupArchiveStore.openStage(captureId)`. Its
`transfer(directory)` must return the private readback of that staged artifact and `publish()` must atomically
create only that verified artifact. The lease owns staging and readback cleanup and preserves published objects.
If lease creation fails, `openStage` cleans up resources it created. Use `captureScopedBackup` directly only
from an equivalent trusted worker. Its handle exposes `assertPublishable()` and `dispose()`.

The helper pins a synchronous SQLite view after flushing collaboration and plans all projections from that view. It
copies only scoped file IDs. For local files it compares the open file with the observed filesystem metadata before
and after reading. Bucket reads are pinned to an observed version or ETag when supplied. A legacy bucket original
without a content digest requires a version or ETag. All files are size-checked and hashed, and recorded digests must
match. Before publication the helper compares the scoped source with its snapshot and rechecks authorization and
policy. Pending edits committed after the snapshot, ownership transfers and page moves can make a capture fail. Use
immutable originals and coordinate out-of-process writers with the worker.

## Archive and recovery

The artifact is a directory containing `manifest.json` and an interchange ZIP per nonempty workspace.
The manifest lists the owning scope, its definition, workspace names, kinds and IDs, ZIP format, counts, sizes and
SHA-256 digests, and limitations. `scopeDefinition` says which spaces the scope covered: `account_home_and_owned_spaces`
or `team_owned_spaces`. It is in version 2 of the manifest and in the verification metadata. A version 1 manifest has
none: a team's covered the same spaces, an account's only the account workspace. Both versions are accepted by
verification and restore drills. Keep the returned verification metadata in the trusted job record. Use `verifyScopedBackup(directory,
scope, verification)` after retrieval. It rejects missing, additional or altered ZIPs and a mismatched scope.
It also checks that each ZIP name agrees with its declared format and workspace. A portable workspace ZIP
stands alone. The older Markdown and File pair is still accepted for the same workspace.

- A `surface` ZIP includes a Notebook or Whiteboard. A `mixed` ZIP includes File pages alongside Documents or databases.
  Both use the [portable workspace layout](SURFACE_SYNC.md#surface-interchange). Import each ZIP on its own into a
  compatible workspace or under a Document parent with the required page types enabled. The asset manifest associates
  verified ordinary attachments, including unlinked files, with their projected owners.
- A `markdown` ZIP uses the existing Markdown and CSV importer. It contains verified workspace-owned originals
  as well as Document and database projections. Legacy imports can infer different column types, create a wrapper
  page, or change the presentation of files and rows. The ZIP keeps the original bytes.
- A `file` ZIP from a new capture contains only File pages and their verified primary PDFs. Use the existing File
  import flow. Older captures can contain separate `markdown` and `file` ZIPs for the same workspace. Their File
  hierarchy and row placement require manual recovery where the manifest reports `separate_file_import`.

The manifest reports archive limitations. `content_only` applies to every capture and limits recovery to live
portable content. Authentication and session records, source SQLite, grants and share links, settings, activity,
plugins, automations, collaboration history, annotations and reading state stay in the source instance.
`trash_and_templates` marks omitted trash and templates. `page_settings` marks omitted custom icons or covers.
`document_formatting` marks Markdown projection, `flattened_synced_block` and `flattened_file_quote` mark inlined
content, and `unreferenced_synced_block` marks omitted hidden blocks. `out_of_archive_reference`, `external_target`
and `unsupported_document_node` mark omitted reference material or nodes. Only eligible links and attachment
owners in the same workspace ZIP can supply referenced data. Document projections omit structured external URLs
and previews. Document prose, inert surface payloads and original uploaded bytes are user content. `database_projection` marks tabular display data with
portable columns. Import can infer different column types from their values. The projection omits relation, person,
file, formula and rollup cells, linked view configuration and other nonportable database settings.
`typed_page_extra_attachment` marks originals attached to a typed page outside its
portable body. Missing or corrupt required originals, unsupported surface or page types, and oversized projections
fail capture. Text projections may be up to 5 MiB each, with an aggregate 128 MiB projection limit. Destination
import and storage limits also apply.

## Scoped restore drill binding

Provide a scoped binding with an optional `drill(input: ScopedBackupDrillInput): Promise<void>` callback.
The worker resolves the successful capture for the exact scope, destination generation and source incarnation.
The binding opens only that published object, unpacks it into private disposable scratch, runs
`verifyScopedBackup(directory, scope, verification)` against the original trusted job evidence, and rechecks
authorization before calling the drill. The callback receives the exact `scope`, the verified `directory`, the
verified `verification` record and the worker's live `assertAuthorized()` function. The directory is available
for the duration of the callback. Treat it as read-only and keep all reads and imports within the callback.

The drill uses a compatible isolated server and storage, imports the ZIPs into disposable workspaces and checks
the page hierarchy, representative records, drawings, links and attachment bytes. Check authorization before
import or other side effects and tear down the isolated server and storage before resolving. Throw if verification,
import, checking or teardown fails. The binding disposes the readback even if the callback throws and checks
authorization again before success. Targets without a callback refuse `verify_restore`. The binding checks the
archive bytes. The isolated callback establishes that they can be imported and reopened.

The server provides [`scopedRestoreDrill`](../apps/server/src/machine/scoped-restore.ts) for one exact scope.
It runs the regular file importer with a fresh in-memory SQLite database and private attachment storage.
Before importing a mixed ZIP it checks for File and asset manifests, paired database projections, and a
File and Document or database page tree without drawing members. It then verifies the imported hierarchy,
remapped links, row values and hashes of the stored PDF and ordinary attachments against the archive.

## Client handoff

The machine integration owns dispatch, destination transfer and readback. For web, phone PWA and direct desktop,
verify sign-in, reauthentication and access after role or destination consent changes. Check account and team job
status with the exact-scope machine responses and confirm that page access still follows app grants. Use the existing
Import from files flow for recovered ZIPs. On iPad, sign in to the isolated recovery instance,
reopen the imported Documents, File pages, Notebooks and Whiteboards through the existing replica and body readers,
and verify that the recovered pages have fresh IDs. Exercise offline recovery and confirm pending edits for old IDs remain separate from imported pages. Future native
phone clients need the same sign-in, body, attachment and offline recovery checks. A scoped import creates new pages
and leaves the destination sync incarnation in place. Instance restores use the separate session reset and incarnation
procedure in [Deployment](DEPLOYMENT.md#restoring-sync-generations).
