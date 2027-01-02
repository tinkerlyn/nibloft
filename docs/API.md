# Nibloft API

Nibloft's REST API lets scripts and other apps (Home Assistant, n8n, a backup script…) read and write pages, query
and fill databases, and search, as you, with a **personal token**. AI assistants connect more simply through the
[MCP server](MCP.md).

- [Tokens](#tokens)
- [Requests and errors](#requests-and-errors)
- [Mobile API and discovery](mobile/README.md)
- [Instance branding](#instance-branding)
- [Spaces and pages](#spaces-and-pages)
- [Page content](#page-content)
- [Databases](#databases)
- [Files](#files)
- [Automations](#automations)
- [Recurring templates](#recurring-templates)
- [Comments](#comments)
- [Search](#search)
- [Browser sessions and instance setup](#browser-sessions-and-instance-setup)
- [Desktop app sign-in](#desktop-app-sign-in)
- [Team workspaces](#team-workspaces)
- [Team draft recovery](#team-draft-recovery)
- [Text inference](#text-inference)
- [Machine API](#machine-api)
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

A token can't change your account, other tokens, sharing or public links, delete pages for good (the trash keeps
what it deletes), or use the administration. As in the app, deleting a column or an option, and changing a column's type,
remove what rows held there for good.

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
| 403 | `api_off` | An administrator switched the API off for the instance or for an owner of the token's spaces. |
| 404 | `not_found` | It doesn't exist, or the token can't reach it (they are not told apart). |
| 429 | `too_many_requests` | More than 300 requests in a minute with this token (`API_RATE_LIMIT` on the server changes it), or more than an owner's limit of calls per minute (the body has `limit`, and `Retry-After` says when to try again). Also when 100 reads of databases already wait for one person (with `Retry-After`). |
| 422 | `formulas_too_long` | The formulas give too much text together for a query that filters or sorts by them, or for an export. |
| 503 | `try_again` | A database whose formulas take very long couldn't be read, since its columns kept changing or the server is stopping. `Retry-After` says when to try again. |

Ids are UUIDs. Dates are ISO 8601.

## Instance branding

`GET /api/branding` is public and returns `{ "branding": { "name", "customName", "logoUrl", ... } }` with
`Cache-Control: no-store`. `logoUrl` is an origin-relative, versioned URL or `null` for the default logo.
The optional `accentColor` and `signInMessage` fields appear only when set. Web clients also receive this
metadata in the app page, then refresh it from the same origin. [Mobile discovery](mobile/discovery.md)
carries the same sign-in branding.

Administrators can use `GET` and `PUT /api/admin/settings` to read or change the following fields in
`settings`. Send the fields to change at the top level of the request body. Omitted fields keep their saved
values. When both new fields are absent from the settings response, the server predates these settings.

| Field | Accepted values |
| --- | --- |
| `accentColor` | `#` followed by six hexadecimal sRGB digits, stored lowercase. Send `null` to restore the default. |
| `signInMessage` | A single line of public plain text, up to 240 UTF-16 code units after trimming. Control characters, line and paragraph separators, and bidirectional controls are rejected. Send `null` or an empty string to clear it. |

Branding is public presentation data. Render the message as literal text. Treat the accent as decorative and
leave controls, focus cues and text contrast to the user's theme. Keep the actual instance address visible.

## Spaces and pages

| Request | What it does |
| --- | --- |
| `GET /api/auth/me` | The token's user. |
| `GET /api/capabilities` | Body types the server supports and allows creating, plus the surface schema version and sync incarnation. |
| `GET /api/users` | The people you work with (`id`, `name`, `email`), for person columns and mentions: those who share a space or a group with you, and the people of the pages shared with you (not the others of their spaces). Administrators get everyone. |
| `GET /api/workspaces` | The token's spaces, with your role in each (`viewer` with a read-only token). `features`, where there are any, are the ids of the [features](PLUGINS.md#features-for-spaces) that are on in that space. |
| `GET /api/workspaces/:id/pages` | Every page and database of a space (`id`, `parentId`, `kind`, `pageType`, `title`, `icon`, `position`…). Database rows are not listed: query their database. |
| `GET /api/pages/:id` | A page's frame, including structural `kind`, `pageType`, your role and the breadcrumb you can see. For a row, `presentation` beside it is how its database arranges the pages of its rows, as `GET /api/databases/:id/presentation?row=…` gives it. With a session, it also counts as opening the page, for "Recently visited"; not with a token, nor with the header `X-Nibloft-App-Read: 1`. To a session, the header `Nibloft-Account` says [whose answer it is](CLIENT-POLICY.md#whose-answer-it-is). |
| `POST /api/pages/:id/visit` | With a session, says that the page was opened, for "Recently visited". No body. |
| `GET /api/pages/:id/body` | Versioned descriptor for the Document content, File original, Notebook or Whiteboard. Structural or unfamiliar types return `unsupported: true`. See [Page types](PAGE_TYPES.md#read-the-frame-and-body). |
| `GET /api/pages/:id/surface` | Notebook or Whiteboard manifest with scopes, edit actions, and a weak ETag. |
| `GET /api/pages/:id/surface/scopes/:scopeId/items` | Full or delta read of one sheet or board, with paging and a cursor on the last page. |
| `POST /api/pages/:id/surface/ops` | Writes Notebook or Whiteboard items and sheets in revision-checked atomic operations. Matching retries use receipts. |
| `GET /api/events` | Live hints. That the page tree of a space changed is told to its members, and of the others only to those who can read a page that changed or the page it was in. Personal and OAuth tokens receive surface and page-lock hints for pages they can read in their scope. |
| `POST /api/file-pages` | Creates a File page or database row from a PDF. Multipart fields precede the `file` part. Requires `Idempotency-Key`. Returns `201 { page, body }` or `200` for a matching replay. See [the File creation contract](PAGE_TYPES.md#create-a-file-page-or-row). |
| `POST /api/pages` | Creates a page: `{ "workspaceId", "parentId": null, "title", "icon"?, "pageType"?, "markdown"?, "templateId"? }` (or `content`, see below). Use `templateId` to copy a readable Document template and its children together. A subpage gets a link at the end of its unlocked parent unless `"linkInParent": false`. Creates an enabled Notebook or Whiteboard with `pageType`; use the PDF upload for a File. Typed parents refuse children. |
| `PATCH /api/pages/:id` | Changes `title`, `icon`, `cover` (`https://…` image) and its `coverCredit`, `fullWidth`, `propertiesView` (rows: `all`, `filled` or `hidden`), `locked`. While a page is locked, changes to its content, title, icon or cover (and, for a database, to its columns, views and templates) answer `423 Locked`. Setting `pageType` or `page_type` returns `409 page_type_immutable`. Typed pages cannot be made templates. |
| `POST /api/pages/:id/move` | Moves it: `{ "parentId": "…" or null, "index"?, "workspaceId"? }`. A line holding only a link to it moves with it, from the old parent to the end of the new one. With `workspaceId`, it goes to another space with all its subpages (owners and editors of both spaces only; `parentId` must then be a page of that space, or null). A typed page can move as a leaf. It cannot be the destination. |
| `DELETE /api/pages/:id` | Moves it to the trash, with its subpages. The trash action advances the generation of any affected surface. |
| `POST /api/pages/:id/restore` | Takes it out of the trash. File originals must still be stored; surface clients refresh against the new generation. |
| `POST /api/pages/:id/duplicate` | With a session, copies a page tree and its typed bodies, subject to destination creation switches. For a row use its database duplicate route. |
| `DELETE /api/pages/:id/permanent` | With a session, purges a trashed page and its descendants. File mappings and surface bodies are removed with their pages. |
| `GET /api/pages/:id/backlinks` | Pages that link to it, in their text or in a comment (`comment`). |
| `GET /api/pages/:id/activity` | What happened to a database row, newest first, 50 entries at a time: changes, comments and edits of its text, as far as you may see them. `?filter=changes` or `comments` for one kind (`all` otherwise), and `?cursor=` with the `next` of the answer before for older ones; `next` is `null` at the end. `404` for pages that are no rows. |
| `GET /api/pages/:id/links` | With a session, the pages its text links to: `{ "pages": [ … ], "unavailable": [ …ids ], "items": { "<id>": { "key", "status"? } } }`. `unavailable` are those you can't read and those that are gone or in the trash. `items` has the key and the status of those in `pages` that are database rows with a [key](#items-by-their-key). `?ids=` (separated by commas, 50 at most) asks for these pages instead of the ones in the text, for links written since. Documents only. |
| `GET /api/pages/all` | Every page and database you can read, with its space, `path`, author and dates. |
| `GET /api/pages/graph` | The same pages as `nodes`, and `links` between them: `child` (a subpage) or `link` (a link or mention in the content). `404` when the administrator switched the graph off. |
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
A link to a page is `{ "type": "pageLink", "attrs": { "pageId" } }`. Only the id is stored, and a `title` sent along is
ignored. When you read a page, each link has the `title` its page has now if you can read that page, and none otherwise. `items`,
beside the content, has the key and the status of the linked items that have a key, by page id:
`{ "<pageId>": { "key": "WEB-12", "status": { "id", "name", "color", "group" } } }`.

In Markdown, a link to an item with a key is `[WEB-12 Fix login](https://notes.example.com/page/<id>)`. Written back with
these words (the key and the title, the title alone or the key alone), it is a link to the page again, which follows the
item. With other words it is an ordinary link to that address. This holds for every link to a page you can read.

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
| `GET /api/databases/:id` | Its columns (`properties`: `id`, `name`, `type`, `config` with select options, see [Options for some rows](#options-for-some-rows)), views, and all rows. Beside it `presentation`, as below. A row has `role` where you may do more with it than with the database (`role` of the database). |
| `GET /api/databases/:id/presentation` | How the pages of its rows are arranged: `{ version, document }`, with `document` null for the standard page. With `?row=<id>`, somebody who can read that row and not the database gets the part that names nothing hidden from them, with `version` null. |
| `PUT /api/databases/:id/presentation` | Saves the whole document: `{ "baseVersion", "document" }`, `document` null to go back to the standard page. For people who may change the columns. Columns that get a condition are hidden in the views that aren't filtered to its values, and come back when it is removed; one that somebody shows or hides in a view afterwards stays as they left it. Answers `409 presentation_changed` when somebody saved since `baseVersion`. Its form: [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md#the-presentation-document); an example with two layouts is [below](#page-layouts). |
| `POST /api/databases/:id/presentation/preview` | What saving `{ "document" }` would do to the views, for the same people. Changes nothing. `{ "columns": [{ "propertyId", "hidden", "kept" }] }`, for each column whose condition is new or another one: how many views would hide it, and how many go on showing it because of their filters. |
| `GET /api/databases/:id/properties` | The database title and columns (`{ title, properties }`). Requires read access and skips loading rows. |
| `GET /api/databases/:id?page=…&block=…` | The same database as shown in a linked view: `views` are those of the block `block` (its `linkId`) in the page `page`, made from the database's first view the first time. |
| `GET /api/databases/:id?page=…&section=…` | The same database as shown by a section of the kind `view` on the page `page` of a row: `views` has the one view of the section, and `linked.section.within` the relation in which rows must name the page. All rows are in the answer; those of the section are the ones that name it. Answers `404` when there is no such section for you. `…/export` and `…/groups` take the same two. |
| `POST /api/databases/:id/query` | Rows filtered and sorted, including typed rows, a page at a time (below). |
| `POST /api/databases` | Creates one: `{ "workspaceId", "parentId": null, "title" }`. A typed parent returns `409 page_type_leaf`. Sending a type returns `409 page_type_immutable`. |
| `POST /api/databases/:id/rows` | Adds a row: `{ "values": { … }, "pageType"?, "markdown"?, "addText"?, "after"?, "keys"? }`. `markdown` takes the place of the template's text; with `"addText": true` it goes before it. `keys` asks for a key of your own: see [Wished keys](#wished-keys). With `after` (a row id, or `null` for first), the row is placed right after that row instead of last. Enabled Notebook and Whiteboard rows start with an empty body and supplied cells. Use PDF upload to create a File row. |
| `GET /api/databases/:id/rows/search?q=…` | Rows to choose from: `{ "rows": [{ id, title, icon, pageType, key? }], "more" }`, 20 at most, those whose title or key contains `q` (the closest first), or the first ones without it. `key` is what the first ID column shows, such as `WEB-12`; a former key, typed in full, finds its row too, for whoever may know it. With `row` and `column` (a row and its relation column that rows are looked for), those already in that cell are left out, and the row itself for a kind of link; each row then has `status?` (its option in the first status column), `done` (`null` when nothing tells) and `holdsUp?` (rows that it blocks wait for it) as well. |
| `GET /api/databases/:id/groups?property=…` | The rows a relation can be grouped by: `{ "rows": [{ id, title, icon, pageType, key? }], "nextCursor", "writable" }`, those of the related database that you can read, with or without links to them, in the manual order of that database, 100 at a time (`cursor` for the next). With `viewId`, those that this view of the database asks for (`relatedGroups` or `relatedSubGroups` in its `config`: `"all"`, `"used"` or `{ filters, filterMode? }`; with `"used"`, all of them, of which the board shows the ones its cards have; the same when the view has no such setting). The first answer for `"all"` and `"used"` then has `later`, if there are any: ids of rows after these 100 that a row links to, in the same order. `writable` says whether you may link to them. A related database that you can't read has no rows. |
| `GET /api/databases/:id/rows/:rowId` | A row and its property definitions and cell dependencies, including for typed rows. In a database with a kind of link between its rows, also `links`: `{ rows, editable }`, the rows in its link columns that you can read, with the same fields as above, and whether you can change the links. The answer to a change of a cell has it too. A row with [web links](#web-links) has them in `webLinks`. |
| `PATCH /api/databases/:id/rows/:rowId` | Changes cells: `{ "values": { … } }` (cells not named stay as they are; `null` empties one). All of them change together, or none if one is refused: this is how a board moves a card to another column and another row of columns at once. `"after": rowId \| null` or `"before": rowId` (not both) also puts the row in that place of the manual order, as `…/move` does, with the cells or without any: `{ "after": rowId }` alone changes the place and nothing of the row itself. Works on typed rows, subject to the row lock. Changing the type returns `409 page_type_immutable`. |
| `POST /api/databases/:id/rows/bulk` | The same cells in up to 500 rows: `{ "operation": "…", "ids": [rowId, …], "values": { … } }`. `operation` is an id you make (8 to 64 letters, digits, `-`, `_`), such as a UUID. Sent again with the same values, it finishes what was left and changes nothing twice; with other values it answers `409 operation_reused`. `ids` can be keys. Each row is decided by itself: `{ "rows": [{ "id", "result" }] }` has one entry for each different id, `changed`, `unchanged`, `not_found` or `refused` with `reason` and `message`. For columns with one value: text, number, currency, percent, date, select, status, checkbox, URL, e-mail, phone, and people with one entry. Another column answers `400 not_for_many_rows`. |
| `POST /api/databases/:id/rows/:rowId/duplicate` | Copies a row right after it. Typed bodies follow the [copy rules](PAGE_TYPES.md#duplicating-exporting-and-importing-file-pages) and [surface contract](SURFACE_SYNC.md#derived-data). |
| `POST /api/databases/:id/rows/:rowId/move` | Changes the manual order of the rows: `{ "after": rowId \| null }` (`null`: before all rows) or `{ "before": rowId }`. Views without a sort show this order. Needs an editor of the whole database. A row to put it beside that is in the trash, in another database or unknown answers `400 unknown_place`, always the same. The answers with `rows` have no positions: the order is that of `rows`. (`GET /api/pages/:id` has the `position` of a row that is opened as a page.) |
| `POST /api/databases/:id/rows/delete` | Moves rows to the trash: `{ "ids": [ … ] }`. |
| `POST /api/databases/:id/templates` | Creates a Document row template. A non-Document type declaration is refused. |
| `PUT /api/databases/:id/default-template` | Chooses a Document row template. Explicit typed row creation bypasses it. |
| `GET /api/databases/:id/export` | Exports database values. JSON includes each row's `pageType`; CSV uses the ordinary property columns. Export the page or workspace ZIP to get a typed body. Query: `format` (`json`, otherwise CSV), `sep=semicolon` (CSV only) and `viewId`, to export a view's filters, sorts and columns. A `viewId` that is neither one of the database's own views nor a linked view on a page you can read answers `404`. |
| `POST /api/databases/:id/import` | Imports CSV into ordinary rows: `{ "csv", "createColumns"?: true, "keepKeys"? }`. The answer has `imported` (a number), `createdColumns` and `ignoredColumns`. With `keepKeys`, the rows get the keys that the file has in its ID column, and the answer has `keptKeys`, the number of rows with one: see [Wished keys](#wished-keys). Use the File interchange ZIP to import File rows. |
| `POST /api/databases/:id/import/keys` | What the keys of a CSV file would come to, with the same body. Changes nothing. `{ "columns", "kept", "without", "problems" }`: the ID columns the file has, the rows with and without a key in it, and the keys that would be refused. |
| `POST /api/databases/:id/properties` | Adds a column: `{ "name", "type", "config" }`. `PATCH`/`DELETE …/properties/:propId` change or remove one. A new rollup, or one pointed at another column, needs read access to the database it reads. |

### Page layouts

The document of `PUT /api/databases/:id/presentation` holds one or more layouts. The page of a row has the first one whose
`when` holds, else the one without. This one gives bugs three tabs, and all other rows one page:

```json
{ "baseVersion": 3,
  "document": { "format": 1, "properties": {}, "layouts": [
    { "id": "bugs", "name": "Bugs", "when": { "propertyId": "<id of Type>", "isAnyOf": ["<id of Bug>"] }, "tabs": [
      { "id": "report", "name": "Report", "side": [], "main": [
        { "id": "facts", "kind": "properties", "title": "", "folded": false, "items": [{ "propertyId": "<id of Browser>", "show": "always" }] } ] },
      { "id": "work", "name": "Work", "side": [], "main": [{ "id": "text", "kind": "text", "title": "", "folded": false }] },
      { "id": "talk", "name": "Discussion", "side": [], "main": [{ "id": "comments", "kind": "comments", "title": "", "folded": false }] } ] },
    { "id": "rest", "name": "", "tabs": [
      { "id": "all", "name": "", "side": [], "main": [{ "id": "words", "kind": "text", "title": "", "folded": false }] } ] } ] } }
```

- A document has 20 layouts at most, and one without `when` at most. Its place in the list doesn't matter.
- The whole document is saved: send back the layouts you don't change, as you read them.
- A `when` on a column that was deleted, or on options that all were, holds for no row. The layout stays in the document.
- A section `{ "id", "kind": "view", "title", "folded": false, "databaseId", "viewId", "within"? }` shows a view of a database on the page. `within` is a
  relation of that database that leads to the rows of this one: only the rows that name the page in it are shown. `viewId` is one of the
  database's own views, or one made for the section by `POST /api/databases/:databaseId/views` with
  `"owner": { "pageId": "<the database whose rows are arranged>", "blockId": "<id of the section>" }`.
- You don't get sections that show a database you can't open. They stay in the document when you save it.
- A section `{ "id", "kind": "plugin", "title", "folded": false, "pluginId", "name", "fallback" }` is what a plugin or a
  [feature for spaces](PLUGINS.md#features-for-spaces) shows there (`pluginId`: its id, `name`: which of its sections). Where it
  doesn't (off, not allowed, not installed), its title and the sentence `fallback` stand on the page.
- The ids are yours to choose, up to 64 characters. Those of tabs are in addresses (`?tab=`), so keep them.

### Kinds of links between rows

`PUT /api/databases/:id/structure` switches the [kinds of links](DATABASES.md) on and off, for people who may change the
columns: `{ "subItems"?, "dependencies"?, "duplicates"?, "related"?: true | false, "adopt"? }`. A kind that isn't named
stays as it is. The answer is `{ "properties" }`, the columns afterwards. **`false` deletes the columns of the kind with
their values, without a question.**

`"adopt": { "propertyId", "role" }` makes a relation of the database to itself a kind, with its links. The role is what
the column holds: `parent`, `children`, `blockedBy`, `blocks`, `duplicates` ("Duplicate of"), `duplicatedBy` or
`related`. A link that stands on one side only is written on the other. Everything in one request happens or nothing does.

| Refusal | Meaning |
| --- | --- |
| `400 link_unfit` | The column isn't a relation of the database to itself, or has a role or a meaning already. |
| `409 link_kind_taken` | The database has this kind already. |
| `409 links_conflict` | Links break a rule of the kind; nothing was changed. `total`, and `rows` with at most 100 of `{ "id", "title", "problem", "template"?, "trashed"? }`, `problem` being `self`, `several`, `loop` or `full` (more than 500 rows on the other side). |

The columns have their role in `config.role` and are written like any relation. A write that breaks a rule answers `400`:
`self_link`, `link_loop` (sub-items, dependencies, duplicates) or `one_entry` (two entries where one is allowed).

### Task lists

`PUT /api/databases/:id/task-columns` says that the rows of a database are tasks, for people who may change the columns:

```json
{ "status": "<id of a status column>", "assignee": "<id of a person column>", "due": "<id of a date column>" }
```

All three are sent; `assignee` and `due` may be `null`. With `null` for all three it is no longer a task list, and nothing else
changes. The answer is `{ "properties" }`, the columns afterwards; those of a task list have `task.status`, `task.assignee` or
`task.due` in `config.meaning`. Everything in one request happens or nothing does. An ordinary change of a column never changes
this; another type or deleting the column ends its part. `400 meaning_unfit`: a column has the wrong type. `404`: a column or
the database doesn't exist for you.

For one column alone there is `PUT /api/databases/:id/properties/:propertyId/meaning` with `{ "meaning": ["task.due"] }`, which
replaces the whole list of that column. There, `409 meaning_taken` says that another column has the part.

### Options for some rows

An option in `config.options` of a select, multi-select or status column may have `when`, the rows it is offered in:

```json
{ "id": "draft", "name": "Draft", "color": "gray", "group": "todo",
  "when": { "propertyId": "<Project column>", "isAnyOf": ["<row id of App>"] } }
```

`isAnyOf` holds option ids, ids of rows or people, or `"true"` / `"false"`, depending on the column. In a `PATCH` of the
column, an option without `when` keeps the one it has, and `"when": null` offers it in all rows. `400 bad_option_condition`: the
column can't decide, or a value doesn't exist or isn't readable for you. An option that is offered only for rows you can't read
is left out, or comes without `when` where a row has it; it stays when you save the options without it. That is still so after
the column or the project that `when` names was deleted; when nobody can tell any more whom it was for, owners of the space get
the option.

To delete an option that has a `when`, or take a value out of one, send the options as you read them along:
`{ "config": { "options": [ … ] }, "optionsBefore": [ { "id": "draft", "when": { … } }, … ] }` (whole options are fine). Only options in
`optionsBefore` are deleted when they are missing from the list: you may be sent more by now than when you read them. Without it the
answer is `409 options_changed`, and nothing changes.

`when` is what people choose from. Cells take any option, whatever it is offered for. Where several options have the name
you write, the one offered in that row is taken; in a filter, the one offered for the other filters, else the first. Use the id to be exact. A new
row without a status starts with the first option offered of the category "To do", if the column has any `when`; send
`null` for none.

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
| `relation` | `["<row id>"]`, or in a change of a row `{ "add": ["<row id>"], "remove": ["<row id>"] }`: see [Links](#links) |
| `file` | `[{ "id": "<attachment id>", "name": "bill.pdf" }]` |
| `created_time`, `last_edited_time`, `created_by`, `last_edited_by`, `unique_id`, `rollup`, `formula` | Read only. |

Rows read back have `values` keyed by column **id**, with option ids: `GET /api/databases/:id` (or the query's
`properties`) gives the names.

#### Links

A change of an existing row can say which links to add and which to take out, instead of naming the whole list:

```json
{ "values": { "Sprint": { "add": ["<row id>"], "remove": ["<row id>"] } } }
```

Use it whenever somebody else may be linking rows at the same time, in the browser, on an iPad or with a script. Such changes
all apply. A list doesn't know of a link that somebody made after you read the cell: it takes that link out, and neither of
you is told.

- The other links stay, in their order, and new ones come last. `add` or `remove` can be left out.
- Adding a row that is linked already, or taking out one that isn't, changes nothing and is no error. A row under both is
  linked, as the last one.
- `add` takes 500 rows at most and `remove` 5,000. The rules hold for the result: at most 500 links once you add one, one
  entry only, no circles, both sides.
- A new row takes a list only.

A list (`["<row id>"]`, `[]` or `null`) replaces the links **you can see**. A cell can have others: to rows in the trash,
which come back with their links, and to rows you can't read. Those stay whatever list you write, and no answer mentions
them. Two consequences:

- To take out a link whose row went to the trash since you read it, name it under `remove`. A list that still names such a
  row is accepted, and the link stays. A row in the trash can't be newly linked: it is refused like one that doesn't exist.
- Where a column takes one entry only, the row you choose takes the place of whatever was there.

An ID column holds a number. Where it counts by project ("Number per"), a row has its key as well, in `keys` by column
id: `"keys": { "<column id>": "WEB-12" }`. Rows in `related` have theirs too. A row that exists keeps its key: only a new
one can be given one.

### Wished keys

A new row can have a key of your choice, for instance the one it had in another tracker:

```json
{ "values": { "Name": "Login page", "Project": ["<row id>"] }, "keys": { "Ref": "WEB-7" } }
```

`keys` is keyed by the id or name of an ID column. Lower case is accepted and stored in capitals.

- Where the column counts by project, give the whole key. Its prefix must be the key of the project that the row gets in
  the same request, or the column's own prefix for a row without a project.
- In any other ID column, give the number, with or without the column's prefix: `12`, `"12"` or `"TASK-12"`.
- Every key can be used once. One that a row has or ever had is refused, also when that row is in the trash or deleted
  for good. The refusal doesn't say which of these it is.
- The next number moves on if the key is as high or higher. It never goes down, and a lower key changes nothing.
- This needs full rights on the whole database. File rows (`POST /api/file-pages`) take no key.

In a CSV file, the column with the name of the ID column holds the keys, with `keepKeys: true`. `false` skips it. Say one
of the two if the file may begin with that column: it is then never taken for the title, and the first column that the
database doesn't have is, or else the first other one. Without `keepKeys` the column is skipped as well, but the first
column of a file is its title whatever its name, unless another one has the title's. All of them are reserved before any row is made.
Lines without a key get the next numbers after them. If one key can't be had, nothing is imported and the answer lists
every such key.

| Refusal | Meaning |
| --- | --- |
| `403 keys_need_full` | You may edit the database, but don't have full rights on the whole of it. |
| `400 not_an_id_column` | The column named in `keys` isn't an ID column, or is named twice. |
| `409 keys_refused` | Nothing was made. `problems` has one entry for each key: `{ "key", "problem", "column", "line"? }`, `line` being the line of the CSV file. |

`problem` is `taken` (a row has or had it), `twice` (the file has it twice), `project` (it isn't a key of the row's
project), `format` (it isn't a key of this column) or `paused` (the column counts by project, but its relation or key
column is no longer usable).

### Items by their key

`GET /api/items/by-key/WEB-12` (any case) finds the items with a key among those you can read:
`{ "matches": [{ "id", "databaseId", "databaseTitle", "workspaceId", "title", "icon", "path", "key", "shown", "current" }] }`.
`shown` is what the item shows today: another key than `key` when the one asked for is an old one (`"current": false`).
Two databases can use the same key, so there can be several matches. The number of a column with a prefix (`TASK-12`) is
a key too. No item: 404, also for one you can't read, in the trash or deleted. An old key is found only by people with a
role on the whole database, or who may read the project it was given in.

`GET /api/items/by-keys?keys=WEB-12,APP-3` is for keys written in a text: with a session, the items that up to 50 keys name, in one
request. The answer is `{ "items": [{ "asked", "page", "item" }] }`: the key as you wrote it, the page (`id`, `title`, `icon`,
`parentId`, `workspaceId`…) and what a link to it shows, `{ "key", "status"? }`, or `null`. Old keys find their item here too. A key
is left out when it names nothing you can read, or several items; if only one of these has it as its present key, that one is given.
More than 50 keys are refused (`400`). Each person can make 120 such requests a minute (`429` beyond that).

`GET` and `PATCH /api/databases/:id/rows/:rowId`, and its `duplicate` and `move`, take a row's key in place of `:rowId`.
`GET /api/search?q=WEB-12` puts that item first, with its `key` in the result; `q=WEB-1` also finds `WEB-10`, `WEB-11`…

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
| unique_id | `is`, `is_not`, `starts_with`, `contains`, `not_contains`, `ends_with` | text as shown: `WEB-12` |
| date, created/edited time | `is`, `before`, `after`, `on_or_before`, `on_or_after` | `"2026-11-15"`, or `today`, `tomorrow`, `yesterday`, `one_week_ago`, `one_week_from_now`, `one_month_ago`, `one_month_from_now` |
| date | `within` | `past_week`, `past_month`, `past_year`, `next_week`, `next_month`, `next_year` |
| checkbox | `checked`, `unchecked` | none |
| select, status | `is`, `is_not` | option name or id |
| status | `is`, `is_not` | none: `categories`, see below |
| multi_select | `contains`, `not_contains` | option name or id |
| person, created_by, last_edited_by | `contains`, `not_contains` | user id, or `me` for you |
| relation, file | `contains`, `not_contains` | text found in a linked row's title or a file's name |
| all | `is_empty`, `is_not_empty` | none |
| `$blocked`, in databases with dependencies | `checked`, `unchecked` | none |

To filter a relation on exactly these rows, give their ids as `rowIds` instead of `value`: `{ "propertyId": "Sprint",
"operator": "contains", "rowIds": ["…"] }`. `contains` lets through the rows that link to at least one of them,
`not_contains` those that link to none, whatever the rows are called; for all of several, use one filter for each. A
filter takes up to 100 ids, a view up to 1,000. In a linked view, `"@page"` among the ids is the page the view lies on. A
query or a view of the database itself that asks for it has no such page: `400 view_needs_page`.

To filter a status column on the categories of its options, give `categories` instead of `value`: one or more of `backlog`,
`todo`, `in_progress`, `done` and `cancelled`, with `is` or `is_not`. "Not closed" is `{ "propertyId": "Status", "operator":
"is_not", "categories": ["done", "cancelled"] }`. A row without a status is in no category. The same five are the `group` of a
status column's options. In a view's settings, `groupCategories: true` beside `groupBy` (`subGroupCategories` beside
`subGroupBy`) groups by category; its groups have the keys `$backlog`, `$todo`, `$in_progress`, `$done` and `$cancelled`.

`$blocked` as `propertyId` stands for "is blocked": `checked` lets through the rows that wait for a row, under "Blocked by",
which isn't closed (done or cancelled), `unchecked` all the others. Only blockers that the caller can read count, and none in the trash. In a
database without dependencies a query with it is refused (`400 unknown_property`), and a view that has it skips it.

## Links to pages

The pages that somebody added to the section [Links](DATABASES.md#pages) of a row or an ordinary page. To read them you need to be
able to read that page; to change them, to edit it, and to read the page that is linked. Every refusal is the `404` of a page that
doesn't exist, and a link to a page that you can't read is in no answer. A locked page answers changes with `423`. A token only
reaches links whose two pages are in its spaces.

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/page-links` | `{ "links": [{ "id", "title", "icon", "kind", "pageType", "item"? }], "linkedFrom": [...], "canEdit" }`, oldest first. `links` are the pages added to this one, `linkedFrom` the pages that have this one among theirs. `item` is there for a row: `{ "databaseId", "key", "status"? }`. |
| `POST /api/pages/:id/page-links` | Adds `{ "pageId" }` and answers with `{ "link" }`. `409 link_exists` when the two are linked already, in either direction, `409 too_many_links` when the page has 100, `400 page_link_self` for the page itself, and `400 page_link_kind` when this page can have none (a database, a template, Home) or that one can't be linked (Home, a synced block). |
| `DELETE /api/pages/:id/page-links/:targetId` | Removes it. Ask the page that it was added to. |

## Web links

The addresses on the web in the section [Links](DATABASES.md#web-links) of a row or an ordinary page. The requests work for any page
that isn't in the trash; the web app offers them on those two. To read them you need to be able to read the page, to change them to edit it; otherwise the
answer is the `404` of a page that doesn't exist. A locked page answers changes with `423`.

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/web-links` | `{ "links": [{ "id", "url", "title", "state"? }], "canEdit" }`, oldest first. `title` is the name somebody gave the link, else the title of the page it leads to, or `null`: show the address then. `state` is there when a provider knows the address and has answered, such as the one for [GitHub repositories](DATABASES.md#github-repositories): `{ "provider", "kind", "state", "label", "tone", "at" }`. `label` is both `kind` and `state` in your language ("PR #41 · merged"), `tone` is `gray`, `green`, `yellow`, `red`, `purple` or `blue`, and `at` is when the provider said so last. |
| `POST /api/pages/:id/web-links` | Adds `{ "url" }`, `http` or `https` and 2,000 characters at most, and answers at once with `{ "link" }`. Its `title` is `null`: the server reads it from the page afterwards, with the limits of `GET /api/link-preview`, or asks the provider that knows the address, so ask again a few seconds later. A provider whose titles may be private is only asked about links that a member of the space added. A name and password in the address are left out. `409 link_exists` when the page has the address already, or another address of what a provider knows as the same thing, `409 too_many_links` when it has 100, and `429` after 60 in a minute, counted together with your link previews. |
| `PATCH /api/pages/:id/web-links/:linkId` | Names it: `{ "title" }`, 300 characters at most. An empty one brings the title of the page back. Answers with `{ "link" }`. |
| `DELETE /api/pages/:id/web-links/:linkId` | Removes it. |

Two addresses are the same when they differ only in capital letters in the scheme and the host, the usual port, slashes at the end
of the path, an empty query or fragment, or a name and password.

## Files

| Request | What it does |
| --- | --- |
| `POST /api/pages/:id/attachments` | Publishes a page attachment (`multipart/form-data`, field `file`): `{ "attachment": { "id", "filename", "url" } }`. Use its `url` in the page content (`![photo](/api/attachments/…)`). On a locked page it answers `423`. |
| `GET /api/pages/:id/attachments` | The files attached to the page, newest first: `{ "files": [{ "id", "filename", "mimeType", "size", "url", "createdAt", "createdBy", "inText" }], "canEdit" }`. `inText` says whether the text of the page shows the file. Left out are the cover, the PDF of a File page and files that are or were in a file column. |
| `PATCH /api/pages/:id/attachments/:fileId` | With a session, renames a file of that list: `{ "filename" }`. What is written in the text stays. |
| `DELETE /api/pages/:id/attachments/:fileId` | With a session, deletes a file of that list for good. When the text of the page shows it the answer is `409` `file_in_text`, and `file_in_other_text` when that of another page you can open does; `?used=1` deletes it all the same. |
| `GET /api/attachments/:id` | Downloads it (`?download` to save it under its name). An image with `?w=640` comes back at most that wide (320, 640, 1280 or 1920: the next one up), as a compressed WebP; the original when it can't be made smaller. Each answer has an `ETag`: send it back in `If-None-Match` to get an empty `304` while you may still see the file, or in `If-Range` with `Range`. |
| `GET /api/attachments/:id/info` | What the reader needs: `{ "file": { "id", "filename", "mimeType", "size", "sha256", "pageCount", "url", "createdAt" }, "page": { "id", "title", "icon", "kind", "pageType" }, "workspace": { "id", "name", "kind" }, "permissions": { "role", "canAnnotate", "canEditAll" } }`. `pageCount` is null when the server can't count the pages (not a PDF, no poppler). |
| `GET /api/attachments/:id/thumbnail?page=0&width=320` | A zero-based PDF page as a PNG. The longest edge is capped at a size from 160, 320, 640, 1280 or 1920 pixels. A positive integer width rounds up to the next size and clamps at 1920. Invalid parameters or a page outside the PDF return 400. A file that cannot be read as a PDF returns 404. Missing Poppler tools return 501. Each user can make 60 requests per minute (429 beyond that). A busy render queue returns 503. |

### Uploading to a Files cell

Prepare each file with `PATCH /api/databases/:id/rows/:rowId?propertyId=<id>&uploadId=<uuidv7>` and a
`multipart/form-data` body with one `file` part. Use the actual Files column ID and a fresh lowercase UUIDv7.
The response is `{ "fileUpload": { "id": "<uploadId>" } }`. It carries no download URL. The upload is private
until committed, and it reserves storage in the destination workspace and instance from preparation onward.

Commit to the same row with a JSON `PATCH /api/databases/:id/rows/:rowId` containing
`{ "fileUploads": { "propertyId": "<id>", "ids": ["<uploadId>"] } }`. The server appends the files to the
current cell and publishes them in one transaction. This returns the usual row response with
`"fileUploadsCommitted": true`. The same account must have current editor access to the unlocked row and the
column must still be a Files column. The account, row, column and workspace must match the preparation.
Existing published files on the row can also be linked using the usual `values` update.
Uploads already published through the page attachments API retain the page's ordinary read permissions.

After a lost response, retry with the same upload IDs and input. An exact preparation replay returns the same
receipt. A preparation ID reused with different input returns `409 id_reused`. Replaying an already committed
ID does not append another file or undo a subsequent removal. IDs expire 30 days after their embedded timestamp.
Expired preparations release their storage quota and a cleanup pass reclaims their bytes. Both requests require
live authorization. After access is restored, send the same request to retry. Older servers refuse the multipart
request. Clients should require the preparation and commit receipts and keep the draft if either is missing.

Device clients use the [resumable Files cell protocol](../apps/server/src/mobile/assets/README.md#files-cells)
when discovery advertises `operations.assets.fileCellUpload`.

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

Send `POST /api/import/files` as multipart with `workspaceId` and optional `parentId` before the file part. Submit a typed ZIP on its own.
A ZIP containing `.nibloft-surface.json` entries or a root `nibloft-assets.json` manifest imports the supported Document, database,
File, Notebook and Whiteboard projections together. The asset manifest also identifies mixed workspace ZIPs without drawings.
A ZIP with only the root `nibloft-export.json` typed manifest follows the existing File import rules. You can also send one
standalone `.nibloft-surface.json` file. Leave out `pageType`. Import needs a destination editor or a space owner or editor when
importing at the root. Typed creation switches and storage limits apply. A viewer or a bearer outside its workspace scope receives
`404 not_found`.

The POST returns `{ "job": { … } }`. Poll `GET /api/import/files?workspaceId=…` for the caller's latest job and reports of unmapped
cells. A failed typed archive job has a localized `error` and a machine-readable `errorCode`. With `storage_limit`,
`errorReason` can say [which limit was reached](CLIENT-POLICY.md#why-storage-was-refused). Use a session to trash the created
pages and rows with `POST /api/import/files/:id/undo` while the job remains available. The file and Notion import routes refuse a
typed destination with `409 page_type_leaf`. Ordinary imports create Documents.

A browser session can import one surface synchronously with `POST /api/import/surface` and JSON
`{ "workspaceId": "…", "parentId": null, "archive": { … } }`. Omit `parentId` or set it to null for the workspace root. An editable
database receives a typed row. Success returns `201` with `pageId` and `pageType`. JSON requests use the lower of the configured import
limit and 5 MiB. The multipart importer also accepts larger archives within its configured limits.
See the [surface interchange rules](SURFACE_SYNC.md#surface-interchange) for version errors, attachment coverage and restore boundaries.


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

Threads of comments on a page (not on databases), about a passage or the whole page. A comment's `body` is
text where `<@userId>` mentions someone (ids from `GET /api/users`). Reading needs access to the page; writing needs
at least the "commenter" role.

A comment has a `format`. With `"plain"`, which is what you get when you send none, the body is shown as it stands. With
`"markdown"` a small part of Markdown in it is formatting: `**bold**`, `*italic*`, `` `code` ``, `[words](address)`, web
addresses, `- ` and `1. ` lists, `> ` quotes and blocks of code between ` ``` `; a new line is a new line, and `\` before
a punctuation mark makes it an ordinary one. All else, HTML and pictures of other places too, is text. A link to a page of this server is
stored as `[@](/page/<id>)`, whatever words you send with it: `GET /api/pages/:id/comments/links` says what each person may
see of those pages, as `GET /api/pages/:id/links` does for the text of a page. The page linked to lists the comment's page
among its backlinks, with `comment: { "threadId" }`.

A comment can have up to ten pictures and files, its `files`: `{ "id", "filename", "mimeType", "size", "url", "width", "height" }`.
Send each first, which gives you its id, then name the ids in `files` when you write the comment; then `body` may be empty.
`![@](/api/comments/files/<id>)` in a `"markdown"` body is the place of one in the text; the others are shown below it. Only
files that you sent for that page and that no other comment has can be named. They belong to the comment, not to the page:
whoever can read the comment can open them, no public link shows them, they count towards the storage of the space and
are deleted with the comment. One that no comment has taken is seen by you alone and deleted after a day.

A comment's `reactions` are signs that people gave it: `{ "sign", "people": [{ "id", "name" }] }`, only those that somebody
gave. The signs are `thumbs_up`, `thumbs_down`, `heart`, `party`, `smile`, `confused`, `eyes`, `rocket`, `check`, `thanks`,
`clap` and `thinking`. Each person can give each of them once. Whoever may comment on the page may react.

| Request | What it does |
| --- | --- |
| `GET /api/pages/:id/comments` | The page's threads, open ones first, each with its `comments`. |
| `GET /api/pages/:id/comments/links` | With a session, the pages that its comments link to, as far as you may see them: `pages`, `items` (key and status) and the ids that are `unavailable`. `?ids=` asks for up to 50 of them. |
| `POST /api/pages/:id/comments/files` | Sends a picture or a file for a comment (`multipart/form-data`, field `file`): `{ "file" }`. Needs the "commenter" role. |
| `GET /api/comments/files/:id` | The picture (PNG, JPEG, GIF, WebP or AVIF; `?w=` as for attachments), or any other file as a download. `?download` always gives a download. |
| `DELETE /api/comments/files/:id` | Deletes a file of yours that no comment has taken. |
| `POST /api/pages/:id/comments` | Starts a thread: `{ "body", "format"?, "files"? }` on the whole page. (Document editor selections also send an `anchor`. File, Notebook and Whiteboard allow whole-page threads.) |
| `POST /api/comments/threads/:id/replies` | Answers a thread: `{ "body", "format"?, "files"? }`. Answering a resolved thread opens it again. |
| `POST /api/comments/threads/:id/resolve` | `{ "resolved": true }` or `false`. |
| `PATCH /api/comments/:id` | Changes your comment: `{ "body", "format"?, "files"? }`. Without `format` or `files` it keeps what it has; with `files`, those that aren't named are deleted. |
| `DELETE /api/comments/:id` | Deletes your comment, or with full access to the page anybody's; the last one of a thread deletes the thread. |
| `PUT /api/comments/:id/reactions/:sign` | Gives a comment a sign: `{ "thread" }`. Again, it changes nothing. |
| `DELETE /api/comments/:id/reactions/:sign` | Takes yours back. |

People mentioned, and the others taking part in a thread when it gets a reply, receive a notification (in the
app's Notifications, and on their devices when they turned notifications on). People who watch the page are told of new
comments there, too. The author of a comment is told of its reactions, once for all of them until it is read. Notifications themselves (`/api/notices`, `/api/comments/notifications`), who watches a page
(`/api/pages/:id/watch`) or a view (`/api/views/:id/watch`) and each user's choices (`/api/account/watching`, `/api/account/watched-views`,
`/api/account/email`, `/api/account/push`, `/api/account/feature-notices`) are for the app only: a token doesn't reach them, as they cover every space.

## Search

`GET /api/search?q=words&limit=20` searches titles, content, the values of database rows, attached files (PDFs,
scans) and their annotations of the token's spaces: `{ "results": [{ "id", "title", "kind", "pageType", "path", "snippet", "match"?, "updatedAt", "file"?, "annotation"? }] }`.
Attachment hits have the owning page's type, including a File page's PDF. Notebook and Whiteboard search includes
text boxes and sticky notes once indexed. A match in an annotation (its quoted passage or its comment) has `file` and `annotation: { "id", "page", "kind", "color" }`.
A row is found by its cells as well as its title: searching `dupont` finds the invoice whose "Customer" is Dupont, with
the snippet `Customer: Dupont · Status: Paid` and `"match": "cells"`. Text, number, select, status, person, link,
e-mail, phone, file and ID columns are searched; computed ones (formulas, rollups) are not.

**Order.** An item whose [key](#items-by-their-key) is searched comes first. The others are ordered by how well they match, and that
depends only on the matches themselves, never on other pages: words in the title count most, then those in the cells of a row, then
those in the text; a match is better the more often the words occur in it and the shorter it is. When more than 300 pages match (or
files, or annotations), those with all the words in their title or file name come first, and then the newest. `limit` goes up to 50.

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
structure it can access. Catalog operations require [contract 4](mobile/discovery.md) and use the fixed `/api/mobile/v1` route prefix.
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

## Browser sessions and instance setup

These are the requests behind Nibloft's own sign-in, password reset and administration screens. A client that plays
the browser, such as a setup script or an interoperability test, can send them too. The examples use reserved names.
Single sign-on has its own pages: [settings](SSO.md#configure-it-over-http),
[sign-in and redirects](SSO.md#sign-in-requests-and-redirects) and
[linking an account](SSO.md#link-an-account-over-http).

### Cookies, origin and errors

- **Credentials.** Signing in sets the `nibloft_session` cookie (`HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure`
  when `APP_URL` is HTTPS). Send it back as a browser would, and send no `Authorization` header: apart from
  `GET /api/auth/me`, these requests refuse personal and app tokens with `403 token_not_allowed`.
- **Cross-site requests.** There is no CSRF token. A write with an `Origin` header needs the instance's own origin:
  the one in `APP_URL`, or the scheme and host the request was sent to. Any other value, `null` included, gets
  `403 bad_origin`. A client that isn't a browser can leave `Origin` out. These routes send no CORS headers.
- **Bodies** are JSON with `Content-Type: application/json`. A field with a wrong type or length gets
  `400 invalid_input`.
- **Errors** are `{ "error", "message" }`. Compare `error`, not `message`, which is translated.
- **Limits.** Going over the number of requests per address gets `429` with `"error": "request_error"` and
  `Retry-After` in seconds. Too many wrong passwords or codes gets `429 too_many_requests` without `Retry-After`.
  Attempts leave that count after 15 minutes.

### Your GitHub tokens

`GET /api/auth/me/github-tokens` returns `{ "tokens": [{ "connectionId", "repository", "space" }] }`: the tokens you entered to
[connect a space with GitHub](DATABASES.md#github-repositories), never the tokens themselves. `DELETE /api/auth/me/github-tokens/:connectionId`
deletes one and returns those that are left. Both work whatever your role in the space is now, and while the feature is off there. Somebody
else's token gets `404`.

### Deleting an account

Someone deletes their own account with `DELETE /api/auth/me` and `{ "password" }`. An administrator deletes someone
else's with two requests, both for a browser session only: personal and app tokens, machine keys and the iPad app are
refused. This works for every account: disabled, staged, guest, or without a password because of single sign-on.

`GET /api/admin/users/:id/deletion` says what goes with the account and what has to be decided first:

```json
{
  "deletion": {
    "spaceCount": 1,
    "blockingSpaces": [],
    "teams": [
      {
        "id": "team-id",
        "name": "Research",
        "needsOwner": true,
        "spaces": [{ "id": "space-id", "name": "Drafts" }],
        "nextOwners": [{ "id": "account-id", "name": "Bob", "email": "bob@example.test" }],
        "keptBecause": null
      }
    ]
  }
}
```

- `spaceCount` counts the spaces that nobody else is in. They are deleted with their pages and files.
- `blockingSpaces` are spaces outside teams that other people use and that have no other owner. The account can't be
  deleted while there are any: the person first makes someone else an owner.
- `teams` lists each team that needs a decision. With `needsOwner` the team has no other active owner. Without it, the
  person is only the last owner of the `spaces` listed. `nextOwners` are the team's other active members.
- If `nextOwners` is empty, the team can only be deleted, and `spaces` lists all of its spaces. `keptBecause` says why
  even that isn't possible: `members` (others are in the team, but none is active) or `shared` (someone outside the team
  can open its spaces or pages).

`DELETE /api/admin/users/:id` deletes the account:

```json
{
  "email": "alice@example.test",
  "teams": [
    { "teamId": "team-id", "nextOwnerId": "account-id" },
    { "teamId": "other-team-id", "deleteTeam": true }
  ]
}
```

`email` is the address of the account to delete, as a confirmation. `teams` has one decision for each team listed above
and can be left out if there are none. The next owner becomes the owner of the team, if it needs one, and of the `spaces`
listed. Everything happens at once or not at all. The answer is `200 { "ok": true }`.

Sessions, tokens and open connections end. Comments, memberships and shares of the person go too. What they wrote in
spaces that remain stays, without an author. If an administrator is deleted, the machine keys they issued stop working.
A deleted team takes its spaces, invitations, waiting requests, groups and membership history along.

| Error | Meaning |
| --- | --- |
| `400 confirmation_mismatch` | `email` isn't the address of this account. |
| `404 not_found` | There is no such account. |
| `409 self_delete` | This is your own account. |
| `409 last_admin` | No other active administrator would be left. |
| `409 sole_owner` | There are blocking spaces. `spaces` lists them as `{ id, name }`. |
| `409 team_decision_required` | A decision about a team is missing. |
| `409 team_owner_unavailable` | The next owner isn't another active member of the team. |
| `409 team_not_deletable` | The team has other members, or someone outside it can still open its spaces. |
| `409 deletion_changed` | There are decisions about teams that need none. Read the first request again. |
| `429` | More than 10 deletions a minute. |

`DELETE /api/auth/me` answers `409 sole_owner` as well if the person is the only active owner of a team. Its message
names the teams and says to ask an administrator.

### First administrator

`POST /api/setup` with `{ "name", "email", "password", "locale"? }` creates the administrator of an instance that has
no account, signs it in and returns `200 { "user": User }`. The password has 8 to 256 characters, and `locale` is
`en`, `fr`, `de`, `es` or `it`. Once there is an account it returns `409 already_setup`. The public `GET /api/setup`
returns `{ "needsSetup", "mail", "sso", "passkeys" }`: `mail` says whether e-mail is set up, `sso` is
`{ "label", "passwordLogin" }` or `null` without single sign-on, and `passkeys` is the origin they work on or `null`.

### Signing in with a password

```http
POST /api/auth/login HTTP/1.1
Host: nibloft.example.test
Origin: https://nibloft.example.test
Content-Type: application/json

{"email":"alice@example.test","password":"…"}
```

| Response | Meaning |
| --- | --- |
| `200 { "user": User }` | Signed in for 30 days, with the `nibloft_session` cookie. |
| `200 { "twoFactorRequired": true }` | The password is right and a code is needed. Sets `nibloft_2fa` for ten minutes, and no session yet. |
| `401 bad_credentials` | Wrong password or unknown address: the same answer for both. |
| `403 disabled`, `403 sso_only`, `403 guests_off` | Only after the right password: the account is disabled, members have to use single sign-on, or guests are turned off. Administrators are never `sso_only`. |
| `429` | More than 10 requests a minute from the address (shared with the iPad's password sign-in and with starting an SSO link), or 20 failed attempts on the account in 15 minutes. |

`User` has `id`, `name`, `email`, `emailVerified`, `avatarUrl`, `role` (`admin`, `member` or `guest`), `disabled`,
`locale`, `dateOrder`, `sidebarHidden`, `twoFactor` and `createdAt`. `GET /api/auth/me` returns the same
`{ "user": User }` for the current session, or `401 unauthorized`.

For the second step, send `{ "code": "123456" }` to `POST /api/auth/login/2fa` with the `nibloft_2fa` cookie. The code
comes from the authenticator app, or is a recovery code. Success is `200 { "user": User }` and the session cookie.
`401 bad_code` allows another try. `401 challenge_expired` means starting again from the password: the cookie is
missing or too old, or five codes were wrong. The address limit is 10 requests a minute, and an account that reaches
10 wrong codes in 15 minutes gets `429 too_many_requests`, even for a right one.

`POST /api/auth/logout` ends the session and returns `{ "ok": true }`.

### Resetting a forgotten password

1. `POST /api/auth/forgot` with `{ "email": "alice@example.test" }` returns `200 { "ok": true }` whether or not the
   address has an account, without waiting for the message to go. Nothing is sent for an unknown address, a disabled
   account, or an account that may only use single sign-on. A delivery failure is only written to the server's log.
   The other answers don't depend on the account: `400 mail_off` when e-mail isn't set up, `400 invalid_input` for
   something that isn't an address, and `429` over 5 requests a minute from one address.
2. The message goes to the account's address, in its language. The text and HTML versions both hold the link:

   ```text
   <APP_URL>/reset/<token>
   https://nibloft.example.test/reset/AbCdEf…
   ```

   The token is 43 characters of `A–Z a–z 0–9 - _`. Find the link by its address: the words around it are translated.
   It opens the web app's page. A client can take the token from it and use the API directly.
3. `GET /api/auth/reset/<token>` returns `200 { "email" }` while the link works, without using it up. This is
   optional.
4. `POST /api/auth/reset` with `{ "token", "password" }` sets the new password (8 to 256 characters) and returns
   `200 { "ok": true }`. It limits an address to 10 requests a minute.

Steps 3 and 4 return `404 invalid_link` for a token that is unknown, used or more than an hour old. A password refused
with `400 invalid_input` leaves the link usable. Asking again sends another link and leaves the earlier ones valid.
Using one, or changing the account's address or password, ends them all.

A reset signs the account out everywhere: browsers, iPads and unfinished two-factor sign-ins. It doesn't sign in, turn
two-factor sign-in off, verify the address or revoke API tokens. Sign in afterwards with `POST /api/auth/login`. Until
it is used, the link is as good as the password: keep it out of logs, and don't forward it.

### Accepting an account invitation

An account invitation makes one new account, within seven days. It can have two links. Both look like
`<APP_URL>/invite/<token>`, but only the mailed one proves that the person reads the invited mailbox:

- The **mailed link** goes to the invited address, if e-mail is set up, and is shown to nobody else, not even the
  inviter. Signing up with it proves the mailbox, which [team invitations](#accepting-team-invitations) need.
- The **copyable link** is shown once to the person who invites. It makes the same account, without that proof. The
  [machine API](#accounts-and-invitations) returns neither link.

`GET /api/invitations/<token>` returns `200 { "email", "sso", "guest", "pageTitle" }` while the link works, without
using it up. `email` is the invited address, or `null` if anyone with the link may use it. `sso` is
`{ "label", "passwordLogin" }` or `null`. `guest` is `true` for someone invited on a page, whose title is `pageTitle`.
Then the person signs up in one of two ways:

- **With a password.** `POST /api/invitations/<token>/accept` with `{ "name", "email", "password", "locale"? }`: a name
  of 1 to 100 characters, the invited address and a password of 8 to 256 characters. It returns `200 { "user": User }`
  and the `nibloft_session` cookie. `emailVerified` is `true` with the mailed link and `false` with the copyable one.
- **With single sign-on.** Open `GET /api/auth/sso/start?invite=<token>` and follow the
  [redirects](SSO.md#sign-in-requests-and-redirects) with the same cookies. The invitation is only used if the provider
  gives the invited address, [verified](SSO.md#linking-existing-accounts). `emailVerified` is then `true` with either
  link, because the provider vouched for the address: it doesn't tell whether the mailbox is proven.

| Error of `POST …/accept` | Meaning |
| --- | --- |
| `400 invalid_input` | A field is missing or malformed. |
| `400 email_mismatch` | The invitation is for another address. |
| `403 sso_only` | This person has to use single sign-on. |
| `404 invalid_invitation` | The link is unknown, used, withdrawn or expired, or a guest can't be let in any more. `GET` answers the same. |
| `409 email_taken` | The address already has an account. |
| `429` | More than 10 requests a minute from one address. |

Except after a `404`, the link can be tried again. Signing in to an existing account with `?invite=` neither uses the
invitation nor proves the mailbox: [confirming the address](#confirming-an-e-mail-address) does.

Until it is used, the mailed link lets whoever has it sign up as the invited person: don't forward it, and keep it out
of logs. Nibloft leaves the token out of its own request log at each of these addresses. A proxy in front of it may log
the whole address, `?invite=` included.

### Confirming an e-mail address

An existing account confirms its current address, or moves to another one, with a message sent there. It needs e-mail to
be set up, the current password and a browser session, however that session was opened. Someone who signs in through
single sign-on can confirm the current address [without a password](#confirming-without-a-password).

1. `PATCH /api/auth/me` with the address to confirm:

   ```json
   { "email": "alice@example.test", "currentPassword": "…" }
   ```

   `200 { "user": User, "emailConfirmationPending": true }` means that the message was sent. Until step 3, `user` keeps
   its address and its `emailVerified`. Without `emailConfirmationPending`, nothing was sent. Either the current
   address is already proven, or it is marked verified and `currentPassword` was left out, or e-mail isn't set up. In
   that last case, a new address applies at once, unverified.
2. The message holds the link `<APP_URL>/confirm-email#<token>`, with a token like the one of a password reset. It lasts
   an hour and works once. Asking again replaces it, and changing the account's address or password ends it.
3. `POST /api/auth/confirm-email` with `{ "token" }`, from a browser session of the same account, returns
   `200 { "ok": true }`. The address is now the account's, with `emailVerified: true`, and its mailbox is proven.
   Sessions stay as they are.

| Error | Step | Meaning |
| --- | --- | --- |
| `400 invalid_input` | 1, 3 | A field has a wrong value. Step 1 also refuses unknown fields. |
| `400 bad_password` | 1 | The current password is wrong or missing. |
| `401 unauthorized` | 1, 3 | No browser session. |
| `404 invalid_link` | 3 | The token is unknown, used, replaced or too old, or another account asked for it. |
| `409 email_taken` | 1, 3 | Another account has the address. |
| `400 mail_secret`, `502 mail_failed` | 1 | The message couldn't be sent. Nothing changed. |
| `429` | 1, 3 | More than 10 requests a minute from one address, for each step. |

A device session can't do this. On an iPad, the person confirms in a browser signed in to the same account, and the
proof then counts for all of the account's sessions.

**An account made through single sign-on** has no password that its person knows, so it can't go through step 1. Its
mailbox is proven when it signs up with the [link mailed for its invitation](#accepting-an-account-invitation), or
afterwards [without a password](#confirming-without-a-password). Someone who does know their password can confirm even
while only single sign-on signs members in (`passwordLogin: false`).

The proof belongs to the address. It ends when the address changes, whoever changes it, and changing it back doesn't
restore it.

#### Confirming without a password

For an account with an SSO identity, a new sign-in at the provider stands in for the password. It never changes the
address: the message goes to the one the account has, whatever address the provider gives, and only following its link
proves the mailbox. **My account > Profile** and the team invitations do this in the web app. Send the same
`nibloft_session` cookie with every request, including the callback, and no `Authorization` header.

1. `GET /api/auth/sso/mailbox` returns `null` when SSO is off or the account has no SSO identity, and otherwise:

   ```json
   {
     "provider": { "label": "Example ID", "issuer": "https://id.example.test", "revision": "…" },
     "email": "alice@example.test",
     "verified": false,
     "mailEnabled": true,
     "linkSent": false
   }
   ```

   `verified` says whether the mailbox is proven, `mailEnabled` whether the server can send e-mail, and `linkSent`
   whether a link from step 3 still works.
2. `POST /api/auth/sso/mailbox/start` with `{ "revision" }`, the value just read, returns `200 { "url" }`: the provider's
   address to open, with `max_age=0`. The person has five minutes to come back. Starting again in the same browser
   session replaces its earlier request.
3. The provider sends the browser to the [callback](SSO.md#sign-in-requests-and-redirects), which sends the message and
   answers `302` to `/account/profile?confirmMailbox=1`. No cookie is set. Adding `&mailbox=<reason>`, it says why
   nothing was sent:

   | `mailbox` | Meaning |
   | --- | --- |
   | `failed` | Refused at the provider, not a fresh sign-in, another browser session, an answer used before, too late, or the settings, address or identity changed meanwhile. `auth_time` is checked [without tolerance](SSO.md#link-an-account-over-http). |
   | `other_identity` | The person signed in at the provider as someone else than the identity of this account. |
   | `mail_failed` | The message couldn't be sent. |

4. The message and `POST /api/auth/confirm-email` are the ones above, except that the link also ends when the account is
   disabled, and leaves a pending password reset as it is. An account has one pending link: a newer one, asked for in
   either way, replaces it.

| Error | Step | Meaning |
| --- | --- | --- |
| `400 invalid_input` | 2 | The revision is missing, or there are unknown fields. |
| `400 mail_off` | 2 | E-mail isn't set up on this server. |
| `401 unauthorized` | 1, 2 | No browser session. |
| `403 bad_origin` | 2 | The `Origin` is another site's. |
| `404 sso_off`, `409 sso_changed` | 2 | SSO is off, or its settings were saved since step 1. |
| `409 sso_not_linked` | 2 | The account has no SSO identity. |
| `409 mailbox_verified` | 2 | Nothing is left to confirm. |
| `429` | 2 | More than 10 requests a minute from one address, or 10 in 15 minutes for one account. |
| `502 sso_unreachable` | 2 | The provider's discovery failed. |

An app without a browser session opens `<APP_URL>/account/profile?confirmMailbox=1` in the system browser, where the
person signs in to the same account and goes on. The app reads its invitations again when they return.

### E-mail settings

`GET`, `PUT` and `DELETE /api/admin/mail` need an administrator's browser session (`401` without one, `403 forbidden`
for other accounts). The smallest body for SMTP is:

```http
PUT /api/admin/mail HTTP/1.1
Host: nibloft.example.test
Cookie: nibloft_session=…
Origin: https://nibloft.example.test
Content-Type: application/json

{"provider":"smtp","from":"Nibloft <nibloft@example.test>","smtp":{"host":"smtp.example.test"}}
```

```json
{
  "settings": {
    "provider": "smtp",
    "from": "Nibloft <nibloft@example.test>",
    "smtp": { "host": "smtp.example.test", "port": 587, "security": "starttls", "user": "" },
    "hasSecret": false
  }
}
```

| Field | Required | Value |
| --- | --- | --- |
| `provider` | yes | `"smtp"` or `"resend"`. |
| `from` | yes | The sender, 3 to 200 characters: an address, or `Name <address>`. The mail server decides whether it accepts it. |
| `smtp.host` | for SMTP | 1 to 200 characters. |
| `smtp.port` | no | 1 to 65535. Default 587, whatever `security` is. |
| `smtp.security` | no | `starttls` (default; sending fails if the server doesn't offer it), `tls` (encrypted from the start, usually port 465) or `none` (unencrypted: local relays and tests only). |
| `smtp.user` | no | Up to 200 characters. Empty, the default, means no authentication, and removes a saved password. |
| `smtp.password` | with a user | Up to 500 characters. Left out, the saved one is kept only for the same `host`, `port`, `security` and `user`. |
| `resendKey` | for Resend | Up to 500 characters. |

Each `PUT` replaces the settings, and an optional field left out goes back to its default. The secret is the
exception: left out or empty, the saved one is kept where it still belongs. For Resend, that is as long as `provider`
stays the same. For SMTP, `host`, `port`, `security` and `user` must also be the saved ones, counting the defaults of
fields left out: **with any of them changed, send the password again**, even if it is the same. Otherwise the answer
is `400 invalid_input` and the saved settings stay as they were. Changing only `from` needs no password. Neither does
a server without authentication, and changing `provider` removes the saved secret.

No answer ever holds the secret, only `hasSecret`. With a `user`, no password and none saved for SMTP, the settings
are saved with `hasSecret: false` and sending then fails. `GET` returns
`{ "settings": null }` before the first save, and `DELETE` turns e-mail off and returns `{ "ok": true }`.

Saving checks the fields only. It contacts no mail server and sends nothing. `POST /api/admin/mail/test` does **send a
real message**, to the signed-in administrator or to `{ "to": "…" }`. It returns `200 { "ok": true, "to" }` once the
provider has accepted it, `400 mail_off` without settings, `400 mail_secret` when the secret is missing or can't be
read, or `502 mail_failed` with the provider's reason. Its limit is 10 requests a minute per address.

To test an integration without real mail, use the [interoperability fixture](../apps/server/test/interop/README.md),
which keeps every message in a file, or point `smtp.host` and `smtp.port` at a mail catcher on the same machine with
`"security": "none"`.

On an iPad, an administrator's device session can also send the `PUT`, after approving that exact request in the
browser. A change that needs the password again is already refused when asking for the approval: see [step-up](../apps/server/src/mobile/parity/account-admin/README.md#step-up).

### Plugin administration

An administrator's session lists the installed plugins, and turns one on or off or changes its settings. A
[personal token](#tokens) can't.

`GET /api/admin/plugins` returns `200 { "plugins": [Plugin, …], "broken": […] }`. A `Plugin` has `id`, `name`, `version`,
`description`, `author`, `homepage`, `builtin`, `enabled`, `error` (why it didn't start, or `null`), `settings` (the
fields it declares) and `values`. A password in `values` is only ever `{ "set": true }` or `{ "set": false }`. `broken`
lists the folders that couldn't be read as a plugin.

`PATCH /api/admin/plugins/:id` changes one:

```json
{ "enabled": true, "values": { "dailyLimit": 20 } }
```

| Field | Meaning |
| --- | --- |
| `enabled` | Optional. Leave it out to keep the plugin as it is. |
| `values` | Optional. Values by setting key: a string of up to 5,000 characters, a number or `true`/`false`, as the setting's type asks. `null` goes back to the default, and clears a password. Keys left out keep their value. |

It returns `200 { "plugin": Plugin }`, and the plugin restarts with the new settings at once. One that doesn't start
still answers 200, with the reason in `error`. The activity log records the change as `settings.changed`, with the names
of the fields sent and no values. Teams can leave out plugins of their own in their [policy](#policy).

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | The body has another shape. |
| 400 | `invalid_setting` | The plugin has no such setting, or the value doesn't fit it. |
| 403 | `forbidden` | Not an administrator. |
| 404 | `not_found` | No such plugin. |
| 409 | `setting_managed` | The server's [AI provider](#the-assistant-through-the-provider) takes the place of this setting. |

On an iPad, an administrator's device session can list the plugins, and send the `PATCH` after approving that exact
request in the browser, as for the e-mail settings above.

## Desktop app sign-in

These two endpoints are the desktop app's sign-in through the system browser ([DESKTOP.md](DESKTOP.md#signing-in)),
not an API for scripts: they take no token, and both refuse requests from other sites (a cross-site `Origin`) and
anything but `Content-Type: application/json` (415). Each allows 30 requests a minute and answers with
`Cache-Control: no-store`.

- `POST /api/auth/desktop/authorize`: sent by the approval page (`/oauth/authorize?client_id=nibloft-desktop&…`)
  with the browser's own session cookie; API tokens, apps' OAuth tokens and iPad credentials are refused (401). Body:
  `clientId: "nibloft-desktop"`, `redirectUri`, `responseType: "code"`, `codeChallengeMethod: "S256"`,
  `codeChallenge`, `state`, `deviceName`, optional `platform` and `appVersion`, and `decision: "allow" | "deny"`.
  `redirectUri` must be exactly `http://127.0.0.1:<port>/callback` with a port from 1024 to 65535. The other fields
  follow the [iPad's approval request](mobile/sessions.md#browser-approval-request), which lists what differs. The
  answer is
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

## Team workspaces

| Operation | Browser session | Registered device session |
| --- | --- | --- |
| List my teams | `GET /api/auth/me/teams` | `GET /api/mobile/v1/account/teams` |
| Create a workspace in a team | `POST /api/teams/:teamId/workspaces` | `POST /api/teams/:teamId/workspaces` |

Use the instance's `nibloft_session` cookie in web, phone PWA and direct desktop. iPad and native phone clients use
the issuing instance's [device access bearer](mobile/sessions.md). Personal API tokens, third-party OAuth tokens
and machine keys cannot use these endpoints. Browser SSO requires a current sign-in proof. Responses carry
`Cache-Control: private, no-store`.

Discovery returns `200 { teams: [{ id, name, role, workspaceIds }] }`. Each row describes the caller's own
membership. Roles are `owner`, `admin` and `member`. Teams are ordered by join time then ID. Each `workspaceIds`
contains only explicitly team-owned, listed workspaces where the caller holds a current workspace role, in
creation order then ID. A team can appear with an empty list. Page-only shares and the hidden account space
are outside this list. Accounts with no memberships receive `{ "teams": [] }`. A browser guest receives
`404 not_found` and a device guest receives `403 guest_forbidden`.

Create online with `{ "name": "Research" }`. Names use the ordinary workspace rules and are trimmed to 1–100
characters. The request creates an empty workspace, records its team as policy owner and grants the creator a
direct workspace `owner` role in one transaction. Each team can own multiple workspaces. An enabled current
team owner or admin can create. A missing team, a team outside the caller's memberships or a membership without
creation rights returns the same `404 not_found`. Team roles grant no access to existing workspaces or pages.
Creation leaves the roster and invitation ETag at its current revision.

The response is `200 { teamId, workspace: { id, name, kind: "shared", role: "owner", icon: null } }`. Device
clients send the existing workspace-write headers `X-Nibloft-Generation` (current catalog incarnation) and
`Idempotency-Key` (lowercase UUIDv7). Retry a device request with the same headers and body. A successful replay
returns the original result while the workspace remains in the team and the caller has access. An unavailable
workspace returns `404 not_found`. Refresh browser discovery and the workspace list after a lost response before
attempting another create.
The ordinary `POST /api/workspaces` still creates a workspace with the usual account ownership fallback.
The team endpoint accepts a name only, and the upgrade preserves existing ownership and grants.

Workspace owners grant roles individually using `PUT /api/workspaces/:id/members`. Workspace role changes for a
new team workspace require the recipient to be an enabled, non-guest member of that team. The device workspace
member lookup returns only eligible team members. Direct page grants are available to active team members and to
guest accounts when the workspace's guest policy permits. Guest invites and shares give page access only. Instance
groups cannot grant workspace or page access in newly created team spaces. Attempts to grant an instance
group there return `404 not_found`. Share removal, page invitations, public links and public forms continue to use their
existing permission and policy checks. A page move carrying its existing grants and history can cross between
new workspaces in the same team. The server refuses moves across the new team workspace boundary with
`403 forbidden` after confirming the caller can edit both spaces.

A team's workspaces are created empty. No request assigns an existing workspace to a team. An empty workspace uses
no storage. Its team policy and the instance ceiling apply from creation, and
metered content in all its team-owned workspaces shares the same team storage pool, part of which can be
[set aside for individual members](#storage-allocations). See
[client policy discovery](CLIENT-POLICY.md) for refresh, revocation and older-client behavior.

### Team directory and group sharing

| Operation | Browser session | Registered device session |
| --- | --- | --- |
| Read the team share picker directory | `GET /api/teams/:teamId/directory` | `GET /api/mobile/v1/teams/:teamId/directory` |

Any active owner, admin or member of the exact team can read its directory. The response is
`200 { members: [{ id, name }], groups: [{ id, name }] }` with `Cache-Control: private, no-store`.
Both lists use case-insensitive name order, then ID. Members are enabled accounts with a current team
membership and a non-guest account role. Each list gives IDs for sharing and display names. An unavailable
team returns `404 not_found`. A browser guest receives the same response. A device guest receives
`403 guest_forbidden`. Use the session types described in [Team workspaces](#team-workspaces).

A workspace owner can find the picker context in `GET /api/workspaces/:id/members`. A full page sharer can
find it in `GET /api/pages/:id/shares`, including for a page-only grant. Responses include
`team: { id, grantsOnly }` when the caller can manage that resource's shares and is an active member of the
owning team. The hint is optional. Directory membership alone carries no share or content permissions.

Use the existing routes for group grants. They return `200 { ok: true }` and use the existing device write
receipts and expected-role checks.

| Operation | Route | Input |
| --- | --- | --- |
| Grant a workspace role | `PUT /api/workspaces/:id/groups` | `{ groupId, role }`, where `role` is `editor`, `commenter` or `viewer`. |
| Remove a workspace role | `DELETE /api/workspaces/:id/groups/:groupId` | Browser sends an empty body. |
| Grant a page role | `PUT /api/pages/:id/group-shares` | `{ groupId, role }`, where `role` is `full`, `editor`, `commenter` or `viewer`. |
| Remove a page role | `DELETE /api/pages/:id/group-shares/:groupId` | Browser sends an empty body. |

Workspace grants require a workspace owner. Page grants require `full` on the page and inherit within the
page's workspace. The workspace must belong to the same team as the group. In a team workspace, a group from
another team is indistinguishable from an absent group. With `grantsOnly: true`, use the team directory for
members and groups. Legacy team-owned workspaces with `grantsOnly: false` can still use their eligible instance
groups. Independent workspaces use the existing instance picker and instance groups. Policy-permitted guest
sharing still uses the guest invitation and direct-share routes.

### Browser administration of team groups

An active team owner or admin uses a cookie session under `/api/teams/:teamId`. See the [group route
table](#machine-team-groups) for the relative paths and payloads. The browser supports a conditional
`If-Match` on writes and returns the committed team `ETag`. Request a fresh list after an uncertain browser
write. Browser group management does not use machine write receipts.

## Team draft recovery

A former team member can ask a current team owner to authorize recovery of a specific batch of their own
pending edits. Nibloft keeps only authorization metadata. A decision grants no workspace or page permissions
and cannot authorize a download, export, content read, sync or replay. See the [client recovery rules](CLIENT-POLICY.md#team-draft-recovery).

Send JSON in the body of every request. Browser customers use `/api/auth/draft-recovery` and their live
`nibloft_session` cookie. Browser SSO also requires the current issuer and a valid sign-in bound.
Native apps use `/api/mobile/v1/account/draft-recovery` and a live access bearer from
that instance's [device session](mobile/sessions.md). Only member and administrator accounts can use these
routes. Native admission is scoped to the signed-in account. Same-origin mutation rules apply and all matched
responses, including errors, use `Cache-Control: private, no-store`. Keep the request fields out of URLs.

| POST suffix | JSON body | Success |
|---|---|---|
| `/scope` | `{ workspaceId }` | `200 { instanceId, teamId, workspaceId, scopeId }`. Establish this binding while the signed-in account belongs to the team and has the workspace's direct or group editor or owner role. The workspace must be explicitly owned by that team. |
| `/request` | `{ instanceId, teamId, workspaceId, scopeId, draftRef }` | `201 { requestId }` creates a pending request. A retry of the same draft tuple returns `200 { requestId }` with the original ID. |
| `/check` | Same body as `/request`. | `200 { state }`, where `state` is `pending`, `denied` or `approved`. An approved result is the live authorization for this draft reference. |

`scopeId` is a server-issued ID that binds the account, workspace, team and instance to the exact removal.
Keep all scope fields exactly as returned. Generate `draftRef` as a random lowercase UUIDv4 and assign it to
one immutable local draft or batch. Use the same ID for retries. Each subsequent batch needs its own reference
and decision. Send only these fields. The server stores a hash of the draft reference and accepts no draft
content, client-supplied claimant ID, title, explanation, page ID or per-item metadata.

Request and check are available only after the account's membership is removed. The same removal transaction
checks the account's workspace edit grant and binds qualifying scopes to the removal generation. Previous
removals and drafts with no scope established while editing was authorized have no recovery decision path.
Workspace deletion or ownership transfer closes the scope. Rejoining closes the removal, and a later removal
needs a new scope established while authorized. A server restore that rotates the sync incarnation invalidates
old scopes even when the stable instance ID is the same. Removing a member never deletes a local draft.

### Team owner decisions

These routes are browser-only and use the same browser prefix. The signed-in account must hold the current
`owner` role for the given team. Workspace ownership and team or instance administration carry no recovery
authority by themselves. Personal API tokens, OAuth tokens, native access bearers, and machine keys grant no
owner authority.

| POST suffix | JSON body | Success |
|---|---|---|
| `/review` | `{ teamId, after?, limit? }` | `200 { requests, next }`. Pending requests only. Each entry contains `requestId`, `accountId`, `accountName`, `workspaceId`, `workspaceName`, and `createdAt` (ISO 8601). The limit is 1–100 and defaults to 50. Pass `next` as `after` until it is null. |
| `/decide` | `{ teamId, requestId, decision }`, with `decision` set to `approved` or `denied`. | `200 { state }`. The first decision wins. The same current owner can retry the same decision while it remains valid. |

Decision and check revalidate the removal, exact scope and current workspace ownership. Check also revalidates
the approving owner's active account and team role. An approval invalidated by loss of the owner's role or
account eligibility stays invalid. Approval never happens automatically. Requests and decisions go into the
instance activity log as `team_draft_recovery.requested`, `team_draft_recovery.approved` or
`team_draft_recovery.denied`. They record the actor, team, workspace, claimant and server request ID.

`400 invalid_input` covers an invalid body. `404 not_found` covers missing, ineligible or stale scopes or
requests, including attempts to use another account's draft or administer a different team. A valid member
session receives the same response for an unknown workspace and an inaccessible workspace. The former member
has no list endpoint. `409 recovery_already_decided` means an existing decision won. Follow ordinary session,
origin and rate-limit errors, including the [mobile access contract](mobile/access.md#error-contract).
Timeouts and errors never authorize recovery. Repeat the online `/check` immediately before each local recovery
action. The result is not a transferable credential or an offline authorization deadline.

## Text inference

Set `AI_PROVIDER_ORIGIN` to an HTTPS origin and `AI_PROVIDER_CREDENTIAL` to its server bearer credential. Both
settings are required to enable these routes. The server uses the configured origin for every request and rejects
redirects. The built-in Assistant keeps its independent provider settings unless
[`AI_PROVIDER_ASSISTANT`](#the-assistant-through-the-provider) is `true`. Share selected text with the inference
service only after the person reviews the operation. A quote sends the text to the provider to estimate its bounds.

Web, phone PWA and direct desktop use `/api/ai/v1` with their signed-in instance cookie. iPad and future native
phones use `/api/mobile/v1/ai` with their current registered-device bearer. All four operations use POST with
`Content-Type: application/json` and return `Cache-Control: no-store`. Use a live member session with read access to
the requested page. Team-owned pages additionally require current membership in that team. The server derives the
owning account or team from the page's workspace and applies its effective AI policy. Legacy workspaces need an
identifiable owner. The request body limit is 64 KiB, and `input` is nonempty Unicode text of at most 8,192 UTF-8 bytes.

| Path | Request | Response |
| --- | --- | --- |
| `/models` | `{ resourceId }` | 200 `{ models }`, each with `id`, `mode`, `contextTokens`, `outputTokens`, `availability` and optional `customerRate`. |
| `/quotes` | `{ resourceId, model, input }` | 201 with `quoteId`, `model`, `confirmation`, `expiresAt` in Unix milliseconds, `inputTokenUpperBound`, `outputTokenLimit` and optional `maxCredits` and `customerRate`. |
| `/requests` | `{ resourceId, quoteId, confirmation, input }` | 200 with `quoteId` and `status`, plus `usage` when settled. The original successful confirmation can include `answer`. An immediate provider refusal can include `keyIssue`. Returns 202 with `status: "unresolved"` while the outcome is uncertain. |
| `/status` | `{ resourceId, quoteId }` | 200 with `quoteId`, `status` and settled `usage` when available. Returns 202 with `status: "unresolved"` while the outcome is uncertain. |

`resourceId` is the canonical page ID and `model` is the provider's discovery ID. Display the selected model and
mode, the bounds, and any supplied rate and maximum before asking for explicit confirmation. The provider may
publish `customerRate: { id, perMillion: { input, cachedInput, output } }` and a quoted maximum. Treat these
as provider display values. Use the returned `quoteId`, opaque `confirmation` and exact input after the user
confirms. A changed input, expired quote, changed session credential before confirmation, or changed grant requires
a fresh quote and a new confirmation. The grant is the person's own:
[what changes it](#what-changes-a-grant) leaves out other people and unrelated settings. Account and team policy ceilings count requests per UTC day. The server
commits the admission and quote ID in the same transaction before sending the request.

After a lost response or a 202, check the same quote's status with the originating live session. A registered
device can use the current bearer after refresh to recover that device session's receipt. If the bearer changes
during inference, the original call can fail authentication. Check `/status` with the current bearer to recover
the outcome. Status can be `quoted`, `settled`, `canceled` or `unresolved`. Send a new confirmation only when the
person authorizes a separate inference. Concurrent or repeated confirmations for the same quote share one
admission. An unresolved confirmation can survive server restart, and any later settlement is counted once in
the original admission period. `usage` includes `inputTokens`, `cachedInputTokens` (part of input) and
`outputTokens`. Only the initial confirmation response can carry text.
The receipt holds references, token bounds and normalized usage. The server keeps an unresolved receipt until
settlement and prunes expired quotes and old finished receipts during subsequent quoting.

Handle `401` as a session failure, `403 ai_off` as a policy refusal, `404` as an unavailable resource or quote,
`409 stale_quote` or `confirmation_mismatch` as requiring a new quote, and `429 daily_limit` as an exhausted
instance or owning-scope budget. A definitive provider refusal includes its allowlisted error code, and
`503 provider_unavailable` means discovery or quoting could not obtain a valid provider response. An uncertain
confirmation stays counted. A typed provider refusal before inference returns the daily slot. Keep 202 as a
pending state and check status after reconnect. The device clients use the same online permission and accounting
decisions, and can hide the feature when the routes are unavailable. This workflow requires no purchase controls.

### Provider HTTP integration

The instance sends POST JSON to the configured HTTPS origin. It sends its bearer in `Authorization`, the instance
ID in `X-AI-Instance`, and a short-lived opaque assertion in `X-AI-Actor`. The client receives neither credential.
The provider routes are `/v1/models`, `/v1/quotes`, `/v1/requests` and `/v1/status`. Their bodies and success
fields use the shapes above. The instance wraps the provider's exact input confirmation on the way to the client,
and forwards the original confirmation after verifying the exact input locally.

The provider reports discovery as 200 and a quote as 201. Model mode is `hosted` or `own-key`. Availability is
`available`, `missing`, `invalid`, `exhausted`, `removed` or `key-unavailable`. Provider status can be
`quoted`, `reserved`, `dispatched`, `ambiguous`, `settled` or `canceled`. A 200 with valid matching settled
usage or canceled status ends local recovery. Pending, missing or malformed evidence leaves a claimed request
unresolved. The instance bounds replies to 128 KiB and gives each call a 10-second network deadline. The provider
must enforce quote identity, expiry, confirmation, current grants and idempotent dispatch, with a durable status
lookup. Reusing the same quote for a status check must never start another inference.

Before using an assertion and again before dispatch or answer delivery, verify it through the
[machine callback](#provider-actor-verification). The provider must pin the instance's HTTPS origin and expected
instance ID when enrolling it. Use canonical identity mapping at the integration boundary if the same person or
owner spans multiple instance databases.

### The Assistant through the provider

With `AI_PROVIDER_ASSISTANT=true`, the built-in Assistant uses the same provider, credential, assertions and callback as
the text actions. It is off by default, and needs `AI_PROVIDER_ORIGIN` and `AI_PROVIDER_CREDENTIAL`. While it is on, the
Assistant's own service, key, model, address and guest settings are left out of Administration, and changing one returns
`409 setting_managed`. Saved values stay stored, unused, for a server that turns the mode off again. No error leads back
to them.

The provider implements two more things: a chat endpoint, and callbacks for as long as an answer is open.

#### `POST /v1/chat/completions`

The instance first calls `/v1/models` for the page, with an assertion of its own, to check the model, its availability
and the rate the person was shown. Then it sends one request:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <AI_PROVIDER_CREDENTIAL>` |
| `X-AI-Instance` | The instance ID |
| `X-AI-Actor` | A new assertion, used for this call only |
| `X-AI-Resource` | The page ID the assertion is bound to. Pass it as `resourceId` to the callback. |
| `Idempotency-Key` | A new lowercase UUID for each request a person makes. The same value is the `quoteId` for `/v1/status`. |
| `Accept` | `text/event-stream, application/json` |

The JSON body holds exactly `model`, `messages`, `max_tokens`, `stream: true` and
`stream_options: { "include_usage": true }`. `model` is an ID from `/v1/models` and must not be replaced by another.
`messages` have the role `system`, `user` or `assistant` and plain text as `content`. `max_tokens` is the limit the
person was shown: at most the model's `outputTokens`, and at most 8,000. The text can hold 30,000 characters of a page
and a conversation of 20 messages with up to 8,000 characters each. There is no quote and no separate confirmation: the
provider reserves the maximum, or refuses.

A successful reply is 200 with `Content-Type: text/event-stream`, in the format of OpenAI's chat completions:

- `choices[0].delta.content` carries text, and `finish_reason` says why it ended. `length` is shown as a cut answer and
  `content_filter` as a declined one.
- One event reports `usage` with `prompt_tokens`, `completion_tokens` and optionally
  `prompt_tokens_details.cached_tokens`. Cached tokens are part of the prompt tokens.
- `data: [DONE]` follows only once the request is settled. An answer without it is incomplete, whatever came before.
- An event with `error` instead of `[DONE]` ends an incomplete answer.

A refusal is any status from 400 up with `{ "error": { "message", "type", "code", "request_id" } }`. The instance reads
`code` and `request_id` only, and also accepts `request_id` beside `error`. `request_id` is present exactly when the
request was already on its way to the model. These codes have a text of their own: `insufficient-credits`, `budget`,
`request-rate`, `route-unavailable`, `disabled`, `key-invalid`, `key-exhausted`, `model-cap`, `too-large`, `not-found`,
`busy`, `duplicate-request` and `unresolved`. Any other code is shown as a general refusal. Messages from the provider
are never shown or logged. `duplicate-request` carries no `request_id`: the ID belongs to the first request.

The instance waits up to 2 minutes for the reply and for each next event, and up to 10 minutes for the whole answer. A
provider that needs longer to begin can send SSE comment lines, which count as a sign of life. When the person stops or
leaves, or their access ends, the instance closes the connection. That ends the text and says nothing about the charge.

#### Long answers and assertions

An assertion for a chat request stays verifiable while its call is open, for at most 10 minutes and never past the
session's own deadline. Each callback reads the session, page access, team membership, groups and policy again. Any
[change to the person's own grant](#what-changes-a-grant) since the start returns 404, and the provider must then stop
sending text. A change to a colleague's membership or to an unrelated setting doesn't. After any other failure of the callback
it may go on only until the last `expiresAt`. `expiresAt` in the reply is at most 45
seconds after `observedAt`, as for every other operation: verify again before that, for example every 10 seconds. The
assertion ends with its call. The instance also checks access itself, before the first text and at least every 5 seconds
while text arrives.

#### Counting and recovery

The instance stores the request ID with references, bounds and the admission time before it sends anything, and counts
the request in the same transaction: against the page owner's and the instance's `aiRequestsPerDay`, and against the
Assistant's own limit per person. It never repeats a request and never sends it under another ID.

| What the instance sees | What it does |
| --- | --- |
| `[DONE]` with usage within the bounds: `prompt_tokens` at most the model's `contextTokens`, `completion_tokens` at most `max_tokens`, cached tokens at most the prompt tokens | Adds the tokens once |
| A refusal without `request_id`, or no connection at all | Gives the request back |
| `duplicate-request`, a refusal with `request_id`, an `error` event, a cut stream, any other reply, `[DONE]` without valid usage, or a person who left | Asks `/v1/status` with a new assertion and the same ID |

`/v1/status` answers as it does for quotes. `settled` with valid usage adds the tokens once, `canceled` gives the request
back, and anything else leaves it counted. That includes a 404 for a request whose refusal was lost on the way: it was
never charged, but it uses up one of that day's requests. While the server runs it asks again after 5 seconds, 30 seconds and 3 minutes.
It also asks when the same session opens the Assistant on that page again, so that a restart loses nothing. Every
assertion needs the original session and current access to the page. If either is gone, the request stays counted.

#### Clients

The Assistant's routes are for browser sessions: web, phone PWA and direct desktop. API tokens, app tokens and devices
cannot use them. All of them name a page. Without one the server answers `400 page_required`, as the owner of the page is
charged. Guests are refused. So are people from outside the team that owns the page, and everyone on a page without an
identifiable owner (`404 not_found`).

| Path under `/api/plugins/assistant` | Request | Response |
| --- | --- | --- |
| `GET /info` | | `{ available, metered: true, configured, host, limit, used }` |
| `POST /models` | `{ pageId }` | `{ models }`, each with `id`, `mode`, `availability`, `outputLimit` and `rate: { id, input, cachedInput, output }` or `null` |
| `POST /run`, `POST /chat` | The usual fields, with `requestId`, `model`, `rateId` (or `null`) and `outputLimit` as shown to the person | `application/x-ndjson` |
| `POST /status` | `{ pageId, requestId }` | `{ status }`: `settled`, `canceled` or `unresolved` |

An answer is one JSON object per line: `{ "text" }` for each piece, then `{ "end": "complete" }` or
`{ "end": "incomplete", "code", "message", "status" }`. Without an `end` line the connection was lost and the answer is
incomplete. After a stop, a lost connection or a status from 500 up, ask `/status` with the same `requestId`. `404` there
means that this session has no such request on that page. A `requestId` that was used before returns
`409 duplicate-request`, and a rate that changed since it was shown `409 rate-changed`: nothing is sent in either case.
One person can have 5 answers open at a time.

## Machine API

The machine API lets integrations manage Nibloft accounts, teams and policy over HTTP. Establish the instance's
first administrator before exposing a new installation. Use HTTPS for remote connections and send
`Authorization: Bearer <secret>` on every machine call. Secrets start with `nmk_`. Browser sessions and personal,
app or device tokens are separate credentials. Machine keys grant access only to matching machine routes and
have no access to page content. Responses from matched machine and machine-key admin routes carry
`Cache-Control: no-store`. Use `Content-Type: application/json` when sending JSON.

### Discovery and instance identity

- `GET /api/health` is public and returns `200 { ok: true, version, sourceCodeUrl }`. This is a health check, so
  use authenticated discovery to verify machine API support.
- `GET /api/machine/v1/instance` returns `200 { api: { version: 1 }, instanceId, version, sourceCodeUrl, key }`
  with any valid machine key. `key` is the [metadata below](#machine-keys) for the caller. The numeric
  `api.version` identifies the machine contract. The string `version` identifies the running server, for example
  `0.2.0` or `0.2.0-dev`. Development installs without a package version may report `dev`.
- `instanceId` is a persisted string of 32 lowercase hexadecimal characters, shared with
  `GET /api/mobile/discovery` when mobile discovery is available. Bind to the expected ID and origin.
  A database copy that retains the same instance ID and key records also retains their binding.
  Discovery reports no deployment region. Verify deployment details separately.

### Machine keys

Key administration requires a live instance administrator's browser session cookie. The one exception is an
integration that may [make keys for the teams it created](#keys-for-a-team-you-created). For browser writes, send
the instance origin if sending an `Origin` header. The API returns `403 bad_origin` for untrusted write origins,
including on the machine routes.

| Request | Input and success response |
| --- | --- |
| `GET /api/admin/machine-keys` | `200 { keys: [Key, ...] }`, newest first by creation time and ID. |
| `POST /api/admin/machine-keys` | `{ name, scope, actions, expiresInDays? }` → `200 { key: Key, secret }`. |
| `POST /api/admin/machine-keys/:id/rotate` | `{ overlapMinutes?, expiresInDays? }` → `200 { key: Key, secret }`. |
| `DELETE /api/admin/machine-keys/:id` | `200 { key: Key }` with `status: "revoked"`. A missing or already revoked key returns 404. |
| `GET /api/admin/machine-keys/audit` | See [Audit](#audit). |
| `DELETE /api/machine/v1/key` | Any valid key can revoke itself. `204` with an empty body. Subsequent requests with that key, including retries of this call, return `401 machine_key_invalid`. |

For issue, supply a trimmed name of 1–100 characters and action names from the table below. Duplicate action names in
`actions` are returned once. The request `scope` is `{ "kind": "instance" }`, `{ "kind": "team", "id": "…" }`
or `{ "kind": "account", "id": "…" }`. Team and account IDs must be 1–64 characters and reference an existing
team or an active account. For a pending staged account, the admin API accepts account-scoped keys with
`policy:read`, `policy:write` or both, and dedicated keys with `accounts:identity-check` as the sole action.
Combining identity verification with another action for a staged account returns `404 not_found`.
`expiresInDays` is an integer from 1 to 3650, or `null` for no expiry. Omitting it also gives the new key no expiry.

`Key` is the same JSON object on all responses that carry key metadata. Here is a synthetic example.

```json
{
  "id": "1c35a1d0-0881-4bfd-af1f-09f9337a9536",
  "name": "Policy reader",
  "prefix": "nmk_xxxxxx",
  "scope": { "kind": "instance", "id": null },
  "actions": ["policy:read"],
  "status": "active",
  "createdBy": "04daf2f0-6239-46d4-8aa1-ed072e853315",
  "createdAt": "2026-01-05T12:00:00.000Z",
  "expiresAt": null,
  "revokedAt": null,
  "lastUsedAt": null,
  "rotatedFrom": null
}
```

`prefix` is the first 10 characters of the secret. The complete secret is returned only on issue and rotation.
Only its hash is stored. `status` is `active`, `expired` or `revoked` (which takes precedence over expiry).
A key made by another key also has [`issuedBy`](#when-the-key-that-made-them-ends).
The timestamps are ISO 8601 UTC strings when present. `lastUsedAt` is approximate, updated at most about once a
minute, and discovery may report the preceding value. `rotatedFrom` is the predecessor key ID or `null`.

Rotation creates a new key with the old name, scope and actions. Its lifetime comes from the rotation request.
The predecessor remains valid for up to `overlapMinutes`, bounded by its original expiry. The overlap is an
integer from 0 to 1440, defaults to 60, and 0 revokes the predecessor immediately. Rotation returns 404 if the
key is missing, revoked or expired, or its target is ineligible under the same rules as issuance. Admin issue, rotation
and revocation are recorded as `settings.changed` in the instance activity log.

Authentication checks the key's instance ID, expiry and revocation on every call. It also requires an active
administrator as issuer and a live scope target. A key may show `status: "active"` in the admin list while
these other checks deny use. The identity check reports an unavailable account target as `404 not_found`.
Issue a separate key per integration with the scopes and actions it needs.

| Action | Key scopes | Allows |
| --- | --- | --- |
| `accounts:read` | instance | List or read instance accounts and list pending account invitations. |
| `accounts:write` | instance | Create and activate staged members, create active members, invite by email, revoke invitations, disable and restore accounts. |
| `accounts:identity-check` | instance, account | Verify a supplied sign-in identity against a known account and the current SSO configuration. |
| `accounts:identity-confirm` | instance | Together with `accounts:write`, [set the sign-in identity of a new account](#create-an-account-with-a-confirmed-identity) and say that its address was confirmed. It allows nothing by itself. |
| `teams:write` | instance | Create a team. |
| `team-keys:write` | instance | [Make, list, rotate and revoke keys](#keys-for-a-team-you-created) for the teams that this key created, with any team action except backups. That includes approving new members and changing limits. |
| `members:read` | instance, team | List a team's members and pending invitations. |
| `members:match` | team | Together with `members:read`, tell [which waiting requests belong to the same account](#someone-who-waits-twice). This can reveal who accepted an invitation. It allows nothing by itself. |
| `members:write` | instance, team | Add members, change roles, remove members, create and revoke team invitations. It doesn't include [approving new members](#approval-of-new-members). |
| `groups:read` | team | List group names and assignments in the exact team. |
| `groups:write` | team | Create, rename and delete team groups and manage their assignments. |
| `policy:read` | instance, team, account | Read stored and effective policy. |
| `policy:write` | instance, team, account | Raise or lower limits and change feature switches within the key's scope, subject to instance ceilings. With a key of the exact team, also [approve new members](#approval-of-new-members). |
| `usage:read` | instance, team, account | Read storage, people and usage counters. |
| `backup:read` | instance, team, account | Read a backup job's status and evidence in the key's exact scope. |
| `backup:run` | instance, team, account | Submit a capture or isolated restore verification for a preconfigured destination in the key's exact scope. |
| `scoped-backups:run` | instance | [Back up any account or team](#one-key-for-all-accounts-and-teams) to its preconfigured destination, verify a restore in isolation, and read the status of those jobs. Nothing else, and not the backup of the instance. |
| `audit:read` | instance, team, account | Read machine activity for that resource. |
| `ai:verify-actor` | instance | Verify an active, page-bound assertion from the configured text inference adapter. |

An instance key reaches resources enabled for its actions. Group actions, approvals of new members and reading [who
waits twice](#someone-who-waits-twice) require an exact team key. `backup:read` and `backup:run` require the exact
scope, including for instance keys; `scoped-backups:run` is the only way for an instance key to back up accounts and
teams. A team or account key reaches only the exact team or account it was issued for, including when it holds
`policy:write`. Select `policy:write` explicitly when issuing a key, and `accounts:identity-confirm`, `members:match`,
`team-keys:write` and `scoped-backups:run` too: no other action includes them. Already-issued keys keep their actions,
including on rotation. Team and account roles do not grant these actions or the ability to issue machine keys.

`404 not_found` deliberately covers both missing and out-of-scope resources. A key missing an action receives
`403 machine_action_not_allowed` when authorization reaches an eligible resource. Keep the instance's returned
resource IDs. The machine API has no team list or team-detail route.

All paths below are relative to `/api/machine/v1` unless shown in full.

### Keys for a team you created

An integration that creates teams can also make the keys to manage them, so that nobody has to issue them by hand. It
needs an instance key with both `teams:write` and `team-keys:write`. No other action includes `team-keys:write`, and
rotation doesn't add it to an existing key. An administrator selects it when issuing a new one.

| Request | Input and success response |
| --- | --- |
| `GET /teams/:teamId/keys` | `200 { keys: [Key, ...] }`. The team's active keys that were made this way, newest first. |
| `POST /teams/:teamId/keys` | `{ name, actions, expiresInDays? }` → `201 { key: Key, secret }`. The key's scope is this team. |
| `POST /teams/:teamId/keys/:keyId/rotate` | `{ overlapMinutes?, expiresInDays? }` → `201 { key: Key, secret }`. The same rules as [rotation by an administrator](#machine-keys). |
| `DELETE /teams/:teamId/keys/:keyId` | `204` with an empty body. The key stops at once. |

All of them need `team-keys:write`, and both POSTs an `Idempotency-Key`. `name` and `expiresInDays` work as for
[keys that an administrator issues](#machine-keys).

- **Which teams:** only those created with `POST /teams` by this key, or by a key that it was [rotated](#machine-keys)
  from or to. Any other team answers `404 not_found`, like one that doesn't exist. That includes teams created before the
  server had this feature, because it didn't record who created them. An administrator can issue keys for those.
- **Which actions:** `members:read`, `members:match`, `members:write`, `groups:read`, `groups:write`, `policy:read`,
  `policy:write`, `usage:read` and `audit:read`. The new key can have actions that the key making it doesn't have.
  Anything else is `400 invalid_input`: backups, `team-keys:write`, and every action for the instance or accounts.
- **How many:** 10 active keys per team made this way. A replaced key counts until its overlap ends. One more is
  `409 team_key_limit`. Revoke a key first, or rotate with `overlapMinutes: 0`.

**Adding and approving members stay separate** if you make one key with `members:write` and another with `policy:write`,
and give them to different systems. See [Approval of new members](#approval-of-new-members). The key that makes them can
make either, so keep it away from both, for example in the job that sets up teams.

#### When the key that made them ends

A team key works as long as the key that made it. In `Key`, `issuedBy` has that key's ID. Keys issued by an
administrator don't have this field.

- **Rotated:** nothing changes for its team keys. They keep working, and the new key manages them. They depend on all the
  keys rotated from one another, and work while at least one of those does.
- **Revoked or expired:** if no other key of that rotation still works, all its team keys stop at once and for good. The
  administrator's list shows them as `revoked`, without a `revokedAt`.
- **Its administrator** is no longer an active administrator: its team keys stop with it, and work again if the
  administrator returns. If another administrator rotates the key, their account counts from then on.

**If a key with `team-keys:write` may have leaked, revoke it instead of rotating it.** Rotation keeps the team keys, also
those that somebody else made with it. A new key can't manage the teams of a revoked one, so an administrator has to
issue keys for them.

#### When the answer with a secret is lost

The secret is in the first answer only and is never stored. Send the same request again with the same `Idempotency-Key`
within 24 hours: the answer is the same `201` and `key`, with `"secret": null` and `Idempotent-Replayed: true`. No second
key is made. Revoke that key by its `id`, then make another with a new `Idempotency-Key`. If the lost answer was a
rotation, you can also rotate the new key once more. After 24 hours, or once you use a rotated key, look in
`GET /teams/:teamId/keys` first, because the same request would make another key.

#### Example

Create a team, with an instance key that has `teams:write` and `team-keys:write`:

```sh
API=https://nibloft.example.com/api/machine/v1
curl -X POST $API/teams -H "Authorization: Bearer $SETUP_KEY" -H "Idempotency-Key: customer-42-team" \
  -H "Content-Type: application/json" -d '{ "name": "Customer 42" }'
# 201 { "team": { "id": "team_a", … } }
```

Make its two keys, and store each `secret` where it is used:

```sh
curl -X POST $API/teams/team_a/keys -H "Authorization: Bearer $SETUP_KEY" -H "Idempotency-Key: customer-42-members" \
  -H "Content-Type: application/json" -d '{ "name": "Members", "actions": ["members:read", "members:write"] }'
curl -X POST $API/teams/team_a/keys -H "Authorization: Bearer $SETUP_KEY" -H "Idempotency-Key: customer-42-policy" \
  -H "Content-Type: application/json" \
  -d '{ "name": "Policy", "actions": ["policy:read", "policy:write", "usage:read"], "expiresInDays": 365 }'
# 201 { "key": { "id": "key_b", "issuedBy": "…", … }, "secret": "nmk_…" }
```

Use them:

```sh
curl $API/teams/team_a/members -H "Authorization: Bearer $MEMBERS_KEY"
curl -X PATCH $API/teams/team_a/policy -H "Authorization: Bearer $POLICY_KEY" -H 'If-Match: "0"' \
  -H "Content-Type: application/json" -d '{ "limits": { "activeMembers": 25 } }'
```

Replace one with an hour to switch over, and end one:

```sh
curl -X POST $API/teams/team_a/keys/key_b/rotate -H "Authorization: Bearer $SETUP_KEY" \
  -H "Idempotency-Key: customer-42-policy-2" -H "Content-Type: application/json" \
  -d '{ "overlapMinutes": 60, "expiresInDays": 365 }'
curl -X DELETE $API/teams/team_a/keys/key_b -H "Authorization: Bearer $SETUP_KEY"
```

### Policy

For `/instance`, `/teams/:teamId` and `/accounts/:accountId`:

| Request | Result |
| --- | --- |
| `GET …/policy` | `200 { revision, limits, features }` with `ETag: "<revision>"` for exactly that scope. An unset policy starts at revision 0 with empty objects. |
| `GET …/policy/effective` | `200 { revision, limits, features }` with the instance ceiling applied. No ETag or instance revision is returned. |
| `PATCH …/policy` | Send a strong `If-Match: "<revision>"` and `{ limits?, features?, reason? }`. Team patches also accept `pluginAllowlist`. Success returns 200 with the new stored policy and ETag. |

The allowed keys within each object are listed below. The objects themselves must be JSON objects if supplied.
Omit a property to preserve it and send `null` on a property to remove it. Unknown keys are rejected.

| Object | Property names | Accepted values |
| --- | --- | --- |
| `limits` | `storageBytes`, `historyDays`, `apiCallsPerMinute`, `mcpCallsPerMinute`, `aiRequestsPerDay`, and on teams `activeMembers` | Integer 0–9,007,199,254,740,991 or `null`. Zero is a configured value. |
| `features` | `publicLinks`, `publicForms`, `guests`, `api`, `mcp`, `ai`, `plugins`, `personalBackups`, and on teams `memberApproval` | Boolean or `null`. |

`limits.activeMembers` is the most active members a team may have. It belongs to team policies only: sending it, even
as `null`, in an instance or account patch returns `400 invalid_input`. There is no limit unless one is set. See
[Member limit](#member-limit).

`features.memberApproval: true` asks for an approval before anyone becomes active in the team. It belongs to team
policies only in the same way, and is off unless set. See [Approval of new members](#approval-of-new-members).

Team policies accept an optional top-level `pluginAllowlist` array of distinct installed manifest IDs. The
array replaces the previous list in full. An empty array disallows every plugin on that team's resources.
Use `null` to inherit instance availability and omit the field to preserve the stored list. Invalid,
duplicate or uninstalled IDs and use of the field on instance or account patches return `400 invalid_input`.
Installed plugins can be listed by an instance administrator under [`GET /api/admin/plugins`](#plugin-administration).
Stored and effective team responses include the sorted array when configured and omit the field when
inherited. The other policy responses keep their original shape. An applicable `features.plugins: false`
wins over the list, and every listed plugin still needs to be enabled and available on the instance.

`reason` is an optional string. Only the first 200 characters appear in the write's audit details. Use a short
operational reason and keep credentials and personal information out of it.

The effective endpoint uses the lower configured limit and any applicable `false` for each switch. The
`revision` always belongs to the requested scope. Changing instance policy can change a team's or account's
effective values without changing its revision. Absent fields leave the server's baseline settings in effect.
Feature permissions and configuration still apply. The effective machine response does not incorporate the
separate instance-wide guest setting. [Client policy discovery](CLIENT-POLICY.md) includes that setting.
`personalBackups` applies to account backup jobs. An instance, account or current team membership policy that
sets it to `false` blocks the account's backup work.
`historyDays` feeds the [history-retention review](HISTORY-RETENTION.md). The review uses at least one day and
requires separate approval before deleting older history.

`If-Match` must be a single quoted decimal with 1–16 digits representing a safe integer. Missing is
`428 precondition_required`, malformed (including a weak tag or `*`) is `400 invalid_if_match`, and stale is
`412 policy_revision_conflict` with the current stored `revision` in the body. A patch with no settings checks
the revision and leaves it unchanged. A patch with a limit, feature switch or allowlist increments it even when
the resulting setting is identical. An allowlist patch uses the same scoped policy authority and idempotency
receipt as other settings and records `pluginAllowlistChanged: true` in the write audit. A committed change
to the guest denial revalidates affected browser guest connections.

```http
PATCH /api/machine/v1/teams/team_a/policy HTTP/1.1
Authorization: Bearer <machine-key>
Content-Type: application/json
If-Match: "0"
Idempotency-Key: team-a-policy-1

{"limits":{"storageBytes":10485760},"features":{"publicLinks":false},"reason":"Set team allowance"}
```

```http
HTTP/1.1 200 OK
ETag: "1"
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"revision":1,"limits":{"storageBytes":10485760},"features":{"publicLinks":false}}
```

### Usage

`GET …/usage?period=YYYY-MM` works under the same three resource paths. It returns 200 with the chosen
`period` (month 01–12, current UTC month by default) and the fields in this synthetic account report.

```json
{
  "period": "2026-01",
  "storage": { "usedBytes": 2048, "reservedBytes": 1024 },
  "teams": { "total": 1 },
  "api": { "calls": 8, "machineCalls": 3 },
  "mcp": { "calls": 2 },
  "ai": { "requests": 1, "inputTokens": 120, "outputTokens": 32 }
}
```

| Scope | People fields |
| --- | --- |
| Instance | `accounts: { total, active, disabled, admins, guests, pendingInvitations }` and `teams: { total }`. `active` counts enabled accounts, `admins` counts enabled administrators, `guests` counts all guest accounts, and `pendingInvitations` includes unused, unexpired page invitations. |
| Team | `members: { total, owners, admins, members, pendingInvitations }` in place of `teams`. Roles count membership rows, including disabled accounts. |
| Account | `teams: { total }` counts the account's memberships. |

Storage and people are current snapshots, even for a past month. Storage includes metered bytes assigned to the
resource and current reservations. `api.calls` and `mcp.calls` are admitted personal or app token usage for the
month. These count against the instance and the distinct owners of the token's spaces, falling back to the
token holder's account when no owners resolve. Ordinary user-session requests do not consume those counters.
AI requests are counted for the instance and page's workspace owner (or the user account in the built-in
Assistant without a page owner) when reserved. Verified pre-inference refusals release the reservation.
Token totals reflect verified model usage. Unrecorded monthly counters are zero.

`api.machineCalls` counts separately after responses, including authenticated refusals and replays. The
instance sums all machine calls. A scoped report counts calls attributed to that resource using the same scope
rules as the [audit log](#audit). The current response's call is excluded from its own report.

### Storage allocations

A team administrator's integration can set aside part of the team's storage for individual members. Allocations
are optional and off until the first one is set. They divide the team's one storage pool and never add to it: a
200 GB pool cannot hold two allocations of 150 GB.

| Request | Permission | Result |
| --- | --- | --- |
| `GET /teams/:teamId/storage-allocations` | `policy:read` | `200 { revision, allocations: [{ accountId, bytes }, ...] }` with `ETag: "<revision>"`, sorted by account ID. Revision 0 and an empty list before the first allocation. |
| `PATCH /teams/:teamId/storage-allocations` | `policy:write` | Send a strong `If-Match: "<revision>"` and `{ allocations: { "<accountId>": bytes \| null }, reason? }`. Success returns 200 with the new list and ETag. |
| `GET /teams/:teamId/storage-usage` | `usage:read` | `200 { pool, members }`, described below. |

A patch names up to 1,000 members. Bytes are integers from 0 to 9,007,199,254,740,991, and `null` removes an
allocation. Members left out keep theirs. The whole patch applies or none of it does. `If-Match` follows the
[policy](#policy) rules, and `Idempotency-Key` is optional. Treat the revision as an opaque value that is only
compared for equality: one patch that changes several members at once can advance it by more than one, and a patch
that changes nothing leaves it as it was. It also advances when an allocation ends because its member left, so read
the list again after a conflict. `reason` and the changed account IDs with their bytes appear in the audit details.

| Error | Meaning |
| --- | --- |
| `412 storage_allocation_revision_conflict` | The allocations changed since they were read. The body has the current `revision`. |
| `409 storage_allocation_not_member` | The account in `accountId` is not a member of this team. |
| `409 storage_pool_required` | Setting or raising an allocation needs a `storageBytes` limit on the team's policy. |
| `409 storage_allocations_exceed_pool` | Stored bytes, reservations and all unused allocations (`requiredBytes`) would not fit in the pool (`poolBytes`). |

Lowering or removing an allocation is always possible, even below what the member already uses. It frees no stored
bytes. The pool is the lower of the team's and the instance's `storageBytes`. It can be lowered below what has been
allocated. Nothing is deleted, and writes that need more space are refused until enough is free.

With at least one allocation in a team:

- A member with an allocation can use up to that amount. Their files use the allocation first and count once in
  the pool.
- Everyone else, including guests, shares what is neither used nor set aside. They cannot use up another member's
  unused allocation.
- A write over either limit gets the usual `413 storage_limit`, with a
  [`reason`](CLIENT-POLICY.md#why-storage-was-refused) that tells the two apart where the caller may know it.
  Reading, editing text, exporting and removing content continue to work.
- Members see their own allocation and what they can still add in the
  [workspace's client policy](CLIENT-POLICY.md#your-part-of-a-teams-storage), without anyone else's figures.

Bytes count for the member who added the file or created the drawing, in any workspace the team owns. Sharing or
moving a page, or editing someone else's drawing, does not change that. Files from guests, former members and
unknown authors, and files added before a member last joined, count in the pool only. When a member leaves, their
allocation ends, its unused part becomes available to the team and their files stay counted in the pool. Adding
the account back starts a new membership without an allocation or its earlier files. Disabling an account doesn't end
its membership: the allocation stays set aside until the member is removed or the allocation is. Personal workspaces
and other teams are unaffected.

Pages moved into a team's workspace from outside bring all their files and drawings at once. The whole move is refused
with `413 storage_limit` when the pool has no room for them, when a member's files would exceed that member's allocation
or when the rest would use space set aside for others. Whoever moves the page, the files count for the people who added
them. An ordinary upload still in progress when its page moves gets `404 not_found` and can be sent again. An iPad upload
is checked against the new workspace before it is published.

```json
{
  "pool": { "limitBytes": 10485760, "usedBytes": 3145728, "reservedBytes": 0, "unusedAllocatedBytes": 3145728, "unassignedBytes": 4194304 },
  "members": [
    { "accountId": "account_a", "allocationBytes": 5242880, "usedBytes": 2097152, "reservedBytes": 0, "unusedAllocatedBytes": 3145728 },
    { "accountId": "account_b", "allocationBytes": null, "usedBytes": 1048576, "reservedBytes": 0, "unusedAllocatedBytes": 0 }
  ]
}
```

`unassignedBytes` is what members without an allocation can still add and what can still be allocated.
`limitBytes` and `unassignedBytes` are `null` when the team has no `storageBytes` limit. Member totals can add up to
less than the pool's, because some files count in the pool only. `reservedBytes` covers uploads in progress.

A team without a `storageBytes` limit keeps the allocations it has. Each still limits its member, but no space can be
set aside until the team has a limit again. If the instance limit is also shared with other accounts or teams, their
use can leave less room than a team's allocations suggest.

### Accounts and invitations

These endpoints require instance keys. Account records have `id, name, email, role, disabled, createdAt`.
Account `role` is `admin`, `member` or `guest`. Dates are ISO 8601 UTC strings.

| Request | Input and success response |
| --- | --- |
| `GET /accounts?limit=&after=` | `200 { accounts: [Account, ...], next }`. Oldest first by creation time then ID. `limit` is an integer from 1 to 200 (default 100). Pass `next` as the opaque `after` value (up to 200 characters) until it is `null`. |
| `GET /accounts/:accountId` | `200 { account: Account }`. |
| `POST /accounts` | `{ name, email, locale? }` → `201 { account: { id, role, disabled, createdAt }, activation: "password_reset" }`. Optionally with a [confirmed identity](#create-an-account-with-a-confirmed-identity). |
| `GET /accounts/invitations` | `200 { invitations: [{ id, email, role, status: "pending", createdAt, expiresAt }, ...] }`. Lists unused, unexpired instance account invitations, oldest first. |
| `POST /accounts/invitations` | `{ email, role? }`, with `role` defaulting to and only accepting `"member"` → `201 { id, email, role, status: "pending", expiresAt }`. |
| `DELETE /accounts/invitations/:invitationId` | `204` with an empty body. Missing, used, expired or page invitations return 404. |
| `POST /accounts/:accountId/disable` or `…/restore` | `200 { account: Account }`, including when the account is already in the requested state. Administrators return `403 machine_admin_protected`. A restore adds `waitingTeamIds` when a team that is full now [keeps the person waiting](#member-limit). |

Direct creation trims the name (1–100 characters) and trims and lowercases the validated email (up to 254
characters). `locale` defaults to `en` and also accepts `fr`, `de`, `es` and `it`. The new member has a
private account space and a starter Personal space, an unverified email, and no linked sign-in identity, unless
the request gives a [confirmed identity](#create-an-account-with-a-confirmed-identity).
An existing address, including a disabled or unverified account, returns `409 email_taken`. An unexpired,
unused invitation addressed to that email returns `409 invitation_pending`. Team invitations are unaffected.

Direct creation sends no email and returns no credential or session. The person uses **Forgot password** on
the instance web sign-in screen and follows the one-hour, single-use link mailed to them to set a password.
Email verification remains a separate account action. Activation needs a reachable `APP_URL` and working
mail. New creation returns `409 mail_unavailable` or `409 sso_only` when mail is disabled or member password
sign-in is unavailable, respectively. If delivery fails after creation, the person can request another reset
when mail is working again. Keep reset URLs out of access logs.

An account invitation expires after seven days. Send a valid address of up to 254 characters without surrounding
whitespace. The server stores it in lowercase. The API sends an email link on initial creation, and the recipient
[accepts it](#accepting-an-account-invitation) with a password they choose or through single sign-on. The API
returns only invitation metadata. An existing account
returns `409 email_taken`, and disabled mail returns `409 mail_unavailable`. A `201` confirms the invitation
record was created, regardless of mail delivery: the email can arrive after the `201`, or not at all, and the answer
doesn't tell. An idempotent replay does not resend mail.

Disabling an account ends its browser and device sessions and pending sign-in challenges and triggers an
access recheck for live editing. Personal and app tokens are refused while the account is disabled. Restore
allows new sign-ins and may allow still-valid tokens again. It does not restore ended sessions.

### Stage a member until account policy is applied

Both writes require a machine key with exact instance scope and `accounts:write`, plus an `Idempotency-Key`.
Use the distinct staging route when access must wait for policy. Older servers return 404 for this route.
Treat that response as an unavailable capability and stop provisioning.

1. `POST /accounts/staged` with `{ name, email, locale? }` creates a disabled member and its spaces in one
   transaction. It uses the same input validation, uniqueness, pending invitation and recovery prerequisites
   as `POST /accounts`. Success returns `201` with the following shape. Keep `account.id` for the policy and
   activation requests.

   ```json
   {
     "account": { "id": "account-id", "role": "member", "disabled": true, "createdAt": "2026-01-05T12:00:00.000Z" },
     "activation": "pending"
   }
   ```

2. Read and apply settings at `/accounts/:accountId/policy` using keys with `policy:read` and `policy:write`
   respectively. Instance keys with those actions work, and administrators can also issue policy-only keys
   scoped to the staged account. The policy PATCH uses its normal `If-Match` header. Review the saved policy
   and retain its account `revision`. A reason-only or empty patch on an unset policy leaves it at revision 0.

3. `POST /accounts/:accountId/activate` with `{ "policyRevision": 1 }`, substituting the reviewed revision as a
   nonnegative safe integer. The server requires a committed, positive account policy revision and checks it
   in the same transaction that enables the member. Instance policy still applies through the usual ceilings.
   The activation check uses the account revision. Success returns `200` with the following shape.

   ```json
   { "account": { "id": "account-id", "disabled": false }, "activation": "password_reset", "policyRevision": 1 }
   ```

Staging and activation send no mail and issue no credentials. Password recovery, browser sign-in and device
sign-in stay blocked while staged, including after a restart. Unless the account was staged with an identity,
activation checks again that mail is configured and member password sign-in is allowed. After activation, the person uses **Forgot password** as with direct
creation. Email verification remains separate.

An explicit disable of a staged member cancels activation even if the account was already disabled. An
administrative change to its role or email, or a SCIM change to its account identity, also cancels it. A staged
or cancelled account cannot be enabled through ordinary restore, Administration or SCIM. Activation applies
only to the staged member at the supplied ID. Once activated, ordinary administrative disable and restore
work as usual. A later disable invalidates any activation receipt, including after ordinary restore.
After cancellation, the account-scoped keys for the staged member lose discovery access and cannot be rotated.
An administrator can still revoke them.

A staging retry with the same machine key, request and idempotency key returns its original creation receipt.
For activation, a matching receipt is replayed only while the activation still stands and the same reviewed
account revision is current. The revision is part of the idempotency fingerprint through the JSON body. A new
idempotency key cannot activate an already-enabled member. If an activation result is uncertain beyond the
receipt window, reconcile the account and its policy before proceeding.

| Activation refusal | Meaning |
| --- | --- |
| `404 not_found` | The account is missing, or the key is outside the instance scope. |
| `409 account_policy_required` | This staged account has no committed positive policy revision. |
| `409 account_activation_unavailable` | The account cannot be activated or the prior activation can no longer be replayed. |
| `409 mail_unavailable` or `409 sso_only` | The password recovery prerequisites are unavailable. |
| `409 account_identity_mismatch` or `409 identity_provider_mismatch` | See [confirmed identities](#create-an-account-with-a-confirmed-identity). |
| `412 policy_revision_conflict` | The supplied revision is stale. The body includes the current `revision`. |
| `422 idempotency_key_reused` | The key already has a receipt for a different request. |
| `428 idempotency_key_required` | The request omitted its idempotency key. |

### Create an account with a confirmed identity

An integration that runs the instance's identity provider, or manages people there, can create an account that signs
in through it from the start: no password, no e-mail and no [link step](SSO.md#link-your-local-account), also with
strict linking. The server doesn't ask the provider whether the identity is right. It takes the integration's word, so
a wrong subject gives the account to someone else.

**Who may do it.** An instance key with `accounts:write` and `accounts:identity-confirm`. An administrator has to select
the second action when issuing the key. No key issued earlier has it, and rotating one doesn't add it.

**Is it supported?** Read `key.actions` from [`GET /instance`](#discovery-and-instance-identity). If it holds
`accounts:identity-confirm`, the server supports the fields below. A server without them can't issue such a key and
answers `400 invalid_input` to the fields, without creating anything.

`POST /accounts` and `POST /accounts/staged` take two more fields:

```json
{
  "name": "Alice",
  "email": "alice@example.test",
  "identity": {
    "issuer": "https://id.example.test",
    "subject": "example-subject",
    "clientId": "nibloft-client"
  },
  "emailConfirmed": true
}
```

- `identity` has the three values of the [identity check](#verify-an-accounts-sign-in-identity), under the same rules.
  Issuer and client have to be those of the provider set now. Send the issuer exactly as the provider advertises it and
  puts it in its ID tokens, including a final slash: with the other spelling the account is created, but its person
  can't sign in.
- `emailConfirmed: true` says that you confirmed that the address belongs to this person. The address then counts as
  verified. Left out or `false`, it stays unverified, and the identity works all the same. The field is only accepted
  with `identity`. It doesn't replace the proof that [team invitations](#accepting-team-invitations) need: for those,
  the person still [confirms the address](#confirming-without-a-password).

`POST /accounts` answers as usual, with `activation: "sso"`: the person signs in through the provider. A staged account
still answers `activation: "pending"` and can't sign in anywhere until it is activated. Neither request needs e-mail to
be set up or passwords to be allowed for members.

**Activation** repeats the same identity, with a key that holds both actions:

```json
{ "policyRevision": 1, "identity": { "issuer": "…", "subject": "…", "clientId": "…" } }
```

The answer has `activation: "sso"`. The identity has to be the staged one, and its issuer and client those of the
provider set at that moment. If the provider or the client changed since staging, activation is refused and the account
stays closed. Set the old provider again to go on, or have an administrator
[delete the staged account](#deleting-an-account) and stage it anew.
If only the client changed and the subject is the same there, repeat the identity with the new client ID.

| Error | Meaning |
| --- | --- |
| `400 invalid_input` | A field is missing, malformed or unknown, `emailConfirmed` came without `identity`, or the subject can't be one: blank, or with Entra not a lowercase object ID. |
| `403 machine_action_not_allowed` | The key lacks one of the two actions. |
| `409 email_taken`, `409 invitation_pending` | As without an identity. An existing account is never linked or changed. |
| `409 identity_taken` | Another account has this identity, active or not. |
| `409 identity_provider_mismatch` | Issuer or client aren't those of the provider set now, or SSO is off. |
| `409 account_identity_mismatch` | Only at activation: the identity isn't the staged one, is missing, or the account was staged without one. |

After any refusal, nothing was created or changed. Retries work as for the requests without an identity. The machine
activity log has `identity: true` and `emailConfirmed` in the details of the new account, never the subject or the
address.

### Verify an account's sign-in identity

In **Administration › Machine keys**, explicitly select `accounts:identity-check` when issuing a key.
Choose account scope for a single known account. An instance key can check any account on that instance.
Team keys cannot receive this action, and existing keys retain their original actions when rotated.

For a pending [staged member](#stage-a-member-until-account-policy-is-applied), use
`POST /api/admin/machine-keys` with an administrator's browser session, that exact account scope and
`actions: ["accounts:identity-check"]`. Use the returned bearer with `GET /api/machine/v1/instance` to verify
the instance ID, key ID, account scope and sole action before activating the account. The same key works
after activation, subject to normal issuer, expiry and revocation checks. The identity endpoint returns
`404 not_found` while the account is staged. A match requires activation and a confirmed SSO binding.

Send the known local account ID in the path. Get the issuer and subject from an identity independently
verified by the caller for this instance's OIDC application. Send that application's client ID and keep
all three values in the JSON body.

```http
POST /api/machine/v1/accounts/account-id/identity-check HTTP/1.1
Host: nibloft.example.test
Authorization: Bearer nmk_…
Content-Type: application/json

{"issuer":"https://identity.example.test","subject":"example-subject","clientId":"instance-client-id"}
```

The body accepts exactly these three nonempty strings, up to 301, 255 and 300 characters respectively.
Requests with query parameters return `400 invalid_input` after action authorization.
The issuer and subject must match the confirmed binding exactly, including case and any advertised issuer
trailing slash. For Microsoft Entra, send the canonical tenant v2 issuer and lowercase directory object ID
(`oid`) used by Nibloft for the binding. The client ID must match the current instance settings exactly.
The binding itself stores issuer and subject. Use the subject for the instance's OIDC application when a
provider issues different subjects for different clients.

`200 { "matched": true }` confirms the binding for that active, SSO-eligible account under the current
configuration. Mismatches, missing or out-of-scope accounts, disabled accounts, guests when guest sign-in
is disabled, legacy subjects without a confirmed binding, and absent or stale provider configurations
all return `404 { "error": "not_found", "message": "…" }`. The supplied issuer and client must match
the replacement configuration after a provider or client change. An invalid, expired or revoked key still
returns 401. A valid in-scope key without the explicit action returns 403 before checking the account.

The check verifies a stored binding. It does not authenticate the person, contact the provider, link
accounts, establish ownership from an email address, or issue a session. Both successes and refusals use
`Cache-Control: no-store`. The check ignores `Idempotency-Key` and evaluates current state on every call.
Machine activity records the action and status without the supplied identity values or request body.

### Teams and membership

| Request | Input and success response |
| --- | --- |
| `POST /teams` | `{ name, ownerId? }` → `201 { team: { id, name, createdAt } }`. Name is trimmed to 1–100 characters. `ownerId`, if supplied, is a 1–64 character ID of an enabled account with a non-guest role. |
| `GET /teams/:teamId/members` | `200 { members: [{ accountId, name, email, disabled, role, joinedAt }, ...] }`. Sorted by join time then account ID. Roles are `owner`, `admin` and `member`. A member who [waits for a place](#member-limit) also has `waiting: true`. |
| `GET /teams/:teamId/member-capacity` | `200 { limit, active, available, waiting }`. See [Member limit](#member-limit). With `?view=overlaps`, also [who waits twice](#someone-who-waits-twice). |
| `PUT /teams/:teamId/members/:accountId` | `{ role: "admin" \| "member" }` → `201` for an addition or `200` for an update, with `{ member: { accountId, name, email, role } }`. In a full team, or one that [approves new members](#approval-of-new-members), `409 team_member_limit` for someone who isn't active yet. |
| `POST /teams/:teamId/members/:accountId/activate` | `{ waitingId }` → `200 { member: { accountId, name, email, role } }`. Gives a free place to one waiting request. |
| `GET`, `POST /teams/:teamId/member-approvals`, `GET`, `DELETE …/:approvalId` and `POST …/evidence` | See [Approval of new members](#approval-of-new-members). |
| `DELETE /teams/:teamId/members/:accountId` | `204` with an empty body. Without a membership, withdraws the account's waiting addition. If there is neither, 404. |
| `GET /teams/:teamId/invitations` | `200 { invitations: [{ id, email, role, status: "pending", createdAt, expiresAt }, ...] }`. Unexpired pending records, oldest first by creation time and ID. |
| `POST /teams/:teamId/invitations` | `{ email, role? }` → `201 { id, email, role, status: "pending", expiresAt }`. If the address already has an unexpired pending record, updates its role and returns 200 with the same ID and expiry. A [member who proved the address](#invitations-of-people-who-already-joined) returns `409 already_member`. |
| `DELETE /teams/:teamId/invitations/:invitationId` | `204` with an empty body. An absent, expired, non-pending or other team's invitation returns 404. |

These reads return a strong, opaque team `ETag` of the form `"team-<32 lowercase hexadecimal digits>"`. The
roster, its reconciliation view, the pending invitation list, the member capacity and the approvals share one revision.
When combining separate reads,
use the results only if their ETags match. Otherwise, read again. They represent the same snapshot at the matching
revision. The tag is scoped to the team. Membership changes, relevant account-profile changes and changes to the
pending set, including expiry and acceptance, advance the revision. So do changes to the member limit, to who waits
for a place, and to approvals and whether the team asks for them. A restore that changes the
[sync incarnation](DEPLOYMENT.md#restoring-sync-generations) changes the revision of every team.

Send the exact team ETag as `If-Match` on member PUT and DELETE and invitation POST and DELETE. A single strong
team tag is accepted. A malformed tag, list, wildcard or weak tag returns `400 invalid_if_match`. A stale tag
returns `412 team_revision_conflict` without applying the mutation. Fetch the current state and review the change
before retrying. Existing clients can omit `If-Match` for an unconditional write, except for activation and
approvals. Successful team creation and
membership or invitation writes return the committed team ETag, including on 204 responses. Idempotent replay
returns the original response and ETag, which may be older than the current revision. A write that leaves the
team state identical can return the same tag.

`GET /teams/:teamId/members?view=reconciliation` returns a projection without names or email addresses.

| Collection | Fields |
| --- | --- |
| `members` | `accountId`, `episodeId`, `role`, `joinedAt`, `status`. `active` means enabled, non-guest and with a place in the team. `waiting` means enabled and non-guest but [without a place](#member-limit). `disabled` takes precedence over `guest` if both apply, and both over `waiting`. Sorted by join time then account ID. |
| `removals` | `accountId`, `episodeId`, `joinedAt`, `removedAt`. Sorted by removal time then episode ID. |

`episodeId` is opaque and identifies one uninterrupted membership. Changing a role or disabling an account
preserves the episode. A remove and rejoin creates a new episode even in the same millisecond. Capture each
episode by ID and use its UTC timestamps for display or reconciliation. Account deletion closes any live episode
and leaves its opaque account ID and timestamps in the team's evidence. Deleting the team, which only happens when an
administrator [deletes the account](#deleting-an-account) of the last person in it, removes its evidence.
Upgrade assigns episodes to existing memberships with their original join times. Removals from before the upgrade
are outside this history. A roster status change is distinct from a membership removal.

Team owners are set at team creation. Changing or removing one returns `409 team_owner_protected`. The role only moves
when an administrator [deletes the account](#deleting-an-account) of a team's only owner and names the next one.
Guests and disabled accounts cannot join or become owners (`409 guest_not_allowed` or `409 account_disabled`).
Team invitation roles are `admin` and `member` (default). Send a valid address of up to 254 characters without
surrounding whitespace. The server stores it in lowercase. Invitations expire seven days after creation. Issuing
one after its predecessor expires creates a new ID. Legacy invitations receive the remainder of their original
seven days. The machine endpoint records the offer for the [recipient's inbox](#accepting-team-invitations).

#### Invitations of people who already joined

An open invitation ends as soon as the person it went to is a member of that team, however they joined: with a member
PUT, an activation, or any other way. It becomes `revoked` in the transaction that adds them, so the roster, the pending
invitation list, the capacity and the team `ETag` all change at once. It isn't `accepted`, as the person agreed to nothing.

- **Role.** They keep the role they were added with, also when the invitation offered a higher one. Nobody is promoted
  by an offer they didn't accept. The activity log keeps what was offered, and a member PUT can give them that role. An
  invitation offers nothing but a role, so no workspace, group or second place is lost or gained.
- **Whose address it is.** Only the [mailbox proof](#accepting-team-invitations) that accepting needs counts, whatever
  the case of the address. `emailVerified` alone doesn't: it can be set by an administrator or a directory. Until a
  member proves the address, an invitation to it stays open, as it may be meant for someone else. It ends when they
  confirm it, also when they move to that address later. Removing a member revokes an invitation to their address in
  either case.
- **Who counts as a member.** Everyone in the roster, also while their account is disabled or they wait to return.
  Someone who waits for an addition, or whose account isn't activated, isn't a member yet, so their invitation stays.
- **Afterwards.** Invitations of other teams are left alone. Inviting a member who proved the address returns
  `409 already_member`. Once they have left, they can be invited again, and that new invitation is open.

An upgrade ends the invitations that were still open for such members in the same way, without an activity entry.

Removing a member revokes access to workspaces explicitly owned by that team. The same transaction removes
their direct workspace and page grants and all assignments to that team’s groups. It disables access through instance groups and foreign-workspace page
shares in those workspaces, and revokes pending team invitations for their account email. It also removes
unused page invitations they issued for team pages or received at their account email for those pages.

Personal API and OAuth credentials lose workspace scopes in that team. A credential scoped entirely to the
team's workspaces is revoked. Mixed scopes retain their other workspaces. Browser and device sign-ins,
direct grants outside the team, independent group memberships, and other readers' access remain valid.
Machine integration keys have their own revocation endpoint.

An existing sole workspace owner must add another workspace owner before removal. Otherwise the server returns
`409 last_owner` and the transaction leaves membership, invitations and access intact. A disabled owner can use
the existing account restore flow where applicable. Recovery when there is no available owner still needs a
separate ownership recovery procedure.

Adding a former member back leaves their old grants revoked. Use a fresh workspace or page grant from an
authorized owner or sharer to restore access. On existing team spaces, instance-wide groups stay excluded
for the removed person. New team workspaces exclude instance-wide groups for every reader.
A repeated DELETE with the original `Idempotency-Key` replays the original `204` within the receipt window.
Without a matching receipt, a missing membership returns the usual `404 not_found`.

Upgrades preserve existing grants. Removals made by an older server that only deleted membership rows need
separate access review, because those rows do not identify which surviving shares were granted again later.
The [team draft recovery flow](#team-draft-recovery) uses a separate owner decision and grants no team access.

### Member limit

A team can have a limit on its active members. Set it with `limits.activeMembers` in the [team's policy](#policy).
Without one, nothing in this section applies, unless the team [approves new members](#approval-of-new-members).

An active member is someone with a membership whose account is enabled and isn't a guest. Each person counts once per
team, however many of its workspaces they use. Guests, disabled accounts, pending invitations and people who wait
don't count. Lowering the limit removes nobody: existing members stay and can change role, but nobody new becomes
active until the count is below the limit.

`GET /teams/:teamId/member-capacity` needs `members:read` and returns the state at the team's `ETag`:

```json
{
  "limit": 10,
  "active": 10,
  "available": 0,
  "waiting": [
    { "kind": "addition", "id": "…", "accountId": "…", "role": "member", "since": "2026-01-05T12:00:00.000Z", "expiresAt": "2026-01-12T12:00:00.000Z" },
    { "kind": "invitation", "id": "…", "invitationId": "…", "role": "admin", "since": "2026-01-05T13:00:00.000Z", "expiresAt": "2026-01-10T09:00:00.000Z" },
    { "kind": "membership", "id": "…", "accountId": "…", "role": "owner", "since": "2026-01-05T14:00:00.000Z", "expiresAt": null }
  ]
}
```

`limit` and `available` are `null` without a limit, and `available` is never below zero. `waiting` is sorted by
`since`, then `id`, and holds no names or addresses.

The team's policy has its own revision, which isn't part of this response: other policy changes advance it and leave
the capacity and the team `ETag` as they are. Before changing the limit, read the current policy with
`GET /teams/:teamId/policy` (`policy:read`) and send that response's `ETag` as `If-Match` on the policy PATCH
(`policy:write`). The team `ETag` isn't valid there. Changing the limit does advance the team `ETag`, so read the
capacity again afterwards.

| `kind` | Who waits | How it ends |
| --- | --- | --- |
| `addition` | Someone a member PUT couldn't add. They have no membership. | They get a place, the request is withdrawn with DELETE, the account is disabled, or seven days pass. |
| `invitation` | Someone who accepted an invitation while the team was full. | They accept again and join, or the invitation changes, expires or is revoked, or their email address changes. |
| `membership` | An existing member whose account was enabled again, or stopped being a guest, while the team was full. | They get a place, are removed, or their account is disabled. |

The same person can wait both for an addition and with an invitation. Joining either way ends both. The team's own key
can ask [which entries belong together](#someone-who-waits-twice).

People who wait have no role in the team and no access through it: not to its workspaces, pages, groups, directory or
sync, including through instance groups and page shares from elsewhere. The account itself, its personal spaces and
its other teams work as usual. A waiting member keeps the membership and its episode, grants and storage allocation,
which apply again once they are active.

**A free place never makes anyone active by itself**, nor does raising or removing the limit. Someone with the
authority has to ask, and the account, the limit and the request are checked again in that transaction:

- For an `addition` or a `membership`, use the activation route, or send the member PUT again.
- For an `invitation`, the person accepts again in their own session. A machine key can't accept for them.
- Restoring a disabled account makes its member active at once in every team that has a place then.

`POST /teams/:teamId/members/:accountId/activate` needs `members:write` and always both `If-Match` with the team
ETag and an `Idempotency-Key`. `waitingId` is the entry's `id`. It stands for exactly that request: a changed role, a
request withdrawn and made again, another return of the account or a changed offer all get a new `id`. The person gets
the role that the entry shows, and waiting owners stay owners.

| Refusal | Meaning |
| --- | --- |
| `428 precondition_required`, `428 idempotency_key_required` | `If-Match` or `Idempotency-Key` is missing. |
| `412 team_revision_conflict` | The team changed. Read the capacity again and review the request before approving it. |
| `404 not_found` | This request no longer waits, or it belongs to someone else or to an invitation. |
| `409 team_member_limit` | There is still no place. The request keeps waiting. |
| `409 account_disabled`, `409 guest_not_allowed` | The account can't take a place now. |

#### Someone who waits twice

An invitation in the `waiting` list doesn't say whose account accepted it, so it can be someone who also waits for an
addition. A system that sets something aside for each person can ask which entries belong together. This needs a key
issued for exactly this team with both `members:read` and `members:match`:

```http
GET /api/machine/v1/teams/team_a/member-capacity?view=overlaps HTTP/1.1
Authorization: Bearer <machine-key>
```

The answer is the member capacity at the team's `ETag`, unchanged, with one more field:

```json
{
  "overlaps": { "sameAccount": [["<waiting id>", "<waiting id>"]], "unresolved": [] }
}
```

| Field | Meaning |
| --- | --- |
| `sameAccount` | Groups of two or more entries of the `waiting` list, by their `id`. The entries of a group belong to one account, whatever their roles. |
| `unresolved` | The `id` of each invitation that was accepted before the server recorded by whom. It can be anyone's, also that of someone with another entry. Accepting again resolves it, with a new `id`. |

Every other entry belongs to an account of its own. Both lists are always there and can be empty.

- **Without `overlaps` in the answer, nothing is known about who waits twice.** An older server ignores `view` and
  answers as if it wasn't sent. Only `overlaps` with an empty `sameAccount` and an empty `unresolved` says that nobody
  waits twice.
- An instance key gets `404 not_found` for this view, although it can read the capacity without it, and can't be issued
  with `members:match`. A key of this team without `members:read` or without `members:match` gets
  `403 machine_action_not_allowed`. With `members:read` alone, the capacity without `view` stays available.
- No key has `members:match` unless it was selected when the key was issued. Rotation keeps a key's actions and can't add
  it. Issue a separate key with only these two actions, so that the keys that add or approve members stay as they are.
  `GET /instance` lists the actions of the key it is called with, but only `overlaps` in the answer says that the server
  can tell: an older one ignores an action it doesn't know, and refuses to issue a key with it.
- A group is valid together with the `waiting` list and the `ETag` it came with. Read it again when the `ETag` changed,
  also after a restore. An `id` still ends with its request, as described above, and never stands for another person.
- It only covers requests that wait at the same time. Nothing links a request to one that ended before it was made. An
  `accountId` stays the same, and a [used approval](#approval-of-new-members) shows it for an invited person too.
- It approves nothing and changes nobody's place. Each request still needs its own approval or acceptance.
- A group with an addition tells which account accepted the invitation, and the list of invitations has its address.
  An invitation in no group is tied to no account. There is no other mark of the person, and nothing to compare between
  teams.
- It compares accounts. Someone with two accounts counts as two people, as they do in `active`.

#### Adding a member to a full team

The PUT is refused, but the request is kept. The response has the team's new `ETag`:

```json
{
  "error": "team_member_limit",
  "message": "This team is full, so nobody can join it right now. Ask the team's administrator to make room, then try again.",
  "waiting": { "kind": "addition", "id": "…", "accountId": "…", "role": "member", "since": "…", "expiresAt": "…" }
}
```

Asking for the same role again returns the same entry. It doesn't extend `expiresAt`, add a second entry or change the
ETag. Asking for another role gives the entry a new `id` and keeps its `expiresAt`. For a waiting member, the PUT works
the same way and `kind` is `membership`. Waiting owners return `409 team_owner_protected` as usual.

This `409` isn't stored as the final answer to its `Idempotency-Key`. For 30 days, the same key and request ask again:

- While the request still waits, the answer is another `409 team_member_limit`, or the member is added if there is a
  place. That success is then replayed for 24 hours like any other.
- Once the request was withdrawn, replaced, granted or ran out, the answer is `409 team_request_ended` and nothing
  changes. A delayed retry therefore can't bring back a request that was given up.

After `team_request_ended`, read the roster and the capacity. If the person should still be added, send the PUT with a
new key and the current ETag. A PUT without a key, or with a new one, is always a new request: only send it if someone
wants the member added now. The kept request advances the revision, so a retry with the first `If-Match` returns
`412 team_revision_conflict`. Read the current ETag before trying again.

An older server answers 404 to `member-capacity` for a team whose roster it returns, and `400 invalid_input` to the
policy key.

### Approval of new members

A team whose members are managed by another system can ask for an approval before anyone becomes active. Turn it on with
`features.memberApproval: true` in the [team's policy](#policy). It works with or without a member limit. While it is
off, which is the default, nothing in this section applies.

While it is on, everyone who isn't active yet waits as described under [Member limit](#member-limit), even with places
free: people added with the member PUT, invited people who accept, and members whose account is enabled again or stops
being a guest, however that happens (this API, the administration or SCIM). Existing active members keep their access and
can change role. Turning it on or off makes nobody active and ends all unused approvals.

The refusal is `409 team_member_limit`, as for a full team, so that existing clients handle it. In the machine API it has
`"reason": "approval_required"`, and no `reason` when the team is full. An invited person only gets another `message`.
Asking again, with or without the same `Idempotency-Key`, and the activation route are refused the same way until exactly
that request is approved.

| Request | Input and success response |
| --- | --- |
| `GET /teams/:teamId/member-approvals` | `members:read` → `200 { required, approvals: [Approval, ...] }`. Approvals that can still be used, oldest first. |
| `GET /teams/:teamId/member-approvals/:approvalId` | `members:read` → `200 { approval: Approval }`. One that can still be used, or that was used. |
| `POST /teams/:teamId/member-approvals` | `policy:write` → `201 { approval: Approval }`. |
| `DELETE /teams/:teamId/member-approvals/:approvalId` | `policy:write` → `204`. Takes back an unused approval. The request keeps waiting. |
| `POST /teams/:teamId/member-approvals/evidence` | `policy:write` → `200 { evidence }`. What became of an approval [whose answer was lost](#when-the-answer-to-an-approval-is-lost). |

All of them return the team `ETag`. Those with `policy:write` need a key issued for exactly this team: an instance key
gets `404 not_found`. Approving and taking back also need `If-Match`, and approving an `Idempotency-Key`. Give the key
that adds members only `members:write` and the one that approves them only `policy:write`: a key that holds both can do
both.

Copy the request to approve from the `waiting` list of the [member capacity](#member-limit), with its `ETag`:

```http
POST /api/machine/v1/teams/team_a/member-approvals HTTP/1.1
Authorization: Bearer <machine-key>
Content-Type: application/json
If-Match: "team-0123456789abcdef0123456789abcdef"
Idempotency-Key: approve-1

{"waitingId":"…","accountId":"…","role":"member","validMinutes":60}
```

Send `accountId` for an `addition` or a `membership` and `invitationId` for an `invitation`. `validMinutes` is an integer
from 1 to 1440 and defaults to 60. An approval never lasts longer than the request or the invitation.

```json
{
  "approval": {
    "id": "…", "waitingId": "…", "kind": "addition", "role": "member", "accountId": "…",
    "approvedAt": "2026-01-05T12:00:00.000Z", "expiresAt": "2026-01-05T13:00:00.000Z",
    "activatedAt": null, "episodeId": null
  }
}
```

An approval makes nobody active. It lets that request through once, and the person, the role, the approval and the limit
are checked again in the transaction that does it:

- For an `addition` or a `membership`, use the activation route or send the member PUT again (`members:write`).
- For an `invitation`, the person who accepted before accepts again, online and in their own session, with the current
  offer and a confirmed mailbox. Until they join, the approval names the `invitationId` only.

Every change that gives a request a new `waitingId` leaves its approval behind: another role, a request withdrawn and made
again, another return of the account, a changed offer, or another account accepting. Read the capacity and approve again.

An approved person holds a place until they join or the approval ends, once per person. A team with a limit therefore
never gets more approvals than it has places, but `available` in the capacity doesn't subtract them. Approving the same
request again replaces its earlier approval. If the limit was lowered in the meantime, joining is refused as for any
full team.

| Refusal | Meaning |
| --- | --- |
| `428 precondition_required`, `428 idempotency_key_required` | `If-Match` or `Idempotency-Key` is missing. |
| `412 team_revision_conflict` | The team changed. Read the capacity again and review the request. |
| `404 not_found` | The request no longer waits, or the account, invitation or role isn't the one it has. For GET and DELETE, the approval ended. DELETE also answers this for a used one. |
| `409 team_member_limit` | No place is left for another approval. |
| `409 team_approval_off` | The team doesn't ask for approvals. |
| `422 idempotency_key_reused` | An approval was already given with this `Idempotency-Key`, and this isn't a [replay](#writes-retries-and-errors) of it. |

Replaying a POST returns the first answer and approves nothing again, so read the approval to see whether it still counts.
An approval outlives the key that gave it. If that key shouldn't have been used, revoke the open approvals too.

When someone becomes active with an approval, it gets `activatedAt`, the server's time of that moment, and `episodeId`,
the [membership episode](#teams-and-membership) that became active. For a returning member that episode started earlier.
A used approval stays readable by its `id` after the person leaves or their account is deleted, and goes with the team.
Keep the `id` from the POST. The [audit log](#audit) also names it as `approvalId`.

**After a restore**, the instance has the members, waiting requests, policy and used approvals of the backup. It can't
know what happened later: who joined or left, which approvals were given or used, or that approvals were turned on.
Approvals that were open in the backup no longer count, provided that the restore changed the
[sync incarnation](DEPLOYMENT.md#restoring-sync-generations). The team's `ETag` is then a new one, so that a POST from
before the restore can't approve again. Approve with new references only, because the instance doesn't know which ones it
lost. Before anyone is added again, read the policy, then compare the roster and the approvals you know with the instance.

An older server answers 404 to `member-approvals` for a team whose roster it returns, and `400 invalid_input` to the
policy key.

#### When the answer to an approval is lost

A 404 for an approval doesn't say whether it ran out, was taken back, never existed or was lost in a restore, so it proves
nothing. The key that gave an approval can ask what became of it, even if the `201` with its `id` never arrived:

```http
POST /api/machine/v1/teams/team_a/member-approvals/evidence HTTP/1.1
Authorization: Bearer <machine-key>
Content-Type: application/json

{"reference":"approve-1","waitingId":"…","accountId":"…","role":"member","validMinutes":60}
```

`reference` is the `Idempotency-Key` of the approval. The other fields are those of its body. There is no `If-Match` or
`Idempotency-Key` here. Asking changes nothing about an approval that can still be used, but it records an end that is
due, which can advance the team `ETag`.

```json
{
  "evidence": {
    "outcome": "used", "approvalId": "…", "approvedAt": "2026-01-05T12:00:00.000Z",
    "activatedAt": "2026-01-05T12:04:00.000Z", "episodeId": "…"
  }
}
```

| `outcome` | Other fields | Meaning |
| --- | --- | --- |
| `used` | `approvalId`, `approvedAt`, `activatedAt`, `episodeId` | Someone became active with it, at that time and in that membership episode. This is final. It stays after they leave or their account is deleted. |
| `unused` | `approvalId`, `approvedAt`, `reason`, `endedAt` | Nobody became active with it, and nobody can anymore. This is final, and known for 90 days. `reason` is `expired`, `revoked`, `superseded` by another approval of the same request, or `ended` for a request that no longer waits or approvals being turned on or off. |
| `open` | `approvalId`, `approvedAt`, `expiresAt` | It can still be used. Take it back, or ask again after `expiresAt`. |
| `unknown` | None | This server can't tell. |

`endedAt` is when the server recorded the end. It does so when the team's members, invitations, capacity or approvals are
next read or changed here, so an approval that ran out can have an `endedAt` later than its `expiresAt`. The 90 days count
from `endedAt`.

**Only `unused` proves that an approval wasn't used.** An `unknown`, an outcome you don't know, a 404 or any other error
doesn't. `unused` is about this approval alone: the same person can be a member another way, so read the roster for that.
The evidence names nobody, and doesn't show which account an invited person has.

The outcome is `unknown` when:

- no approval was given with this reference, because the POST never arrived or was refused
- the reference belongs to a different body or another key. Keys that were [rotated](#machine-keys) from one another
  count as the same one. A key issued separately doesn't, so rotate a key whose approvals still matter instead of
  replacing it
- the sync incarnation changed after the approval, as in a restore. Only `used` stays known then
- its `endedAt` is more than 90 days ago

If the POST may never have arrived, send it again unchanged, with the same key and `If-Match`. It approves once at most: a
`201` is the original answer or the first approval. A refusal leaves the outcome unknown, and then a person has to compare
the roster and its removals with what was approved.

A reference stands for one approval. After the 24 hours in which a repeated POST is replayed, or from a rotated key, the
same reference gets `422 idempotency_key_reused`. Use a new random one for every approval.

The server can't notice a restore that leaves the incarnation as it was. Evidence can then say `open` or `unused` about an
approval that was used after the backup.

### Machine team groups

Use `/api/machine/v1/teams/:teamId` with a machine bearer issued for that exact team. Use `groups:read` to
list and `groups:write` for mutations. The browser administration endpoints use the same paths relative to
`/api/teams/:teamId`.

| Request relative to the team | Result |
| --- | --- |
| `GET /groups` | `200 { groups: [{ id, name, memberIds }] }`. The list includes assigned IDs for disabled accounts so that an administrator can remove them. |
| `POST /groups` | `{ name }` → `201 { group: { id, name } }`. |
| `PATCH /groups/:groupId` | `{ name }` → `200 { group: { id, name } }`. |
| `DELETE /groups/:groupId` | Empty body → `204`. Removes assignments and grants made to the group. |
| `PUT /groups/:groupId/members/:accountId` | Empty body → `204`, including if the account is already assigned. Requires an enabled non-guest account with a current membership in this team. |
| `DELETE /groups/:groupId/members/:accountId` | Empty body → `204`. A missing assignment returns 404. |

Names are trimmed to 1–100 characters and unique within the team using SQLite case-insensitive comparison.
A duplicate returns `409 group_name_taken`. A missing or foreign team, group or eligible recipient returns
`404 not_found`. Team group administration confers no workspace or page role. Groups cannot hold workspace
ownership. Removing a group assignment leaves other effective grants in force. Rejoining a team does not
restore assignments deleted with the previous membership. An administrator must explicitly add them again.

Each machine write requires `If-Match` with the current strong team `ETag` read from `GET /groups`.
Missing and stale tags return `428 precondition_required` and `412 team_revision_conflict` respectively.
Successful reads and writes return the team ETag, including on 204 responses. Group, assignment and membership
changes advance that same revision. Send an `Idempotency-Key` for a write that may be retried. The same key and
request replay the original status, body and ETag within the [receipt window](#writes-retries-and-errors).
Refresh after a conflict or an uncertain result outside that window.

A directory connector keeps its external-to-Nibloft IDs scoped to the instance and team and reconciles them
against this list. To reconcile users, grant the connector the separate team membership actions it needs and
use `GET /members?view=reconciliation` to read membership episode IDs. Remove a departing member with the
team membership DELETE. The instance account stays active in other teams and independent workspaces.
Instance SCIM manages instance groups through its existing API. Team group mutations record the action and
opaque target IDs in the applicable audit log.

### Accepting team invitations

Web, phone PWA and direct-distribution desktop use the instance's browser session. iPad and future native phones
use the issuing instance's [device bearer](mobile/sessions.md). Both surfaces support the same online flow.

| Operation | Browser | Device |
| --- | --- | --- |
| Read inbox | `GET /api/auth/team-invitations` | `GET /api/mobile/v1/account/team-invitations` |
| Accept | `POST /api/auth/team-invitations/accept` | `POST /api/mobile/v1/account/team-invitations/accept` |

The inbox returns `200 { mailboxVerified, invitations }`. Each invitation contains `id`, `teamId`, `teamName`,
`role`, `expiresAt` and `etag`. Invitations belong to the signed-in, enabled non-guest account's current address.
`mailboxVerified: false` returns an empty inbox. Proof comes from
[confirming the account's address](#confirming-an-e-mail-address), or from a signup, with a password or through single
sign-on, that redeemed the [account invitation link mailed to it](#accepting-an-account-invitation). This mailbox proof
is tracked separately from `emailVerified`, which can also be a legacy, administrator-set, directory-set or provider
verification flag. A copyable link, an invitation matched by address and a single sign-on signup without the mailed
link's token are no proof either. Someone who knows their account's password can confirm its current address even when
the profile already displays a verified status. Refresh the inbox after confirmation. Scope inbox state to the current
instance, account and session.

For someone without an account, the whole sequence is:

1. Invite them to the instance with `POST /api/machine/v1/accounts/invitations` (`accounts:write`), and to the team with
   `POST /api/machine/v1/teams/:teamId/invitations` (`members:write`), both with the same `email`.
2. They open the link mailed for the first one and [sign up](#accepting-an-account-invitation) with a password, or
   through single sign-on with that link's token as `invite`.
3. In that session, the inbox answers `mailboxVerified: true` with the team's offer, which they accept as below.

Someone who has an account and whose inbox answers `mailboxVerified: false`
[confirms their address](#confirming-an-e-mail-address), with their password or
[through single sign-on](#confirming-without-a-password), then reads the inbox again. The offer waits until it expires.

Show the team name and offered role and wait for an explicit join action. Send `{ "invitationId": "…", "consent": true }`
and the selected offer's `etag` as `If-Match`. This tag belongs to the offer. A usable invitation with a missing
or invalid `If-Match` returns `428 precondition_required` or `400 invalid_if_match`. A changed offer returns
`412 invitation_revision_conflict`. Refresh the inbox and ask for fresh consent. A missing, expired, revoked,
consumed or ineligible offer returns `404 not_found`, including when the account already belongs to that team.
These refusals also cover invitations addressed to another person. If the team has reached its
[member limit](#member-limit) or [approves new members](#approval-of-new-members), a valid acceptance returns
`409 team_member_limit` with only `error` and `message`. The offer stays open with the same `etag`, and the team's
administration can see that the person waits. Nothing happens by itself when there is a place or an approval: the person
has to accept again. Send acceptance online and keep it out of the
offline replay queue. Responses use `Cache-Control: private, no-store`.

The successful request returns `201 { membership: { teamId, role, episodeId, joinedAt } }`. The membership,
consumed offer and `team_invitation.accepted` activity entry commit together. After a lost response, refresh the
inbox and any relevant account state. A subsequent 404 cannot identify which action consumed the offer. Acceptance
keeps the existing user and session, grants team membership only, and leaves workspace and page access subject to
their existing grants. The offer ID and ETag are references for an authenticated request and carry no access on
their own. The server supplies no invitation link or redemption secret and sends no team invitation email.

Probe the inbox with a known live session. A browser `404 not_found` or device `403 mobile_route_not_allowed`
on that probe means the flow is unavailable to that session or server. A successful empty list gives the account's
current inbox state. Refresh after sign-in, returning from account email confirmation and reconnect.

### Audit

`GET …/audit?limit=&before=` works under the instance, team and account paths. The instance view includes all
resources. A team or account view only includes lines attributed to that exact resource. Calls that reach
authorization are attributed to the authorized resource. If no resource was reached, the line uses the key's
own scope. Account administration and team creation are instance-scoped. The row's `target` can identify a
specific account or team in those cases.

The response is `200 { entries: [Entry, ...], next }`. Entries are newest first by creation time and ID.
`limit` is an integer from 1 to 200 (default 50). Pass the opaque `next` as `before` (up to 200 characters)
until it is `null`.
`GET /api/admin/machine-keys/audit?keyId=&limit=&before=` uses the same pagination, accepts an optional
`keyId` filter (up to 64 characters) and adds `ip` (string or `null`) to each entry.

```json
{
  "id": "audit-entry-id",
  "createdAt": "2026-01-05T12:00:00.000Z",
  "key": { "id": "key-id", "name": "Policy writer" },
  "resource": { "kind": "team", "id": "team_a" },
  "action": "policy:write",
  "event": "policy.updated",
  "method": "PATCH",
  "route": "/api/machine/v1/teams/:teamId/policy",
  "status": 200,
  "target": { "type": "team", "id": "team_a" },
  "details": { "fromRevision": 0, "toRevision": 1, "limits": ["storageBytes"], "features": ["publicLinks"] },
  "idempotencyKey": "team-a-policy-1"
}
```

`resource` is `{ kind: "instance" }` for instance scope. `action`, `target`, `details` and
`idempotencyKey` can be `null`. A target object's `id` can also be `null`. The route is the
registered template. Writes record an activity line in their transaction. Other authenticated calls
are logged after the response, including `request.refused` and replay events such as `policy.updated.replayed`.
Around the [member limit](#member-limit), a kept addition or changed request is `member.waiting` with status 409, a
repeated one `request.refused`, a withdrawn one `member.request_withdrawn`, and a granted one `member.activated`, or
`member.added` when it came through the PUT. Their details name the `waitingId` where there is one, and the `approvalId`
if one was used. [Approvals](#approval-of-new-members) are `member.approved` and `member.approval_revoked`.
Reading [who waits twice](#someone-who-waits-twice) is `member_capacity.overlaps_read` with the action `members:match`,
without what it answered. A refused attempt is `request.refused`, with the action the key lacks if that was the reason.
An acceptance that
has to wait is `team_invitation.waiting` in the instance's activity log, once per version of the offer. An invitation
that ended because its person [joined another way](#invitations-of-people-who-already-joined) is `team_invitation.closed`
there, with the offered `role` and the `memberRole` they have. The machine log's `member.added` or `member.activated` then
names it as `closedInvitationId`, with the `offeredRole`.
[Keys made for a team](#keys-for-a-team-you-created) are `team_key.issued`, `team_key.rotated` and `team_key.revoked`. The
line's `key` made the change, its `target` is the team key, and the details have the `actions` and `expiresAt` of a new
one. They are also in the instance's activity log as `settings.changed`.
Requests rejected before machine authentication, including an invalid key, have no machine audit entry.
Reads of the machine log can themselves add entries. Keep secrets out of key names, idempotency keys
and reason text. The log stores request metadata and selected facts. Retention follows the instance's
activity log setting.

### Machine backups

Backup jobs are off by default. An operator can register independently authorized destinations in the server.
Obtain the destination name and generation UUID from the operator. The machine API accepts these identifiers
only. Destination endpoints, paths, credentials and configuration stay with the operator.

Use the collection for the key's exact scope. The three collections are `/instance/backups`, `/teams/:teamId/backups`
and `/accounts/:accountId/backups`. An instance key can only use the first, unless it has
[`scoped-backups:run`](#one-key-for-all-accounts-and-teams). A team or account key must match both the resource type
and ID. `backup:run` submits jobs and `backup:read` reads status. An integration can use separate keys for these
actions. Existing keys retain their original grants.

| Request | Input and success response |
| --- | --- |
| `POST <collection>` | `{ operation: "capture", destination, generation }` → `202 { id }`. |
| `POST <collection>` | `{ operation: "verify_restore", destination, generation, captureId }` → `202 { id }`. |
| `GET <collection>/:jobId` | `200` with the job status below. |

`destination` uses 1–64 ASCII letters, digits, underscores or hyphens. `generation` and `captureId` are UUIDs.
Send the exact fields for the operation and no query parameters. For restore verification, `captureId` must name
a successful capture from this scope, this destination generation and the current source incarnation. The
destination must have an isolated drill configured. The drill reads the stored copy and checks it against
trusted evidence from the original capture in disposable staging.

Send an `Idempotency-Key` on every POST, using the grammar below. Use a unique random reference for each
intended job and retain it with the original input. `202` acknowledges a durable queue entry. The `Location`
header links to its status. A retry with the same input and reference returns the same job ID and sets
`Idempotent-Replayed: true`. Backup receipts remain with their job records and use the exact resource scope
across key rotations. The original key remains responsible for dispatch. Reusing the reference with different
input returns `422 idempotency_key_reused`, even when the destination generation changes. A refusal before a
queue entry is created leaves the reference available for retry.

```json
{
  "id": "66d924da-8d74-4e16-a2c2-2613fe5914f8",
  "operation": "capture",
  "state": "succeeded",
  "reason": null,
  "captureId": "66d924da-8d74-4e16-a2c2-2613fe5914f8",
  "requestedAt": "2026-01-05T12:00:00.000Z",
  "updatedAt": "2026-01-05T12:00:03.000Z",
  "evidence": { "kind": "capture_verified", "verifiedAt": "2026-01-05T12:00:03.000Z" }
}
```

| State | Meaning |
| --- | --- |
| `queued` | The request is recorded. A worker will recheck the original key, scope, policy and destination grant. |
| `running` | A worker holds the job. The instance adapter checks authorization again before publication. |
| `succeeded` | Capture was verified after retrieval from the destination, or the isolated drill passed and its staging was disposed. |
| `blocked` | The worker refused dispatch or a later step before publication. `reason` is `authority_changed`, `destination_changed` or `source_changed`. |
| `failed` | The operation failed without a confirmed capture or drill. `reason` is `execution_failed`. |
| `held` | Publication could have happened or the worker was interrupted. `reason` is `outcome_unknown`. The worker will never rerun this job. |

`evidence` is `null` except on success, when its kind is `capture_verified` or `isolated_restore_verified`.
`captureId` is the input reference for `verify_restore`, or the capture's own ID on successful `capture`.
These IDs provide status and audit correlation only. Status and audit omit the destination identifiers, request
reference, archive metadata, checksums, content, credentials and storage locations. Audit names the action and
the opaque job ID when known. A key with `backup:read` can read previously accepted jobs within its live exact
scope, including after a destination is removed.

After a timeout, retry with the original input and reference to obtain the job ID. For a held result, review
the destination and any scratch resources with the operator before submitting a fresh request. Revoking an
initiating key or changing a destination prevents pending work from dispatching under that authority. A
publication already in flight can finish after revocation. Verification jobs never restore into the live instance.

Backup-specific refusals include `403 backup_not_allowed` for a policy or destination grant, `404 not_found`
for missing or out-of-scope destinations and captures, `409 backup_destination_changed` for a stale generation,
`428 idempotency_key_required` for a missing reference, and `503 backup_unavailable` when the feature, scoped
data plane or isolated drill is unconfigured. Parser and unexpected server errors can return the error code
alone to avoid exposing request values or implementation details.

#### One key for all accounts and teams

An instance key with `scoped-backups:run` uses `POST` and `GET` of `/accounts/:accountId/backups` and
`/teams/:teamId/backups` for any account or team, with the same input, answers and checks as a key of that exact scope.
It gives nothing else: `/instance/backups` answers `403 machine_action_not_allowed`, for example. An instance key
without it gets `404 not_found` for the backups of accounts and teams, whatever other actions it has.

- Only an administrator can give it, by selecting it. Rotating a key doesn't add it, and a key can't give it to another.
- The destination must be listed for that account or team. The account must be active: a disabled one answers `404`, and
  jobs waiting for it end as `blocked` with `authority_changed`. The same goes for a team that was deleted.
- `personalBackups` switched off by the instance, the account or one of its teams answers `403 backup_not_allowed`.
- The key reads the jobs of every account and team, whichever key asked for them. The jobs it asked for can be read with
  this action, or with `backup:read` and a key of the exact scope.
- `Idempotency-Key` belongs to the account or team, not to the key: the same reference gives the same job.

`key.actions` of `GET /instance` says whether a key has it. A server that has this action also
[reads its destinations file again](DEPLOYMENT.md#changing-the-file-while-the-server-runs) when it changes, so a
destination can be added and used without a restart. With such a file, a destination that isn't listed answers
`404 not_found`, also when the list is empty.

### Writes, retries and errors

Machine writes accept `Idempotency-Key` with 1–128 ASCII letters, digits, underscores or hyphens. Backup jobs
use the durable receipts above. For other machine writes, the key is
scoped to the current machine key ID. For 24 hours after a successful write, a matching request replays the
stored status, body and any ETag with `Idempotent-Replayed: true`. A member PUT refused by the
[member limit](#adding-a-member-to-a-full-team) is tried again instead. The fingerprint uses the method, route,
parsed path and query parameters, and parsed JSON body. Preserve the request's field order on retries.
The fingerprint excludes `If-Match`. A different fingerprint for the same key returns `422 idempotency_key_reused`.

Policy writes and conditional team writes, whether PATCH, POST, PUT or DELETE, check `If-Match` in two steps:

1. Its form, before looking for a stored answer. A repeat without a required `If-Match` gets
   `428 precondition_required`, and one with a malformed tag `400 invalid_if_match`.
2. Whether it is still current, only if there is no stored answer. A repeat with the original tag is therefore replayed
   although the first write made that tag stale. The same tag with a new `Idempotency-Key` gets the `412`.

The secret of a [new team key](#when-the-answer-with-a-secret-is-lost) is the one thing a replay leaves out.

A replayed DELETE is `204` again, with an empty body, the original `ETag` and `Cache-Control: no-store`. The key of an
[approval of a new member](#when-the-answer-to-an-approval-is-lost) stays taken after the 24 hours.

Authorization, rate limits and checks that run before the write transaction still apply to replays. For example,
account invitations require mail configuration even on replay, and a self-revoked key fails authentication.
Failed writes keep no successful response to replay. After the 24-hour window, or after switching to a new
machine key ID, reconcile with the instance before resending an uncertain write. A policy resync should read
stored policy and revisit the proposed change on a revision conflict. The instance keeps enforcing committed
policy during integration outages.

Errors use `{ error, message }` with a stable code and human-readable text. Additional fields are top-level,
for example `{ "error": "policy_revision_conflict", "message": "The policy changed.", "revision": 1 }`.
Use the status and code for handling, and treat message text as display text.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input`, `invalid_if_match`, `idempotency_key_invalid` | Invalid schema or header. |
| 401 | `machine_key_invalid` | Missing, invalid or unusable machine credential. |
| 403 | `machine_action_not_allowed`, `machine_admin_protected`, `bad_origin` | Refused by action, administrator protection or origin checks. |
| 404 | `not_found` | Missing or unavailable resource. The response cannot establish that the object never existed or that access was revoked. |
| 409 | `identity_taken`, `identity_provider_mismatch`, `account_identity_mismatch` | Refusals around a [confirmed identity](#create-an-account-with-a-confirmed-identity). |
| 409 | `email_taken`, `invitation_pending`, `mail_unavailable`, `sso_only`, `team_owner_protected`, `last_owner`, `guest_not_allowed`, `account_disabled` | State conflicts described by the applicable routes. |
| 409 | `team_member_limit`, `team_request_ended` | The team is full or approves new members first, or a retried request to join it no longer waits. See [Member limit](#member-limit). |
| 409 | `already_member` | The team invitation is for someone who [already belongs to the team](#invitations-of-people-who-already-joined). |
| 409 | `team_key_limit` | The team has the most active [keys made by another key](#keys-for-a-team-you-created). |
| 409 | `team_approval_off` | The team doesn't ask for [approvals](#approval-of-new-members). |
| 412 | `policy_revision_conflict` | Stale policy write. Body includes the current `revision`. |
| 412 | `team_revision_conflict` | Stale membership, invitation or group write. Read the team's latest state and ETag. |
| 422 | `idempotency_key_reused` | Stored receipt for a different request, or an approval was already given with this key. |
| 428 | `precondition_required` | Policy or machine group write, member activation or approval change, without `If-Match`. |
| 428 | `idempotency_key_required` | Member activation or approval, making or rotating a team key, staged account write or backup request without `Idempotency-Key`. |
| 429 | `too_many_requests` | Machine key's request rate exceeded. Use `Retry-After: 60` (seconds). |
| 500 | `internal` | Unhandled server error. |

Malformed HTTP payloads can use `request_error` with the parser's status, such as 400 for malformed JSON or
415 for unsupported content types. The request budget is a rolling 60-second window per machine key in each
running server process (600 admitted attempts by default, configurable with `MACHINE_API_RATE_LIMIT`).
Requests admitted to the limiter consume the budget even if denied by later checks or replayed. A rate-limited
attempt is logged and counted as a machine call, with no new hit added to the window. Machine throttling is
independent of `apiCallsPerMinute` and `mcpCallsPerMinute`.

### Provider actor verification

`POST /api/machine/v1/ai/verify-actor` is available when text inference is configured. Issue a dedicated
instance machine key with only `ai:verify-actor` for the provider. The callback uses that key in
`Authorization: Bearer …`. Its JSON body is `{ instanceId, resourceId, assertion }`, using the expected instance
ID, the provider operation's page ID (`X-AI-Resource` for a chat request) and the value of its `X-AI-Actor` header.

A 200 response contains `instanceId`, `actorId`, `sessionRevision`, `resourceId`, `owner: { kind, id }`,
`memberId`, `membershipRevision`, `groupIds`, `permissionRevision`, `observedAt` and `expiresAt`.
The revisions are opaque. `membershipRevision` identifies the current team membership: it is the `episodeId` that the
[reconciliation view of the roster](#teams-and-membership) has for the member. `permissionRevision` is 64 hexadecimal digits that
stand for [this person's access to this page](#what-changes-a-grant). Compare it with an earlier one for the same person
and page, and with nothing else. An upgrade or a restore can change it once.
`groupIds` is the full group set in the owning team. For personal scope the membership revision is null and
the group list is empty. The response exposes only grant metadata. It carries no page content, email addresses,
raw session IDs, session cookies, device bearers, or credential digests.

#### What changes a grant

`permissionRevision` changes when something changes that decides whether this person may read this page, and who is
charged for it. A change that is undone counts too, so equal values mean that nothing happened in between:

- their role on the page, any grant to them, and any grant to one of their instance groups or of their groups in the team
  that owns the page's space, also a grant on another page
- the groups they are in
- their membership of that team: joining, leaving, their role in it, and whether they have or
  [wait for](#member-limit) a place
- their account being disabled, enabled, or made a guest or an administrator
- where the page is: moved, put in the trash or restored, itself or a page above it
- who owns the space, and whether it is open to people outside the team
- a restore of the server's database

The server also ends a quote, an assertion and an open answer when one of these changes:

- the session or the exact credential that started it
- whether AI is allowed: `features.ai`, or an `aiRequestsPerDay` of 0, for the instance or for the account or team that is
  charged. Another daily limit applies when a request is admitted, and never ends one that was
- for the Assistant only, whether `features.plugins` or the team's `pluginAllowlist` rules it out, for the instance, for
  the account or team that is charged, or for the person's own account

Nothing else does. Other people joining, leaving or changing roles, their groups and profiles, invitations, approvals,
the member limit and every other limit and switch leave a grant as it is. They can still change the team `ETag` and the
policy `revision`, which aren't part of it.

For a registered device, `sessionRevision` identifies the verified device session and stays stable when its bearer
refreshes. A new `/status` assertion from that same live session can match the provider's original quote binding
and recover the existing receipt. Each assertion still requires the exact credential that started its call.
Refresh invalidates earlier assertions and prevents confirmation of quotes created with the earlier bearer.
Each callback must verify the current grant, and a different or ended session cannot recover the receipt. Status
and confirmation replays return receipt metadata only.

On upgrade from the earlier bearer-bound `sessionRevision`, request fresh device quotes before confirming.
Already finished local receipts remain available to their originating live sessions. A pending device receipt can
stay unresolved if the provider recorded the earlier value and requires an exact match for status. Keep the
original admission and quote ID when checking status.

The instance rechecks the exact session and [everything that decides the grant](#what-changes-a-grant) on
every callback. The assertion lasts at most 45 seconds, or up to 10 minutes for an open
[chat request](#long-answers-and-assertions), ends as soon as its provider call completes and is limited by the original
session's deadline. A stale, expired or mismatched assertion returns 404. Revoking the
machine key blocks the next verification with that key. The machine activity line records the action and status.
Keep this callback on the Nibloft process that sent the assertion. For a deployment with multiple server
processes, route callbacks to the originating process before enabling the integration. A restart invalidates
outstanding assertions. New status lookups receive fresh assertions from live sessions.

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
