# iPad catalog snapshot

`GET /api/mobile/v1/catalog/snapshot` requires a device access token. Discovery advertises `operations.catalog.snapshot` under contract version 1. The route uses the S03 account-self scope, with the browser's shared-pages route as its guest policy.

Omit `cursor` to start a snapshot. Send `nextCursor` as `cursor` until it is null. The optional `limit` is an integer from 1 to 500 and defaults to 500. The client can retry the same cursor or change the limit. Accumulate the entries until a full snapshot succeeds, then publish the new offline catalog. Every response includes the original watermark. The shared schemas are exported from `@nibloft/shared`.

## Snapshot resets

A cursor belongs to the device session that started it, including across access-token refreshes. The server signs every issued position. Snapshots expire after 30 minutes. A fourth start on one device can replace that device's oldest snapshot. An account can keep eight snapshots across its devices. The process can keep 40. At capacity, a new start receives `429` with `Retry-After` based on the earliest relevant expiry. A start leaves other accounts' live snapshots intact. Starting requests also have a per-account limit of 10 per minute.

Sending a cursor to a different process or restarting the process requires a fresh snapshot.

| Response | Client action |
| --- | --- |
| `409 catalog_reset`, `grants_changed` | Discard the partial snapshot and start over. |
| `409 catalog_reset`, `snapshot_unavailable` | Discard the partial snapshot and start over. This covers expired or foreign cursors, process restarts, and a watermark behind the retained journal. |
| `400 invalid_input` for a malformed or altered cursor | Retry with an issued cursor, or start a fresh snapshot. |
| `401 access_token_expired` | Refresh the device token and retry. |
| `401 session_revoked` or `session_expired` | Discard the partial snapshot. Sign in again before starting a new one. Turning guest access off revokes guest sessions through S02. |

Direct grants, applicable group grants and group membership changes invalidate the cursor, including a revoke-and-regrant between requests. A parent or workspace move can remove inherited access without editing a grant. Only moves or deletions of a frozen page or one of its ancestors can trigger the bulk recheck. The server tracks those dependencies privately and refreshes the set after a relevant move. A recheck resets if a surviving page lost access or dropped in role. A row can remain frozen after its last current reference disappears. The snapshot keeps checking that row's live parent and space edges while the cursor is valid. A permanent deletion can prompt the same check if descendants survive, as can happen while applying desktop changes. A move that preserves access, a rename, a pure reorder, trash, restore and ordinary deletion preserve the original snapshot. A new snapshot uses the current tree and excludes the trash, including descendants of a trashed page.

## Sidebar projection

Render the sections in the browser's order of Favorites, spaces, and Shared. Apply the `sidebar.hidden` preferences, including plugin item preferences. Use the existing localized name for a personal space.

- Sort `favorite` entries by `order` and resolve their page IDs using the page entries. Render spaces by their own `order`. The server applies the account's custom order, then the personal space, then shared spaces by creation order.
- In each space render pages with `tree.section = "space"` and the matching `workspaceId`. Render `tree.section = "shared"` as a single Shared forest. Attach nodes to `tree.parentId` and sort every sibling list by `tree.order`. A null tree parent makes the page a root. The server applies the web's rank and tie order. The raw `position` is the underlying page rank.
- The separate page `parentId` preserves structure when the visible parent stays outside the sidebar tree, such as a home page or a database row. A parent must itself appear in the authorized catalog. A grant below an inaccessible ancestor produces a root without the ancestor's ID or title. Shared pages retain the opaque `workspaceId` from the web API. Only space members get that space's metadata.
- Use `sidebar.homePageId` for Home. Home page children appear at the root of their space's sidebar as on the web. `sidebar.inboxPageId` identifies an existing accessible inbox. `sidebar.captureTargetPageId` identifies the selected destination while the user can add to it. A null capture target falls back to the inbox. Snapshot creation does not create Home or an inbox.
- Sort `recent` entries by `order`. They represent the Home widget's default twelve recent pages, newest first, from the browser's 100-visit window. Favorites and recents only reference pages in the snapshot.

A database row gets a frame when the user can open it in the browser and has a grant directly on that row, a favorite, one of the catalog's recents, or a Home or capture destination pointing to it. Grants directly on a row include group shares. Inherited access to an ordinary row is available through the database replica in S09. Ordinary non-row subpages below database rows keep their catalog metadata. The sidebar still follows the web's tree, so subpages in a database row stay outside the space tree and a directly shared row appears in Shared only where the web shows it. S09 owns database views, row queries, columns and cell values.

The catalog omits page bodies, file contents, internal synced-block pages, capture column presets, page covers, and activity badges. Public-link-only pages stay outside the signed-in catalog. Browser tab state and pins are stored in that browser. Plugin actions, badges and widgets run in the browser's plugin runtime. Static navigation, plugin execution, desktop sync status and reminders are outside the offline catalog.

## Watermark and S05

`watermark` is `{ incarnation, seq }`. The incarnation comes from `sync_instance`, which is rotated on backup restore. The sequence is a base-ten string carrying a SQLite integer without losing precision in JSON. The migration adds an independent `mobile_catalog_changes` journal. Like desktop sync, SQLite triggers write sequenced entries in the same transaction as the change. Desktop sequences cover a different set of entities and S05 can use the catalog's sequence directly.

The watermark is the journal's high sequence read in the transaction that materializes the catalog. For the same incarnation, S05 can read `seq > watermark.seq` in increasing order and use the same exclusive boundary between batches. Catalog events cover page frames and hierarchy, space metadata, per-account sidebar settings, favorites, recents and grant changes. No backfill is needed for data before the first snapshot. Page move events carry previous and current space and parent IDs. A move, trash, restore or deletion can affect its whole subtree without one event per descendant. Account and group grant events identify the principal whose projection must be refreshed.

Rank-only sibling normalization emits one `children_order` event per parent, in the same commit as the position changes. Use `scope_id` and `parent_id` to refetch the authorized sibling order. A null parent identifies the space root and uses the space ID as `entity_id`. Desktop sync groups rank-only updates by parent within each applied commit. Standalone position updates use the same event shape. Subtree moves, non-row imports and deletions still emit per affected page. A large import can exhaust the retained window and force a fresh snapshot.

Ordinary row writes leave the catalog journal untouched. Changes to potentially referenced rows use the ordinary page events. References are indexed by page and include retained visits that could move into the recents window. Hierarchy and trash changes to row ancestors can affect catalog pages below them and also use page events. Reference changes have their own journal events, so adding a favorite, visit, grant or destination can make an existing row eligible without a row edit. The 100,000-row import fixture advanced the catalog sequence zero times.

The journal is internal. It includes IDs outside a caller's reach and scoped grant changes. S05 must authorize the current projection and handle removals before emitting changes. Reset if the incarnation differs, the requested sequence is below the retained floor `coalesce(min(seq) - 1, 0)`, or it is above the server's current maximum. A filesystem-level rollback can move the sequence backwards while keeping the same incarnation. After such a rollback, operators should start the server once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`, then remove the setting for future starts. The journal prunes to the newest 200,000 sequence numbers every 1,000 inserts.

## Cost

The server stages and materializes catalog fields in one SQLite transaction. Temporary SQLite tables hold the frozen rows and their dependencies outside backups. Continuations use the `(snapshot_id, ordinal)` primary key and read at most `limit + 1` entries. The permission walk and staging run in SQLite with a bounded JavaScript batch. A 50,000-page snapshot with UUID-length IDs used 28.41 MiB of live temp storage. The 40-snapshot cap is sized for about 1.1 GiB at that workload, plus reusable staging space.

Snapshot building and a relevant hierarchy recheck still run synchronously on the server's SQLite connection. The [catalog benchmark](../../../bench/mobile-catalog.md) records those costs, including unrelated moves and a database with 100,000 rows.
