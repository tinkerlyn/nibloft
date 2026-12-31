# Page types

A page has a frame and a body. The frame holds its ID, URL, parent, title, icon, access, lock, sharing, comments and trash state. A database row also has
cells defined by its database. The body is fixed at creation. The canonical URL for a page or row is `/page/:id`.

| `kind` | `pageType` | Client behavior |
| --- | --- | --- |
| `page`, `row` | `document` | Open the Document content API and its Yjs room. |
| `page`, `row` | `file` | Read the File body descriptor. |
| `page`, `row` | `notebook`, `whiteboard` or an unrecognized string | Keep the frame visible and use the descriptor to determine body support. |
| `database`, `block` | `null` | Use the database API or the existing synced-block protocol, according to `kind`. |

On disk, `pages.page_type` is nullable. SQL NULL on a page or row represents a Document. Adding the column leaves existing rows and their Yjs bytes as
they were. An absent wire field can be read as Document for a `page` or `row` when talking to a server that predates this contract. Preserve an explicit
unknown type or a higher body schema version and show the frame with a fallback. Only a recognized Document may enter the page's Document room.

Typed pages are leaves. A Document can contain a typed subpage, and a database can contain typed rows. Comments on typed pages attach to the whole page.
A Document selection anchor requires a Document. Restore a trashed row after its original database and all ancestors are live.

For authenticated calls use the `nibloft_session` cookie or, where supported, `Authorization: Bearer <token>` with a personal or OAuth token.
Send JSON with `Content-Type: application/json`. A token is limited to its permitted spaces and a read-only token cannot write.
An API write with an `Origin` header must match the configured app URL or the request origin (`403 bad_origin` otherwise).

## Discovery and instance switches

`GET /api/capabilities` accepts a session, API token or OAuth token, including read-only tokens. It does not create an audit entry.

```json
{"pageTypes":{"supported":["document","file","notebook","whiteboard"],"creatable":["document"]},"surfaceSync":{"schemaVersion":1,"incarnation":"5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c"}}
```

`supported` lists the body types this server implements. `creatable` is the subset enabled for creation as long as the caller also has the necessary
rights in the destination. Consult the creation routes for the operations exposed by this release.

An administrator can read `GET /api/admin/settings` and update `PUT /api/admin/settings` with a session. Both return
`{settings}`. In the web app, use **Administration › Page types**. An example request body follows.

```json
{"pageTypes":{"file":true}}
```

The response contains the merged `settings`, including `"pageTypes":{"file":true,"notebook":false,"whiteboard":false}`. Each switch defaults to
`false`. A partial update preserves omitted switches. Turning a switch off closes creation, including copies, templates and imports that would create
that type. It leaves access to existing pages under the normal role, lock and trash rules. Legacy create, ordinary New row, quick capture, button,
automation and import flows continue to create Documents.

## Read the frame and body

`GET /api/pages/:id` returns the frame, including the caller's role and the breadcrumb they may see. The additional field is also present in tree,
shared-page, favorites, recents, trash, search, public-page and database row results. A search result for an attachment has the body type of its owning
page. A row shared on its own can read its cells using `GET /api/databases/:databaseId/rows/:rowId`.

Page summaries have `id`, `workspaceId`, `parentId` (null at the root), `kind`, `pageType`, `title`, `icon` (string or null) and numeric
`position`. The detail adds `role` (`viewer`, `commenter`, `editor` or `full`), `breadcrumb` (visible ancestors from root to parent, each with
`id`, `kind`, `title` and `icon`), `description`, `fullWidth`, `propertiesView` (`all`, `filled` or `hidden`), `cover`, `coverPosition`, `coverCredit`,
`createdAt` and `updatedAt` (UTC ISO 8601), `home`, `template` and `locked`. The row endpoint returns `{row, role, properties, people, related, rollupTargets}`.
Use the returned property ids to address the row's `values`.

The following response is an excerpt for a File row.

```json
{
  "page": {
    "id": "76b3f969-84df-4aeb-bb00-01a2d7cb3560",
    "kind": "row",
    "pageType": "file",
    "title": "Lecture notes",
    "parentId": "c1b862ad-0a50-4a16-8058-17b9d95156a2",
    "role": "commenter",
    "locked": false,
    "breadcrumb": []
  }
}
```

`GET /api/pages/:id/body` accepts a session, API token or OAuth token. It requires viewer access on the live page or row and returns a descriptor with
`schemaVersion` for that type. It does not create an audit entry. The Document's content URL includes the existing Markdown and editor JSON.

```json
{"pageType":"document","schemaVersion":1,"content":"/api/pages/76b3f969-84df-4aeb-bb00-01a2d7cb3560/content"}
```

Structural records have `{"pageType":null,"schemaVersion":1,"unsupported":true}` at this endpoint. Their structural APIs remain available.
An unfamiliar explicit type returns the same fallback with its type string. A missing, trashed or inaccessible record returns
`404 not_found` from either read. The body route returns the descriptor object directly. Surface descriptors also use the read budget in
[Surface sync](SURFACE_SYNC.md#security).

A frame's `cover` is null, an attachment URL, an image URL or a `gradient:` string. `coverPosition` is a number.
`coverCredit` is null or an object with `source` (`openverse`, `unsplash` or `pexels`), `author`, `authorUrl` (which can
be null), `url` for the photo's page, and optional nullable `license` and `licenseUrl`.

### Row cells

Read `GET /api/databases/:id/properties` to get `{title, properties}` for a database you can open. A property has
`id`, `name`, `type`, `config` and `position`. For choice columns, `config.options` lists `id`, `name`, `color` and
optional status `group`. For relations, `config.databaseId` identifies the related database and
`config.twinPropertyId` identifies the backlink column for a two-way relation.

The single-row response includes a `row` with `id`, `pageType`, `title`, `icon`, `values`, `cover`, `coverPosition`,
`createdAt`, `updatedAt` and nullable `createdBy`. Read values by property id. Choice values use option ids. The
`people` and `related` maps provide display data keyed by user id and related row id respectively.
`rollupTargets` maps rollup property ids to the resolved target property or null.

Use these cells in JSON row creation (`values`) and File row creation (`props`). Use property ids for File uploads.
Pass `null` for an empty cell. A title cell takes precedence over the separate create title.

| Property type | Value |
| --- | --- |
| `title`, `text`, `plugin` | String, up to 20,000 Unicode code points. A plugin cell's interpretation belongs to the plugin. |
| `number`, `currency`, `percent` | Finite number. |
| `checkbox` | Boolean. |
| `date` | Object with `start` and optional nullable `end`. Each date is `YYYY-MM-DD` or an ISO-style date and time with at least hours and minutes, with or without a timezone. |
| `select`, `status`, `multi_select` | One option or, for multi-select, up to 100. Option ids are 1–64 characters. Input also accepts an option name, matched case-insensitively. |
| `person`, `relation` | User ids (up to 100) or live row ids from the related database (up to 500). Ids are 1–64 characters. |
| `url`, `email`, `phone` | Trimmed string of up to 2,000, 254 or 50 Unicode code points respectively. URL cells refuse unsafe URL schemes. |
| `file` | Up to 50 entries of `{id, name}`, each with an attachment UUID owned by the row and display name of up to 255 code points. Set after creation, once the row can own the attachment. |
| `created_time`, `last_edited_time`, `created_by`, `last_edited_by`, `unique_id`, `rollup`, `formula`, `button` | Read-only or an action. Omit from writes. |

One-way relations need viewer access to the related database. Two-way relations need editor access for the backlink.
Ordinary JSON writes use `404 not_found` for an inaccessible related database. The `400` cell errors include
`unknown_property`, `computed_property`, `invalid_value`, `unknown_option`, `unknown_user`, `unknown_row`, `unknown_file`,
`self_link` (a kind of link points to the row itself), `one_entry` (two entries where one is allowed) and `link_loop`
(sub-items, dependencies or duplicates that go round in a circle).
File upload wraps these `400` errors as `validation` and keeps their translated message.

## File pages

A File page owns one immutable PDF original. The descriptor identifies revision 1 by the attachment ID and its SHA-256 digest. `pageCount` is omitted
until known. `size` is the original byte count and `sha256` is 64 lowercase hexadecimal characters. The attachment bytes use the existing
authenticated `GET /api/attachments/:attachmentId`. Omit `download` for an inline PDF. Its presence requests an attachment with
`Content-Type: application/octet-stream`. The `w` image width query has no effect on a PDF. See [Public File links](#public-file-links)
for ranges. On S3 with redirects enabled, this route can return `302` with a signed object URL in `Location`. Send
`Sec-Fetch-Mode: same-origin` or `cors` to read through Nibloft when you need its range response.

```json
{
  "pageType": "file",
  "schemaVersion": 1,
  "revision": 1,
  "attachmentId": "c00c15e4-a81e-4e16-bc58-64b186ee55ac",
  "filename": "lecture.pdf",
  "mimeType": "application/pdf",
  "size": 49152,
  "sha256": "bead76a4390d620ff2b83d0e16021f18ddf2d5840fd692c83d09f86d3ec8ae58",
  "pageCount": 13,
  "actions": ["download", "annotate"]
}
```

Treat `actions` as a set. Viewers and read-only tokens may download if the object is available. Commenters can make and change their own annotations
on an unlocked File page. Editors and users with full access can change every annotation. Everyone who can read the original can read its annotations,
including a guest with only a direct share on a File row. Use the same attachment id for the reader's info, annotation and reading state routes.
Annotation writes on locked File pages yield `423 locked` after role checks. A missing object or a size mismatch
yields an empty action set. An invalid or missing body mapping yields `409 file_body_unavailable`.

Replacing a File page's PDF is unavailable. Revision stays at 1 for the life of the page. A regular upload to
`POST /api/pages/:id/attachments` adds a separate attachment and leaves the File descriptor unchanged.

No route removes the original on its own: cover replacement and orphan collection keep it, and the database refuses to delete it or give it another page while the page exists.
Permanent page deletion removes the attachment record and body mapping together. Trash and restore retain the attachment ID, row cells and reader annotations.
Restoring a database brings back rows trashed through the database. A separately trashed row can be restored after its database is live. Restore checks
that every File original it would bring back is stored with its recorded size.

### Create a File page or row

`POST /api/file-pages` accepts a session, a write-enabled API token or a write-enabled OAuth token. Creation must be enabled in instance settings.
The server uses the configured upload limit (`MAX_UPLOAD_MB`, 50 MiB by default) and Poppler's `pdfinfo` to validate the PDF. The Docker image includes
Poppler. Send `Idempotency-Key` with 1–128 ASCII letters, digits, underscores or hyphens. Use a fresh key for every new page or row.

Send the text parts first, followed by exactly one part named `file`. No repeated or unknown fields are accepted.
Text field names are capped at 64 bytes and field values at 64 KiB. IDs in text parts are 1–128 characters. Title and
icon are at most 500 and 64 Unicode code points respectively. The display filename falls back to `file.pdf` if missing,
has control characters and path separators replaced with underscores, and is truncated to 255 Unicode scalars.

The server checks the PDF independently of the declared MIME type. It looks for a `%PDF-1.<digit>` or `%PDF-2.0` header line
in the first 1,024 bytes, then checks the final `startxref` offset and `%%EOF` in the last 4,096 bytes before running `pdfinfo`.

| Text part | Meaning |
| --- | --- |
| `workspaceId` | Required for a standalone page. Optional for a row, where it must match the database's space if supplied. |
| `parentId` | Optional accessible Document to nest under. Omit for a root page. Mutually exclusive with `databaseId`. |
| `databaseId` | Optional database to add the File to as a row. A locked database still accepts rows. |
| `title` | Optional. Defaults to the display filename without its extension, or the whole name if that leaves it empty. The title cell takes precedence for a row. |
| `icon` | Optional page icon. |
| `linkInParent` | Optional, `true` (default) or `false`. A File created under a Document gets a link at the end of that Document, as any new subpage does, unless this is `false` or the parent is locked. Not part of the retry fingerprint. |
| `props` | Optional for rows. A JSON object keyed by property ID with the same cell validation as the JSON row API. |

The creator needs editor access to the parent or database, or owner or editor access to the space for a root page. A File row starts with the supplied
cells, including normal relation and unique ID behavior. It bypasses the database's default Document template. Template selection is unavailable on the File
upload endpoint.

`201 Created` returns `{"page": <GET /api/pages/:id's page>, "body": <GET /api/pages/:id/body's descriptor>}`. An identical retry yields `200 OK` with
the same page ID and its current authorised frame and descriptor. The fingerprint includes the database id alone for a row, or workspace and parent
(null at the root) for a page. It also includes the effective input title before applying row cells, `props` (default `{}`), the SHA-256 and size of the bytes. JSON object order is immaterial. The first request's filename and icon are kept. Keys are per user across all three creation routes and
retained for 30 days, with hourly cleanup. A key stays recorded if the page is trashed or permanently deleted. An identical retry then yields `404`,
as it does after access is revoked. Restoring a trashed page makes its receipt usable again. A replay already recorded before the instance switch was
turned off can still read its File. Upload limits apply to retries.

These examples use `BASE`, `TOKEN`, `SPACE`, `DATABASE`, `COURSE_PROPERTY` and `COURSE_ROW` from your instance.

```sh
# Create a page, then retry after a lost response using the same key and payload.
for attempt in first retry; do
  curl -i -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: lecture_01' \
    -F "workspaceId=$SPACE" -F 'title=Tuesday lecture' -F 'file=@lecture.pdf' "$BASE/api/file-pages"
done

# Add a File row with an existing Course relation.
curl -i -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: lecture_row_01' \
  -F "databaseId=$DATABASE" -F "props={\"$COURSE_PROPERTY\":[\"$COURSE_ROW\"]}" \
  -F 'file=@lecture.pdf' "$BASE/api/file-pages"
```

| Status and error | Condition |
| --- | --- |
| `400 validation` | Missing or malformed key, wrong parts or field order, conflicting destination fields, or invalid row properties. |
| `401 unauthorized`, `401 bad_token` | Missing or invalid authentication. |
| `403 token_read_only` | The token cannot create. |
| `403 bad_origin` | The origin check refused the write. |
| `429 too_many_requests` | The bearer exceeded its token request budget (300 per minute by default). |
| `404 not_found` | The caller lacks the required access, the destination does not exist or is trashed, or the replay's page is unavailable to the caller. |
| `409 page_type_disabled` | File creation is switched off. |
| `409 page_type_leaf` | The parent is a typed leaf. |
| `409 idempotency_key_reused` | This user already used the key with a different creation fingerprint. |
| `409 file_body_unavailable` | The store did not confirm the expected original size. No new page was committed. |
| `413 file_too_large` | The file exceeds the instance upload limit. The answer carries the limit as `maxBytes`. |
| `415 unsupported_file_type` | The uploaded bytes lack a PDF header. |
| `422 invalid_pdf` | The PDF is truncated, cannot be parsed, or needs a password to open. A PDF whose encryption only restricts printing or copying is accepted. The translated message gives the reason. |
| `503 pdf_validation_unavailable` | The validation queue is busy or `pdfinfo` could not finish. Retry after the `Retry-After` delay. |
| `500 internal` | Storage or database failure. Retry with the same key if the commit status is unknown. |

```sh
file_page() {
  key=$1
  shift
  curl -i -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $key" "$@" "$BASE/api/file-pages"
}

# 400 validation (illegal key).
file_page 'bad key' -F "workspaceId=$SPACE" -F 'file=@lecture.pdf'
# 401 unauthorized (omit credentials).
curl -i -H 'Idempotency-Key: anonymous' -F "workspaceId=$SPACE" -F 'file=@lecture.pdf' "$BASE/api/file-pages"
# 403 token_read_only.
TOKEN="$READ_ONLY_TOKEN" file_page readonly -F "workspaceId=$SPACE" -F 'file=@lecture.pdf'
# 404 not_found (a validly formed ID outside the caller's access).
file_page inaccessible -F "workspaceId=$SPACE" -F "parentId=$PRIVATE_PARENT" -F 'file=@lecture.pdf'
# 409 page_type_disabled (with File creation off).
file_page disabled -F "workspaceId=$SPACE" -F 'file=@lecture.pdf'
# 409 page_type_leaf (for an accessible File parent, with creation enabled).
file_page leaf -F "workspaceId=$SPACE" -F "parentId=$FILE_PAGE" -F 'file=@lecture.pdf'
# 409 idempotency_key_reused (after lecture_01 above succeeds).
file_page lecture_01 -F "workspaceId=$SPACE" -F 'title=Different title' -F 'file=@lecture.pdf'
# 413 file_too_large (a file larger than MAX_UPLOAD_MB).
file_page too_large -F "workspaceId=$SPACE" -F 'file=@too-large.pdf'
# 415 unsupported_file_type (the bytes are plain text).
file_page wrong_type -F "workspaceId=$SPACE" -F 'file=@notes.txt;type=application/pdf'
# 422 invalid_pdf (substitute a truncated, broken or password-protected PDF).
file_page invalid_pdf -F "workspaceId=$SPACE" -F 'file=@protected.pdf'
# 503 pdf_validation_unavailable (on a server without pdfinfo).
file_page no_parser -F "workspaceId=$SPACE" -F 'file=@lecture.pdf'
# 409 file_body_unavailable or 500 internal (same request against a store with a size mismatch or a failing store/database).
file_page store_failure -F "workspaceId=$SPACE" -F 'file=@lecture.pdf'
```

The PDF, frame and cells become visible only after the attachment, body mapping and receipt commit together. On restart or hourly maintenance the
orphan collector removes uncommitted spools and objects. Extraction resumes from pending attachments. Row-created automations have a committed
event with a stable row key. A restart can deliver an event whose automation was still unclaimed. If the server stops after claiming a run, the run
is marked interrupted and is never executed again automatically. Its actions may be incomplete because some steps can make external changes.
Live events are transient hints. A disconnect can lose a hint and clients should refresh on reconnect. The administration audit entry commits with the File.
The separate token activity feed records the first response and can miss the creation if the server stops before sending it.

### Public links

Use a session with full access to manage a link. `GET /api/pages/:id/public-link` returns `{link}` (null when absent).
`PUT` to the same URL accepts optional `includeSubpages` (defaults to true on creation), `password` (4–200 Unicode code
points or null), `expiresAt` (ISO 8601 with a timezone offset, or null), `wholeDatabases` (defaults to false) and `views`
(the views to publish, `{ "<database id>": ["<view id>"] }`). On an update, omitted fields keep their values, databases
that `views` doesn't name keep their choice, and null clears the password or expiry. A view of another database, or a
database outside the link's reach, gives `404 not_found` and changes nothing. The result gives `token`, `url`,
`includeSubpages`, `wholeDatabases`, `databases` (each database reached, with its own views and which are `published`),
`hasPassword`, `expiresAt` and `expired` in `link`. `DELETE` at that URL returns `{ok:true}` and revokes the link.

A public reader can open the link root with `GET /api/public/:token` (returns `{root, pages}`)
and fetch the frame with `GET /api/public/:token/pages/:pageId` (returns `{page}`). These reads require the public token
from the URL. The root is in scope. With subpages enabled, live descendants are in scope. Otherwise the link can still
reach rows of a published database and databases embedded in reachable content, with their rows. Trash and templates
are excluded. Published typed frames return `pageType` and `content: null`.

The page of a row has `row` (its public columns that the page shows, and their values; `null` when it shows none) and `layout`: how its page is arranged
for visitors. `layout.header` has `icon` (`above`, `beside` or `none`) and `pinned` (ids of columns), and `layout.tabs` at least one tab
with `name`, `main` and `side`. A section is `{"kind":"text"}` or has `kind` `properties`, `id`, `title`, `folded`, `headed` and
`propertyIds`. Nothing says what else the page has in the app. `cover` is `null` when the layout shows none.

#### What a link publishes of a database

`GET /api/public/:token/databases/:id` returns the rows and columns of the published views, worked out on the server.
Add `?page=…&block=…` for the views of a linked view on a published page: `block` is the `linkId` of its block in the
content that `GET /api/public/:token/pages/:pageId` gives, also for a block that comes from a synced block.
With `wholeDatabases`, it returns every row and column. Otherwise:

- A new link to a database publishes its first view unless `views` names others. Databases reached through a page publish
  all their own views until a choice is made for them. Linked views in published pages are published with the page.
- A row is published when a published view shows it. A row left out gives `404 not_found` on every public route: its page,
  the pages under it, its files and its surface.
- A column of a row is published when one of the views showing that row shows it. Columns a view uses to group its rows, or
  to place them on a calendar or timeline, count as shown. A file kept only in an unpublished column gives `404 not_found`.
- Linked views count while their block is in the page, or in a synced block that a published page shows. On a row's page,
  and in a synced block made outside what the link publishes, they show published rows and columns only.
- Views come without their filters and sorts. `rowIds` gives each view's rows in order.
- A filter whose column or option was deleted, or whose column has a type its condition doesn't fit, lets no row through.
  Nor does one on a relation to a database that the person who made the link can't read, or on a rollup or formula that
  follows it, also when the relation is a column of the related rows.
- A condition on a formula that a limit kept from having a value (too much to compute in one cell, for example) lets no row
  through, whatever it asks for; under "or", another condition still can. Any other error counts as a cell without a value.
- Select options come only when a sent cell has them, or a board shows a column for each. `groupOrder` and
  `collapsedGroups` name only the groups sent. The error of a formula comes without its text.
- `position` is counted among what is sent, and is 0 for a row's page. `updatedAt` is empty for a row's page, and
  `createdAt` and `updatedAt` for rows: columns tell these.
- Filters see what the person who made the link sees, and "me" is that person. Dates such as "today" follow the server's
  time zone.
- Of a database on which the person who made the link has no role any more, nothing is published: no rows, no views, also
  with `wholeDatabases`. When somebody who has a role there saves the link's settings (`PUT`, with or without a change),
  the link becomes theirs and publishes again, with the same `token`. So does a link whose author's account was deleted. In
  every other case saving keeps its author. From then on "me" is the new author, and synced blocks they can read are
  published with the page.
- Relations, rollups and formulas count published rows only. A computed column that is published gives its result even when
  it reads columns that are not.

For a password-protected link, send `POST /api/public/:token/unlock` with `{"password":"the password"}` and keep
the `nibloft_unlock` cookie from the `200 {"ok":true}` response. The cookie applies only to this link's
`/api/public/:token` path and lasts up to 12 hours or until the link expires, whichever is earlier. A password
change invalidates it. A link without a password also returns success from unlock, without setting a cookie.
The submitted password must be a string of 1–200 Unicode code points.

The `publicLinks` [policy](CLIENT-POLICY.md) of the workspace's owner, under the instance ceiling, decides whether links
work. The person who published the page does not matter. While the effective value is `false`:

- `PUT` returns `403 public_links_off`, for a new link and for any change to an existing one, and writes nothing.
  A caller without full access to the page still gets `404 not_found`.
- `GET` and `DELETE` on `/api/pages/:id/public-link` keep working, so a link can still be seen and revoked.
- Every `/api/public/:token` route returns `404 not_found` for an existing link, including its pages, files, databases,
  surfaces and unlock. Status, body and `Cache-Control: private, no-store` are the same as for a missing or revoked
  link, so a visitor can't tell that a policy is the reason. This is checked before expiry and password.
- Content of that workspace shown on a public page of another one, through a synced block, is left out in the same way
  as a block that doesn't exist or that the link's author can't read. Linked views inside it are left out with it and
  make no rows public. The rest of the page stays public.
- A database of that workspace that sits below a public page of another one is left out too: it answers `404 not_found`,
  relations to it are empty, and `link.databases` doesn't list it. Its views aren't marked as public in the app.
- Calendar feeds, whose secret address anyone can read without signing in, leave out that workspace's rows and the names
  of its databases and pages, also for feeds made before. The feed's settings name the databases left out.
- Signed-in access through page permissions is unchanged. Public forms have their own switch, `publicForms`, which
  answers visitors of `/api/forms/:token` in the same way. It applies to the workspace of the form's page and to every
  workspace with a database the form writes to.

Turning links off keeps the stored link. Once the effective value is no longer `false`, the same URL works again with
the same subpage setting, published views, password and expiry. Expiry keeps running in the meantime, so a link whose
date has passed then returns `410 link_expired` until the date is extended or cleared. A link revoked with `DELETE`
never comes back, and publishing the page again creates a new token. A page moved to another workspace follows that
workspace's policy. While an effective value is set, `true` or `false`, public responses and calendar feeds carry
`Cache-Control: private, no-store`. That includes content of another workspace than the public page's own, whose policy
counts too.

Public readers can receive these errors:

| Status and error | Condition |
| --- | --- |
| `400 invalid_input` | Malformed unlock body. |
| `401 password_required` | A read needs a valid unlock cookie. |
| `403 bad_password` | The password did not match. |
| `404 not_found` | The link or target is missing, revoked, trashed, a template or outside the link's reach, or policy currently turns public links off. |
| `410 link_expired` | The link has reached its expiry. |
| `429 too_many_attempts` | Ten unlock attempts per link in the preceding minute. Unlock also has a route limit of 30 per minute per IP. |

Notebook and Whiteboard public links give access to the [public surface reads](SURFACE_SYNC.md#public-links).

### Public File links

`GET /api/public/:token/pages/:pageId` adds this `body` inside the public `page` for a File with its original available.

```json
{
  "pageType": "file",
  "filename": "lecture.pdf",
  "mimeType": "application/pdf",
  "size": 49152,
  "pageCount": 13,
  "url": "/api/public/TOKEN/pages/PAGE_ID/file"
}
```

`pageCount` is optional. Fetch the supplied URL to read the PDF, including single byte ranges. Send `Range: bytes=0-99`, `bytes=500-` or `bytes=-500`. A satisfiable range returns
`206 Partial Content` with `Content-Range: bytes <first>-<last>/<size>`. An unsatisfiable range returns `416`
with `Content-Range: bytes */<size>` and no body. A malformed or multiple range falls back to the full `200` response.
Successful byte responses include `Accept-Ranges: bytes`, the response length and a UTF-8 filename in `Content-Disposition`.
The original is sent inline with `Content-Type: application/pdf`. The public PDF route checks the same reach and
unlock rules as the frame. It returns `404 not_found` for a non-File target, missing body mapping or missing object.
Successful File frame and byte responses use `Cache-Control: private, no-store`. Public File attachment IDs, other attachments, reader info, annotations, reading positions and private relation targets are unavailable.

## Duplicating, exporting and importing File pages

Duplicating a File page or row gives it a new page ID and a new attachment ID. Local storage and S3 each copy the original under a
separate object key, so deleting either page leaves the other PDF available. The new reader opens with an empty annotation stream
and reading position. Text extraction runs independently. A database or Document subtree can be duplicated with its File descendants.
With File creation disabled, any copy that would create a File is refused before writing. A missing, unreadable or corrupt original
fails the whole operation with `file_body_unavailable`. These rules also apply when creating from or applying a Document template.
A File page or row cannot itself serve as a template.

Use a session with `GET /api/pages/:id/export` or `GET /api/workspaces/:id/export`. The response is an
`application/zip` attachment. Page and space ZIP exports include the readable Markdown and database projections. Every File page or row in the export contributes its
Markdown stub, its original PDF and an entry in the UTF-8 JSON file `nibloft-export.json` at the archive root. The response carries
`Nibloft-File-Interchange: 1` when it contains that manifest. A missing or mismatched File original returns `409 file_body_unavailable`
before the download starts. An export manifest above 5 MiB returns `413 file_manifest_too_large`. Database JSON includes `pageType` per row. Database CSV uses the existing property columns for CSV import.

```json
{
  "version": 1,
  "files": [
    {
      "page": "Lectures/Optique.md",
      "title": "Optique",
      "filename": "Électricité.pdf",
      "path": "nibloft-files/8f003b20-dee0-441a-aebe-bca6b366e35f-Électricité.pdf",
      "sha256": "bead76a4390d620ff2b83d0e16021f18ddf2d5840fd692c83d09f86d3ec8ae58",
      "size": 49152,
      "props": [
        {"name": "Course", "type": "text", "value": "Physics"},
        {"name": "Progress", "type": "select", "value": "Reading"}
      ]
    }
  ]
}
```

- `version` is the required format version. Version 1 accepts extra fields for optional additions. Changes that require different interpretation
  must increment the version. An unsupported integer version fails with `unsupported_file_manifest`.
- `files` is a nonempty array. Each `page` refers to a distinct Markdown stub and each `path` to a distinct PDF member. Both are exact,
  case-sensitive, relative ZIP paths using `/`, at most 65,534 Unicode code points each. The stub ends in `.md` and the PDF
  path ends in `.pdf` (case-insensitive for the PDF). Member names must be safe and unique when compared case-insensitively after Unicode NFC normalisation.
  Empty segments, dot or space at the end of a segment, Windows device names, backslashes, absolute paths,
  `:`, `*`, `?`, `"`, `<`, `>`, `|`, ASCII controls and non-regular file members are rejected. Directory entries may have a trailing slash.
  Export adds the primary attachment UUID to each asset name, so two PDFs may have the same visible filename.
- `title` is the page or row title, including an empty title. `filename` is the original display filename. It may contain Unicode and is treated
  as display metadata. The manifest accepts 1–255 Unicode code points for the filename and at most 10,000 for the title: a row takes its title from its title cell, which may be longer than the 500 a page title allows.
  Import replaces control characters and path separators in the display filename.
- `size` is the positive byte count of the uncompressed original and `sha256` is its 64-character lowercase hex SHA-256 digest.
- `props` is optional and present for exported rows with nonempty editable cells. Each cell has its source property `name`, property `type`
  and a portable `value` when available. Property names are 1–500 Unicode code points. Text, numeric, checkbox and date values use their normal JSON types. Select and status values use
  option labels. Multi-select values use arrays of option labels. Person, relation, file and plug-in cells are identified without a value so the
  importer can report them. Computed cells are generated by the destination database. The Markdown stub includes readable row properties for reference.

Upload a manifest archive by itself through Import from files. ZIPs with a root `nibloft-assets.json` manifest or
`.nibloft-surface.json` entries follow the [mixed workspace import rules](SURFACE_SYNC.md#surface-interchange). They import
original PDFs alongside Documents, databases and eligible attachments. Workspace exports that mix Files with Documents or
databases include the asset manifest even with an empty attachment list.

A ZIP with only `nibloft-export.json` as its typed manifest selects the listed File entries for creation at the space root,
directly under the chosen Document, or as flat rows of the chosen database. This includes legacy exports and surface-free page
and database exports. The stubs and database CSV/JSON projections serve as archive references. To import those projections
as Documents or database data, select the individual Markdown or CSV files separately. The ordinary file importer brings PDFs
in as attachments when the ZIP has no typed manifest or surface entries.

The destination requires an editor on the parent or an owner or editor of the space for root creation. File creation must be enabled.
Database cells match by exact property name and type. Option labels must map unambiguously to destination options, and each resulting cell is
validated as an ordinary row value. The job reports unmatched and incompatible cells by page and property name under `unmappedFileCell`.
The importer validates up to 20,000 members, a 5 MiB manifest, the configured attachment upload limit per PDF and the aggregate expanded size limit
(four times the compressed-upload limit). It checks every declared PDF's size, signature and SHA-256 before publishing the batch in one transaction.
Progress and undo live in the server process. If the server restarts after committing the batch but before reporting success, check the destination
before submitting again. Import jobs have no durable retry key, so resubmission can create a second batch.

Use `POST /api/import/files` with a session or write bearer. Send multipart fields `workspaceId` and optional
`parentId` before the archive file. Leave out `pageType`; the manifest chooses the File import path. A request accepted
for processing returns `200 {job}`. Poll `GET /api/import/files?workspaceId=<id>` for your latest job (`job: null`
if absent; `job.status` is `running`, `done` or `failed`). A failed job gives a translated `error` and may include
`errorCode`. A session can undo a finished job with `POST /api/import/files/:id/undo`, using the job id.

| Error code | Condition |
| --- | --- |
| `invalid_file_manifest` | Malformed manifest or ZIP structure, unsafe names, missing referenced entries or invalid metadata. |
| `unsupported_file_manifest` | An integer manifest version other than 1. |
| `file_manifest_batch` | A manifest ZIP was submitted with other files. |
| `file_manifest_too_large` | The manifest exceeds 5 MiB. |
| `too_many_files` | The archive exceeds the member limit. |
| `too_large` | The upload, expanded archive or a declared PDF exceeds its size limit. |
| `invalid_file_pdf` | An original fails the archive's PDF signature, length or digest checks, or storing it gives the wrong length. |
| `file_import_storage` | An object could not be stored. |
| `page_type_disabled` | The destination cannot create File pages. |

The portable transfer carries the PDF original, title and mapped cells. Use a full backup to transfer annotations, comments, permissions,
shares, reading positions, trash state and history with their existing IDs. A local full backup includes the SQLite snapshot and the original
files. Originals are held against orphan collection until the archive finishes. An S3-backed ZIP contains the SQLite snapshot and
`ATTACHED-FILES.txt` with the bucket and prefix. Keep a matching bucket restore point with the exact objects and digests for that database
snapshot, and configure the new instance to use that bucket or a copy of it. Restore to a separate instance and verify PDF digests against the
restored descriptors before reopening client access.

## Notebook and Whiteboard content

Notebooks hold ordered sheets and start with one ruled A4 sheet. Whiteboards have one board whose scope ID is the page ID.
Enable either type independently in the instance settings. Send `pageType: "notebook"` or `pageType: "whiteboard"`
to `POST /api/pages` or `POST /api/databases/:id/rows`. The frame and its initial drawing are created together.
Typed rows start with a blank drawing even when their database has a default Document template.

`GET /api/pages/:id/body` gives the surface URLs, live counts, edit actions and current epoch.
Clients can also create with their own canonical UUID, a Notebook's initial sheet ID, and the two offline creation headers.
The [surface sync contract](SURFACE_SYNC.md) specifies creation, descriptors, revisioned edits, reads and recovery.

## Document compatibility

For typed pages, the legacy Document content methods `GET`, `PUT` and `POST` on `/api/pages/:id/content` and the history list, read and restore routes
return `409 unsupported_page_type` after normal authorization. The body pointer in the error gives the client the typed read path.

```json
{
  "error": "unsupported_page_type",
  "message": "This operation isn't available for pages of type file.",
  "pageType": "file",
  "body": "/api/pages/76b3f969-84df-4aeb-bb00-01a2d7cb3560/body"
}
```

The WebSocket remains `/collab` and a Document room is still named after its page ID. For an authorized typed page the legacy room refuses
authentication and stores no update. A caller without access receives the usual refusal. Typed content never enters Document history or synced blocks.

The JSON creation routes, `POST /api/pages` and `POST /api/databases/:id/rows`, accept an optional `pageType` of `"document"`, `"notebook"`, or
`"whiteboard"`. The ordinary server-assigned-id path also accepts `page_type` when `pageType` is absent. If the switch is off, the response is
`409 page_type_disabled`. Sending `"file"` with File creation enabled returns `409 unsupported_page_type` with instructions to use
`POST /api/file-pages`. An explicit type bypasses the database's default Document template. A non-Document type refuses initial `markdown`
or `content` and a non-null `templateId`.

For a page send `workspaceId`; `parentId` defaults to null, `title` to an empty string, and `linkInParent` to true. A page may
include `icon`. A root requires space owner or editor access, and a subpage requires editor access to the parent in the same space.
For a row send `values` (defaults to an empty object), optional `title`, `links` and `after` as in the
[explicit-id row request](SURFACE_SYNC.md#creating-a-page-offline). Keys in `values` can be property ids or case-insensitive
property names. Use `GET /api/databases/:id/properties` to discover columns. A row requires editor access to its database.
A database can accept new rows while locked.

These JSON routes also accept the optional `Idempotency-Key` header. The fingerprint covers the validated JSON creation inputs and route destination,
including any initial Markdown or (for a page) editor JSON. An ordinary keyed new request returns `201` with `{page}`
(a summary) or `{row, related, people}`. The [explicit-id surface create](SURFACE_SYNC.md#creating-a-page-offline) has its own
key scope, lifetime and response status. A matching replay returns `200` with the
same result ID. Calls without a key keep the existing `200` status. The new page and its initial content are durable at commit. A crash before any
post-commit parent link or mention delivery can leave that notification or backlink absent. A create error can include the requested `pageType` without
a `body` link because the page does not exist. Sending `pageType` in a generic
page or row update yields `409 page_type_immutable`, even when the value repeats the current type. The same applies to the
`page_type` spelling. There is no conversion route. Typed pages cannot be templates or receive a Document
template. A copy containing any typed descendant fails before writing when its copy handler is unavailable.

| Status and code | When it occurs |
| --- | --- |
| `400 invalid_input` | Invalid type declaration, JSON schema field or explicit-id create envelope. |
| `400 not_trashed` | A restore or permanent delete was requested for a record with no trash mark of its own. |
| `400 validation` | A malformed ordinary `Idempotency-Key`, or a non-Document type requested with a template or initial Document content. |
| `400 database_parent` | A JSON page or database create or a page move used a database as its parent. Use the row create route for a database. |
| `400 unknown_place` | `after` or `before` does not identify another live row in this database that the caller can read. |
| `401 unauthorized`, `401 bad_token` | Authentication is missing or invalid. |
| `403 token_read_only`, `403 token_not_allowed` | The token cannot perform the operation. |
| `404 not_found` | The page, row or related resource is missing or the caller lacks access. |
| `409 unsupported_page_type` | The requested type lacks a creation operation, or the existing body does not support the request. |
| `409 page_type_disabled` | The requested type is implemented and its instance creation switch is off. |
| `409 page_type_immutable` | The request tries to set the type of an existing page or row. |
| `409 page_type_leaf` | A new or moved page or database would live under a typed page. |
| `409 row_database_unavailable` | A trashed row's original database or one of its ancestors is unavailable. |
| `409 file_body_unavailable` | The File's primary attachment descriptor is unavailable, or a copy, export or restore could not verify the required original. |

Errors have a translated `message`. Branch on `error` in clients. Existing endpoints retain their ordinary input, visibility and lock errors.

Page and space ZIP exports emit Markdown stubs for typed pages and rows, with the title, `pageType` and the usual row
properties when available. File originals accompany their stubs in the interchange format above. Notebook and Whiteboard
assets use the [surface archive format](SURFACE_SYNC.md#derived-data). Database JSON export includes a `pageType` field per row.
CSV retains the columns of the database or requested view.
