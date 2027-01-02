# iPad structured commands

Use a device access token for both routes. Discovery advertises `operations.commands.pages`, `operations.commands.rows`, `operations.commands.sidebar` and `operations.commands.inboxCapture`. Enable each feature when its flag is true. Both routes use the existing device account scope. The full batch schema is `mobileDeviceCommandBatchSchema` in `@nibloft/shared`.

## Capture a base revision

`GET /api/mobile/v1/commands/revisions?id=<page-or-row-id>` returns `{ incarnation, id, revision, fields }` to an editor. Each entry in `fields` contains an opaque `revision` and the matching `value`, captured together. Save both when loading the edit's base. The target-level `revision` identifies the observed state of the whole page or row. Supply the individual field revisions in `base`. A revision belongs to its device lineage, restore generation, target and field. It remains valid after rotating the token in the same lineage.

Page fields include `title`, `icon`, `pageType` and `location`. The latter contains `{ workspaceId, parentId, position }`. For a row whose database the account has no role on, `position` is 0 and the revisions follow the row's own changes only. Rows also include fields named `p:<columnId>`. Empty cells have value `null`. Legacy page IDs are accepted for existing targets. Use randomly generated 128-bit UUIDs for pages and rows created offline.

The `lifecycle` field has a value of `null` on a live page and its deletion timestamp in milliseconds on a directly trashed page. Request `GET /api/mobile/v1/commands/revisions?id=<page-or-row-id>&field=lifecycle` with full access to obtain this field alone, including in Trash. A full-access user can also request `field=location` for a move.

Readable live pages support single-field reads with `field=icon` and `field=cover`. A cover observation is `{ cover, coverPosition, coverCredit }`, covering the choice, crop position and attribution together. Collect the same proofs for multiple pages through [bulk catalog revisions](../catalog/README.md#extended-revisions).

### Batched revisions

When discovery advertises `operations.commands.revisionsBatch`, `POST /api/mobile/v1/commands/revisions/batch` with
`{ "items": [{ "id": "<page-or-row-id>", "field": "icon" }, …] }` reads the page and row selectors above, several
per request. `field` is optional and takes the same four values. The answer is `{ incarnation, results }`, with one
result per item in request order: `{ target }`, the `{ id, revision, fields }` the single request would return, or
`{ status, error, message }`, its error status and body. Each item runs the single route's check with the same role,
inside one transaction that rechecks the device session first, so a page the account cannot read and a page that
does not exist give the same `404`, and one refused item never changes the others. The view, property and property
order selectors stay single requests. The schemas are `mobileCommandRevisionsBatchInput` and
`mobileCommandRevisionsBatchSchema` in `@nibloft/shared`.

A request names 1 to 100 distinct selectors. More, repeats or unknown fields are a `400 invalid_input`. An answer
larger than 2 MiB is refused with `400 batch_too_large` rather than cut short: the server stops reading rows as soon as
the answer passes the bound, so the request costs at most one row past it. Ask for fewer items, or fall back to single
requests. Each request uses one unit of the device session's request budget, refused or not. Its items count against a
separate budget of 600 selectors per device session in a sliding minute, so one device's long queue never holds up
another device of the same account. The check comes before anything is read: a batch that would exceed it is refused
whole with `429 too_many_requests` and `Retry-After`. Only an answered batch is counted, so a batch refused as too
large, a failed one, or one from a session that has ended adds nothing to the selector budget; it still used its unit
of the request budget, and a too large one the reading up to the bound. Revisions from a batch
are the same signed strings as from single requests, so commands, conflicts and replays behave the same.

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

Generate each lowercase UUIDv7 at the moment the edit is queued. Retain the entire original command until confirmed. The command ID's timestamp supplies its conflict clock and replay expiry. Submit at most 50 commands per request. The JSON body limit is 256 KiB, or 640 KiB when the batch includes `inbox.capture`. Both values are exported by `@nibloft/shared` as `MOBILE_COMMAND_BATCH_MAX_BYTES` and `MOBILE_CAPTURE_BATCH_MAX_BYTES`. HTTP 413 with `error: "payload_too_large"` refuses the whole batch before any command runs. Split the batch and submit the same commands unchanged.

A field in `base` takes the revision string from the last observed value or `{ commandId }` from a declared dependency on the same target. Use that reference for a second offline edit based on a first one, even if the device has yet to receive a receipt for the first.

| Type | Payload | Base |
| --- | --- | --- |
| `page.create` | `id`, `workspaceId`, optional `parentId`, `title`, `icon`, `pageType`, `linkInParent` | `{}` |
| `page.rename` | `id`, `title` | `title` |
| `page.move` | `id`, `parentId`, optional `workspaceId`, optional sibling `index` | `location` |
| `row.create` | `id`, `databaseId`, optional `title`, `pageType`, initial `values`, `links` and `after` | `{}` |
| `row.setCells` | `id`, `databaseId`, `values` by column ID, optional `exactBases: true`, optional place `after` (a row ID, or null for before all rows) or `before` (a row ID). `values` is nonempty unless there is a place | One `p:<columnId>` for each supplied value, none for the place or for a [change of links](#links) |
| `rows.setCells` | `databaseId`, up to 500 `ids`, `values` by column ID ([many rows](#many-rows)) | `{}` |
| `inbox.capture` | New `id` and the browser capture fields `text`, `title`, `url`, `now` | `{}` |

| Sidebar command | Payload | Base | Browser route |
| --- | --- | --- | --- |
| `favorite.add` | `id` | `{}` | `PUT /api/favorites/:pageId` |
| `favorite.remove` | `id` | `{}` | `DELETE /api/favorites/:pageId` |
| `favorites.reorder` | `pageIds` | `{}` | `POST /api/favorites/order` |
| `spaces.reorder` | `workspaceIds` | `{}` | `POST /api/workspaces/order` |
| `page.trash` | `id` | `lifecycle` | `DELETE /api/pages/:id` |
| `page.restore` | `id` | `lifecycle` | `POST /api/pages/:id/restore` |
| `page.duplicate` | Source `id`, new UUID `copyId` | `{}` | `POST /api/pages/:id/duplicate` |

| Command | Payload | Base | Discovery flag under `operations.commands` |
| --- | --- | --- | --- |
| `page.deletePermanently` | `id` | `lifecycle` | `deletePermanently` |
| `page.setIcon` | `id`, `icon` (including `null`) | `icon` | `setIcon` |
| `page.setCover` | `id`, at least one of `cover` and `coverPosition`, optional `coverCredit` with `cover` | `cover` | `setCover` |
| `row.duplicate` | Source `id`, `databaseId`, new UUID `copyId` | `{}` | `duplicateRow` |
| `gallery.create` | New `id`, `workspaceId`, optional `parentId`, `templateId`, `locale`, `anchorDate`, `blueprintVersion` | `{}` | `galleryCreate` and matching `galleryBlueprintVersion` (and `galleryPlacement` for `parentId`) |

Buttons, signed-in forms and automation controls use the same batch endpoint. See the [actions contract](../parity/actions/README.md) for definitions, payloads and queueing.

`page.create` starts with a blank body, and so does `row.create`, unless the batch names the row under [`newRows`](#the-template-of-a-new-row). A database's default template also applies to quick captures and browser row creation. Templates, document body edits and File uploads also have separate contracts. A database's lock protects its structure and leaves its rows fillable. A row's own lock protects its cells. Move follows the browser. The source requires full page access, which space owners and editors both have. Moving between spaces also requires owner or editor membership of both spaces. Moving under a parent requires editor access there, and moving to a space root requires the right to create pages there. Locked pages can move. Destination type, row and cycle restrictions follow the browser.

The browser sidebar shows Move for pages and databases in trees the user can organise. The iPad uses the full source page role, including direct or inherited full shares. The dialog offers a space root only to a workspace owner or editor.

Adding a favourite requires read access to a live page. Removing one only changes the caller's own list, including a retained favourite the caller can no longer read. Reordering favourites only touches the caller's existing favourites. Space reorder keeps only IDs in the caller's visible spaces. Device sidebar commands and their revision reads reject hidden synced-block pages, as the browser routes do.

Trash and restore require full page access; an editor of a row can move it to Trash where the browser lets them. Trash refuses the caller's Home. Restore requires a directly trashed page. A regular page whose parent is in Trash returns to the space root. A row needs its live database. Shares, descendants and favourites follow the browser's visibility rules. Duplicate requires a readable source and editor access to its parent, or the right to create a root in its space. It refuses standalone row duplication and the caller's Home. It copies nested pages, database rows, files and supported typed bodies using the browser's copy rules. These sidebar actions can run on locked pages.

## Permanent delete, page appearance and row copies

- Permanent delete requires full access and a directly trashed page. A live page or a descendant that only entered Trash through an ancestor receives `validation` with a current base. A stale base receives `conflicted` with the current lifecycle only. An applied receipt contains the target ID and an empty `fields` object. The subtree, audit entry, catalog journal and cleanup intent commit together. The catalog removes visible entries through its existing removal mask and Trash update. Retrying the identical request returns the acknowledgment without dispatching cleanup a second time. The ordinary orphan sweep also reclaims files if storage was unavailable during cleanup. The deleted page's grants and attachment records are removed with it. Orphaned bytes are reclaimed even if content still contains an old URL.
- Icon and cover edits require an unlocked page and editor access. Use the same values as the browser's page PATCH. An icon is nullable and at most 64 characters. To use a gradient, submit `cover: "gradient:<name>"`. To set a prepared image, pass its returned `cover` and any `credit` as `coverCredit`. The usual picker sets `coverPosition: 50`. Reposition with a position from 0 to 100 and omit the cover to preserve the image and credit. Send `cover: null` to remove it. Attached covers must belong to the edited page. A stale signed proof conflicts even when a queued command's timestamp is newer. A proof for another field, device or target receives `validation`. The applied or conflict receipt carries only the edited field.
- Prepare an image through [device covers](../assets/README.md#cover-images), then submit the cover command. Cover uploads and library choices can run while the device is online. Download the attached image through the asset route before it is needed offline.
- Row duplication requires editor access on the live database and read access to the source row. It works in a locked database and can copy a locked row. The same browser copy service handles Document, File, Notebook and Whiteboard bodies, nested pages and file contents. The copy gets a new unique number and keeps its sub-item parent, while its source keeps its own sub-items. Relations and backlinks follow the browser's grant checks. The command carries no field base and copies the current saved source. It uses `copyId` as the final row ID and returns that ID with empty `fields`. Use the database projection or delta for the authorized cells. It acknowledges the sender's pending UUID through `settledCommands` on the final page. A fresh command with an occupied copy ID receives `validation`.

All four commands use the ordinary device-lineage receipt window and reject changed input for an existing UUID with `id_reused`. A metadata edit or a row copy replay checks access while the target exists. A replay of an applied permanent delete returns the same content-free acknowledgment. If the copied row was permanently deleted, a replay still acknowledges the original copy with empty `fields`.

## The section "Links" of a page

With `operations.commands.links`, a device reads what a page has under "Links" from the browser's own routes (`GET /api/pages/:id/web-links` and `/page-links`) and changes it with these commands. In each, `id` is the page that holds the link, and `base` is `{}`: a link is there or it isn't. They are not part of `mobileCommandSchema`, so an app that doesn't know them is unaffected.

| Command | Payload | Browser route |
| --- | --- | --- |
| `webLink.add` | `id`, new UUID `linkId`, `url` | `POST /api/pages/:id/web-links` |
| `webLink.rename` | `id`, `linkId`, `title` (empty takes the given name away) | `PATCH …/web-links/:linkId` |
| `webLink.remove` | `id`, `linkId` | `DELETE …/web-links/:linkId` |
| `pageLink.add` | `id`, `targetId` | `POST /api/pages/:id/page-links` |
| `pageLink.remove` | `id`, `targetId` | `DELETE …/page-links/:targetId` |

They run the browser's own functions when they arrive, so the rights of that moment decide: an editor on the page, which must not be locked, and for a link to a page a reader of that page. A page that somebody can't read is answered as one that isn't there. Adding what is there already (the same address, or two pages linked either way round) and removing what is gone are applied, so a repeat and a race with somebody else need no decision. `linkId` becomes the link's id; if the same address was there under another id, that one stays. The title of a new address is read, and its provider asked, after the command has committed, through the effect queue below. The applied outcome names the page with no fields; read the two routes again for what is there now.

## Create a built-in starter on iPad

1. Keep browsing local. Enable creation for a member or administrator when `operations.commands.galleryCreate === true` and `galleryBlueprintVersion` in the same object matches the bundled `GALLERY_BLUEPRINT_VERSION`. Offer only shared spaces where the user is an owner or editor. Missing support leaves browsing available. Never call the browser gallery routes. With `operations.commands.galleryPlacement === true`, the device can also pass a writable document parent in that shared space. Its absence creates at the space root.
2. Opt the journal and its persisted-command parser into `MobileGalleryCommand` and `mobileGalleryCommandSchema` alongside the existing page actions. Save the selected card ID, preview locale, device-local calendar date and bundled version at queue time. Allocate a lowercase UUIDv7 for the command and a separate lowercase UUID for the new root. Use the existing device outbox, generation and delivery rules. The iPad sends this command in its own batch. An exact cell retry keeps its original proof and waits for compatible discovery independently of gallery support.

```json
{
  "id": "019b06c9-bc00-7c00-8000-012345678901",
  "type": "gallery.create",
  "base": {},
  "dependsOn": [],
  "payload": {
    "id": "3f773720-954c-41d7-b58b-d5b644d307ed",
    "workspaceId": "95c79863-5137-4898-9d40-2464d9e33b26",
    "templateId": "builtin:meeting",
    "locale": "it",
    "anchorDate": "2024-03-01",
    "blueprintVersion": 1
  }
}
```

3. Retry uncertain delivery with the original envelope, including its original date, destination and version. The server checks the version on first application. A mismatch returns `definition_edited`. Keep the intent for review and require a fresh selection before creating from a different blueprint. Bump the shared version when changing built-ins and regenerate the bundled previews together.
4. Only an `applied` receipt for this command and root confirms creation. The target has empty `fields`. Reconcile via the authorized catalog and let the user open or download content explicitly. No tree or bodies travel with the receipt. An identical retry in the same lineage and generation acknowledges the original only while the member or administrator can still read the live page outside the account space.
5. On `no_permission`, refresh access without substituting a space. An occupied or retired root gets `validation` even if the same author owns it. After expiry, lost lineage, generation reset or an ID collision, reconcile before offering another creation. Never infer success from a matching page ID.

6. Bind the native confirmation to the signed account, device session, generation, preview locale and selected writable shared space. Invalidate stale selections on account or access changes and reject duplicate confirmations. Recheck discovery, membership and that exact space before dispatch. A downgrade leaves browsing available and preserves the request for review. Never move a request between accounts, rebind it to another session or generation, substitute a destination, or silently mint new command or root IDs, including on clock corrections.
7. Display pending intent separately from the page tree. Do not invent a root, children or editable content, use a WebView, or fall back to another creation endpoint. A wrong receipt ID, a different root, or a root outside the selected space cannot enable Open. Open navigates to a passive reader. Neither confirmation nor Open selects content for download. Load and explicit pins select content, including an existing pin on the destination space. This flow creates new roots from built-ins only. It cannot apply to existing pages or use custom templates.

## Quick capture

Enable the queue when discovery sets `operations.commands.inboxCapture` to `true`. Send an ordinary batch command with `type: "inbox.capture"`, an empty `base`, and a fresh lowercase UUID in `payload.id` for the page or row. Its optional `dependsOn` entries use the batch rules. Supply the same note fields as `POST /api/capture`, without `destinationId`. Text defaults to an empty string. At least one of text, title or URL must contain visible content. The optional local minute `now` (for example `2027-01-23T09:30`) determines date presets, including `{{today}}`. The 640 KiB batch limit fits any single capture, even when the 100,000 text, 500 title and 4,000 URL UTF-16 code units each use six bytes of JSON escaping.

The server reads the account's current destination, presets and permissions when it applies the capture. A preference changed in the browser while a command was queued takes effect. An applied outcome has the usual `target` and a `capture` object with the actual `destination` and `parentId`.

| Destination at apply time | Outcome |
| --- | --- |
| The account has no configured destination. | `refused: validation`. The message asks the person to choose a destination. |
| A writable Document page or row. | `capture.destination: "page"`. The note is a subpage. A locked parent accepts the subpage and keeps its Document body unchanged. |
| A writable database, including one locked against structural changes. | `capture.destination: "database"`. The note is a row using the current default template and presets. Deleted columns and unreadable preset texts are skipped. If the row service returns HTTP 400 for a nonempty preset set, it tries once with empty presets and reports `capture.presetsDiscarded: true` on success. |
| A configured destination is missing, trashed, a block, a typed page or no longer editable. | `refused: validation`. Retain the note and show the message asking for a new destination. Send a new command ID after the person has chosen one. |
| A preset relation has lost access, or the actor is a guest. | `refused: no_permission`. No page or row is created. Other row validation errors follow the usual command error mapping. |
| The new page or row ID is occupied or reserved. | The same `refused: validation` for live, trashed, own and foreign records, with a generic unavailable-ID message and no target fields. A malformed ID or capture payload fails batch validation with HTTP 400. A nonempty base receives `refused: validation`. |

Permanent deletion reserves the ID across all page types. To save the capture again, use a fresh page or row ID and a fresh command ID.

Capture receipts use the account ID, restore generation and command UUID. They survive a process restart and ending a device session. An eligible device on the same account receives the original terminal outcome, including the original destination. The server signs revision proofs for the device receiving the reply. A replay on the same device returns the identical body. Changed input under that UUID receives `id_reused`. The usual 30-day window and authentication errors apply.

Each account can retain 20,000 capture receipts, including refusals and receipts from earlier generations. At capacity, requests for existing receipts still work from any eligible device. A new capture returns `refused: receipt_limit` without creating a page, row or receipt. Retrying the same command can succeed once capacity frees up and while its UUID is within the replay window.

If a response was lost, retry the same envelope and payload until the outcome is known. A `blocked: dependency_missing` outcome confirms the capture is waiting for its prerequisite and can be retried unchanged. The command keeps its original payload while blocked. An expired receipt, a reused UUID or an authentication error may follow an earlier success. Reconcile those responses against the catalog and database before submitting the note as new. Deduplication is scoped to one generation. A generation reset calls for a catalog refresh and reconciliation of queued intent before resubmitting.

The created page is delivered by the catalog stream. A new database row is delivered by the existing database projection and changes stream. Page captures publish the parent link in the browser editor when the parent is unlocked. Device row captures intentionally send a database refresh hint, as `row.create` does. The browser's capture route emits no live hint for ordinary rows. Both run the same row-added automations. Captured bodies go through the normal stored-content hook. Plain Markdown in either capture route treats `@name` as text.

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

`page.create` and `row.create` return `already_created` for an ID already held by a visible page or row authored by the same account. A foreign, invisible, trashed, or reserved ID returns the generic unavailable-ID `validation` response. The two answers differ. IDs are random 128-bit client-generated values, so the distinction is only available to a caller who already knows the ID. The generic response carries no target data. If the user finds their page under that ID in Trash, keep the local content and offer to save it as a new page with a fresh ID.

HTTP 409 with `error: "commands_reset"` and `reason: "incarnation_changed"` means the request was made against an earlier restore generation. Start a new authorized catalog snapshot and reconcile unsent intent before generating new commands. An older generation applies no commands.

## Conflict and replay rules

A field or cell accepts a strictly newer clock. Commands use that comparator per field and store the accepted iPad order separately from the page's `field_clock`. For a revision that still matches, the accepted order is the greater of the UUID timestamp and one tick after the current order. Where timestamp ordering applies to a stale base, the UUID timestamp must beat the current order. Ties give the field to the command that committed first. The field clock uses server time as its ceiling, with a minimum advance of one tick past the previously stored clock. The ceiling stays at that minimum during same-millisecond writes or a backward clock step. The stored clock never exceeds the accepted iPad order. When an intervening write changes the field clock or value, comparisons use the new field clock until another iPad command wins.

A rename or move requires the exact current title or location revision, whether signed directly or supplied by an earlier command. A fast clock cannot override an intervening edit. An exact retry returns the original receipt. The move tuple is treated as one field. Independent cells merge. If any cell in an edit loses, the whole edit conflicts and its losing cells are returned.

For `row.setCells`, a `{ commandId }` base must resolve to the current field revision. A stale dependency conflicts on that field regardless of the UUID timestamp. A prerequisite applied earlier in the same batch can supply a current revision. A replay returns the original terminal receipt. Discovery advertises this behavior as `operations.commands.exactCellDependencies`.

On first delivery, an edit of a relation requires the exact revision even when an older client omitted `exactBases`. The server identifies relations from the live schema after checking for a saved receipt. A lost reply can therefore replay its original receipt without changing a newer browser value. Other directly signed cells use the timestamp comparison by default.

When discovery advertises `operations.commands.exactCellBases`, a `row.setCells` command can set `payload.exactBases` to true to require an exact comparison for every supplied cell. The iPad requests this check for signed bases left after skipping matching cells, for edits that depend on a skipped cell’s signed revision, and for direct signed edits to a two-way relation. A concurrent change then conflicts even if the device clock is ahead.

When discovery advertises `operations.commands.rowPlace`, a `row.setCells` command can also put the row in the manual order, right
`after` or right `before` another live row of the database (not both, and not with `fileUploadId`). Older servers refuse the
fields. The place needs no revision, so it can be queued offline: it is applied to the order as it is on arrival, and the
last one to arrive holds. Cells and place are applied together or not at all, as one operation of the change record. With
`values: {}` and `base: {}` only the place changes, also on a row locked by itself. It needs an editor of the
database, or of a project that rows can be made in ([part of a database](#a-part-of-a-database)).
A target that is in Trash, in another database, unreadable, unknown or the row itself answers `refused: unknown_place`, and the
cells are not applied either: send them again in a new command without the place, or with another row to go beside.
Once a device's copy of the database has the new order, `settledCommands` names the command. Until then, lay the place over the
copy with `withRowPlaced` from `@nibloft/shared`.

### The template of a new row

When discovery advertises `operations.commands.rowTemplates`, a batch can say beside its commands what was written on its new
rows since they were made:

```json
{ "incarnation": "…", "commands": ["…"], "newRows": [{ "id": "<row-id>", "written": ["title", "p:<columnId>", "text"] }] }
```

A Document row named there gets the default template its database has as the command is applied. One that isn't named starts
blank, as rows of the app up to 0.6.0 do, and so does a Notebook, Whiteboard or File.

- **What was written wins.** The fields in `written` are left as they are: the title, a cell that was emptied too, and with
  `text` the text and the pages below it. The commands that write them can come later, in any batch. Values in the command
  itself, which a view preset, win as well, and a `null` there keeps the cell empty. An empty title in the command counts as none.
- **It isn't part of the command.** What was written grows while a request fails, and the bytes of a command may not change
  between two tries. So name all of it again each time. The receipt answers a replay whatever `newRows` says then.
- **The row keeps its ID.** Files of the template are copied for it, before the transaction as for a duplicated row. An item whose
  template sets a project gets its key, and automations for new rows run once, with the template's values in place.
- **Of a template that is a File, Notebook or Whiteboard** only the title and cells are taken: the row is a Document already.
  The database refuses such templates so far.
- **The row arrives in any case.** If the template can't be copied (no storage left, a page in it that the account can't
  read), the row gets its title and cells without files, or starts blank. What is wrong with the row itself is refused as before.

### Many rows

With `operations.commands.manyRows`, `rows.setCells` gives up to 500 rows the same values, for columns with one value, as
[`POST /api/databases/:id/rows/bulk`](../../../../../docs/TRACKER_CONTRACTS.md#changing-many-rows) does. The id of the command is the id of the operation.
It is `applied` also when rows were refused: `rows` in the outcome names those, `refused` by reason and message, and `missing` for those that
are gone or not open to the account. It is refused as a whole for what is the same in every row, such as a column with lists
(`not_for_many_rows`), and with `id_reused` if the id was used for another change.

The rows are changed in transactions of their own, before the one that writes the receipt (`many-rows.ts`). Session, access and the generation
are checked before each of them. If the server stops in between, the same command again does the rest and changes nothing twice. The commands
after it in the batch wait for it.

### A part of a database

With access to projects (`partialDatabases`, off), an account can have some rows of a database and no role on it. Its commands
follow the [rules of the browser](../../../../../docs/TRACKER_CONTRACTS.md#writing-with-rights-on-a-part).

- `row.create`, `row.duplicate`, `row.move`, a place in `row.setCells`, `POST /surfaces/rows`, files as rows and rows from templates
  need an editor of the project the row is in. `view.*` works on a page the account edits, for views that name nothing hidden.
- `GET /commands/revisions` names the columns the account is sent, and no others. A `rowPosition` has the position 0 and a revision
  that follows the parent they are sent. The revisions of a view are of the settings as they are sent.
- `page.trash` and the `lifecycle` revision of a row need an editor of it, as in the browser. To restore one takes full access.
- A replay after the row left the account's part of the database keeps `applied`, with empty `target.fields`. One that had
  conflicted is refused with `no_permission`, and so is every replay once the account has no part of the database any more.

### Links

The value and the revision of a relation cell are those of the cell as the device's copy has it, without linked rows that are in the trash or that the account can't read. For a related database that the account doesn't read as a whole, the revision is of the entries it is sent alone: it changes with those entries only. An earlier form is accepted too. A list written on that base replaces the entries the device has seen, and the server keeps the others. If a linked row goes to the trash after the base was read, the base is still good; if one comes back, or somebody links or unlinks a row, the edit conflicts.

When discovery advertises `operations.commands.linkChanges`:

- A value of a relation in `row.setCells` can be `{ "add": […], "remove": […] }`, the [same as in the API](../../../../../docs/API.md#links). It applies to the cell as it is on arrival, needs no base and never conflicts. Supply none for it.
- `GET /commands/revisions?id=<row-id>&trashedLinks=1`, and `"trashedLinks": true` in the batched request, add `trashed` to the relation fields that link rows in the trash: their ids, for an account that can read the whole related database. The iPad compares its base without them, so that an edit made offline before a linked row went to the trash is still sent.

With `operations.assets.fileCellUpload`, a `row.setCells` command for one Files cell can also supply
`payload.fileUploadId` from a [private device preparation](../assets/README.md#files-cells). Include the
receipt's attachment ID in the cell value. The server appends the prepared file and preserves the other
files in the cell. The normal row authorization, revisions, field validation and automation rules apply.

If the storage limit falls before publication, the prepared file stays private and the command returns a
`refused:validation` outcome with a localized message. The optional `Nibloft-Storage-Limited-Commands` response
header lists only the UUIDs of commands that received this storage refusal, separated by commas. Use the header
with the matching outcomes. Other commands in the batch can succeed. An exact replay preserves the refusal and
header. Once capacity is available, submit a new command ID and current revision using the same preparation
if it is still available. Servers that recorded the refusal before introducing the header replay its original body.

For a two-way relation, a write through the reciprocal property can advance a previously edited cell. The server keeps one private `relation:` record per directly edited cell in the device session and generation. It starts at the direct command's signed revision and expires with that command. Each reciprocal write must start at the tracked revision and produce the expected link change. Its update commits with the write, including when a request commits a prefix for file preparation. Replaying a receipt leaves the record alone.

When the first edit is on the reciprocal property, there may be no direct receipt. Within one transaction the server can follow an exact signed base through those reciprocal writes. It checks the revision before and after each change and requires the direct draft to preserve every tracked addition and removal. A direct write ends this chain. These signed observations expire at the end of the transaction.

The iPad reserves space for the chain within the 50-command limit. If a prefix has already committed, the iPad can send the original command reference for a two-way cell even when the live revision has advanced. The server accepts the advanced revision only for that direct command, when the draft preserves every tracked addition and removal and the live revision still matches exactly. A server with exact dependencies but no history for this chain will hold the stale edit for review.

The iPad records which fields took a revision hint from a refreshed projection when the edit was queued. Only those hints can give way to a fresh revision when the row identity and cell value still match. A direct receipt remains binding even if later writes restore the same value or the projection refreshes after enqueue.

The iPad can send a fresh chain together, including on an older server, when its cell dependencies will run in one transaction. After an uncertain prerequisite attempt, it recovers the receipt first and compares its signed field revision with the live one. If they match, the iPad sends the command reference on a server that advertises the exact check. The server check covers writes that land between the revision read and the POST. For ordinary nonreciprocal edits, a server without exact dependencies can receive the matching signed revision directly and apply its usual timestamp comparison. For a potentially reciprocal cell on a server without `exactCellBases`, the iPad uses an exact command dependency where a matching receipt is available and the server advertises `exactCellDependencies`. Otherwise it holds the signed edit for review, even on first delivery. A changed revision holds the edit for review. An older server also requires review if a compacted receipt has no saved revision to check. For an uncertain signed relation retry from an older app, the iPad requires the server to advertise `exactCellBases` before replaying the immutable request. The iPad can replay a command-reference envelope when the server enforces exact checks or the original dependency chain was sent in one transaction.

The clock in a signed cell revision records edit order and can be ahead of the row's wall-clock `updatedAt`. When the iPad has a signed observation, it compares the revision itself. When it only has a database frame, it compares the row's creation and the observed cell value before binding a signed base.

Favourite add and remove need no base. A second add preserves the existing position, and removing a missing favourite is harmless. Both reorder commands apply in SQLite commit order, as in the browser. A batch can carry up to 1,000 IDs across the two reorder types combined, counted in input order. Reorders beyond the limit receive `refused:validation`. The most recent committed request sets the positions it names. Omitted favourites keep their positions and omitted spaces remain visible in the default order after those listed. Favourites with equal positions sort by creation time and ID. Both devices converge on the committed catalog order.

Trash and restore require the exact signed `lifecycle` revision. For callers who still have full access, a stale revision returns a conflict, including when another device already completed the same action. If an ancestor enters Trash and the page's own revision still matches, a queued trash returns `target_trashed`. Moving a page whose source or destination entered Trash also returns `target_trashed` when the caller has the required access. An unrelated edit, such as a rename, leaves the lifecycle revision valid. Duplicate copies the browser's current saved source and has no field base. Use a fresh `copyId` for each intended copy. The receipt returns the copied page ID and revisions. A replay returns the stored receipt. The favourite commands return the submitted page ID and a `favorite` flag. Reorders return an acknowledgment for `favorites` or `spaces`. Read the catalog delta for the new order.

An immediate SQLite write transaction checks device credentials, generation, grants, lifecycle and locks. The writes, journal entries, effect intents and terminal receipts commit together. Most commands are keyed by user ID, device session lineage, restore generation and command UUID. Quick capture uses the account key above. A SHA-256 hash of canonical JSON covers the original command, including its type, payload, bases and dependencies. JSON member order is immaterial. A changed command under a known UUID receives `id_reused`.

After a transport failure or HTTP 503, retry the same commands unchanged. Stored terminal outcomes are returned with their original values, even if the resource has since changed. For `page.create`, `row.create`, duplication and capture, permanent deletion leaves an acknowledgment with empty `fields`. Gallery creation requires a visible live page on replay. A command that has not applied yet checks the caller's current access. A blocked receipt binds the payload and is reevaluated on retry. A successful dependency receipt must belong to the same lineage and generation, or the same account and generation for quick capture.

Page and row duplication, restore, and a new row or capture made from a default row template prepare file I/O outside SQLite. If a batch reaches one of those commands, it commits any work already applied in that batch, prepares the files, then resumes from the committed receipts. The staged command still commits its writes, effects and receipt together after checking credentials, generation and grants again. A copy whose transaction fails discards its staged files. A missing original or an integrity mismatch is a validation refusal. A storage outage returns a server error before the command gets a receipt. Retry the original batch to apply the remaining work.

Receipts are retained for 30 days from the UUID's timestamp, with up to five minutes of tolerated future skew. The server compares the UUID timestamp with the later of the saved cutoff and server time minus 30 days. It only advances the saved cutoff to the newest timestamp it actually pruned. A clock correction therefore allows fresh IDs above that timestamp again, and pruned IDs remain expired. Ending the device lineage removes its session-scoped receipts. Re-signing starts a different lineage and requires reconciling queued intent. A prerequisite outside the replay window can no longer satisfy a dependency.

## Effects

Row inserts and cell edits use the same validation, relations, dependency date shifting, edit stamps, and index and journal triggers as the browser. The row-created live notification and the matching row-added or property-changed automations use a durable effect intent keyed by the actor, generation, command ID and effect type. Automation webhooks carry a stable `Idempotency-Key` per automation step. Page link changes and live editor revalidation also use the command effect queue. Document reminder scheduling follows body updates. Date-based automation scheduling continues to read the current row data.

Sidebar actions use the same catalog, search and live update triggers as the browser. Trash queues closing editors on the page and its descendants. Trash and restore record an audit entry in the command transaction. Duplicate queues the parent link, file extraction wake-up and typed-row live notifications when applicable. The browser's copy service remaps links and attachments, clears copied reminders and writes the typed body and database data.

Favourite add and remove touch one personal entry. Favourite reorder updates at most 1,000 entries across a batch, and space reorder writes one account record per command. Trash, restore, duplicate and move do the browser's sibling, subtree and file work. The batch limits and the device session budget apply.

The server claims an effect in SQLite before dispatch. A lost HTTP reply, retry or concurrent submit cannot schedule it again. Startup and periodic dispatch recover intents that were committed before a process stopped. If a process stops after claiming an effect, delivery may be incomplete. Effects pending under a previous restore generation are discarded. The iPad sees the reset and refreshes the restored catalog. If an automation was edited between commit and delivery, its captured webhook is skipped and the user still sees the committed row edit. External recipients can use the webhook key to deduplicate delivery.

A row-created hint reaches browsers connected to the server process that delivers it. Clients on other processes can see the row when their database view refreshes. The iPad reconciles committed data through the catalog and row projections.

## Database views, properties and row order

Enable these editors when discovery advertises `operations.commands.views`, `properties` or `rowOrder`. Use the same command envelope and retention rules as for pages. View and property creations take a client-generated lowercase UUID as `payload.id`. Other targets accept existing IDs.

| Command | Payload | Base fields |
| --- | --- | --- |
| `view.create` | `id`, `databaseId`, `name`, optional `type`, `duplicateOf`, `owner` | Empty. |
| `view.update` | `id`, `databaseId`, optional `owner`, `name`, `type`, `position`, `config` patch and `unsetConfig` keys | Each changed field, with `config:<setting>` for each supplied or unset configuration key. |
| `view.delete` | `id`, `databaseId`, optional `owner` | `view`. |
| `property.create` | `id`, `databaseId`, `name`, `type`, optional browser `config` and `twoWay` | Empty, or `order` if a queued reorder will depend on this creation. |
| `property.update` | `id`, `databaseId`, optional `name`, `type` and browser `config` | `property`. Also `cells` for a type change, or an option list that leaves out a stored option. |
| `property.delete` | `id`, `databaseId` | `property` and `cells`. |
| `property.setMeaning` | `id`, `databaseId`, at least one of `single`, `meaning`, `numberBy` and `next`, optional `keep` | `property`. Also `cells` with `keep`. |
| `properties.reorder` | `id` (database ID), `propertyIds` (complete order, each property once) | `order`. |
| `properties.setTaskColumns` | `id` (database ID), `status`, `assignee` and `due` (a column's ID or null), `expected` (the same three as the person saw them) | Empty. |
| `presentation.update` | `databaseId`, `document` (null: the standard page) | `presentation`. |
| `row.move` | `id`, `databaseId`, optional `after` (null moves first) and optional `parentId` (null detaches) | `position` for the moved row. For a non-null `after`, also supply that row's `position` proof under `anchor`. Send at least one move field. |

A device that may change the columns of a database also receives the `property`, `cells` and `order` proofs of all of them with the [database projection](../database/README.md). Otherwise capture these signed fields on `GET /api/mobile/v1/commands/revisions` using one of these selectors.

| Target | Query |
| --- | --- |
| View | `kind=view&id=<view>&databaseId=<database>`. Include `pageId` and `blockId` for a linked placement. |
| Property | `kind=property&id=<property>&databaseId=<database>` |
| Property order | `kind=propertyOrder&id=<database>` |
| Presentation document | `kind=presentation&id=<database>` |
| Row position | `kind=rowPosition&id=<row>&databaseId=<database>` |

A view's owner is `{ pageId, blockId }`, with the block's browser `linkId` in `blockId`. Use the same owner for reads and commands. An inherited source view keeps its source ID. To customize an inherited view in a linked placement, create a placement view with that `duplicateOf` ID, then update the created view. Duplicating a linked view requires read access to its host. The last view of each placement cannot be deleted.

These commands require an exact revision for the fields they write, regardless of the UUID timestamp. The server compares saved settings individually because changing a sort should leave an independent filter or column edit intact. A device update merges the supplied config keys into the currently saved configuration. Each array or object within a setting is treated as one value. A `config:<setting>` field has `value: null` for an absent setting or `value: { value: ... }` for a saved setting. Clearing a saved key uses `unsetConfig`. The `view` field covers the whole view for deletion. A browser-deleted view or property returns a conflict whose `view` or `property` value is null. The fields of a view are compared by value, as the device's copy has them: a revision from before somebody changed a setting and changed it back still holds. Where the write would take away something that is kept from its reader, the exact revision is needed: for a filter on a board's groups that they aren't sent, for a new grouping while something of the old one isn't sent to them, for the order and the folded groups written with it, and for deleting a view with anything they aren't sent. Hidden groups in an order that is only rearranged, or folded, are kept by the server. Any other mismatch leaves the entire command unapplied.

Property config is replaced and normalized by the browser's property service. A destructive edit also checks the column's cell-change revision, including the paired column for sub-items and dependencies. Its `cells` value contains change counters. Both `cells` and `order` stay good through later changes the same device session made itself, so a queue of offline changes needs only the proofs it started from; a change by anybody else, or another session, ends that. Refresh the database projection to read the current cells. An earlier cell edit that still validates against a retyped column returns a conflict. A cell value rejected by the new type receives a final `validation` refusal with `cell: { rowId, propertyId }`. Cell edits on the same type keep their existing merge rules. A successful type change returns a `cellType` proof. A later `row.setCells` can use `{ commandId }` for that property's `p:<propertyId>` base and declare the type change in `dependsOn`. The proof conflicts if the column's cells change before the edit is applied. Read a fresh row base for subsequent edits.

`property.setMeaning` is the only command that changes `single` (one entry only), `meaning` and `numberBy` (numbers per project of an ID column, with the next numbers in `next`); `property.update` keeps them as stored, whatever its config says, and a type change ends them. Turning `single` on while rows have several entries is refused with `validation` and `severalEntries` (how many rows, and the first of them this account can read, with a mark on templates and trashed rows), unless `keep` is `"first"`. See "Meanings of columns" in [TRACKER_CONTRACTS.md](../../../../../docs/TRACKER_CONTRACTS.md).

`properties.setTaskColumns` makes a database a task list, chooses other columns for it, or with three nulls ends it, in one transaction. In place of a base, `expected` holds the declaration the person saw. Another one by then is a conflict, whose `taskColumns` field has the present columns, unless it is the wanted one already. A column that is gone is refused with `target_deleted`, one of the wrong type with `validation`. The receipt has only the `taskColumns` field, no proofs of the columns. A later change of a named column therefore can't be based on this command: the device waits for its new copy of the database, or it would overwrite what somebody else did to the column meanwhile. See "Task databases" in [TRACKER_CONTRACTS.md](../../../../../docs/TRACKER_CONTRACTS.md).

An option may be sent as `{ id, group? }`, without name and colour: it keeps those it has. A device does so for an option it received without a name. An unknown option without a name is refused with `validation`.

The property-order revision covers property IDs and numeric positions. A property definition revision covers its name, type and config. A row position proof covers explicit movement and the sub-item parent. Renumbering other rows during an insertion or move leaves their proofs valid. A move after another row also checks the anchor's proof, live membership and access. An anchor moved, reparented or removed since capture produces a conflict on the anchor.

For an offline create followed by a reorder, pass the last observed `order` revision to `property.create`. Its receipt supplies the post-insert `order` field. Reference that field in the reorder with `{ commandId }` and declare the create in `dependsOn`. To place the property in a new view, use its generated property ID in the view settings and use the view creation receipt as the base for those settings. These dependencies work in one batch or across requests.

An exact repeat of a view or property creation after signing in again returns `already_created` with the current target and revisions signed for the new session. The account-scoped create record expires with the command replay window. A different payload under that command ID receives `id_reused`. A deleted or replaced item returns `target_deleted`. A dependent edit uses the proof from the original creation, so a browser edit made since creation can still conflict. Refreshing a token preserves the session and its original receipts.

| Write | Access at commit time |
| --- | --- |
| Source views, properties and the presentation document | Database editor or full access and an unlocked database. |
| Linked views | Read both pages and edit either the database or the host page. The host must be unlocked. |
| Two-way relation creation | Also edit the unlocked related database. One-way creation requires read access to the related database. |
| Manual row order | Edit both the database and row, or the row and its project. The database and row may be locked. |
| Sub-item parent | Edit both the database and row, with the row unlocked. Sub-items must be enabled. The browser's relation validation and backlink updates apply. |

Roles can come from the space or a page share. Viewer, commenter, row-only access and lost grants do not authorize a database edit. A guest with the required page grants can use the same commands as a member. Access and lock refusals use `no_permission` and `locked`. An invalid base, payload, move or unsupported size uses `validation`.

The browser input bounds apply, including flat filter lists of up to 50 entries, 500 submitted select options and a 5,000-character formula. Devices can create up to 64 views per placement and up to 128 properties per database. Row-wide writes are limited to 5,000 affected database rows. Unique-ID assignments include trashed rows in the limit because the browser consults them when allocating IDs. Batches still allow up to 50 commands and 256 KiB.

After a write, existing database versions invalidate the projection and related evaluator inputs. Other following devices get the resulting frame changes. To reconcile a lost command response while pulling, include up to 16 comma-separated UUIDs as `pendingCommands` on a database projection or changes read. The final page returns `settledCommands` containing the applied IDs from that list for the current device lineage and database selection. A placement only acknowledges its own view commands. Outstanding commands that conflicted or were refused can recover their terminal outcome through an exact POST retry. Requests without `pendingCommands` keep the existing response shape.
