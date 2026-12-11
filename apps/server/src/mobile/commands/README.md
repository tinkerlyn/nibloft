# iPad structured commands

Use a device access token for both routes. Discovery advertises `operations.commands.pages`, `operations.commands.rows` and `operations.commands.sidebar`. Enable the sidebar actions when `operations.commands.sidebar` is true. Both routes use the existing device account scope. Find the full batch schema, `mobileDeviceCommandBatchSchema`, and the sidebar command schema in `@nibloft/shared`.

## Capture a base revision

`GET /api/mobile/v1/commands/revisions?id=<page-or-row-id>` returns `{ incarnation, id, revision, fields }` to an editor. Each entry in `fields` contains an opaque `revision` and the matching `value`, captured together. Save both when loading the edit's base. The target-level `revision` identifies the observed state of the whole page or row. Supply the individual field revisions in `base`. A revision belongs to its device lineage, restore generation, target and field. It remains valid after rotating the token in the same lineage.

Page fields include `title`, `icon`, `pageType` and `location`. The latter contains `{ workspaceId, parentId, position }`. Rows also include fields named `p:<columnId>`. Empty cells have value `null`. Legacy page IDs are accepted for existing targets. Use randomly generated 128-bit UUIDs for pages and rows created offline.

The `lifecycle` field has a value of `null` on a live page and its deletion timestamp in milliseconds on a directly trashed page. Request `GET /api/mobile/v1/commands/revisions?id=<page-or-row-id>&field=lifecycle` with full access to obtain this field alone, including in Trash. A full-access user can also request `field=location` for a move.

## Submit edits

Send `POST /api/mobile/v1/commands` with `{ incarnation, commands }`. Use the catalog watermark's `incarnation`. Here a rename refers to the title revision returned by an earlier queued creation.

```json
{
  "incarnation": "36f10d71387147eaaf28752bf161596f",
  "commands": [
    {
      "id": "019b06c9-bc00-7c00-8000-012345678901",
      "type": "page.rename",
      "payload": { "id": "3f773720-954c-41d7-b58b-d5b644d307ed", "title": "Notes" },
      "base": { "title": { "commandId": "019b06c9-bbff-7c00-8000-012345678901" } },
      "dependsOn": ["019b06c9-bbff-7c00-8000-012345678901"]
    }
  ]
}
```

Generate each lowercase UUIDv7 at the moment the edit is queued. Retain the entire original command until confirmed. The command ID's timestamp supplies its conflict clock and replay expiry. Submit at most 50 commands and 256 KiB per request. A field in `base` takes the revision string from the last observed value or `{ commandId }` from a declared dependency on the same target. Use that reference for a second offline edit based on a first one, even if the device has yet to receive a receipt for the first.

| Type | Payload | Base |
| --- | --- | --- |
| `page.create` | `id`, `workspaceId`, optional `parentId`, `title`, `icon`, `pageType`, `linkInParent` | `{}` |
| `page.rename` | `id`, `title` | `title` |
| `page.move` | `id`, `parentId`, optional `workspaceId`, optional sibling `index` | `location` |
| `row.create` | `id`, `databaseId`, optional `title`, `pageType`, initial `values`, `links` and `after` | `{}` |
| `row.setCells` | `id`, `databaseId`, nonempty `values` by column ID | One `p:<columnId>` for each supplied value |

| Sidebar command | Payload | Base | Browser route |
| --- | --- | --- | --- |
| `favorite.add` | `id` | `{}` | `PUT /api/favorites/:pageId` |
| `favorite.remove` | `id` | `{}` | `DELETE /api/favorites/:pageId` |
| `favorites.reorder` | `pageIds` | `{}` | `POST /api/favorites/order` |
| `spaces.reorder` | `workspaceIds` | `{}` | `POST /api/workspaces/order` |
| `page.trash` | `id` | `lifecycle` | `DELETE /api/pages/:id` |
| `page.restore` | `id` | `lifecycle` | `POST /api/pages/:id/restore` |
| `page.duplicate` | Source `id`, new UUID `copyId` | `{}` | `POST /api/pages/:id/duplicate` |

Buttons, signed-in forms and automation controls use the same batch endpoint. See the [actions contract](../parity/actions/README.md) for definitions, payloads and queueing.

Creates start with a blank body. Rows start blank when values are absent, even on a database with a default template. Templates, document body edits and File uploads have separate contracts. A database's lock protects its structure and leaves its rows fillable. A row's own lock protects its cells. Move follows the browser. The source requires full page access, which space owners and editors both have. Moving between spaces also requires owner or editor membership of both spaces. Moving under a parent requires editor access there, and moving to a space root requires the right to create pages there. Locked pages can move. Destination type, row, cycle and desktop-sync restrictions follow the browser.

Adding a favourite requires read access to a live page. Removing one only changes the caller's own list, including a retained favourite the caller can no longer read. Reordering favourites only touches the caller's existing favourites. Space reorder keeps only IDs in the caller's visible spaces. Device sidebar commands and their revision reads reject hidden synced-block pages.

Trash and restore require full page access. Trash refuses the caller's Home. Restore requires a directly trashed page. A regular page whose parent is in Trash returns to the space root. A row needs its live database. Shares, descendants and favourites follow the browser's visibility rules. Duplicate requires a readable source and editor access to its parent, or the right to create a root in its space. It refuses standalone row duplication and the caller's Home. It copies nested pages, database rows, files and supported typed bodies using the browser's copy rules. These sidebar actions can run on locked pages.

## Apply outcomes

A successful batch returns `{ incarnation, outcomes }` with one outcome per input in input order. The server visits commands in input order and runs a prerequisite from the same batch before the command that names it.

| Outcome | Device action |
| --- | --- |
| `applied` with `target: { id, revision, fields }` | Acknowledge the queued edit. Reconcile the server's normalized values and revisions, including assigned position and row values, with any later pending edits. |
| `conflicted` with `current: { id, revision, fields }` | Show the rejected edit and the winning values returned for the losing fields. Refresh the target if needed. Create a fresh command using the current revisions if the user chooses to overwrite. |
| `refused` with `reason: "already_created"` and `current: { id, revision, fields }` | Adopt the server's page or row and acknowledge the creation locally. After re-signing or when rebuilding the queue, submit local differences as ordinary edits with new command IDs and the returned base revisions. |
| `refused` with `reason` and `message` | Keep authored intent for recovery if appropriate. Reconcile access or lifecycle and stop automatic retries for this command. |
| `blocked` with `reason` and `dependencyId` | Keep the command queued for `dependency_missing` and send or confirm the named prerequisite. For `dependency_failed`, repair the prerequisite and rebuild its dependents with new IDs. For `dependency_cycle`, repair the dependency graph using new IDs. |

A cell edit returns the row revision and only the cells named by the command. Merge those cells into the local row and use an earlier observation or a fresh read for any untouched cell's base. This keeps a one-cell receipt independent of the number of columns.

Refusal reasons are `already_created`, `no_permission`, `target_trashed`, `target_deleted`, `locked`, `validation`, `id_reused`, `expired` and `clock_skew`. A signed base for a deleted target or an earlier creation with the same ID produces `target_deleted` and leaves the replacement untouched. For other unavailable targets the app receives `no_permission`. A `clock_skew` refusal can be retried unchanged once the device's time has been corrected and the timestamp is within five minutes of server time. Malformed batches receive HTTP 400. A revoked device, including a guest whose access to the instance was turned off, receives HTTP 401 with `session_revoked`. Follow the device session recovery flow.

A create for an ID already held by a visible page or row authored by the same account returns `already_created`. A foreign, invisible, trashed, or reserved ID returns the generic unavailable-ID `validation` response. The two answers differ. IDs are random 128-bit client-generated values, so the distinction is only available to a caller who already knows the ID. The generic response carries no target data. If the user finds their page under that ID in Trash, keep the local content and offer to save it as a new page with a fresh ID.

HTTP 409 with `error: "commands_reset"` and `reason: "incarnation_changed"` means the request was made against an earlier restore generation. Start a new authorized catalog snapshot and reconcile unsent intent before generating new commands. An older generation applies no commands.

## Conflict and replay rules

Desktop's field and cell merge accepts a strictly newer clock. Commands use that comparator per field and store the accepted iPad order separately from the desktop clock. For a revision that still matches, the accepted order is the greater of the UUID timestamp and one tick after the current order. For a stale base, the UUID timestamp must beat the current order. Ties give the field to the command that committed first. The desktop field clock uses server time as its ceiling, with a minimum advance of one tick past the previously stored clock. The ceiling stays at that minimum during same-millisecond writes or a backward clock step. The stored clock never exceeds the accepted iPad order. When an intervening write changes the field clock or value, comparisons use the new desktop clock until another iPad command wins.

The move tuple is treated as one field. Independent cells merge. If any cell in an edit loses, the whole edit conflicts and its losing cells are returned.

Favourite add and remove need no base. A second add preserves the existing position, and removing a missing favourite is harmless. Both reorder commands apply in SQLite commit order, as in the browser. A batch can carry up to 1,000 IDs across the two reorder types combined, counted in input order. Reorders beyond the limit receive `refused:validation`. The most recent committed request sets the positions it names. Omitted favourites keep their positions and omitted spaces remain visible in the default order after those listed. Favourites with equal positions sort by creation time and ID. Both devices converge on the committed catalog order.

Trash and restore require the exact signed `lifecycle` revision. For callers who still have full access, a stale revision returns a conflict, including when another device already completed the same action. If an ancestor enters Trash and the page's own revision still matches, a queued trash returns `target_trashed`. Moving a page whose source or destination entered Trash also returns `target_trashed` when the caller has the required access. An unrelated edit, such as a rename, leaves the lifecycle revision valid. Duplicate copies the browser's current saved source and has no field base. Use a fresh `copyId` for each intended copy. The receipt returns the copied page ID and revisions. A replay returns the stored receipt. The favourite commands return the submitted page ID and a `favorite` flag. Reorders return an acknowledgment for `favorites` or `spaces`. Read the catalog delta for the new order.

An immediate SQLite write transaction checks device credentials, generation, grants, lifecycle and locks. The writes, journal entries, effect intents and terminal receipts commit together. The key is user ID, device session lineage, restore generation and command UUID. A SHA-256 hash of canonical JSON covers the original command, including its type, payload, bases and dependencies. JSON member order is immaterial. A changed command under a known UUID receives `id_reused`.

After a transport failure or HTTP 503, retry the same commands unchanged. Stored terminal outcomes are returned with their original values, even if the resource has since changed. A command that has not applied yet checks the caller's current access. A blocked receipt binds the payload and is reevaluated on retry. Only a successful dependency receipt in the same lineage and generation satisfies a dependency.

Duplicate and restore prepare file I/O outside SQLite. If a batch reaches one of those commands, it commits any work already applied in that batch, prepares the files, then resumes from the committed receipts. The staged command still commits its writes, effects and receipt together after checking credentials, generation and grants again. A copy whose transaction fails discards its staged files. A missing original or an integrity mismatch is a validation refusal. A storage outage returns a server error before the command gets a receipt. Retry the original batch to apply the remaining work.

Receipts are retained for 30 days from the UUID's timestamp, with up to five minutes of tolerated future skew. The server compares the UUID timestamp with the later of the saved cutoff and server time minus 30 days. It only advances the saved cutoff to the newest timestamp it actually pruned. A clock correction therefore allows fresh IDs above that timestamp again, and pruned IDs remain expired. Ending the device lineage removes its receipts. Re-signing starts a different lineage and requires reconciling queued intent. A prerequisite outside the replay window can no longer satisfy a dependency.

## Effects

Row inserts and cell edits use the same validation, relations, dependency date shifting, edit stamps, and index and journal triggers as the browser. The row-created live notification and the matching row-added or property-changed automations use a durable effect intent keyed by the actor, generation, command ID and effect type. Automation webhooks carry a stable `Idempotency-Key` per automation step. Page link changes and live editor revalidation also use the command effect queue. Document reminder scheduling follows body updates. Date-based automation scheduling continues to read the current row data.

Sidebar actions use the same catalog, search and live update triggers as the browser. Trash queues closing editors on the page and its descendants. Trash and restore record an audit entry in the command transaction. Duplicate queues the parent link, file extraction wake-up and typed-row live notifications when applicable. The browser's copy service remaps links and attachments, clears copied reminders and writes the typed body and database data.

Favourite add and remove touch one personal entry. Favourite reorder updates at most 1,000 entries across a batch, and space reorder writes one account record per command. Trash, restore, duplicate and move do the browser's sibling, subtree and file work. The existing limit of 50 commands and 256 KiB per request and the device session budget apply.

The server claims an effect in SQLite before dispatch. A lost HTTP reply, retry or concurrent submit cannot schedule it again. Startup and periodic dispatch recover intents that were committed before a process stopped. If a process stops after claiming an effect, delivery may be incomplete. Effects pending under a previous restore generation are discarded. The iPad sees the reset and refreshes the restored catalog. If an automation was edited between commit and delivery, its captured webhook is skipped and the user still sees the committed row edit. External recipients can use the webhook key to deduplicate delivery.

A row-created hint reaches browsers connected to the server process that delivers it. Clients on other processes can see the row when their database view refreshes. The iPad reconciles committed data through the catalog and row projections.
