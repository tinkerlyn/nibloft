# Nibloft API

Nibloft's REST API lets scripts and other apps (Home Assistant, n8n, a backup script…) read and write pages, query
and fill databases, and search, as you, with a **personal token**. AI assistants connect more simply through the
[MCP server](MCP.md).

- [Tokens](#tokens)
- [Requests and errors](#requests-and-errors)
- [Mobile API and discovery](mobile/README.md)
- [Spaces and pages](#spaces-and-pages)
- [Page content](#page-content)
- [Databases](#databases)
- [Files](#files)
- [Automations](#automations)
- [Recurring templates](#recurring-templates)
- [Comments](#comments)
- [Search](#search)
- [Examples](#examples)

## Tokens

Create a token in **My account › API tokens**:

- **Name**: to recognise it later (e.g. "Home Assistant").
- **Spaces**: the spaces it can reach, among those you belong to. Pages shared with you from other spaces are out of
  its reach.
- **Access**: *read only* (it can read and search, nothing else) or *read and write*. With write access it can do
  what you can do in those spaces.
- **Expiry**: 30, 90 or 365 days, or never.

The token (`nt_…`) is shown **once**: copy it then. The list shows when each token was last used, apps connected
with OAuth (such as Claude), and what was changed with your tokens; revoke one there and apps using it stop at once.
Page versions written with a token are marked with its name in the page's history. A token stops working too when it expires or when your account is disabled.

A token can't change your account, other tokens, sharing or public links, delete anything for good (the trash keeps
what it deletes), or use the administration.

## Requests and errors

Send the token in the `Authorization` header, and JSON bodies with `Content-Type: application/json`:

```sh
curl https://nibloft.example.com/api/auth/me -H "Authorization: Bearer nt_…"
```

API answers are generally JSON. Downloads and the events stream use their own content types. Errors have an HTTP status and a body like `{ "error": "token_read_only", "message": "This API
token is read-only." }` (the message is in your interface language):

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_input`, `bad_content`, `unknown_property`… | The request is wrong; the message says what. |
| 401 | `bad_token` | Unknown, revoked or expired token. |
| 403 | `token_not_allowed` | Tokens can't make this request (see above). |
| 403 | `token_read_only` | Writing with a read-only token. |
| 404 | `not_found` | It doesn't exist, or the token can't reach it (they are not told apart). |
| 429 | `too_many_requests` | More than 300 requests in a minute with this token (`API_RATE_LIMIT` on the server changes it). |

Ids are UUIDs. Dates are ISO 8601.

## Spaces and pages

| Request | What it does |
| --- | --- |
| `GET /api/auth/me` | The token's user. |
| `GET /api/capabilities` | Body types the server supports and allows creating, plus the surface schema version and sync incarnation. |
| `GET /api/users` | The people you work with (`id`, `name`, `email`), for person columns and mentions: those who share a space or a page with you. Administrators get everyone. |
| `GET /api/workspaces` | The token's spaces, with your role in each (`viewer` with a read-only token). |
| `GET /api/workspaces/:id/pages` | Every page and database of a space (`id`, `parentId`, `kind`, `pageType`, `title`, `icon`, `position`…). Database rows are not listed: query their database. |
| `GET /api/pages/:id` | A page's frame, including structural `kind`, `pageType`, your role and the breadcrumb you can see. |
| `GET /api/pages/:id/body` | Versioned descriptor for the Document content, File original, Notebook or Whiteboard. Structural or unfamiliar types return `unsupported: true`. See [Page types](PAGE_TYPES.md#read-the-frame-and-body). |
| `GET /api/pages/:id/surface` | Notebook or Whiteboard manifest with scopes, edit actions, and a weak ETag. |
| `GET /api/pages/:id/surface/scopes/:scopeId/items` | Full or delta read of one sheet or board, with paging and a cursor on the last page. |
| `POST /api/pages/:id/surface/ops` | Writes Notebook or Whiteboard items and sheets in revision-checked atomic operations. Matching retries use receipts. |
| `GET /api/events` | Live hints. Personal and OAuth tokens receive surface and page-lock hints for pages they can read in their scope. |
| `POST /api/file-pages` | Creates a File page or database row from a PDF. Multipart fields precede the `file` part. Requires `Idempotency-Key`. Returns `201 { page, body }` or `200` for a matching replay. See [the File creation contract](PAGE_TYPES.md#create-a-file-page-or-row). |
| `POST /api/pages` | Creates a page: `{ "workspaceId", "parentId": null, "title", "icon"?, "pageType"?, "markdown"?, "templateId"? }` (or `content`, see below). Use `templateId` to copy a readable Document template and its children together. A subpage gets a link at the end of its unlocked parent unless `"linkInParent": false`. Creates an enabled Notebook or Whiteboard with `pageType`; use the PDF upload for a File. Typed parents refuse children. |
| `PATCH /api/pages/:id` | Changes `title`, `icon`, `cover` (`https://…` image) and its `coverCredit`, `fullWidth`, `propertiesView` (rows: `all`, `filled` or `hidden`), `locked`. While a page is locked, changes to its content, title, icon or cover (and, for a database, to its columns, views and templates) answer `423 Locked`. Setting `pageType` or `page_type` returns `409 page_type_immutable`. Typed pages cannot be made templates. |
| `POST /api/pages/:id/move` | Moves it: `{ "parentId": "…" or null, "index"?, "workspaceId"? }`. A line holding only a link to it moves with it, from the old parent to the end of the new one. With `workspaceId`, it goes to another space with all its subpages (owners and editors of both spaces only; `parentId` must then be a page of that space, or null). A typed page can move as a leaf. It cannot be the destination. |
| `DELETE /api/pages/:id` | Moves it to the trash, with its subpages. The trash action advances the generation of any affected surface. |
| `POST /api/pages/:id/restore` | Takes it out of the trash. File originals must still be stored; surface clients refresh against the new generation. |
| `POST /api/pages/:id/duplicate` | With a session, copies a page tree and its typed bodies, subject to destination creation switches. For a row use its database duplicate route. |
| `DELETE /api/pages/:id/permanent` | With a session, purges a trashed page and its descendants. File mappings and surface bodies are removed with their pages. |
| `GET /api/pages/:id/backlinks` | Pages that link to it. |
| `GET /api/pages/all` | Every page and database you can read, with its space, `path`, author and dates. |
| `GET /api/pages/graph` | The same pages as `nodes`, and `links` between them: `child` (a subpage) or `link` (a link or mention in the content). |
| `GET /api/pages/:id/history` | Document versions. `GET /api/pages/:id/history/:versionId` reads one and `POST /api/pages/:id/history/:versionId/restore` restores it. All three refuse File, Notebook and Whiteboard. |
| `POST /api/capture` | Saves a note as a Document's subpage or a new database row. Send `{ "text", "title"?, "url"?, "now"?, "destinationId"? }`. The first line is the title by default. Omit `destinationId` to use the account's choice in My account › Quick capture. The saved column presets apply when capturing to the saved database. The optional local minute `now` (for example `2027-01-23T09:30`) determines date presets. A write token needs access to the destination space. |
| `POST /api/inbox` | Compatibility alias for `POST /api/capture`. |
| `GET /api/inbox` | Retired listing. Returns `{ "pageId": null, "items": [] }`. |
| `GET /api/capture/target` | With a session, returns the account's setting as `target` and the editable destination as `page`. Either can be null. |
| `PUT /api/capture/target` | With a session, saves `{ "target": { "pageId", "values"? } }` or clears it with `{ "target": null }`. Omit `values` to retain presets for the same database. An empty object clears presets. |
| `GET /api/pages/templates` | Document templates. `POST /api/pages/:id/apply-template` with `{ "templateId" }` fills an empty Document. Typed templates and typed targets are refused. Copies of typed descendants follow the creation switches. |

The JSON page and row creation routes accept an optional `Idempotency-Key`. A keyed ordinary create returns
`201` and a matching retry returns `200` with the same id. Notebook and Whiteboard also support
[client-assigned ids](SURFACE_SYNC.md#creating-a-page-offline), with a separate retry contract and a `200` response
on both the first create and a replay. See [Page types](PAGE_TYPES.md#document-compatibility) for the creation
switches and typed errors.

A public read of a File, Notebook or Whiteboard frame has `content: null`. A [public File link](PAGE_TYPES.md#public-file-links)
gives the scoped original PDF URL. A [public surface link](SURFACE_SYNC.md#public-links) gives read-only access to
the surface manifest and scope items. Create or remove links with the [public link routes](PAGE_TYPES.md#public-links). The three optional type switches
are available through the [instance settings routes](PAGE_TYPES.md#discovery-and-instance-switches).

An `icon` is an emoji, or `icon:<id>` for an image uploaded in the icon picker: `GET /api/icons` lists them, and the image is at `/api/icons/<id>/image`.

## Page content

Document pages and rows use **Markdown** and ProseMirror JSON. Check `pageType` before using the content or history APIs.
File, Notebook and Whiteboard pages and rows return `409 unsupported_page_type` with their type and a `body` URL
after access is checked. See [Page types](PAGE_TYPES.md#document-compatibility).

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/content` | `{ "id", "title", "markdown", "content" }`. Includes what people are typing right now. |
| `PUT /api/pages/:id/content` | Replaces the content: `{ "markdown": "…" }` or `{ "content": { "type": "doc", … } }`. The previous content stays in the page's history. |
| `POST /api/pages/:id/content` | Adds at the end of the Document, same body. |

Changes show at once to people who have the page open.

Markdown understood: headings (`#` to `###`), paragraphs, **bold**, *italic*, ~~strike~~, `code`, links, bulleted,
numbered and to-do lists (`- [ ]`, `- [x]`, nested by indentation), quotes, code blocks with their language, tables,
images (`![alt](https://…)`), dividers (`---`). Links and images must point to `http(s)://`, `mailto:` or the
server's files (`/api/attachments/…`).

The JSON form takes the editor's blocks only (toggles, callouts, columns, dates, links to pages…); read a page's
`content` to see how they are written. A date with a reminder keeps it only if the reminder is yours. A person is
`{ "type": "userMention", "attrs": { "id", "userId", "name" } }`: they are told once per `id`, the mention being yours.

A synced block is `{ "type": "syncedBlock", "attrs": { "sourceId" } }`: the same blocks shown in several pages. Its
content lives in a hidden page of its own (kind `block`, under the page where it was made), read and written like any
page's (`/api/pages/:sourceId/content`), with the access of that page. In the Markdown of a page, synced blocks are
written out as their content, or as "No access to this content" when you can't read it.

| Request | What it does |
| --- | --- |
| `POST /api/pages/:id/synced-blocks` | Makes a synced block in a Document. File, Notebook and Whiteboard refuse it. Body: `{ "content"?: [ …blocks ] }` (an empty line when missing). Answers `{ "id" }`; add `{ "type": "syncedBlock", "attrs": { "sourceId": id } }` to the content of the pages that show it. |
| `GET /api/synced-blocks/:id` | `{ "block": { "id", "host", "role", "locked", "content", "pages" } }`: where it lives, its content and the pages (you can read) that show it. 404 without access. |
| `GET /api/synced-blocks?q=` | Synced blocks you can read whose text or page title matches, latest first: `{ "blocks": [{ "id", "host", "preview", "updatedAt" }] }`. |

## Databases

A database is a page of kind `database`. Its rows are pages of kind `row` and carry `pageType` regardless
of body. A row directly shared with the caller can be read through the single-row route even when the database is private.

| Request | What it does |
| --- | --- |
| `GET /api/databases` | Databases you can read. |
| `GET /api/databases/:id` | Its columns (`properties`: `id`, `name`, `type`, `config` with select options), views, and all rows. |
| `GET /api/databases/:id/properties` | The database title and columns (`{ title, properties }`). Requires read access and skips loading rows. |
| `GET /api/databases/:id?page=…&block=…` | The same database as shown in a linked view: `views` are those of the block `block` (its `linkId`) in the page `page`, made from the database's first view the first time. |
| `POST /api/databases/:id/query` | Rows filtered and sorted, including typed rows, a page at a time (below). |
| `POST /api/databases` | Creates one: `{ "workspaceId", "parentId": null, "title" }`. A typed parent returns `409 page_type_leaf`. Sending a type returns `409 page_type_immutable`. |
| `POST /api/databases/:id/rows` | Adds a row: `{ "values": { … }, "pageType"?, "markdown"?, "after"? }`. With `after` (a row id, or `null` for first), the row is placed right after that row instead of last. Enabled Notebook and Whiteboard rows start with an empty body and supplied cells. Use PDF upload to create a File row. |
| `GET /api/databases/:id/rows/:rowId` | A row and its property definitions and cell dependencies, including for typed rows. |
| `PATCH /api/databases/:id/rows/:rowId` | Changes cells: `{ "values": { … } }` (cells not named stay as they are; `null` empties one). Works on typed rows, subject to the row lock. Changing the type returns `409 page_type_immutable`. |
| `POST /api/databases/:id/rows/:rowId/duplicate` | Copies a row right after it. Typed bodies follow the [copy rules](PAGE_TYPES.md#duplicating-exporting-and-importing-file-pages) and [surface contract](SURFACE_SYNC.md#derived-data). |
| `POST /api/databases/:id/rows/:rowId/move` | Changes the manual order of the rows: `{ "after": rowId \| null }` (`null`: first). Views without a sort show this order. |
| `POST /api/databases/:id/rows/delete` | Moves rows to the trash: `{ "ids": [ … ] }`. |
| `POST /api/databases/:id/templates` | Creates a Document row template. A non-Document type declaration is refused. |
| `PUT /api/databases/:id/default-template` | Chooses a Document row template. Explicit typed row creation bypasses it. |
| `GET /api/databases/:id/export` | Exports database values. JSON includes each row's `pageType`; CSV uses the ordinary property columns. Export the page or workspace ZIP to get a typed body. Query: `format` (`json`, otherwise CSV), `sep=semicolon` (CSV only) and `viewId`, to export a view's filters, sorts and columns. A `viewId` that is neither one of the database's own views nor a linked view on a page you can read answers `404`. |
| `POST /api/databases/:id/import` | Imports CSV into ordinary rows. Use the File interchange ZIP to import File rows. |
| `POST /api/databases/:id/properties` | Adds a column: `{ "name", "type", "config" }`. `PATCH`/`DELETE …/properties/:propId` change or remove one. |

### Cell values

`values` is keyed by column id **or name** (any case). A select option may be given by its id or its name.

Writing a one-way relation requires viewer access to the related database. A two-way relation requires editor access
because it updates the backlink. When you duplicate a row or create one from a template, inherited relations you lack
permission to write are omitted from the new row.

| Column type | Value |
| --- | --- |
| `title`, `text`, `url`, `email`, `phone` | `"text"` |
| `number`, `currency`, `percent` | `12.5` |
| `checkbox` | `true` / `false` |
| `date` | `{ "start": "2026-11-15", "end": null }`; with a time: `{ "start": "2026-11-15T09:00" }` |
| `select`, `status` | `"Done"` (option name or id) |
| `multi_select` | `["Urgent", "Home"]` |
| `person` | `["<user id>"]` |
| `relation` | `["<row id>"]` |
| `file` | `[{ "id": "<attachment id>", "name": "bill.pdf" }]` |
| `created_time`, `last_edited_time`, `created_by`, `last_edited_by`, `unique_id`, `rollup`, `formula` | Read only. |

Rows read back have `values` keyed by column **id**, with option ids: `GET /api/databases/:id` (or the query's
`properties`) gives the names.

### Query

Send this body to `POST /api/databases/:id/query`.

```json
{
  "filters": [{ "propertyId": "Status", "operator": "is", "value": "To do" }],
  "filterMode": "and",
  "sorts": [{ "propertyId": "Due", "direction": "asc" }],
  "limit": 100,
  "cursor": null
}
```

All fields are optional. `viewId` uses a view's filters and sorts instead (`404` when it is neither one of the database's own views nor a linked view on a page the caller can read). Columns are named by id or name.
The answer is `{ "rows", "total", "nextCursor", "properties", "people", "related" }`: pass `nextCursor` as `cursor`
for the next rows, until it is `null`. `limit` goes up to 1000. A read-only token can query.

Operators, by column type:

| Type | Operators | `value` |
| --- | --- | --- |
| text, url, email, phone, title | `contains`, `not_contains`, `is`, `is_not`, `starts_with`, `ends_with` | text |
| number, currency, percent, unique_id | `eq`, `neq`, `gt`, `lt`, `gte`, `lte` | number |
| date, created/edited time | `is`, `before`, `after`, `on_or_before`, `on_or_after` | `"2026-11-15"`, or `today`, `tomorrow`, `yesterday`, `one_week_ago`, `one_week_from_now`, `one_month_ago`, `one_month_from_now` |
| date | `within` | `past_week`, `past_month`, `past_year`, `next_week`, `next_month`, `next_year` |
| checkbox | `checked`, `unchecked` | none |
| select, status | `is`, `is_not` | option name or id |
| multi_select | `contains`, `not_contains` | option name or id |
| person, created_by, last_edited_by | `contains`, `not_contains` | user id, or `me` for you |
| relation, file | `contains`, `not_contains` | text found in a linked row's title or a file's name |
| all | `is_empty`, `is_not_empty` | none |

## Files

| Request | What it does |
| --- | --- |
| `POST /api/pages/:id/attachments` | Uploads a file (`multipart/form-data`, field `file`): `{ "attachment": { "id", "filename", "url" } }`. Put its `url` in the content (`![photo](/api/attachments/…)`) or in a file column. |
| `GET /api/attachments/:id` | Downloads it (`?download` to save it under its name). An image with `?w=640` comes back at most that wide (320, 640, 1280 or 1920: the next one up), as a compressed WebP; the original when it can't be made smaller. |
| `GET /api/attachments/:id/info` | What the reader needs: `{ "file": { "id", "filename", "mimeType", "size", "sha256", "pageCount", "url", "createdAt" }, "page": { "id", "title", "icon", "kind", "pageType" }, "workspace": { "id", "name", "kind" }, "permissions": { "role", "canAnnotate", "canEditAll" } }`. `pageCount` is null when the server can't count the pages (not a PDF, no poppler). |
| `GET /api/attachments/:id/thumbnail?page=0&width=320` | A zero-based PDF page as a PNG. The longest edge is capped at a size from 160, 320, 640, 1280 or 1920 pixels. A positive integer width rounds up to the next size and clamps at 1920. Invalid parameters or a page outside the PDF return 400. A file that cannot be read as a PDF returns 404. Missing Poppler tools return 501. Each user can make 60 requests per minute (429 beyond that). A busy render queue returns 503. |

### Annotations

Highlights, underlines, strikes, notes, regions and handwriting on an attached file, as made in the file reader. They
are seen by whoever can read the file's page; adding one needs the "commenter" role, changing or deleting someone
else's the "editor" role. The full protocol (anchors, sync, conflicts, limits) is in [READER.md](READER.md).

| Request | What it does |
| --- | --- |
| `GET /api/attachments/:id/annotations` | `{ "annotations", "deleted": [], "cursor", "full": true }`: every live annotation. |
| `GET /api/attachments/:id/annotations?since=<cursor>` | What changed after the cursor of an earlier answer: changed annotations, ids of `deleted` ones, a new `cursor`. `full` is true (and `annotations` is everything) when the cursor is older than the deletions kept (90 days). |
| `GET /api/attachments/:id/annotations/:annotationId` | `{ "annotation" }`, deleted ones too (`deletedAt` set). |
| `PUT /api/attachments/:id/annotations/:annotationId` | Creates or replaces it, the id being a UUID you make: `{ "kind", "color", "anchor", "comment"?, "fileSha"?, "baseRev"? }`. Sending the same again changes nothing. With `baseRev`, answers `409` and the current `annotation` when it changed since. |
| `PATCH /api/attachments/:id/annotations/:annotationId` | Changes `color`, `comment` and/or `anchor` (`baseRev` as above). |
| `DELETE /api/attachments/:id/annotations/:annotationId` | Deletes it (`?baseRev=` as above). Deleting it again answers the same. |
| `POST /api/attachments/:id/annotations/batch` | `{ "operations": [{ "op": "put" \| "patch" \| "delete", "id", "body"?, "baseRev"? }] }`, at most 200, applied in order in one transaction: `{ "results": [{ "id", "status", "annotation"?, "error"?, "message"? }], "cursor" }`. |
| `GET /api/attachments/:id/references` | Pages you can read that quote the file (`fileQuote` blocks), by annotation: `{ "references": [{ "annotationId" or null, "pages": [{ "id", "title", "icon", "workspaceId" }] }] }`. |
| `GET`, `PUT /api/attachments/:id/reading-state` | Where you stopped reading it: `{ "page", "offset", "zoom"?, "at"? }` (`offset`: 0 to 1 down the page). An older `at` than the one kept is ignored. `GET` answers `{ "readingState": null }` at first. |
| `GET`, `PUT /api/me/reader-settings` | Your reader settings: `colorLabels` (what each color means to you), `defaultColor`, `defaultZoom`, `dimPagesInDarkMode`, `showOthersAnnotations`, `quoteTarget`. `PUT` changes the ones given. |

A read-only token can read all of it; writing needs a read-and-write token. Changes made with a token show in its
activity as `annotation.set` and `annotation.remove`. These routes also serve a File page's primary attachment. A File page's lock
makes its annotations read-only. Read the [File descriptor](PAGE_TYPES.md#file-pages) for the primary attachment id and available actions.

### Typed bodies in ZIP exports

With a session, `GET /api/pages/:id/export` and `GET /api/workspaces/:id/export` download the readable page or space as a ZIP. The response
header `Nibloft-File-Interchange: 1` signals the original PDFs and versioned manifest described in [Page types](PAGE_TYPES.md). Missing or
damaged required PDFs return `409 file_body_unavailable`. Notebook and Whiteboard ZIP entries use the
[surface archive format](SURFACE_SYNC.md#derived-data).

Send a multipart `POST /api/import/files` with `workspaceId` and optional `parentId` before the file part. A ZIP with the root
`nibloft-export.json` manifest imports File pages under the parent or File rows into the destination database. Submit a manifest archive
on its own. Surface archives are refused. Authentication accepts a session or a write token scoped to the destination space. A viewer or a token outside its scope
receives `404 not_found`.

The POST returns `{ "job": { … } }`. Poll `GET /api/import/files?workspaceId=…` for the caller's latest job and reports of unmapped
cells. A failed manifest job has a localized `error` and a machine-readable `errorCode`. Use a session to trash the created pages and rows with
`POST /api/import/files/:id/undo` while the job remains available. The file and Notion import routes refuse a typed
destination with `409 page_type_leaf`. Ordinary imports create Documents.


## Automations

"When something happens to a row, run steps on it." Steps are the same as buttons' (see the `ButtonStep` type in
`packages/shared/src/buttons.ts`), without "open". Saving or resuming an automation makes it run as you. Pausing
preserves the current run account. Changes made by automations never set off other automations. Automations can trigger on typed rows and change their cells. Create steps use the ordinary page and row routes,
so a typed leaf used as a parent is refused. Button steps use the same routes. Managing an automation
needs the "editor" role on the database. If the run account is disabled or loses edit access to the database, the next
trigger pauses the automation and records the reason in its run history.

An automation saved or resumed with a token still runs as you, with all your rights. Its steps may therefore only name
databases, pages and templates in the token's spaces: anything else is answered with 404.

| Request | What it does |
| --- | --- |
| `GET /api/databases/:id/automations` | The database's automations, each with its last `runs` (`error` is null when it went well). |
| `POST /api/databases/:id/automations` | Creates one: `{ "name"?, "enabled"?, "trigger", "steps" }`. |
| `PUT /api/automations/:id` | Replaces it (same body). |
| `POST /api/automations/:id/enabled` | Pauses or resumes it: `{ "enabled": false }`. |
| `DELETE /api/automations/:id` | Deletes it. |

Triggers: `{ "type": "row_added" }`, `{ "type": "property_changed", "propertyId", "to": "Paid" or null }` (`to`: an
option's name, `"true"`/`"false"` for a checkbox, or a text; null for any change), and
`{ "type": "date_reached", "propertyId" }` (a date column: at its time, or at 9:00 for a day).

## Recurring templates

A Document page template or row template can make a new page (or row) by itself on a schedule. Setting it needs the
"editor" role on the template; the pages are made as the person who last saved the schedule, titled with the
template's title and the day ("Weekly review — 2 Nov 2026").

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/recurrence` | The template's schedule, with `nextRunAt`, `lastRunAt` and `lastError`; null if it doesn't repeat. |
| `PUT /api/pages/:id/recurrence` | Sets it (see below). |
| `DELETE /api/pages/:id/recurrence` | Stops it. |

The body: `{ "frequency": "daily" | "weekly" | "monthly", "interval": 1, "weekdays": [1, 4], "monthDay": 1,
"time": "08:00", "timeZone": "Europe/Paris", "startDate": "2026-11-02", "parentId", "dateProperty", "enabled" }`.
`weekdays` (0 = Sunday) is for weekly schedules, `monthDay` for monthly ones (the last day of shorter months).
A page template needs `parentId`, the page the new pages go in; a row template can give `dateProperty`, a date
column that gets the day of each run. A typed page cannot be scheduled as a template. A scheduled creation below
a typed parent fails the page creation check and records a run error.

## Buttons and quick capture

Button runs use the normal page and row routes. Creating a page below a typed leaf fails. Changing typed row cells
uses the same rules as a direct cell update. Quick capture's target can be a database or Document. A File, Notebook
or Whiteboard cannot be saved as its destination. Capture returns HTTP 409 with `capture_destination_required`
when the account has no saved destination, `capture_destination_outside_scope` when a token cannot reach the saved destination,
or `capture_destination_unavailable` when the destination cannot be used.
Choose a valid destination and resend the same note. `/api/inbox/target` remains a session-only alias.

## Comments

Threads of comments on a page (not on databases), about a passage or the whole page. A comment's `body` is plain
text where `<@userId>` mentions someone (ids from `GET /api/users`). Reading needs access to the page; writing needs
at least the "commenter" role.

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/comments` | The page's threads, open ones first, each with its `comments`. |
| `POST /api/pages/:id/comments` | Starts a thread: `{ "body" }` on the whole page. (Document editor selections also send an `anchor`. File, Notebook and Whiteboard allow whole-page threads.) |
| `POST /api/comments/threads/:id/replies` | Answers a thread: `{ "body" }`. Answering a resolved thread opens it again. |
| `POST /api/comments/threads/:id/resolve` | `{ "resolved": true }` or `false`. |
| `PATCH /api/comments/:id` | Changes your comment: `{ "body" }`. |
| `DELETE /api/comments/:id` | Deletes your comment; the last one of a thread deletes the thread. |

People mentioned, and the others taking part in a thread when it gets a reply, receive a notification (in the
app's Notifications, and on their devices when they turned notifications on). Notifications themselves
(`/api/comments/notifications`) are read in the app only: a token doesn't reach them, as they cover every space.

## Search

`GET /api/search?q=words&limit=20` searches titles, content, the values of database rows, attached files (PDFs,
scans) and their annotations of the token's spaces: `{ "results": [{ "id", "title", "kind", "pageType", "path", "snippet", "match"?, "updatedAt", "file"?, "annotation"? }] }`.
Attachment hits have the owning page's type, including a File page's PDF. Notebook and Whiteboard search includes
text boxes and sticky notes once indexed. A match in an annotation (its quoted passage or its comment) has `file` and `annotation: { "id", "page", "kind", "color" }`.
A row is found by its cells as well as its title: searching `dupont` finds the invoice whose "Customer" is Dupont, with
the snippet `Customer: Dupont · Status: Paid` and `"match": "cells"`. Text, number, select, status, person, link,
e-mail, phone, file and ID columns are searched; computed ones (formulas, rollups) are not.

Filters, as more parameters (each optional; with filters and no `q`, the most recently changed pages that match):

| Parameter     | Keeps                                                                 |
| ------------- | --------------------------------------------------------------------- |
| `workspaceId` | pages of this space                                                   |
| `kind`        | `page`, `database`, `row` (database rows) or `file` (attached files)   |
| `databaseId`  | rows of this database (`GET /api/search/databases` lists them)        |
| `authorId`    | pages created (files: added) by this person                           |
| `editedSince` | pages changed since a number of days (`7d`) or a date (`2026-01-31`)  |

Saved searches, the user's own: `GET /api/search/saved`, `POST /api/search/saved` with
`{ "name", "query", "filters": { …the parameters above } }` (the same name replaces it), `PATCH` and `DELETE
/api/search/saved/:id`.

## iPad catalog

`GET /api/mobile/v1/catalog/snapshot` gives a device session the space and page
structure it can access. Catalog operations require contract 2 and use the fixed `/api/mobile/v1` route prefix.
See the [catalog contract](../apps/server/src/mobile/catalog/README.md)
for pagination, sidebar ordering and the change watermark.

`POST /api/mobile/v1/catalog/changes` advances an applied catalog using authorized
frame upserts, removal masks and per-stream cursors. The [changes contract](../apps/server/src/mobile/changes/README.md)
covers the request format, retention, reset handling and restore generation. Both routes return a retryable
`503 catalog_checkpoint_unavailable` if the server cannot publish a watermark.

## iPad structured edits

`POST /api/mobile/v1/commands` applies queued page and row edits for a device
session. `GET /api/mobile/v1/commands/revisions?id=<page-or-row-id>` returns
field values and their base revisions, and `POST /api/mobile/v1/commands/revisions/batch` returns them for up to
100 pages and rows at once. See the [command contract](../apps/server/src/mobile/commands/README.md)
for command types, receipts, dependency ordering, and reset and replay behavior.

## Desktop app sign-in

These two endpoints are the desktop app's sign-in through the system browser ([DESKTOP.md](DESKTOP.md#signing-in)),
not an API for scripts: they take no token, and both refuse requests from other sites (a cross-site `Origin`) and
anything but `Content-Type: application/json` (415). Each allows 30 requests a minute and answers with
`Cache-Control: no-store`.

- `POST /api/auth/desktop/authorize`: sent by the approval page (`/oauth/authorize?client_id=nibloft-desktop&…`)
  with the browser's own session cookie; API tokens, apps' OAuth tokens and iPad credentials are refused (401). Body:
  `clientId: "nibloft-desktop"`, `redirectUri`, `responseType: "code"`, `codeChallengeMethod: "S256"`,
  `codeChallenge`, `state`, `deviceName`, optional `platform` and `appVersion`, and `decision: "allow" | "deny"`.
  `redirectUri` must be exactly `http://127.0.0.1:<port>/callback` with a port from 1024 to 65535. The answer is
  `{ "redirectUrl" }`: the app's address with `code`, `state` and `iss` (the server's `APP_URL` origin), or with
  `error=access_denied` for a refusal. A code is valid for two minutes, is kept in the server's memory only (a restart
  forgets it), and the server keeps at most five per account, waiting or used (used ones are remembered for ten
  minutes to recognise a second use, and an account's oldest used ones make room first). The server also keeps at
  most 1000 codes in all; when that store is full, even after expired ones are dropped, the answer is
  `503 busy`. This is temporary: the app can ask again later, as codes expire. A single sign-on session from a provider that
  was replaced, or older than its SSO session length, gets `409 browser_sign_in_required`: sign in again in the
  browser first.
- `POST /api/auth/desktop/token`: sent by the desktop app itself, with `{ code, codeVerifier, redirectUri }`. On
  success it answers `{ "ok": true }` and sets the session cookie, like any sign-in. The session ends when the
  approving browser session would have ended, never later (and for single sign-on sooner if the provider's session
  length was shortened since), and it keeps that session's sign-in time: approving again from it gives nothing more
  than approving from the original browser session. Errors (400): `invalid_code` (unknown or expired code, wrong verifier
  or a different `redirectUri`), `code_reused` (used once already: the session that first use
  made is ended), `session_revoked` (the approving browser session signed out, or the account was disabled
  meanwhile), `session_expired` (its single sign-on is too old now). The activity log records `auth.login` with
  `method: "desktop_browser"`.

## Examples

Add a row to a to-do database, with a note in its page:

```sh
curl -X POST https://nibloft.example.com/api/databases/$DB/rows \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "values": { "Name": "Change the boiler filter", "Status": "To do", "Due": { "start": "2026-11-15" } },
        "markdown": "Model **X200**, filter ref. F-12." }'
```

Append a line to a journal page:

```sh
curl -X POST https://nibloft.example.com/api/pages/$PAGE/content \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "markdown": "- 21:30 Front door opened" }'
```

The open tasks due this week, in Python:

```python
import requests

API = "https://nibloft.example.com/api"
headers = {"Authorization": "Bearer nt_…"}
res = requests.post(f"{API}/databases/{db}/query", headers=headers, json={
    "filters": [
        {"propertyId": "Status", "operator": "is_not", "value": "Done"},
        {"propertyId": "Due", "operator": "within", "value": "next_week"},
    ],
    "sorts": [{"propertyId": "Due", "direction": "asc"}],
})
for row in res.json()["rows"]:
    print(row["title"])
```
