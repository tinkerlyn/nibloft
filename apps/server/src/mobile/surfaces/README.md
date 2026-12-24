# Mobile surfaces

Discovery advertises `surfaces.read` and `surfaces.commands` in contract 2. Notebook and Whiteboard creation follows the instance switches and the destination's permissions.

## Route inventory

| Route | Device | Required access | Browser equivalent | Reason |
| --- | --- | --- | --- | --- |
| `GET /api/capabilities` | Yes | Signed-in account | Same route | S03 exposes the current incarnation and server page types. |
| `HEAD /api/capabilities` | No | Signed-in account | Same route | Browser HEAD. |
| `GET /api/pages/:id/body` | No | Viewer | Same route | Shared browser body dispatch. |
| `HEAD /api/pages/:id/body` | No | Viewer | Same route | Browser HEAD. |
| `GET /api/pages/:id/surface` | No | Viewer | Same route | Browser manifest. |
| `HEAD /api/pages/:id/surface` | No | Viewer | Same route | Browser HEAD. |
| `GET /api/pages/:id/surface/scopes/:scopeId/items` | No | Viewer and matching scope | Same route | Browser cursor, continuation and reset replies. |
| `HEAD /api/pages/:id/surface/scopes/:scopeId/items` | No | Viewer and matching scope | Same route | Browser HEAD. |
| `POST /api/pages/:id/surface/ops` | No | Editor on an unlocked surface | Same route | Browser write and replay. |
| `GET /api/public/:token/pages/:pageId/surface` | No | Valid public link | Same route | Public manifest. |
| `HEAD /api/public/:token/pages/:pageId/surface` | No | Valid public link | Same route | Public HEAD. |
| `GET /api/public/:token/pages/:pageId/surface/scopes/:scopeId/items` | No | Valid public link and live matching scope | Same route | Public cursor, continuation and reset replies. |
| `HEAD /api/public/:token/pages/:pageId/surface/scopes/:scopeId/items` | No | Valid public link and live matching scope | Same route | Public HEAD. |
| `POST /api/pages` | No | Space owner or editor for roots, parent editor for children | Same route | General browser create. |
| `POST /api/databases/:id/rows` | No | Database editor | Same route | General browser row create. |
| `POST /api/import/surface` | No | Destination editor | Same route | Browser session imports a version 1 surface archive. |
| `GET /api/mobile/v1/surfaces/:id/body` | Yes | Viewer | `/api/pages/:id/body` | Typed descriptor with mobile links. |
| `GET /api/mobile/v1/surfaces/:id/manifest` | Yes | Viewer | `/api/pages/:id/surface` | All scopes, edit actions, limits and ETag. |
| `GET /api/mobile/v1/surfaces/:id/scopes/:scopeId/items` | Yes | Viewer and matching scope | `/api/pages/:id/surface/scopes/:scopeId/items` | Bounded full reads, deltas, continuations and resets. |
| `POST /api/mobile/v1/surfaces/:id/ops` | Yes | Editor on an unlocked surface | `/api/pages/:id/surface/ops` | Atomic operations and durable replay. |
| `POST /api/mobile/v1/surfaces/pages` | Yes | Space owner or editor for roots, parent editor for children | `/api/pages` | Explicit-ID surface page creation. |
| `POST /api/mobile/v1/surfaces/rows` | Yes | Database editor | `/api/databases/:id/rows` | Explicit-ID surface row creation. |

S05 catalog changes report lost grants. The browser's general event stream can carry surface hints. A device can poll the manifest with `If-None-Match`. S06 also offers general page and row creation. Use the S10 create routes for the explicit initial sheet ID and the surface creation receipt.

## Open, edit and replay

Read the body descriptor first. It returns `pageType`, `schemaVersion`, `epoch`, `seq`, `surface`, `actions` and `assets`. The URLs under `surface` address the device routes. Follow the links once the client supports the stored schema version. For a version other than 1, the descriptor reports `edit: false` with `reason: "unsupported_version"`. The manifest, items and operations routes return `409 unsupported_surface_version` with `schemaVersion`.

The [surface protocol](../../../../../packages/surface/src/protocol.ts) defines the manifest, items and operation shapes. Get items for a sheet or for the board scope. A full read takes optional `limit`. A delta takes `since` and `epoch=<incarnation>.<generation>` with optional `limit`. When `next` is set, send it alone as the `next` query parameter. Stage all pages and save the numeric `cursor` on the last page. Continuations expire after 15 minutes. They are signed for one page, scope, account and device session. Refreshing an access token keeps the same session.

Write `{ operations: [...] }` to the operations URL. Every write also takes `X-Nibloft-Account-Id` with the account ID saved with the intent. Missing headers return `400 invalid_input`. A different account returns `403 forbidden`, even when the new account can edit the page. Retry the original operation IDs and payloads after a lost reply. Each applied result gives item and scope revisions. An acknowledged batch does not advance the pull cursor.

Create a Notebook or Whiteboard with the browser explicit-ID input, `Idempotency-Key` and `X-Nibloft-Sync-Incarnation`. Supply a new canonical UUID as the page or row `id`. A Notebook needs an `initialSheetId`. For a row, add `databaseId` to the JSON body. Page creation omits `linkInParent` or sets it to false. A successful response is `200 { page }` or `200 { row, related, people }`. Replay returns the existing authorized record. A row that has moved to another database returns `404 not_found` on replay. A changed intent under the same key returns `409 idempotency_key_reused`. A reserved page ID returns `409 page_id_unavailable`.

When viewing or editing, the page and its ancestors must still be live and readable. A lost grant, a trashed page or a scope from another page returns `404 not_found`. A write to another sheet outside the target surface is rejected with a typed result and each operation is atomic. Viewers and commenters receive `403 forbidden` for operations. An editor on a locked page gets `423 locked`. Revoked devices receive `401 session_revoked`. Catalog removal tells the client when to purge the corresponding local page and body.

## Reset and retirement

`epoch.incarnation` is the same `sync_instance.incarnation` as the S05 catalog generation. `epoch.generation` is the numeric generation of the surface head. A restored instance rotates the common incarnation before taking requests. The existing surface checks make that old epoch unusable before reading or writing a receipt.

Items return `410 resync_required` with `reason: "epoch_changed"` when an old epoch is presented. An operation returns `stale_epoch` in its result and includes the current `epoch`. Explicit-ID creation returns HTTP 409 with `stale_epoch` and the current `incarnation`. These are surface forms of the same recovery instruction. When the instance incarnation changes, refresh the S05 catalog, reconcile pending edits, and fetch a new manifest and full items before resuming. Refresh the surface alone for a change limited to its numeric generation or cursor. See the [S05 restore procedure](../changes/README.md) for restored archives and raw database copies. A raw rollback that S05 cannot detect requires the documented explicit incarnation rotation.

The shared store retires old tombstones and receipts after 90 days. Retired item and sheet IDs stay reserved. A pull below the low-water mark returns `410 resync_required` with `cursor_expired`. A write based below that mark returns `rebase_required` once its receipt is gone. A missing retired scope returns `404 not_found`. There is no separate reset endpoint. Start a fresh manifest and full items read. Reconcile pending edits before issuing new operations.

## Files and limits

`assets.ts` exports the owner page ID and any attachment IDs named by the body. The body descriptor exposes these as `assets: { pageId, attachmentIds }`. Surface v1 has no attachment-bearing item types, so `attachmentIds` is empty. A newer schema reports `null` for unknown attachment identities. Opaque future payloads are preserved by the shared store. The assets area owns uploads, downloads and page-cover assets.

The manifest reports shared storage and transfer bounds. Item pages allow up to 2,000 records and 4 MiB. The operations endpoint permits up to 5 MiB, 200 operations, 2,000 mutations per operation and 5,000 mutations per request. Create bodies allow 1 MiB. Each device session gets 120 surface reads and 60 surface writes per minute. Shared account-level read and device admission limits also apply. Throttling returns `429 too_many_requests` and `Retry-After`.
