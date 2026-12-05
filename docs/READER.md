# The file reader: annotations and their sync

What the server keeps for the file reader (PDFs attached to pages), and how a client talks to it: the web app, and a
native app (an iPad with an Apple Pencil, working offline) which must be able to use the same API as it is. The routes
are listed in [API.md](API.md#annotations); the shapes are in `packages/shared/src/annotations.ts`, imported from
`@nibloft/shared`.

- [What is kept](#what-is-kept)
- [Coordinates](#coordinates)
- [Anchors](#anchors)
- [Sync](#sync)
- [Who may do what](#who-may-do-what)
- [Limits](#limits)
- [Quotes in pages](#quotes-in-pages)
- [Reading position and settings](#reading-position-and-settings)
- [For a native client](#for-a-native-client)
- [Not done yet](#not-done-yet)

## What is kept

An annotation (`file_annotations`) belongs to an attachment and goes with it. Its fields, as the API returns them
(`FileAnnotation`):

| Field | |
| --- | --- |
| `id` | A UUID **made by the client**, so that a device offline can create annotations. |
| `attachmentId` | The file. |
| `kind` | `highlight`, `underline`, `strike` (marks on text), `note` (a comment pinned at a point, or a sign in the margin), `region` (a rectangle), `ink` (handwriting). The column is free text and the list is `ANNOTATION_KINDS`: a new kind needs a new server, not a migration. |
| `color` | One of `ANNOTATION_COLORS`: `yellow`, `green`, `blue`, `pink`, `purple`, `orange`, `red`, `gray`. What a color means is each person's label (see [settings](#reading-position-and-settings)), never stored on the annotation. |
| `page` | The first page it is on, from 0. Computed by the server from the anchor. |
| `anchor` | Where it is: versioned JSON, see below. |
| `comment` | Plain text (Markdown-ish), or null. |
| `fileSha` | SHA-256 of the file the anchor was made on (the file's current one when the client doesn't say). |
| `rev` | 1 when made, one more on each change (deletion included). |
| `createdBy`, `createdByName`, `updatedBy`, `createdAt`, `updatedAt` | Who and when. |
| `deletedAt` | Set on a deleted annotation: a tombstone, kept 90 days for devices that sync, then purged. |

Every change also takes the next number of a server-wide counter (`seq`, not returned): that is the sync cursor.

## Coordinates

Every position is a **fraction of the page**, from 0 to 1, measured in the page's box **before rotation**, from its
**top-left** corner. A rectangle is `[x, y, width, height]`, a point `[x, y]`. So an annotation is in the same place at
any zoom, on any screen and on any device. A client converts with the page's own size: in PDF.js, the viewport at
scale 1 and rotation 0; in PDFKit, the page's media box (whose origin is bottom-left: `y = 1 - (pdfY + h) / height`).
A page shown rotated is rotated at drawing time; the stored numbers don't change.

## Anchors

Every anchor has `v: 1`. A new field or a new meaning makes a new version: a server refuses versions it doesn't know
(400), and fields it doesn't know are dropped, so that an old server never keeps half of what a newer client meant.

**Text marks** (`highlight`, `underline`, `strike`): the boxes of the passage, page by page, and its text, with a little
context, to find it again if the file is replaced.

```json
{ "v": 1,
  "pages": [{ "page": 2, "rects": [[0.1, 0.2, 0.5, 0.02], [0.1, 0.23, 0.4, 0.02]] },
            { "page": 3, "rects": [[0.1, 0.05, 0.3, 0.02]] }],
  "text": { "quote": "the variance measures the spread", "prefix": "Recall that ", "suffix": " around the mean" } }
```

**Region**: `{ "v": 1, "pages": [{ "page": 4, "rects": [[0.2, 0.3, 0.4, 0.2]] }] }`.

**Note**: `{ "v": 1, "pages": [{ "page": 0, "point": [0.9, 0.1] }], "symbol": "question" }`, one page; `symbol` is one
of `NOTE_SYMBOLS` (`comment`, `star`, `question`, `exclamation`, `check`, `cross`, `bookmark`), optional. The text
goes in the annotation's `comment`.

**Ink**: one page, strokes every client can draw, and optionally the client's own drawing data:

```json
{ "v": 1,
  "pages": [{ "page": 1 }],
  "strokes": [{ "tool": "pen", "color": "#1d4ed8", "width": 0.004,
                "points": [[0.10, 0.10, 0.5, 0], [0.12, 0.11, 0.6, 16], [0.15, 0.13]] }],
  "native": { "format": "pencilkit", "data": "<base64>" } }
```

`tool` is `pen`, `pencil`, `marker` or `highlighter`; `color` a palette color or `#rrggbb` / `#rrggbbaa`; `width` a
fraction of the page's **width**. A point is `[x, y]`, `[x, y, pressure]` or `[x, y, pressure, time]`, pressure from 0
to 1, time in ms since the stroke began. `native` is kept as it is and given back: a client that knows the format
(the iPad and PencilKit) draws from it, the others draw the strokes. **A client that changes an ink annotation it
can't draw natively must drop `native`**, so that the two never disagree.

## Sync

The same few rules serve the web reader (refresh after a change) and an offline device (an outbox replayed later).

**Reading.** `GET /api/attachments/:id/annotations` gives every live annotation, with a `cursor` and `full: true`.
Keep the cursor, and ask `?since=<cursor>` next time: you get the annotations changed since (created, changed or
brought back), the ids of those `deleted`, a new cursor, and `full: false`. When the cursor is older than the
tombstones still kept (a device that didn't sync for more than 90 days), the answer is everything again with
`full: true`: replace what you have instead of merging. Cursors are opaque strings: store them, don't compare them.
They are server-wide, so a cursor taken on one file can be used on another, but keep one per file anyway.

**Writing.** `PUT …/annotations/:id` creates or replaces. It is **idempotent**: sending the same annotation again
changes nothing (same `rev`, no change for the others to fetch) and answers 200. Writing a deleted annotation brings it
back. `PATCH` changes some fields, `DELETE` deletes (deleting again answers the same tombstone; an id never seen
answers 404, which a client can take as done).

**Conflicts.** Send `baseRev`, the `rev` you last saw (`0` for a new one), in the body of `PUT` and `PATCH`, or as
`?baseRev=` to `DELETE`. If the annotation has changed since, the server answers **409** `annotation_conflict` with
the current `annotation` in the body (with `deletedAt` set if it was deleted): show it, merge, or write again with the
new `rev`. Without `baseRev`, the last write wins. Two exceptions keep replays harmless: a write identical to what is
stored succeeds whatever `baseRev`, and deleting a deleted annotation succeeds. `PATCH` on a deleted annotation answers
409 with its tombstone (use `PUT` to bring it back).

**Batches.** `POST …/annotations/batch` takes up to 200 operations, `{ "op": "put" | "patch" | "delete", "id", "body",
"baseRev" }` (`body` as for the same request alone, `baseRev` for a delete), and applies them in order in one
transaction. Each one is checked on its own: one that fails gets its status (400, 403, 404, 409) and `error`, `message`
and, for a conflict, the `annotation`; the others are applied. The answer is `{ "results", "cursor" }`, one result per
operation in the same order.

**Live.** The server's event stream (`GET /api/events`) sends `{ "type": "annotations", "attachmentId" }` to the people
connected who can read the file when its annotations change (one message for a burst). A reader showing the file
then asks `?since=` its cursor.

## Who may do what

Everything follows the role on the page the file is attached to (`permissions.ts`), as downloading the file does:

| Role on the page | Read annotations, references, info | Add, change and delete their own | Change and delete everyone's |
| --- | --- | --- | --- |
| none, or the page in the trash | 404, as if the file didn't exist | 404 | 404 |
| viewer | yes | 403 `forbidden` | 403 |
| commenter | yes | yes | 403 |
| editor, full | yes | yes | yes |

An annotation whose author's account is gone can only be changed by editors. `GET …/info` gives the caller's
`permissions` (`role`, `canAnnotate`, `canEditAll`) so the reader can show what is possible. Guests follow the same
rule on the pages shared with them. A personal API token or an app connected with OAuth reaches the files of its spaces
only; read-only ones can read all of the above (and their own settings), not write. Locked pages can still be
annotated, as they can be commented. Public links don't show annotations (they don't show comments either).

## Limits

| What | At most (`ANNOTATION_LIMITS`) |
| --- | --- |
| Comment | 10,000 characters |
| Quote of a text mark | 5,000 characters, and 500 for `prefix` and `suffix` |
| Pages of one anchor | 50, each with 500 rectangles |
| Ink | 2,000 strokes, 5,000 points per stroke, 100,000 points in all |
| `native.data` | 2,000,000 base64 characters |
| The whole anchor | 3 MB of JSON |
| A batch | 200 operations, and 5 MB of request |

Beyond these the server answers 400 `invalid_input` naming the field (e.g. `anchor.strokes.0.points: …`). Requests made
with a token are limited to 300 a minute (`API_RATE_LIMIT`): a device catching up should use batches.

## Quotes in pages

The reader can quote a passage into a page as a block of the editor:

```json
{ "type": "fileQuote", "attrs": { "attachmentId": "…", "annotationId": "…" or null, "page": 2, "quote": "…", "color": "yellow" } }
```

`page` is from 0, like annotations (shown as "p. 3"). `FILE_QUOTE_NODE`, `FileQuoteAttrs` and `fileQuoteAttrs()` (which
cleans attrs) are exported by `@nibloft/shared`. The API accepts the block in page content (it must name a file); the
Markdown of a page writes it as a quote ending with its page, linked to the file: `> the passage ([p. 3](…/api/attachments/<id>))`.
Its text is part of the page's text, for search.

The server reads the quotes of every page whose content changes (triggers mark the page, `annotation_references`
is rebuilt when asked) and `GET /api/attachments/:id/references` lists, for each annotation (null: quotes without one),
the pages quoting it that the caller can read. A quote inside a synced block counts for the page where the block lives.

## Reading position and settings

`PUT /api/attachments/:id/reading-state` keeps where the caller is in a file: `page`, `offset` (0 to 1 down the page),
`zoom` (`"fit-width"`, `"fit-page"`, a number, or null). A device that was offline sends `at`, the time it was there:
a position older than the one kept is ignored, so the latest reading wins wherever it happened. Anyone who can read the
file may keep their own position.

`GET /api/me/reader-settings` gives the caller's settings with their defaults; `PUT` changes the settings given (and,
for `colorLabels`, the colors given). Keys the server doesn't know are kept as they are, for newer clients (16 KB in
all).

| Setting | Default |
| --- | --- |
| `colorLabels` | yellow "Key term", green "Example", blue "Definition", pink "Likely on the exam", the others "" (in the user's language) |
| `defaultColor` | `yellow` |
| `defaultZoom` | `fit-width` (or `fit-page`, or a number from 0.1 to 10) |
| `dimPagesInDarkMode` | `true` |
| `showOthersAnnotations` | `true` |
| `quoteTarget` | `side-pane` (or `ask`) |

## For a native client

1. Sign in with OAuth like other apps (see [MCP.md](MCP.md)), asking for read-and-write access to the spaces wanted.
   Redirect addresses must be `https://` (or local) today: use an https callback (universal link), or the server must
   learn to accept a custom scheme.
2. Opening a file: `GET …/info` (rights, page count, `sha256` to know if the file kept offline is still the current one),
   then `GET …/annotations` the first time, `?since=` afterwards, and `GET …/reading-state`.
3. Offline, make annotations with new UUIDs and put each change in an outbox. Several changes to one annotation can
   be folded into one `put`. Keep the `rev` of what you last got from the server as the `baseRev` of the next change.
4. Back online, send the outbox with `POST …/batch` (several if it is large), then `GET ?since=`. Drop from the outbox
   what succeeded (and 404 on a delete); for a 409, the body carries the server's version to merge with.
5. Ink: send the strokes (so the web can draw them) and the PencilKit data as `native: { "format": "pencilkit", "data" }`.
6. Send the reading position with `at` when it was taken offline.

## Not done yet

- Replacing a file and placing its annotations again: `fileSha` and the quotes are kept for it, nothing does it yet.
- The workspace export (zip) and the desktop sync don't carry annotations; backups do (they copy the database).
- Public links don't show annotations.
