# iPad catalog snapshot

`GET /api/mobile/v1/catalog/snapshot` requires a device access token. Discovery advertises `operations.catalog.snapshot` under mobile contract 4. The server advertises contract 4 as both its minimum and maximum. The route prefix remains `/api/mobile/v1` for every negotiated contract. The route uses the S03 account-self scope, with the browser's shared-pages route as its guest policy.

Omit `cursor` to start a snapshot. Send `nextCursor` as `cursor` until it is null. The optional `limit` is an integer from 1 to 500 and defaults to 500. The client can retry the same cursor or change the limit. Accumulate the entries until a full snapshot succeeds, then publish the new offline catalog. Every response includes the original watermark. The shared schemas are exported from `@nibloft/shared`.

## Snapshot resets

A cursor belongs to the device session that started it, including across access-token refreshes. The server signs every issued position. Snapshots expire after 30 minutes. A repeated start at the same position reuses the snapshot on that device. A fourth distinct snapshot can replace that device's oldest snapshot. An account can keep eight snapshots across its devices. The process can keep 40. At capacity, a new start receives `429` with `Retry-After` based on the earliest relevant expiry. A start leaves other accounts' live snapshots intact. Starting requests also have a per-account limit of 10 per minute.

Sending a cursor to a different process or restarting the process requires a fresh snapshot.

| Response | Client action |
| --- | --- |
| `409 catalog_reset`, `grants_changed` | Discard the partial snapshot and start over. |
| `409 catalog_reset`, `snapshot_unavailable` | Discard the partial snapshot and start over. This covers expired or foreign cursors, process restarts, and restore generation changes. |
| `400 invalid_input` for a malformed or altered cursor | Retry with an issued cursor, or start a fresh snapshot. |
| `503 catalog_checkpoint_unavailable` | Retry after `Retry-After`. The server could not publish the watermark. |
| `401 access_token_expired` | Refresh the device token and retry. |
| `401 session_revoked` or `session_expired` | Discard the partial snapshot. Sign in again before starting a new one. Turning guest access off revokes guest sessions through S02. |

Direct grants, applicable group grants and group membership changes invalidate the cursor, including a revoke-and-regrant between requests. A parent or workspace move can remove inherited access without editing a grant. Only moves or deletions of a frozen page or one of its ancestors can trigger the bulk recheck. The server tracks those dependencies privately and refreshes the set after a relevant move. A recheck resets if a surviving page lost access or dropped in role. A row can remain frozen after its last current reference disappears. The snapshot keeps checking that row's live parent and space edges while the cursor is valid. A permanent deletion can prompt the same check if descendants survive, as in databases where the retired desktop sync deleted a page alone. In the original projection, moves that preserve access, renames, pure reorders, trash, restores and ordinary deletions preserve the snapshot. A new snapshot uses the current tree and excludes the trash, including descendants of a trashed page.

## Sidebar projection

Render the sections in the browser's order of Favorites, spaces, and Shared. Apply the `sidebar.hidden` preferences, including plugin item preferences.

- Sort `favorite` entries by `order` and resolve their page IDs using the page entries. Render spaces by their own `order`. The server applies the account's custom order, then the other spaces by creation order. The account's private space, which holds Home, is never listed; its pages have no tree and open from Home.
- In each space render pages with `tree.section = "space"` and the matching `workspaceId`. Render `tree.section = "shared"` as a single Shared forest. Attach nodes to `tree.parentId`. A null tree parent makes the page a root. Sort within each sibling list by numeric `position`. At equal positions, shared roots use `tree.sharedGrant` in ASCII order. Otherwise use `tree.createdAt` in milliseconds, then `tree.spaceRow` for space pages, then the page ID in UTF-8 byte order. The shared helper is `compareMobileCatalogSiblings`. These keys are stable when unrelated pages enter or leave a sibling list. Adding an unreferenced leaf emits one page upsert and trashing it emits a removal without upserting any other page. Favorites and recents keep their own ordering.
- The separate page `parentId` preserves structure when the visible parent stays outside the sidebar tree, such as a home page or a database row. A parent must itself appear in the authorized catalog. A grant below an inaccessible ancestor produces a root without the ancestor's ID or title. Shared pages retain the opaque `workspaceId` from the web API. Only space members get that space's metadata.
- Use `sidebar.homePageId` for Home. Home page children appear at the root of their space's sidebar as on the web. `sidebar.inboxPageId` is retained as null for old builds. `sidebar.captureTargetPageId` identifies the selected destination while the user can add to it. When it is null, ask the person to choose a destination. Snapshot creation does not create Home.
- Sort `recent` entries by `order`. They represent the Home widget's default twelve recent pages, newest first, from the browser's 100-visit window. Favorites and recents only reference pages in the snapshot.

A database row gets a frame when the user can open it in the browser and has a grant directly on that row, a favorite, one of the catalog's recents, or a Home or capture destination pointing to it. Grants directly on a row include group shares. Inherited access to an ordinary row is available through the database replica in S09. Ordinary non-row subpages below database rows keep their catalog metadata. The sidebar still follows the web's tree, so subpages in a database row stay outside the space tree and a directly shared row appears in Shared only where the web shows it. S09 owns database views, row queries, columns and cell values.

The catalog omits page bodies, file contents, internal synced-block pages, capture column presets, page covers, and activity badges. Public-link-only pages stay outside the signed-in catalog. Browser tab state and pins are stored in that browser. Plugin actions, badges and widgets run in the browser's plugin runtime. Static navigation, plugin execution and reminders are outside the offline catalog.

### Somebody with one item

The entry of a row whose database isn't in the same list has `position: 0`, and an `editVersion` of its own that rises only when
the row itself changes: its title, icon, cover, database, or its way to the trash and back. Its place among the other rows is
for whoever has the database: they get it, with the page's own counter. Roots of Shared with the same position are in the
order of `tree.sharedGrant`.
`hasItemAlone` in [permissions.ts](../../permissions.ts) is the same rule for a single row: the revisions and answers of
commands, and what the browser is sent.

### Somebody with one project

With access through a project (switched off until the work on it is complete, see "Access to rows" in
[TRACKER_CONTRACTS.md](../../../../../docs/TRACKER_CONTRACTS.md)), a person can read some rows of a database without having the
database. Their catalog has the ordinary pages below those rows, without a parent and outside the sidebar tree, and one page
entry for the database with `partial: true`. That entry carries no dates, no proofs, and zero for `position` and
`editVersion`, as a change to a hidden row could show in them. A row itself is in the list where it is for everybody: as a
favorite, a recent page, Home or the capture destination. It has no place among the others then. `rights.ts` works out both, and
the same table decides the library links.

## Watermark and S05

`watermark` is `{ incarnation, seq, frameCount, proof }`. The last two fields let the changes service check a baseline’s size before decoding it. Keep the watermark as issued. The incarnation comes from `sync_instance`, which is rotated on backup restore. The sequence is a base-ten string carrying a SQLite integer without losing precision in JSON. The migration adds an independent `mobile_catalog_changes` journal. Like `sync_changes`, SQLite triggers write sequenced entries in the same transaction as the change. That older journal covers a different set of entities and S05 can use the catalog's sequence directly.

The watermark is a reader-local position for the selected projection. The server compares the frames it can deliver and changes the position when those frames change. Library-only changes update `metadataRevision` at the same `seq`. The proof binds the account, incarnation, sequence, frame count and any metadata revision. A paged snapshot uses a deterministic cursor for the same device, projection and position within that server process. The server keeps the scan sequence and snapshot access checks private.

Catalog events cover page frames and hierarchy, space metadata, per-account sidebar settings, favorites, recents and grant changes. No backfill is needed for data before the first snapshot. Page move events carry previous and current space and parent IDs. A move, trash, restore or deletion can affect its whole subtree without one event per descendant. Account and group grant events identify the principal whose projection must be refreshed.

Rank-only sibling normalization emits one `children_order` event per parent, in the same commit as the position changes. Use `scope_id` and `parent_id` to refetch the authorized sibling order. A null parent identifies the space root and uses the space ID as `entity_id`. A write that changes many positions groups them by parent within its commit. Standalone position updates use the same event shape. Subtree moves, non-row imports and deletions still emit per affected page. A large readable import can exceed the delta limit and require a fresh snapshot.

Ordinary row creates and edits outside personal references leave the catalog journal untouched. Row deletion always records an edge, including for a row made childless by an earlier move or deletion. Edges for ordinary row deletes participate in ancestry checks. Changes to potentially referenced rows use the ordinary page events. References are indexed by page and include retained visits that could move into the recents window. Hierarchy and trash changes to row ancestors can affect catalog pages below them and also use page events. Reference changes have their own journal events, so adding a favorite, visit, grant or destination can make an existing row eligible without a row edit. The 100,000-row import fixture advanced the catalog sequence zero times.

The [changes service](../changes/README.md) checks private journal relevance and compares the current authorized projection before emitting changes. The shared journal keeps its newest 200,000 sequence numbers, pruning every 1,000 inserts. If pruning removes an unscanned interval, the server verifies the current projection and keeps the reader's applied position usable. The server caches the last 64 observed positions for each account and frame projection. A signed position outside that cache can catch up with its baseline. A restored generation requires a fresh snapshot. A filesystem-level rollback can move the server journal backwards while keeping the same incarnation. After such a rollback, start the server once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`.

## Cost

The server stages and materializes catalog fields in one SQLite transaction. Temporary SQLite tables hold the frozen rows and their dependencies outside backups. Continuations use the `(snapshot_id, ordinal)` primary key and read at most `limit + 1` entries. The permission walk and staging run in SQLite with a bounded JavaScript batch. A 50,000-page snapshot with UUID-length IDs used 28.41 MiB of live temp storage. The 40-snapshot cap is sized for about 1.1 GiB at that workload, plus reusable staging space.

Snapshot building and a relevant hierarchy recheck still run synchronously on the server's SQLite connection. The [catalog benchmark](../../../bench/mobile-catalog.md) records those costs, including unrelated moves and a database with 100,000 rows.

## Offline sidebar edits

Discovery advertises `operations.catalog.sidebarVersion: 1`. To opt in, start a new snapshot with `sidebarVersion=1` in the query and send it on every continuation. Send the number `1` as `sidebarVersion` in each changes request. Existing clients can keep using their old watermarks and completed cursors without the new parameter. Switching projections requires a fresh snapshot. Like before, a process restart discards partial snapshots and partial change batches.

The extended page frame includes `locked` and `editVersion`. Its edit version advances when a base for its title, icon or location changes. Include both fields in catalog fingerprints. A lock or unlock changes the frame in the same journal transaction as the web edit. The extended snapshot restarts if a frozen page or ancestor becomes unavailable through Trash or permanent deletion while it is being paged. It also retains the existing grant and move checks.

After taking a snapshot, send `POST /api/mobile/v1/catalog/revisions` with `{ ids: [...] }` for every page ID, in groups of at most 500. The route allows 120 requests per account per minute. A throttle contains `Retry-After`. The reply contains the restore `incarnation` and `pages`, each with `id` and `fields`. `title`, `icon` and `location` each contain the value observed with its signed revision. `location` contains `workspaceId`, `parentId` and `position`. Treat those as one move field. Unlocked pages with editor access get title and icon bases. A movable page with full access also gets a location base. The bulk read masks any parent the account cannot read and omits unavailable, trashed and internal IDs. Compare the observations to the applied catalog when recording the bases. A value that changed during the bulk read can be caught up through catalog changes. Keep the revision with the device session and incarnation that issued it. After signing in with a new session, read the bases again even when resuming an existing watermark.

An opted-in page upsert can include `revisions` beside the `entry`. It contains revision strings for the fields the account can edit in the upserted entry. Replace the page's saved revisions atomically with the staged batch. Clear them when a page upsert omits them or when the page leaves the replica. The server signs the proofs only for page upserts it sends. Command replay still checks the current role, lock and lifecycle. The location proof hides the original parent ID even if the device tries to guess it.

The server checks journal relevance for each client's chosen projection. A lock or field-clock change alone leaves a version 0 poll unchanged. Trash metadata and sidebar extras enter the relevance check at version 2. Each projection has its own private scan checkpoint. The extended revision upgrade shares the matching projection’s catalog position.

### Extended revisions

Discovery advertises `operations.catalog.lifecycleRevisions` and `operations.catalog.coverRevisions`. When available, send `extendedRevisions: true` in the bulk revision request. Keep the 500-ID limit. Every readable live page has a `lifecycle` observation with value `null` and a `cover` observation with the image, position and credit. A directly trashed page with full access has only the `lifecycle` observation, with its Trash timestamp in milliseconds. Locked pages keep their lifecycle and cover observations and may have a location proof. Unavailable, implicitly trashed and internal pages are omitted. A readable page may have a proof even if the caller lacks permission to submit a write.

On catalog changes, send `extendedRevisions: true` with sidebar version 1 or 2, using the same flag on every continuation. Page upserts add `lifecycle` and `cover` revision strings. Cover changes advance the page edit version. Refresh the value in bulk when its proof changes. Version 2 sidebar upserts with Trash include an adjacent `trashRevisions` object keyed by the IDs in that upsert's Trash list. Use bulk reads for older Trash entries when paging. When applying the sidebar upsert, replace the saved proofs for that list and drop entries removed from Trash. The first snapshot and clients that omit the new flag keep their existing response shapes.

## Trash

Discovery advertises `operations.catalog.trash` and `operations.catalog.sidebarExtras`. With `sidebarExtras` available, opt in with `sidebarVersion=2` on snapshots and changes. Start with a fresh snapshot when switching from version 1. Without the opt-in, both earlier projections still accept their own completed cursors.

The `sidebar` entry includes `trash: { pages, more }`. It carries the first 50 entries for offline use. The browser's Trash view queries the account's workspaces and lists pages explicitly moved to Trash for which the account has `full` access. Workspace owners and editors have that access. Other members can get it through a page share or an ancestor's share, including groups. Descendants implicitly in Trash do not get separate entries. Guests have no workspaces in the browser Trash view.

Use `GET /api/mobile/v1/catalog/trash` for the whole list online. The optional `limit` is 1–50. The default is 50. Pass the JSON-encoded `cursor` as a URL query parameter for each continuation. The server orders by deletion time and then page ID, newest and highest first. A cursor belongs to the issuing account and device session in the restore generation. It lasts 30 minutes. A change to the authorized Trash list, a restore generation change or an expired cursor returns `409 catalog_trash_changed`. Start from the first page again. The cursor binds the authorized list and remains usable across unrelated writes and shared journal pruning. A bounded process cache keeps the last verified private checkpoint for each active Trash session. Clean continuations use indexed keyset reads. A possible access or Trash change, an unchecked journal gap, or checkpoint eviction can require one list verification. Readers with partial access check candidate ancestors as they seek. The first page in the replica updates through the catalog journal. Trash entries carry only the browser's summary and workspace ID. Their bodies are outside the catalog.

## Sidebar extras

Version 2 of the `sidebar` entry adds `plugins` and, when there is a warning, `updateWarning`. The warning contains the newer version string and is only sent to current administrators who have not dismissed that version in the browser. The browser update checker records a new release through the same write that updates the catalog journal.

Each plugin item includes `id`, localized `title`, `icon` and `enabled`. Its enabled state follows the browser plugin list. Plugins can declare `sidebarItem` with `title` and `icon` in their manifest. Version 2 publishes the declared items, including Timer and Ratings. The iPad can show third-party items as unavailable without loading their code. Browser-only registrations, actions and widgets still run in the browser.

The reminder badge is in the [personal stream](../personal/README.md#sidebar-reminder-badge).
