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

## Discovery and instance switches

`GET /api/capabilities` accepts a session, API token or OAuth token, including read-only tokens. It does not create an audit entry.

```json
{"pageTypes":{"supported":["document","file"],"creatable":["document"]}}
```

`supported` lists the body types this server implements. `creatable` is the subset enabled for creation as long as the caller also has the necessary
rights in the destination. Consult the creation routes for the operations exposed by this release.

An administrator can read `GET /api/admin/settings` and update `PUT /api/admin/settings` with a session. An example request body follows.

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

## File pages

A File page owns one immutable PDF original. The descriptor identifies revision 1 by the attachment ID and its SHA-256 digest. `pageCount` is omitted
until known. The attachment bytes use the existing authenticated `GET /api/attachments/:attachmentId`, including byte ranges.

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
including a guest with only a direct share on a File row. Annotation writes on locked File pages yield `423 locked`. A missing object or a size mismatch
yields an empty action set. An invalid or missing body mapping yields `file_body_unavailable`.

No route removes the original on its own: cover replacement and orphan collection keep it, and the database refuses to delete it or give it another page while the page exists.
Permanent page deletion removes the attachment record and body mapping together. Trash and restore retain the attachment ID, row cells and reader annotations.
Restoring a database brings back rows trashed through the database. A separately trashed row can be restored after its database is live. Restore checks
that every File original it would bring back is stored with its recorded size.

### Create a File page or row

`POST /api/file-pages` accepts a session, a write-enabled API token or a write-enabled OAuth token. Creation must be enabled in instance settings.
The server uses the configured upload limit (`MAX_UPLOAD_MB`, 50 MiB by default) and Poppler's `pdfinfo` to validate the PDF. The Docker image includes
Poppler. Send `Idempotency-Key` with 1–128 ASCII letters, digits, underscores or hyphens. Use a fresh key for every new page or row.

Send the text parts first, followed by exactly one part named `file`. The server identifies PDF bytes independently of the part's declared MIME type.

| Text part | Meaning |
| --- | --- |
| `workspaceId` | Required for a standalone page. Optional for a row, where it must match the database's space if supplied. |
| `parentId` | Optional accessible Document to nest under. Omit for a root page. Mutually exclusive with `databaseId`. |
| `databaseId` | Optional database to add the File to as a row. A locked database still accepts rows. |
| `title` | Optional. Defaults to the filename without its extension. The title cell can also supply the title for a row, as in the JSON row API. |
| `icon` | Optional page icon. |
| `linkInParent` | Optional, `true` (default) or `false`. A File created under a Document gets a link at the end of that Document, as any new subpage does, unless this is `false` or the parent is locked. Not part of the retry fingerprint. |
| `props` | Optional for rows. A JSON object keyed by property ID with the same cell validation as the JSON row API. |

The creator needs editor access to the parent or database, or owner or editor access to the space for a root page. A File row starts with the supplied
cells, including normal relation and unique ID behavior. It bypasses the database's default Document template. Template selection is unavailable on the File
upload endpoint.

`201 Created` returns `{"page": <GET /api/pages/:id's page>, "body": <GET /api/pages/:id/body's descriptor>}`. An identical retry yields `200 OK` with
the same page ID and its current authorized frame and descriptor. The fingerprint includes the destination, effective input title, props, original bytes'
SHA-256 and size. JSON object order is immaterial. The first request's filename and icon are kept. Keys are per user across all three creation routes and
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
| `404 not_found` | The caller lacks the required access, the destination does not exist or is trashed, or the replay's page is unavailable to the caller. |
| `409 page_type_disabled` | File creation is switched off. |
| `409 page_type_space_synced` | In the desktop app, the space is linked to a server whose sync cannot carry typed pages yet. |
| `409 page_type_leaf` | The parent is a typed leaf. |
| `409 idempotency_key_reused` | This user already used the key with a different creation fingerprint. |
| `409 file_body_unavailable` | The store did not confirm the expected original size. No new page was committed. |
| `413 file_too_large` | The file exceeds the instance upload limit. The answer carries the limit as `maxBytes`. |
| `415 unsupported_file_type` | The uploaded bytes lack a PDF header. |
| `422 invalid_pdf` | The PDF is truncated, cannot be parsed, or needs a password to open. A PDF whose encryption only restricts printing or copying is accepted. The translated message gives the reason. |
| `503 pdf_validation_unavailable` | The bounded validation queue is busy, or `pdfinfo` is missing. |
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

`pageCount` is optional. Fetch the supplied URL to read the PDF, including single byte ranges with `206 Partial Content` and `Content-Range`. The server
checks the same token reach as the page payload, including published database rows, the password cookie and expiry. Responses use private, no-store
caching. Public File attachment IDs, other attachments, reader info, annotations, reading positions and private relation targets are unavailable.

## Duplicating, exporting and importing File pages

Duplicating a File page or row gives it a new page ID and a new attachment ID. Local storage and S3 each copy the original under a
separate object key, so deleting either page leaves the other PDF available. The new reader opens with an empty annotation stream
and reading position. Text extraction runs independently. A database or Document subtree can be duplicated with its File descendants.
With File creation disabled, any copy that would create a File is refused before writing. A missing, unreadable or corrupt original
fails the whole operation with `file_body_unavailable`. These rules also apply when creating from or applying a Document template.
A File page or row cannot itself serve as a template.

Page and space ZIP exports include the readable Markdown and database projections. Every File page or row in the export contributes its
Markdown stub, its original PDF and an entry in the UTF-8 JSON file `nibloft-export.json` at the archive root. The response carries
`Nibloft-File-Interchange: 1` when it contains that manifest. A missing or mismatched File original returns `409 file_body_unavailable`
before the download starts. Database JSON includes `pageType` per row. Database CSV uses the existing property columns for CSV import.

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
  case-sensitive, relative ZIP paths using `/`. Member names must be safe and unique when compared case-insensitively after Unicode NFC normalization.
  Empty, `.` and `..` segments, backslashes, absolute paths and non-regular file members are rejected. Directory entries may have a trailing slash.
  Export adds the primary attachment UUID to each asset name, so two PDFs may have the same visible filename.
- `title` is the page or row title, including an empty title. `filename` is the original display filename. It may contain Unicode and is treated
  as display metadata. Import replaces control characters and path separators in the display filename.
- `size` is the positive byte count of the uncompressed original and `sha256` is its 64-character lowercase hex SHA-256 digest.
- `props` is optional and present for exported rows with nonempty editable cells. Each cell has its source property `name`, property `type`
  and a portable `value` when available. Text, numeric, checkbox and date values use their normal JSON types. Select and status values use
  option labels. Multi-select values use arrays of option labels. Person, relation, file and plug-in cells are identified without a value so the
  importer can report them. Computed cells are generated by the destination database. The Markdown stub includes readable row properties for reference.

Upload a manifest archive by itself through Import from files. The manifest selects its File entries for creation directly under the chosen Document page
or as rows of the chosen database. The space root can also receive File pages. This import uses the stubs and database CSV/JSON projections as archive
references. To import those projections as Documents or database data, select the individual Markdown or CSV files separately.
A ZIP without the root manifest uses the ordinary file importer, which brings PDFs in as attachments.

The destination requires an editor on the parent or an owner or editor of the space for root creation. File creation must be enabled.
Database cells match by exact property name and type. Option labels must map unambiguously to destination options, and each resulting cell is
validated as an ordinary row value. The job reports unmatched and incompatible cells by page and property name under `unmappedFileCell`.
The importer validates up to 20,000 members, a 5 MiB manifest, the configured attachment upload limit per PDF and the aggregate expanded size limit
(four times the compressed-upload limit). It checks every declared PDF's size, signature and SHA-256 before publishing the batch in one transaction.
Progress and undo live in the server process. If the server restarts after committing the batch but before reporting success, check the destination
before submitting again. Import jobs have no durable retry key on this branch, so resubmission can create a second batch.

The portable transfer carries the PDF original, title and mapped cells. Use a full backup to transfer annotations, comments, permissions,
shares, reading positions, trash state and history with their existing IDs. A local full backup includes the SQLite snapshot and the original
files. Originals are held against orphan collection until the archive finishes. An S3-backed ZIP contains the SQLite snapshot and
`ATTACHED-FILES.txt` with the bucket and prefix. Keep a matching bucket restore point with the exact objects and digests for that database
snapshot, and configure the new instance to use that bucket or a copy of it. Restore to a separate instance and verify PDF digests against the
restored descriptors before reopening client access.

## Notebook and Whiteboard content

No renderer or content store for these types is available in this release. Their descriptors use the same unsupported shape as an unknown type.

```json
{"pageType":"notebook","schemaVersion":1,"unsupported":true}
```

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
`"whiteboard"`. Notebook and Whiteboard creation currently return `409 unsupported_page_type`. If a supported type's switch is off, the response is
`409 page_type_disabled`. Sending `"file"` returns a conflict with instructions to use `POST /api/file-pages`. An explicit type bypasses the database's
default Document template. Requests with an explicit Document template or initial Document content and a non-Document type fail before creation.

These JSON routes also accept the optional `Idempotency-Key` header. The fingerprint covers the validated JSON creation inputs and route destination,
including any initial content. A keyed new request returns `201` with the usual page summary or row response. A matching replay returns `200` with the
same result ID. Calls without a key keep the existing `200` status. The new page and its initial content are durable at commit. A crash before any
post-commit parent link or mention delivery can leave that notification or backlink absent. A create error can include the requested `pageType` without
a `body` link because the page does not exist. Sending `pageType` in a generic
page or row update yields `page_type_immutable`, even when the value repeats the current type. Typed pages cannot be templates or receive a Document
template. A copy containing any typed descendant fails before writing when its copy handler is unavailable.

| Status and code | When it occurs |
| --- | --- |
| `400 invalid_input` | Malformed request or invalid type declaration. |
| `400 validation` | A malformed `Idempotency-Key`, or a non-Document type requested with a template or initial Document content. |
| `401 unauthorized`, `401 bad_token` | Authentication is missing or invalid. |
| `403 token_read_only`, `403 token_not_allowed` | The token cannot perform the operation. |
| `404 not_found` | The page, row or related resource is missing or the caller lacks access. |
| `409 unsupported_page_type` | The requested type lacks a creation operation, or the existing body does not support the request. |
| `409 page_type_disabled` | The requested type is implemented and its instance creation switch is off. |
| `409 page_type_space_synced` | The space is linked to a server by the desktop app's local mode, whose sync cannot carry typed pages yet. Create the page on the server. |
| `409 page_type_immutable` | The request tries to set the type of an existing page or row. |
| `409 page_type_leaf` | A new or moved page or database would live under a typed page. |
| `409 row_database_unavailable` | A trashed row's original database or one of its ancestors is unavailable. |
| `409 file_body_unavailable` | The File's primary attachment descriptor is unavailable. |
| `409 sync_page_types_unsupported` | Legacy sync cannot safely exchange this space or batch. |

Errors have a translated `message`. Branch on `error` in clients. Existing endpoints retain their ordinary input, visibility and lock errors.

Published typed pages return `pageType` and `content: null`. File pages also supply the scoped public PDF descriptor above. A public token cannot
retrieve a File page's attachment ID, reader data or annotations. Page and space ZIP exports emit Markdown stubs for typed pages and rows, with the
title, `pageType` and the usual row properties when available. File originals accompany their stubs in the interchange format above. Database JSON
export includes a `pageType` field per row. CSV retains the columns of the database or requested view.

## Desktop sync

The legacy protocol sends Document Yjs state and a fixed set of entities. A space containing any typed page, including in the trash, refuses
`GET /api/sync/:space/changes` and `POST /api/sync/:space/push` with the following error. The file staging route for pushes is also refused.

```json
{
  "error": "sync_page_types_unsupported",
  "message": "This space contains page types that sync doesn't support yet. Update the desktop app and the server before syncing it."
}
```

The response does not return a cursor or acknowledge a push. The desktop app retains pending edits and shows the upgrade message. Document-only spaces
keep the same payload and cursor behavior. An explicit typed page in an incoming batch also yields this error.

For a future protocol, `GET /api/sync/:space/changes?since=17&caps=page-types-v1` reserves a comma-separated capability list, and push reserves the
optional JSON array `caps`. An example push body is `{"peer":"desktop-peer-id","caps":["page-types-v1"],"changes":[]}`. This server and desktop build
do not negotiate typed sync. Advertising any capability leaves the refusal in effect.
