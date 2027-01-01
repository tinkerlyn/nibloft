# Mobile content administration

Discovery advertises `operations.contentAdmin.history`, `templates`, `import` and `export` under contract 4. Device routes take a device bearer. The browser paths in the table are the policy and behavior references.

## Route inventory

| Browser route | Device route | Browser role | Use | Body | Device behavior |
| --- | --- | --- | --- | --- | --- |
| GET /api/pages/:id/history | GET /api/mobile/v1/content/history | Page viewer | Online | Document | — |
| GET /api/pages/:id/history/:versionId | GET /api/mobile/v1/content/history/version | Page viewer | Online | Document | — |
| POST /api/pages/:id/history/:versionId/restore | POST /api/mobile/v1/content/history/restore | Unlocked page or row editor | Online | Document | — |
| GET /api/pages/templates | GET /api/mobile/v1/content/templates | Viewer of each result | Online | Document | — |
| POST /api/pages | POST /api/mobile/v1/content/templates/pages | Template viewer and destination editor or space owner | Online | Document with supported children | — |
| POST /api/pages/:id/apply-template | POST /api/mobile/v1/content/templates/apply | Template viewer and unlocked page editor | Online | Document with supported children | — |
| PATCH /api/pages/:id | — | Page editor | — | Document template marker | — |
| GET /api/pages/:id/recurrence | Same | Page or row viewer | Online | Document templates | — |
| PUT /api/pages/:id/recurrence | Same | Template editor and eligible destination | Online | Document templates | — |
| DELETE /api/pages/:id/recurrence | Same | Template editor | Online | Document templates | — |
| GET /api/databases/:id | GET /api/mobile/v1/content/templates/rows | Database viewer | Online | Document row templates | — |
| POST /api/databases/:id/templates | Same | Unlocked database editor | Online | Document row templates | — |
| PUT /api/databases/:id/default-template | Same | Unlocked database editor | Online | Document row templates | — |
| POST /api/databases/:id/rows | POST /api/mobile/v1/content/templates/rows | Database editor, or editor of the project the row is in | Online | Document with supported children | Without an explicit or default template, the device gets 404. The browser can create a blank row. |
| GET /api/pages/:id/export | Same | Page viewer | Online | Document, File, Notebook, Whiteboard | — |
| GET /api/workspaces/:id/export | Same | Space member and viewer of each result | Online | Document, File, Notebook, Whiteboard | — |
| GET /api/databases/:id/export | Same | Database viewer and viewer of each result | Online | Database properties and rows | A linked view with an unreadable owner page returns 404 on a device. The browser exports the view. |
| POST /api/databases/:id/import | Same | Unlocked database editor | Online | Document rows | — |
| POST /api/databases/:id/import/keys | Same | Full access to an unlocked database | Online | Keys of a CSV file | — |
| POST /api/databases/:id/presentation/preview | Same | Unlocked database editor | Online | What new conditions of "Customise page" do to the views | — |
| GET /api/databases/:id/properties/:propId/numbering | Same | Database editor | Online | Preview of "Number per" | — |
| PUT /api/databases/:id/properties/:propId/meaning | Same | Unlocked database editor | Online | Property settings | — |
| PUT /api/databases/:id/structure | Same | Unlocked database editor | Online | Kinds of links between rows | — |
| GET /api/items/by-key/:key | Same | Viewer of each result | Online | Items with a key | — |
| GET /api/pages/:id/links | Same | Page viewer and viewer of each result | Online | What the links of a Document show | — |
| GET /api/pages/:id/activity | Same | Row viewer; what the reader may see of each entry | Online | Activity of a database row | — |
| GET /api/pages/:id/web-links | Same | Page viewer | Online | Web links of the section "Links" | Kept on the device with its date; changed by commands |
| GET /api/pages/:id/page-links | Same | Page viewer and viewer of each linked page | Online | Pages of the section "Links", and "Linked from" | Kept on the device with its date; changed by commands |
| GET /api/pages/:id/attachments | Same | Page viewer | Online | The section "Files" of an item | — |
| PATCH /api/pages/:id/attachments/:fileId | Same | Unlocked page editor | Online | The section "Files" of an item | — |
| DELETE /api/pages/:id/attachments/:fileId | Same | Unlocked page editor | Online | The section "Files" of an item | — |
| GET /api/pages/:id/watch | Same | Page viewer; only watchers the reader knows and who can read the page | Online | Who watches a page or an item | — |
| GET /api/pages/:id/watch/people | Same | Page commenter; only people the reader knows and who can read the page | Online | Whom one can add to those who watch | — |
| POST /api/pages/:id/watch/people | Same | Page commenter; only the people that the list names | Online | Adding somebody to those who watch | — |
| GET /api/account/watched-views | Same | Self account; only views the reader can open | Online | The views one watches | — |
| POST /api/file-pages | Same | Destination editor or space owner | Queued | File | Replays with the original creation key and PDF. |
| GET /api/import/files | Same | Member or administrator, own job | Online | Document, File, Notebook, Whiteboard | — |
| POST /api/import/files | Same | Member or administrator with an editable destination | Online | Document, File, Notebook, Whiteboard | — |
| POST /api/import/files/:id/undo | Same | Member or administrator, own job | Online | Document, File, Notebook, Whiteboard | After the destination grant drops to viewer, the device gets 404. The browser can still undo the owned job. |
| GET /api/import/notion | — | Member or administrator with space editor access | — | Document | — |
| POST /api/import/notion | — | Member or administrator with space editor access and Notion credentials | — | Document | — |
| DELETE /api/import/notion/connection | — | Member or administrator with space editor access | — | Document | — |
| POST /api/import/surface | — | Browser session with an editable destination | Online | Notebook, Whiteboard | — |

The PATCH template marker belongs to page metadata. The Notion routes manage an external workspace connection. Full instance backup follows the [operator approval contract](../account-admin/README.md#step-up). HEAD aliases for the legacy GET routes keep their browser behavior and are outside device scope.

## Requests and retries

Use the methods and URLs in the inventory. All of these operations require a connection. The command endpoint accepts `history.restore`, `content.import` and `content.export` with a target `payload.id` and returns `outcome: "refused"`, `reason: "online_only"`. The other online operations have no queued form.

`POST /api/databases/:id/import/keys` and `POST /api/databases/:id/presentation/preview` change nothing and need none of what follows. For every write, send the catalog watermark's `incarnation` as `X-Nibloft-Generation` and a lowercase UUIDv7 as `Idempotency-Key`. Retry with the same ID, generation and request. The server saves results in the S06 receipt store. Receipts belong to the account, device session and generation. IDs expire after 30 days and allow five minutes of future clock skew. Reusing an ID with different input gives `409 idempotency_key_reused`. A stale generation gives `409 mobile_generation_changed`. Refresh the catalog before submitting new work. A device that has been revoked receives `401 session_revoked`, including on a replay. A lock added after a history restore, template application, or template page or row creation leaves the saved result available. A replay returns 404 if the required access to the result has been lost.

The area allows 120 ordinary reads and 20 writes or exports per device session per minute, in addition to the instance's device-wide budget. A full bucket returns `429 too_many_requests` with `Retry-After`. Restore accepts 4 KiB of JSON. Other JSON routes use the server's 5 MiB body limit. List requests accept `offset` and `limit`, defaulting to 0 and 50. The maximum limit is 100. Continue with `nextOffset` until it is null. Each page uses current permissions and list order. Start over if intervening edits require a fresh listing.

## History

- List with `?id=<pageId>`. The result is `{ versions, nextOffset, incarnation, revision }`. Save the revision from this read. It represents the current Document, including edits in a live browser editor, and belongs to the device session that read it. Saving content already observed by the device keeps the revision valid.
- Read a version with `?id=<pageId>&versionId=<versionId>`. The result is `{ content, title }`. A version of a different page is unavailable.
- Restore with `{ id, versionId, revision }`. The result is `{ ok: true, revision }`. The browser saves a version of the current content before replacing it and appends a version that records the restore. The device does the same and adds a precondition. A changed page returns `409 history_revision_changed` with its current revision. Reload history before choosing whether to restore again. A page opening in a live room can return `409 document_loading`. Retry the same request after the room opens.
- History applies to Documents, including Document rows. Database containers cannot be restored as a page body. The browser's type, role, trash and lock checks apply. The SQLite write, history and receipt commit together. The live room receives the committed document update. S05 journals the restored page. A changed title produces a catalog upsert. A body-only restore can leave the catalog frame unchanged.

## Templates

- Page templates return `{ pages, nextOffset }`. The server scans up to 1,000 candidates per response and shows only readable templates.
- Create a page with the browser's page creation input and a required `templateId`. The reply is `{ page }`. Child pages, associated files and supported typed bodies follow the browser's copy rules. A link in the parent is scheduled through the S06 effects queue.
- Apply with `{ id, templateId }`. The reply is `{ ok: true }`. The copy and replacement body commit together with the receipt.
- Read, set or remove a schedule using the recurrence routes and the browser's `{ recurrence }` or `{ ok: true }` replies.
- List row templates with `?databaseId=<id>`. The reply is `{ templates, defaultTemplateId, nextOffset }`. The two database structure routes create a row template or set the default with `{ templateId }`, which can be null to clear the default.
- Create a row at the mobile templates/rows URL with `?databaseId=<id>` and the browser's row input. Use an explicit `templateId` or the database's current default. The reply contains `{ row, related, people }`. A replay returns the same row ID and projects its current values and related data under live access. A missing template returns the browser's unavailable result.
- New template copies enter the catalog through the existing page triggers. Ordinary rows are read through the database projection. S05 includes rows when the catalog's row reference rules apply.

## Interchange

Page and workspace exports stream the browser's ZIP format. It includes Markdown, database CSV and JSON, File originals with their manifest, and Notebook or Whiteboard archives. Database export supports `format=json`, CSV by default, `sep=semicolon` and the browser's view selector. Only data readable to the caller enters the export. Authorization is checked again after preparing a staged archive, before sending it. Each device archive allows up to 5,000 pages and 5,000 ordinary attachments, up to 32 MiB of generated text and up to 512 MiB of data before compression. For workspace archives, the page limit counts live, readable entries connected to an exported root. Archived database rows count. The server walks page metadata before loading archive contents. A single-page export has a separate scan bound that includes hidden or trashed candidates. Over-limit requests return `413 export_too_large`. File originals use the browser's verified staging before streaming.

CSV import uses `{ csv, createColumns }` and returns `{ imported, createdColumns, ignoredColumns }`. It uses the browser's 5,000-row cap. File import accepts the browser's multipart form with target fields before files. It uses the configured upload and per-file limits, at most 1,000 uploads, and up to 20,000 archive entries. The initial `{ job }` reply is a receipt. Poll the file import GET route with `workspaceId` for current progress. Page creation and content writes recheck the device, generation and live destination. The import job and undo state live in memory, as on the web. A restart can leave partial work and forget progress. Retrying an accepted request returns its saved job reply. It cannot start a second import. Use a fresh ID for an intentional new import. Undo only applies to an owned job and checks the current destination and grants.
