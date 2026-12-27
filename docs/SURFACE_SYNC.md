# Notebook and Whiteboard content: storage and sync protocol

What the server keeps for the content of Notebook and Whiteboard pages, and how a client reads and changes it: the web
app, and an independent iPad app that draws with the Apple Pencil, works fully offline and syncs when the connection
comes back. This document is the contract. A client written from it alone, without the server's code, must be able to
sync correctly; a server implemented from it must need no further design decisions.

The page itself (identity, URL, place in the tree, title, icon, row properties, permissions, sharing, comments, trash)
is the same for every page type and is not described here. Stroke bytes are opaque here: their format is
[INK_FORMAT.md](INK_FORMAT.md), decoded by `@nibloft/surface`.

The key words MUST, MUST NOT, SHOULD and MAY mean what RFC 2119 says.

- [In short](#in-short)
- [Model](#model)
- [Tables](#tables)
- [Epochs and cursors](#epochs-and-cursors)
- [Reading](#reading)
- [Writing](#writing)
- [Creating a page offline](#creating-a-page-offline)
- [Sheet operations](#sheet-operations)
- [Conflicts](#conflicts)
- [Lifecycle and recovery](#lifecycle-and-recovery)
- [Change notification](#change-notification)
- [The client algorithm](#the-client-algorithm)
- [Derived data](#derived-data)
- [Public links](#public-links)
- [Security](#security)
- [Body descriptor](#body-descriptor)
- [Errors](#errors)
- [Test plan](#test-plan)
- [Open questions](#open-questions)
- [Types for `@nibloft/surface`](#types-for-nibloftsurface)

## In short

- A Notebook is an ordered list of **sheets**; a Whiteboard has one **board**. Both are **scopes**. A scope holds
  **items**: strokes, text boxes, sticky notes and shapes, one row each.
- Ids are made by clients (lowercase UUIDs, version 7 recommended). Every change of an item or scope raises its `rev` by
  one and takes the next number of the page's own sequence, `seq`, assigned inside the write transaction.
- Reading: a small **manifest** (the scopes and the page head), then the items of one scope at a time, in full or as
  changes since a **per-scope cursor**. Opening sheet 1 never moves sheet 2's cursor.
- Writing: one endpoint, a list of **operations**. Each operation has a client UUID, is applied whole or not at all,
  and leaves a **receipt** so that a retry is answered with the first result. Every change of an existing item names
  the `rev` it was made against: there is no blind overwrite, and a stale write never brings a deleted item back.
- Moving or resizing a stroke changes its `transform`, not its bytes: a lasso move of 300 strokes is 300 small updates.
- Deleted items stay as tombstones for 90 days. The page's **low-water mark** says which cursors and outboxes are too
  old to be answered exactly; those get an explicit "resync" or "rebase" answer, never a silent gap.
- An instance-wide **incarnation** changes when the database is restored from a backup; a page **generation** changes
  on trash and restore of the page or an ancestor, or when its content is replaced as a whole. Both fence older reads and writes.
- Write answers contain no cursor. Only a completed read gives one.

## Model

### Pages, scopes and items

```
page (pages.page_type = notebook)          page (pages.page_type = whiteboard)
 └─ head: generation, seq, low-water         └─ head: generation, seq, low-water
     ├─ sheet (scope, kind "sheet") ─ items      └─ board (scope, kind "board", id = page id) ─ items
     ├─ sheet ─ items
     └─ …
```

- A **head** exists for every Notebook and Whiteboard page, made in the same transaction as the page. A Notebook
  starts with one A4 portrait ruled sheet (the creation request can supply its id); a
  Whiteboard starts with its one board.
- A **scope** belongs to exactly one page. A Notebook has 1 to 500 live sheets; a Whiteboard exactly one board, whose
  id is the page id. Clients MUST read scope ids from the manifest rather than derive them.
- An **item** belongs to exactly one scope for its whole life: `scopeId` never changes. Moving strokes to another sheet
  is a delete and a create with a new id, in one operation. This is what makes per-scope cursors safe.
- Item ids and scope ids each have their own namespace **within the page**. The same id may exist on two pages.
  Clients key their local stores by (server, account, page, id).

### Identifiers

Every id made by a client (typed page, item, scope, operation) MUST be a UUID in canonical form: 36 characters, lowercase
hexadecimal, hyphens at positions 8, 13, 18, 23, a version nibble 1 to 8 and the RFC 9562 variant:

```
^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$
```

Clients SHOULD use version 7 (time-ordered, so a writing session's rows sit together in the index); the server does not
read the time in it. Uppercase is refused, not normalised, so that the id a client stored is byte for byte the id
the server has. Server-assigned page ids use the existing page id format. Swift's `UUID().uuidString` is uppercase: send `.lowercased()`. See [Sheet operations](#sheet-operations) for client-generated copy ids.

### Order keys and z-order

Sheets are ordered, and items are drawn, by **fractional order keys**: strings of 1 to 64 characters from
`0-9A-Za-z`, compared by character code (ASCII order; SQLite's default `BINARY` collation and JavaScript's `<` agree).
Equal keys are ordered by id, the same way. So every client sorts the same list the same way, and inserting between two
neighbours touches only the new item.

Integers would force a renumbering of neighbours, which two offline devices would do differently. Clients SHOULD make
keys with the well-known `generateKeyBetween(a, b)` algorithm ("fractional-indexing", whose keys this alphabet admits);
`@nibloft/surface` exports `keyBetween`. A new stroke normally goes on top: after the highest key the client knows in that
scope, its own pending items included. Two devices drawing offline will often pick the same key; the id breaks the tie
and nothing needs fixing for display. Inserting strictly between equal keys needs a revision-checked reorder. The server
accepts the full wire alphabet, including keys the key generator cannot extend. If no generated key fits between the
neighbours or within 64 characters, use an existing adjacent valid key and the id tie-break for placement, or send an
explicit reorder. If exact placement is required and a bounded atomic reorder cannot make room, leave the original
ordering and let the user pick another position.

### Scopes

| Field | Meaning |
| --- | --- |
| `id` | Client id (or the page id for a board). |
| `kind` | `sheet` or `board`. A client MUST ignore scopes of a kind it doesn't know. |
| `order` | Order key of the sheet in the notebook. A board's is `"a0"` and never changes. |
| `height` | Sheets: the height in ink units; the width is always 1000 (see below). Boards: `null`. |
| `paper` | Sheets: the background, see below. Boards: `null`. |
| `rev` | 1 when made, one more on each change of the scope itself (not of its items). |
| `seq` | The page `seq` of the scope's last change. |
| `itemSeq` | The seq of its last item mutation, or 0 if it has never had items. This number never falls when tombstones are purged. |
| `itemCount` | Non-tombstone items in the scope, including the contents of a restorable sheet. |
| `createdBy`, `createdAt`, `updatedAt` | Author id (authenticated reads only), creation time and last change of the scope itself. Item edits do not change the scope timestamp. |
| `deletedAt` | UTC timestamp on a deleted sheet (restorable for at least 90 days), otherwise `null`. |

Coordinates are **ink units**: origin at the top-left, x to the right, y down, 1000 units = the sheet's width. A sheet
is `1000 × height`. Common heights (any finite height from 100 to 10,000 is accepted, with at most two decimals):

| Paper size | Portrait height | Landscape height |
| --- | --- | --- |
| A4 (default) | 1414.2 | 707.11 |
| US Letter | 1294.12 | 772.73 |
| 4:3 screen | 1333.33 | 750 |

`paper` is a JSON object:

```json
{ "kind": "ruled", "spacing": 33.33 }
```

| Field | |
| --- | --- |
| `kind` | `blank`, `ruled`, `grid` or `dotted`. An unknown kind draws as `blank` and is kept. |
| `spacing` | Distance between lines or dots, in ink units, 5 to 500 when present. Defaults: ruled 33.33 (7 mm on A4), grid and dotted 23.81 (5 mm). |
| `color` | Optional colour of the lines (see [colours](#colours)); clients choose a default. |
| `margin` | Optional, ruled only: x of a vertical margin line, 0 to 1000. |

Validate height as `round(height * 100) / 100 == height` after parsing. The spacing and display defaults above are for rendering. Omitted fields stay omitted on the wire. A v1 `paper` object requires a nonempty `kind` of at most 32 ASCII characters
matching the palette-token syntax. Known fields must satisfy their ranges. An unknown kind draws as blank. The server
keeps other paper fields as bounded, inert JSON. `background` is reserved for a future asset contract and is refused on
v1 creates and updates. No field grants access to an attachment.

On a board the same units apply with an arbitrary origin: coordinates may be negative.

### Items

Every item has the same envelope; only `payload` depends on `type`.

```json
{
  "id": "0193a8f3-0a41-7e52-b133-4d8e3f607182",
  "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
  "type": "stroke",
  "order": "a3",
  "rev": 2,
  "payload": { "data": "TkkBQAABKAABAAAA", "transform": [1, 0, 0, 1, 12.5, -3] },
  "bounds": [11, -4, 14, -2],
  "createdBy": "4b1e4cfc-c001-40ec-8d81-ecd8296a560b",
  "createdAt": "2026-12-09T10:31:02.114Z",
  "updatedAt": "2026-12-09T10:33:40.002Z"
}
```

| Field | |
| --- | --- |
| `id`, `scopeId` | Client ids; `scopeId` never changes. |
| `type` | `stroke`, `text`, `sticky`, `shape`; later `image` and others (see [extensibility](#extensibility)). |
| `order` | Order key: z-order within the scope, bottom first. |
| `rev` | 1 when made, one more on each change, deletion included. |
| `payload` | The content, below. |
| `bounds` | `[minX, minY, maxX, maxY]` in ink units, **computed by the server**, rounded outward to whole units. For text it is an estimate (the server has no fonts): clients measure for themselves. |
| `createdBy` | The author's user id (authenticated reads only; resolve names with `GET /api/users`). |
| `createdAt`, `updatedAt` | Creation and last edit times in UTC. |

**Stroke.** One finished pen, pencil, marker or highlighter stroke.

```json
{ "data": "TkkBQAABKAABAAAA", "transform": [1, 0, 0, 1, 12.5, -3] }
```

- `data`: the packed stroke in Nibloft's stroke format, standard base64 (RFC 4648 §4, with padding, no line breaks),
  1 to 384,000 bytes decoded (and at most 20,000 points). The colour, width, ink kind and points are inside. The server checks it and computes its
  bounds with the packed `strokeBounds(bytes)` overload of `@nibloft/surface`. Its result contains either the validated
  `bounds` object or a codec error with `code` and zero-based `offset`. A transform-only edit may reuse stored raw bytes;
  no point re-encoding takes place.
- `transform`: optional affine transform applied to the points when drawing, `x' = a·x + c·y + tx`,
  `y' = b·x + d·y + ty` (the order of `CGAffineTransform` and of canvas `setTransform`). Absent means identity. Each
  number finite, `a`, `b`, `c`, `d` within ±100, `|a·d − b·c| ≥ 0.0001`, `tx` and `ty` within ±1,000,000.

Moving, scaling or rotating a stroke changes its `transform`; recolouring or re-inking replaces its `data` under the same
id. Why a transform field rather than re-encoding the points on every move:

- A lasso move of 300 strokes made offline is 300 updates of about 150 bytes (≈ 45 kB), instead of re-uploading
  30 to 300 kB of points, and a user who drags the same selection five times before reconnecting sends small updates
  the client can merge.
- Point bytes stay unchanged during moves: they can be shared between copies or versions by hash. Re-inking or replacing
  the data validates the replacement.
- PencilKit's own stroke has a `transform` (`PKStroke.transform`), and so does every 2D canvas: both sides map it
  directly, without resampling points (which would slowly degrade a stroke moved many times).
- A partial erase keeps the transform on the pieces. For a uniform scale and rotation, inverse-transform the path and
  divide the radius by the scale before using `splitStroke`. With skew or non-uniform scale the inverse footprint is
  an ellipse. A client without a cutter for that footprint MUST leave the stroke intact and offer whole-stroke erase.

Bounds of a stroke are the axis-aligned box of the four transformed corners of the validated codec box, which includes
the observed sample widths. Round minima down and maxima up after transforming. The derived bounds may exceed the input
coordinate range. A sheet renderer clips to the sheet; clipping never removes stored ink.

**Text.** A text box (typed labels on a sheet, text on a board).

```json
{ "x": 120, "y": 80, "text": "Lecture 4 — Variance", "size": 28, "color": "default", "width": 600 }
```

| Field | |
| --- | --- |
| `x`, `y` | Top-left corner of the box. |
| `text` | Plain text, 0 to 10,000 Unicode scalar values. Allow LF and TAB; refuse other C0 and C1 controls and unpaired surrogates. |
| `size` | Font size in ink units, 1 to 1,000. |
| `color` | A [colour](#colours). |
| `width` | Optional wrapping width in ink units, 1 to 100,000. Without it, lines don't wrap. |
| `align` | Optional `left` (default), `center`, `right`. |

**Sticky.** A sticky note.

```json
{ "rect": [400, 200, 220, 220], "text": "Ask about question 3", "color": "yellow", "size": 20 }
```

`rect` is `[x, y, width, height]` (width and height 1 to 100,000), `text` as for text, `color` the note's colour, `size`
an optional font size (default 20, range 1 to 1,000). Its bounds are the rectangle itself. For text bounds, normalize
nothing: split on LF, count Unicode scalars per line (TAB counts as four), and estimate each as `size * 0.6` wide.
Without a width, use the widest estimated line and one line per LF-delimited segment. With a width, use that width
and count each segment as at least one line and otherwise `ceil(estimatedWidth / width)` lines. The height is the
line count times `size * 1.2`. Round the resulting box outward.

##### Drawing text

The server never lays text out; the rules above only estimate bounds. A client draws text and sticky notes this way,
so that two clients show the same board as nearly as their fonts allow.

- **Font and lines.** Use the platform's regular sans-serif interface font at `size` ink units. Line boxes are
  `1.2 × size` tall. Place the baseline from the font's ascent and descent at that size, with half the leading on each
  side. LF starts a new line, including an empty one. Measure and draw each TAB as four U+0020 spaces. Keep the stored
  text as received.
- **Text items.** `(x, y)` is the top-left of the first line box, with no padding. With `width`, wrap greedily at
  U+0020 spaces using the measured advance of the whole candidate line; trailing U+0020 spaces count neither for the
  fit nor for alignment. Break a word wider than the box between extended grapheme clusters and keep a cluster wider
  than the box whole on its own line. Without `width`, only LF breaks lines and the alignment box is as wide as the
  widest measured line. Apply `align` within that box.
- **Sticky notes.** Inset the text by `0.6 × size` on every side, wrap it at the note's width less the insets, align
  it top-left, draw it in `default` and clip it to the inset rectangle. Composite the fill over the board background so
  that the note is opaque. The stored rectangle is authoritative: an editing client may make it taller, within the
  protocol limits, during an explicit edit, and seeing other line breaks on another client never causes a write.
- **Differences between clients.** Glyphs, line breaks and visual extents may differ, because fonts and shaping
  engines do. Use the local layout for drawing, hit-testing and culling, and leave the server's bounds estimate as it
  is. A note's stored height reflects the metrics of the client that wrote it, so another client may clip a little
  more or less of its text.
- **View.** At 100 %, one ink unit is one CSS pixel (one point on iPadOS). The position and zoom of a board's camera
  are local to each client and are not stored.

**Shape.**

```json
[
  { "shape": "arrow", "from": [100, 100], "to": [300, 180], "stroke": { "color": "#1d4ed8", "width": 4 } },
  { "shape": "ellipse", "rect": [500, 100, 200, 120], "stroke": { "color": "default", "width": 3 }, "fill": "#fde68a80" }
]
```

| Field | |
| --- | --- |
| `shape` | `line`, `arrow`, `rect` or `ellipse`. |
| `from`, `to` | Line and arrow: the two ends, `[x, y]`. |
| `rect` | Rect and ellipse: `[x, y, width, height]`, width and height 0 to 1,000,000. |
| `stroke` | `{ "color", "width" }`, width 0.1 to 500 ink units. |
| `fill` | Optional fill colour (rect and ellipse). Absent: no fill. |
| `heads` | Optional, arrow only: `end` (default) or `both`. |

For shape bounds take the box of the endpoints or rectangle and extend it by half the stroke width on all sides.
For arrows extend it by four stroke widths instead, to include arrowheads. Draw arrowheads with length at most three
stroke widths and half-width at most two stroke widths. A client may draw smaller heads on a short arrow. Refuse known geometry fields used with the wrong shape kind.

#### Colours

`#rrggbb` or `#rrggbbaa` in lowercase, or a palette token `^[a-z][a-z0-9-]{0,31}$`. The token `default` is the ink
colour that flips in dark mode; other tokens are the app's palette names (`yellow`, `blue`…). A client draws an unknown
token as `default`.

#### Numbers

Every input coordinate and size MUST be a finite JSON number within ±1,000,000 and within the narrower range of its
field where specified. Scientific notation is valid if the parsed number is in range. Unknown payload extensions
may use any finite JSON number.

### Extensibility

What a newer client or server adds must survive an older one.

- **New fields in a payload** are optional and may be ignored when drawing. The server keeps any field it doesn't
  know, as given (within the payload size limit), and returns it. A payload has no version number: an incompatible
  change is a **new item type name**, never a new meaning for an old field.
- **Updates are merge patches** ([RFC 7396](https://www.rfc-editor.org/rfc/rfc7396)): a client sends only the fields it
  changes; objects merge recursively, arrays and other values replace, and `null` removes. A client MUST NOT send a whole
  payload to change part of it. So an older client that edits the text of a sticky note keeps a newer client's fields.
- **Unknown item types** coming from the server: a client MUST keep them in its store with their payload, MAY draw a
  neutral placeholder at `bounds`, MAY change their `order` and MAY delete them as part of an explicit user action that
  covers them (selecting and deleting, clearing a sheet), and MUST NOT send payload patches for them.
- The server refuses item types it doesn't support (`unsupported_item_type`). All four v1 types are valid on both scope
  kinds. The manifest lists the types it accepts (`itemTypes`); a client MUST NOT create other types there.
- **Unknown scope kinds and paper fields** are kept. A client does not open a scope of an unknown kind and draws an unknown paper kind as blank.
- **Unknown fields in an answer** (manifest, items, results): clients MUST ignore them. Unknown fields in a request are
  refused (`invalid_input`), except inside payloads and `paper`, so that a typo is not silently dropped. Unknown JSON is inert, including in
  exports and private rendering. Count at most eight nested containers, including the object root; reject non-finite numbers, invalid
  Unicode and the keys `__proto__`, `prototype`, and `constructor` at any depth. Merge own properties only. A complete
  payload and a patch must be a JSON object; validate the result after merging. Required fields cannot be removed.

### Limits

| What | At most | Why this number |
| --- | --- | --- |
| Decoded stroke `data` | 384,000 bytes | The codec's byte limit. |
| Item payload JSON, excluding stroke `data` | 32 KiB | Text and extension fields, including stroke transforms. |
| Paper JSON | 2 KiB | A manifest contains all retained sheets. |
| Live items on a sheet | 10,000 | A dense sheet holds about 1,000 handwritten strokes. |
| Item bytes on a sheet | 8 MiB | Counts all non-tombstone items of that sheet. |
| Live sheets in a notebook | 500 | A semester of daily lectures. |
| Retained sheets including deleted ones | 1,000 | Bounds the manifest and the restorable sheets. |
| Retained item bytes on a page | 256 MiB | Includes items on deleted sheets until their purge. |
| Live items on a board | 20,000 | The whole board is read, a page of results at a time. |
| Item bytes on a board | 32 MiB | |
| Issued item ids per page | 1,000,000 | Includes live, deleted and retired ids. |
| Issued scope ids per page | 2,000 | Includes live, deleted and retired ids. |
| Unexpired operation receipts per page | 1,000,000 | One operation per stroke for every item id a page can issue; bounds order-only churn. |
| Operations per request | 200 | |
| Explicit mutations per operation | 2,000 | A typical dense-sheet lasso fits in one operation. |
| Explicit mutations per request | 5,000 | |
| Request body | 5 MiB | Existing Fastify JSON body limit. |
| Records per read page | 2,000 and 4 MiB of JSON | Items and tombstones share both limits. |

Sizes are bytes of UTF-8 compact JSON, excluding transport compression. Item bytes for storage limits are the size of the
stored JSON payload (without stroke `data`) plus the decoded stroke byte length and 128 bytes per non-tombstone item.
An oversized item, paper object or operation gets `too_large` (413) with no mutations applied. If a batch exceeds
the body limit it is refused whole with `payload_too_large` (413); split between operations. The manifest advertises
the limits. A capacity failure is `limit_exceeded` (409), with `limit` naming the field in `SurfaceLimits`.
Live space can be freed by deleting items or deleting a sheet and waiting for its purge. A full receipt budget clears as maintenance removes expired receipts. Its result includes `retryAt` (when the
oldest receipt becomes eligible for purging). Where an issued-id quota is reached, keep working in a new page
using an explicit copy or keep pending work in recovery. A new copy starts with its copied live ids counted.

## Tables

This section describes server storage. Clients use the wire fields, limits and sequencing rules in the surrounding sections.

All in SQLite, in additive migrations (`0063_surface_sync` and `0064_surface_live_text` in `apps/server/migrations`). The migration follows the page-type foundation. It adds these tables and lifecycle triggers; it keeps the existing page columns. Integer surrogate keys keep the item rows and their indexes small (see the [estimate](#size-estimate)).

### SQL

```sql
-- One row for the whole instance. The incarnation changes when the database is restored from a backup.
CREATE TABLE sync_instance (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  incarnation     TEXT    NOT NULL,              -- 32 lowercase hex characters
  rotate_on_start INTEGER NOT NULL DEFAULT 0,    -- set in backup copies; see "Lifecycle"
  rotated_at      INTEGER NOT NULL               -- ms
);
INSERT INTO sync_instance (id, incarnation, rotated_at)
  VALUES (1, lower(hex(randomblob(16))), CAST(unixepoch('subsec') * 1000 AS INTEGER));

-- One row per Notebook or Whiteboard page.
CREATE TABLE surface_heads (
  pk             INTEGER PRIMARY KEY,
  page_id        TEXT    NOT NULL UNIQUE REFERENCES pages(id) ON DELETE CASCADE,
  page_type      TEXT    NOT NULL CHECK (page_type IN ('notebook', 'whiteboard')),
  schema_version INTEGER NOT NULL DEFAULT 1,
  generation     INTEGER NOT NULL DEFAULT 1 CHECK (generation BETWEEN 1 AND 9007199254740991),
  seq            INTEGER NOT NULL DEFAULT 0 CHECK (seq BETWEEN 0 AND 9007199254740991),
  low_water      INTEGER NOT NULL DEFAULT 0 CHECK (low_water BETWEEN 0 AND seq),
  live_scopes    INTEGER NOT NULL DEFAULT 0,
  live_items     INTEGER NOT NULL DEFAULT 0,
  retained_bytes INTEGER NOT NULL DEFAULT 0,
  retained_scopes INTEGER NOT NULL DEFAULT 0,
  issued_items   INTEGER NOT NULL DEFAULT 0,
  issued_scopes  INTEGER NOT NULL DEFAULT 0,
  receipt_count  INTEGER NOT NULL DEFAULT 0,
  text_dirty     INTEGER NOT NULL DEFAULT 0,     -- the search text needs rebuilding
  text_indexed_at INTEGER,                      -- last search projection time in ms
  updated_at     INTEGER NOT NULL
);

CREATE INDEX surface_heads_dirty ON surface_heads(pk) WHERE text_dirty = 1;

CREATE TABLE surface_scopes (
  pk          INTEGER PRIMARY KEY,
  head        INTEGER NOT NULL REFERENCES surface_heads(pk) ON DELETE CASCADE,
  id          TEXT    NOT NULL,                  -- canonical UUID
  kind        TEXT    NOT NULL CHECK (kind IN ('sheet', 'board')),
  order_key   TEXT    NOT NULL,
  height      REAL,                              -- sheets only
  paper       TEXT,                              -- JSON, sheets only
  rev         INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  item_seq    INTEGER NOT NULL DEFAULT 0,
  restored_seq INTEGER NOT NULL DEFAULT 0,
  live_items  INTEGER NOT NULL DEFAULT 0,
  live_bytes  INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE UNIQUE INDEX surface_scopes_id ON surface_scopes(head, id);
CREATE UNIQUE INDEX surface_scopes_head_pk ON surface_scopes(head, pk);   -- target of the items' foreign key
CREATE INDEX surface_scopes_tombstones ON surface_scopes(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX surface_scopes_author ON surface_scopes(created_by);

CREATE TABLE surface_items (
  head        INTEGER NOT NULL,
  scope       INTEGER NOT NULL,
  id          BLOB    NOT NULL,                  -- the UUID's 16 bytes
  type        TEXT    NOT NULL,
  order_key   TEXT    NOT NULL,
  rev         INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  payload     TEXT,                              -- JSON without the stroke bytes; NULL on tombstones
  data        BLOB,                              -- stroke bytes; NULL otherwise and on tombstones
  min_x INTEGER, min_y INTEGER, max_x INTEGER, max_y INTEGER,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  -- An item can only point at a scope of its own page.
  FOREIGN KEY (head, scope) REFERENCES surface_scopes(head, pk) ON DELETE CASCADE
);
CREATE UNIQUE INDEX surface_items_id ON surface_items(head, id);
CREATE INDEX surface_items_scope_seq ON surface_items(head, scope, seq);
CREATE INDEX surface_items_tombstones ON surface_items(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX surface_items_author ON surface_items(created_by);
CREATE INDEX surface_items_live_text ON surface_items(head, scope) WHERE deleted_at IS NULL AND type IN ('text', 'sticky');

-- One row per applied operation, for idempotent retries.
CREATE TABLE surface_receipts (
  head        INTEGER NOT NULL REFERENCES surface_heads(pk) ON DELETE CASCADE,
  op_id       BLOB    NOT NULL,                  -- 16 bytes
  actor       TEXT    NOT NULL,                  -- users.id; no foreign key, receipts expire anyway
  hash        BLOB    NOT NULL,                  -- first 16 bytes of SHA-256 of the canonical operation
  seq         INTEGER NOT NULL,                  -- highest seq the operation wrote
  created_at  INTEGER NOT NULL,
  duplicate_count INTEGER                      -- NULL for an ordinary operation
);
CREATE UNIQUE INDEX surface_receipts_op ON surface_receipts(head, op_id);
CREATE INDEX surface_receipts_age ON surface_receipts(created_at);
CREATE INDEX surface_receipts_head_age ON surface_receipts(head, created_at);

-- Forget content and revisions at purge; keep the ids reserved until the page is purged.
CREATE TABLE surface_retired_items (
  head INTEGER NOT NULL REFERENCES surface_heads(pk) ON DELETE CASCADE,
  id BLOB NOT NULL,
  PRIMARY KEY (head, id)
) WITHOUT ROWID;
CREATE TABLE surface_retired_scopes (
  head INTEGER NOT NULL REFERENCES surface_heads(pk) ON DELETE CASCADE,
  id TEXT NOT NULL,
  PRIMARY KEY (head, id)
) WITHOUT ROWID;

-- Durable reservations for typed page creates with a caller-provided id.
CREATE TABLE surface_create_keys (
  actor TEXT NOT NULL,
  op_id BLOB NOT NULL,
  hash BLOB NOT NULL,
  page_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (actor, op_id)
) WITHOUT ROWID;

-- Permanently deleted server-assigned surface IDs cannot become another drawing's IDs.
CREATE TABLE surface_retired_pages (id TEXT PRIMARY KEY NOT NULL);

CREATE TRIGGER surface_retire_page_id BEFORE DELETE ON pages
WHEN OLD.page_type IN ('notebook', 'whiteboard')
  AND NOT EXISTS (SELECT 1 FROM surface_create_keys WHERE page_id = OLD.id)
BEGIN
  INSERT INTO surface_retired_pages (id) VALUES (OLD.id);
END;

-- The reservation is written after the frame, in its create transaction, and survives purge.
CREATE TRIGGER surface_reserved_page_id BEFORE INSERT ON pages
WHEN EXISTS (SELECT 1 FROM surface_create_keys WHERE page_id = NEW.id)
  OR EXISTS (SELECT 1 FROM surface_retired_pages WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'page_id_unavailable');
END;

CREATE TRIGGER surface_head_matches_page BEFORE INSERT ON surface_heads
WHEN NOT EXISTS (
  SELECT 1 FROM pages
  WHERE id = NEW.page_id AND kind IN ('page', 'row') AND page_type = NEW.page_type
)
BEGIN
  SELECT RAISE(ABORT, 'invalid_surface_head');
END;

CREATE TRIGGER surface_forget_receipts AFTER UPDATE OF generation ON surface_heads
WHEN OLD.generation <> NEW.generation
BEGIN
  DELETE FROM surface_receipts WHERE head = NEW.pk;
  UPDATE surface_heads SET receipt_count = 0 WHERE pk = NEW.pk;
END;

-- Detaching deleted accounts changes authenticated read metadata, not content revisions.
CREATE TRIGGER surface_scope_author_removed AFTER UPDATE OF created_by ON surface_scopes
WHEN OLD.created_by IS NOT NULL AND NEW.created_by IS NULL
BEGIN
  UPDATE surface_heads SET seq = seq + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE pk = NEW.head;
  UPDATE surface_scopes SET seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head) WHERE pk = NEW.pk;
END;

CREATE TRIGGER surface_item_author_removed AFTER UPDATE OF created_by ON surface_items
WHEN OLD.created_by IS NOT NULL AND NEW.created_by IS NULL AND NEW.deleted_at IS NULL
BEGIN
  UPDATE surface_heads SET seq = seq + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE pk = NEW.head;
  UPDATE surface_items SET seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head)
  WHERE head = NEW.head AND id = NEW.id;
  UPDATE surface_scopes SET item_seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head) WHERE pk = NEW.scope;
END;

CREATE TRIGGER surface_page_reach_changed AFTER UPDATE OF deleted_at ON pages
WHEN (OLD.deleted_at IS NULL) <> (NEW.deleted_at IS NULL)
BEGIN
  UPDATE surface_heads SET generation = generation + 1, seq = seq + 1, low_water = seq + 1,
    updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
  WHERE page_id IN (
    WITH RECURSIVE affected(id) AS (
      SELECT NEW.id
      UNION
      SELECT p.id FROM pages p JOIN affected a ON p.parent_id = a.id
    )
    SELECT id FROM affected
  );
END;
```

What each index is for:

| Index | Read path |
| --- | --- |
| `surface_heads.page_id` (unique) | Every request: page id to head. |
| `surface_scopes_id` | Mutations and reads naming a scope id; uniqueness of scope ids in a page. |
| `surface_scopes_head_pk` | The items' composite foreign key (SQLite needs a unique index on the target columns). |
| `surface_items_id` | Mutations by item id; uniqueness of item ids in a page (live or tombstone). |
| `surface_items_scope_seq` | Full and delta reads, duplication and scope deletion; its prefix is the composite FK. Search and export may sort one bounded scope by order key and id. |
| `surface_items_tombstones` | The hourly purge (partial: only tombstones are in it). |
| `surface_items_live_text` | Whether moving, deleting or restoring a sheet changes the search projection, and building it (partial: live text and sticky notes only). Queries spell the condition exactly as the index does. |
| `surface_receipts_op` | Retry lookup. Keyed by (page, operation id); the `actor` must also match (see [receipts](#receipts)). |
| `surface_receipts_age`, `surface_scopes_tombstones` | The hourly purge. |
| `surface_receipts_head_age` | Earliest expiry for a full receipt budget. |
| `surface_heads_dirty` | Select pending search projections in bounded batches. |
| `surface_scopes_author`, `surface_items_author` | Detach authors during account deletion without scanning all surface rows. |
| Retired-id primary keys | Reject id reuse and cascade permanent page deletion. |
| `surface_create_keys` primary key and unique page id | Retry, per-actor count, and page-id reservation lookups. |
| `surface_retired_pages` primary key | Reject reuse of a permanently deleted, server-assigned surface page ID. |

Deleting a page for good cascades to its head, scopes, items, receipts and retired ids. The typed create
reservation survives so a lost response cannot recreate a purged page. For a server-assigned surface page, retain
only its ID on permanent deletion. This prevents a caller-chosen UUID from giving a new page the same epoch and
scope as a purged one, particularly a Whiteboard whose scope ID equals its page ID. `PRAGMA foreign_keys = ON` is already set in `db/index.ts`. The composite foreign key makes
it impossible to store an item under another page's sheet, whatever the code above it does.

### In Drizzle

The SQL above is authoritative (the migration is written by hand, as some existing ones are). `schema.ts` mirrors it:

```ts
export const syncInstance = sqliteTable("sync_instance", {
  id: integer("id").primaryKey(),
  incarnation: text("incarnation").notNull(),
  rotateOnStart: integer("rotate_on_start", { mode: "boolean" }).notNull().default(false),
  rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }).notNull(),
});

export const surfaceHeads = sqliteTable("surface_heads", {
  pk: integer("pk").primaryKey(),
  pageId: text("page_id").notNull().unique().references(() => pages.id, { onDelete: "cascade" }),
  pageType: text("page_type", { enum: ["notebook", "whiteboard"] }).notNull(),
  schemaVersion: integer("schema_version").notNull().default(1),
  generation: integer("generation").notNull().default(1),
  seq: integer("seq").notNull().default(0),
  lowWater: integer("low_water").notNull().default(0),
  liveScopes: integer("live_scopes").notNull().default(0),
  liveItems: integer("live_items").notNull().default(0),
  retainedBytes: integer("retained_bytes").notNull().default(0),
  retainedScopes: integer("retained_scopes").notNull().default(0),
  issuedItems: integer("issued_items").notNull().default(0),
  issuedScopes: integer("issued_scopes").notNull().default(0),
  receiptCount: integer("receipt_count").notNull().default(0),
  textDirty: integer("text_dirty", { mode: "boolean" }).notNull().default(false),
  textIndexedAt: integer("text_indexed_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("surface_heads_dirty").on(t.pk).where(sql`text_dirty = 1`)]);

export const surfaceScopes = sqliteTable(
  "surface_scopes",
  {
    pk: integer("pk").primaryKey(),
    head: integer("head").notNull().references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    id: text("id").notNull(),
    kind: text("kind", { enum: ["sheet", "board"] }).notNull(),
    orderKey: text("order_key").notNull(),
    height: real("height"),
    paper: text("paper", { mode: "json" }).$type<Record<string, unknown>>(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    itemSeq: integer("item_seq").notNull().default(0),
    restoredSeq: integer("restored_seq").notNull().default(0),
    liveItems: integer("live_items").notNull().default(0),
    liveBytes: integer("live_bytes").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("surface_scopes_id").on(t.head, t.id),
    uniqueIndex("surface_scopes_head_pk").on(t.head, t.pk),
    index("surface_scopes_tombstones").on(t.deletedAt).where(sql`deleted_at IS NOT NULL`),
    index("surface_scopes_author").on(t.createdBy),
  ],
);

export const surfaceItems = sqliteTable(
  "surface_items",
  {
    head: integer("head").notNull(),
    scope: integer("scope").notNull(),
    id: blob("id", { mode: "buffer" }).notNull(),
    type: text("type").notNull(),
    orderKey: text("order_key").notNull(),
    rev: integer("rev").notNull(),
    seq: integer("seq").notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>(),
    data: blob("data", { mode: "buffer" }),
    minX: integer("min_x"),
    minY: integer("min_y"),
    maxX: integer("max_x"),
    maxY: integer("max_y"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    foreignKey({ columns: [t.head, t.scope], foreignColumns: [surfaceScopes.head, surfaceScopes.pk] }).onDelete("cascade"),
    uniqueIndex("surface_items_id").on(t.head, t.id),
    index("surface_items_scope_seq").on(t.head, t.scope, t.seq),
    index("surface_items_tombstones").on(t.deletedAt).where(sql`deleted_at IS NOT NULL`),
    index("surface_items_author").on(t.createdBy),
    index("surface_items_live_text").on(t.head, t.scope).where(sql`deleted_at IS NULL AND type IN ('text', 'sticky')`),
  ],
);

export const surfaceReceipts = sqliteTable(
  "surface_receipts",
  {
    head: integer("head").notNull().references(() => surfaceHeads.pk, { onDelete: "cascade" }),
    opId: blob("op_id", { mode: "buffer" }).notNull(),
    actor: text("actor").notNull(),
    hash: blob("hash", { mode: "buffer" }).notNull(),
    seq: integer("seq").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    duplicateCount: integer("duplicate_count"),
  },
  (t) => [
    uniqueIndex("surface_receipts_op").on(t.head, t.opId),
    index("surface_receipts_age").on(t.createdAt),
    index("surface_receipts_head_age").on(t.head, t.createdAt),
  ],
);

// SQLite's WITHOUT ROWID option and the triggers are declared by the SQL migration.
export const surfaceRetiredItems = sqliteTable("surface_retired_items", {
  head: integer("head").notNull().references(() => surfaceHeads.pk, { onDelete: "cascade" }),
  id: blob("id", { mode: "buffer" }).notNull(),
}, (t) => [primaryKey({ columns: [t.head, t.id] })]);

export const surfaceRetiredScopes = sqliteTable("surface_retired_scopes", {
  head: integer("head").notNull().references(() => surfaceHeads.pk, { onDelete: "cascade" }),
  id: text("id").notNull(),
}, (t) => [primaryKey({ columns: [t.head, t.id] })]);

export const surfaceRetiredPages = sqliteTable("surface_retired_pages", {
  id: text("id").primaryKey(),
});

export const surfaceCreateKeys = sqliteTable("surface_create_keys", {
  actor: text("actor").notNull(),
  opId: blob("op_id", { mode: "buffer" }).notNull(),
  hash: blob("hash", { mode: "buffer" }).notNull(),
  pageId: text("page_id").notNull().unique(),
}, (t) => [primaryKey({ columns: [t.actor, t.opId] })]);
```

### Where `seq` comes from

`surface_heads.seq` is the page's own counter. Inside the write transaction the server reads it once, gives `seq + 1`,
`seq + 2`… to each row it writes (every item and scope row changed gets its own number), and stores the last one back
before committing. Each mutated row's `seq` is therefore unique within the page and strictly increasing in commit order.

One request may allocate several numbers and commit them together. Later committed writes receive higher numbers.
A row can have been superseded or purged, so a reader can see seq 42 without seeing a row stamped 41. The head and all
visible row states at a read boundary come from the same committed SQLite snapshot. Maintenance that changes visible
metadata without rewriting an item (purge and page lifecycle transitions) also increments the head once.
Set the head's `updated_at` on initialization and seq changes. A scope or item's creation fields are immutable
except to detach a deleted author, and its update time changes when its content revision changes. Author
detachment gets a new seq and leaves editable content revisions intact.

Use synchronous `better-sqlite3` transaction callbacks for the whole read or write, including authorization checks.
Start the outer write transaction with `BEGIN IMMEDIATE` (`db.transaction(fn).immediate()` or Drizzle's
`{ behavior: "immediate" }`). A deferred read transaction is sufficient for a pull. With WAL, a separate reader
does not see uncommitted changes. A read on the writer's own connection **does** see them, including inside a
savepoint. Never await, invoke an HTTP read handler, flush events or publish a cursor inside a write transaction.
A deferred write that read before another connection committed can fail its upgrade with `SQLITE_BUSY_SNAPSHOT`;
retry a fresh transaction. Return `503 busy` if SQLite stays busy.

Set `PRAGMA synchronous = FULL` on the writable connection in `openDb`. WAL alone, or `synchronous = NORMAL`,
does not promise the last acknowledged commits survive power loss. Acknowledge only after the outer transaction
commits. This relies on the filesystem and hardware honoring SQLite's sync calls. Backup restore deliberately rolls
back to the selected snapshot and needs the reconciliation below.

The page counter keeps cursors local to the page. SQLite still serializes writes for the whole database. Sequences,
revisions and generations are non-negative JSON safe integers, with revisions and generations starting at 1.
Never wrap. Treat an attempted overflow as a server error, roll back and require operator intervention.

### Size estimate

For the planning fixture, 50 sheets × 1,000 strokes with 30 points each (5.1–11.1 MB of packed points, the figure in
the page-types review), estimated from SQLite's record format, before measurement:

| Part | Per row | × 50,000 |
| --- | --- | --- |
| Item row without `data` (record header, keys, 16-byte id, type, order, rev, seq, integer bounds, author id, two times) | ≈ 115 B | ≈ 5.8 MB |
| `data` | 100–220 B | 5–11 MB |
| `surface_items_id` entry | ≈ 29 B | ≈ 1.5 MB |
| `surface_items_scope_seq` entry | ≈ 19 B | ≈ 1.0 MB |
| Receipts (≈ 128 B with both indexes), if each stroke were its own operation | ≈ 128 B | ≈ 6.4 MB |

Rows and indexes add roughly 1 to 1.5 times the payload, before page slack (10–15%) and the WAL. The largest fixed cost
is the 36-byte author id; replacing it by an integer is possible later. Receipts drop by an order of magnitude when the
client groups the strokes it has not yet sent into one operation (see [the client algorithm](#the-client-algorithm)),
and they are purged after 90 days. Scopes and heads are negligible (50 rows). The benchmark measures the real figures.

## Epochs and cursors

Three values let a client tell "nothing changed" from "something changed" from "what you hold no longer means
anything here":

| Name | Scope | Changes when | Effect |
| --- | --- | --- | --- |
| `incarnation` | The instance | The database is restored from a backup (or an administrator rotates it) | Every cursor, rev and pending operation the client holds for this server is void. |
| `generation` | A page | The page or an ancestor is trashed or restored, or a later feature replaces the page body | Every cursor, rev and pending operation for this page is void. |
| `seq` | A page | Every change | Cursors are `seq` values. |

The pair (`incarnation`, `generation`) is the page's **epoch**. Every read answer carries it as
`"epoch": { "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c", "generation": 3 }`. Incarnations are 32 lowercase hexadecimal
characters. Generations and revisions are positive safe integers. Sequences, cursors and item sequences are non-negative
safe integers (maximum 2⁵³ − 1). A `seq` or a `rev` only means something together with the epoch it
was read in; a client MUST store the epoch with its cursors and revs, and MUST send it with every delta read and every
operation.

A **cursor** is a `seq` value given by the last page of a completed item read of one scope (`cursor` in the answer, see
below). It means: "you have every change of this scope up to and including this `seq`". Nothing else is a cursor: not
the `seq` of the manifest, the body descriptor or a change hint, and nothing in a write answer.

The **low-water mark** (`lowWater`) is the highest seq covered by a purge or an epoch boundary. It never falls
within one incarnation. For a cursor at or above the mark, a delta can reconstruct the scope's latest states,
including deletions. It returns each item's latest state; it need not return intermediate revisions.

An accepted operation takes numbers above its original `baseSeq`. Purging its receipt raises `lowWater` past
that original base. The same operation can then no longer run. Treat a sent operation as immutable even after the
receipt expires. A client that replaces its base and operation id is issuing a new command. Independently of the
horizon, create checks both current and retired ids. A new command cannot reuse a purged item or sheet id.

Below the mark the server answers `410 resync_required` for reads and `rebase_required` for operations. An old
operation may still have a receipt; such a retry returns the saved result after epoch and access checks.

## Reading

All reads need at least the viewer role on the page (`requirePageRole(…, "viewer")`); anything else, including a page
in the trash, answers 404 `not_found`. A page that exists and is readable but is not a Notebook or Whiteboard answers
409 `unsupported_page_type`. Each HTTP read runs in one synchronous SQLite read transaction, so authorization, the head and rows come from the
same snapshot. An authorized type mismatch includes `pageType` (which can be null) and the `body` URL as in [Page types](PAGE_TYPES.md). A recognized
surface with a missing head yields `409 surface_body_unavailable`; the server logs the integrity error. Authenticated
reads include `createdBy: null` when the account no longer exists. Dates on the wire are UTC ISO 8601 with milliseconds.

### Manifest

`GET /api/pages/:id/surface` has no query parameters.

```json
{
  "pageId": "8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6",
  "pageType": "notebook",
  "schemaVersion": 1,
  "epoch": { "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c", "generation": 1 },
  "seq": 4711,
  "lowWater": 1203,
  "scopes": [
    {
      "id": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
      "kind": "sheet",
      "order": "a0",
      "height": 1414.2,
      "paper": { "kind": "ruled", "spacing": 33.33 },
      "rev": 1,
      "seq": 12,
      "itemSeq": 4690,
      "itemCount": 812,
      "createdBy": "4b1e4cfc-c001-40ec-8d81-ecd8296a560b",
      "createdAt": "2026-12-01T09:00:00.000Z",
      "updatedAt": "2026-12-01T09:00:00.000Z",
      "deletedAt": null
    }
  ],
  "itemTypes": ["stroke", "text", "sticky", "shape"],
  "limits": {
    "strokeBytes": 384000,
    "payloadJsonBytes": 32768,
    "textChars": 10000,
    "paperJsonBytes": 2048,
    "sheetItems": 10000,
    "sheetBytes": 8388608,
    "notebookSheets": 500,
    "retainedSheets": 1000,
    "pageBytes": 268435456,
    "boardItems": 20000,
    "boardBytes": 33554432,
    "issuedItemIds": 1000000,
    "issuedScopeIds": 2000,
    "receiptsPerPage": 1000000,
    "opsPerRequest": 200,
    "mutationsPerOperation": 2000,
    "mutationsPerRequest": 5000,
    "requestBytes": 5242880,
    "itemsPerPage": 2000,
    "readPageBytes": 4194304,
    "retentionDays": 90
  },
  "actions": { "edit": true }
}
```

- `limits` has every field of `SurfaceLimits`, including for a manifest of the other surface type.
- `scopes` is **complete** for the caller. For authenticated reads it includes live and restorable deleted sheets,
  sorted by (`order`, `id`). There are at most 1,000 entries total. A new manifest replaces the cached one.
- `seq` is the page head. A kept scope needs a read if it has no cursor, its `itemSeq` is above that cursor, its
  cursor is outside `[lowWater, seq]`, or the epoch changed. A restored sheet with unchanged items may reuse a valid
  cursor. An item read identifies only its own scope and never advances another scope's cursor.
- `actions.edit` requires editor or full access, an unlocked page and a writable credential. Precedence for
  `actions.reason` is `read_only_token`, then `role`, then `locked`.
- After authorization, send a weak ETag `W/"<SHA-256 hex>"` calculated from the canonical JSON of the actual manifest.
  Send 304 with no body when `If-None-Match` is `*` or contains the matching weak or strong tag. ETag and cache policy
  are present on 200 and 304. Changes to `lowWater`, actions, configuration and author redaction can matter without an item update.

### Items of a scope

`GET /api/pages/:id/surface/scopes/:scopeId/items`

| Query | |
| --- | --- |
| `since` | A cursor. Absent: a **full** read. |
| `epoch` | `<incarnation>.<generation>`, required with `since`. Incarnation is 32 lowercase hex characters and generation is a positive decimal safe integer. |
| `next` | The continuation token of the previous page. Send it alone. |
| `limit` | Items per page, 1 to 2,000, default 1,000. The server also ends a page at 4 MiB of UTF-8 JSON, envelope and continuation token included. |

Numbers in the query are unsigned base-10 safe integers, with no signs, whitespace or leading zeros except `0`.
Use `epoch` exactly with `since`, and send no unknown or repeated query keys. A malformed query or invalid token
gets `400 invalid_input` after route access checks. An id in the path that does not resolve in this page gets 404.

Answer:

```json
{
  "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
  "epoch": { "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c", "generation": 1 },
  "mode": "delta",
  "items": [
    {
      "id": "0193a8f3-0a41-7e52-b133-4d8e3f607182",
      "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
      "type": "stroke",
      "order": "a3",
      "rev": 2,
      "payload": { "data": "TkkBQAABKAABAAAA" },
      "bounds": [-1, -1, 1, 1],
      "createdBy": "4b1e4cfc-c001-40ec-8d81-ecd8296a560b",
      "createdAt": "2026-12-09T10:31:02.114Z",
      "updatedAt": "2026-12-09T10:33:40.002Z"
    }
  ],
  "deleted": [{ "id": "0193a8f3-1b52-7f63-8244-5e9f40718293", "rev": 3 }],
  "next": null,
  "cursor": 4711
}
```

- Full mode starts from an empty scope and returns current live items plus tombstones for items deleted after the read
  started. Delta mode starts from the committed local scope at `since` and returns current states of changed items.
  Both arrays are in ascending row seq within each array. Sort the visible drawing by (`order`, `id`).
- An id appears at most once in one response. It may appear on a later page with a higher revision, or the same
  revision when author metadata was detached. Stage the read
  separately from live local state. A later state in the same epoch supersedes an earlier one. A tombstone removes
  the item and records its revision. On the last page, publish the staged scope and save its cursor atomically.
- If the read is interrupted or refused, discard its staging area and restart from the last committed cursor, or run
  a full read when required. An empty scope returns empty arrays and a cursor. Pending local work is outside staging.

Rows are read using `surface_items_scope_seq`:

- Delta: `seq > after`, with `after = since` initially.
- Full: read the head as the starting pin `P`. Read `seq > after`, initially zero, and include live rows or tombstones
  with `seq > P`.
- Each next page starts strictly after the last row included in the answer. Count both arrays against `limit`.
  Inspect at most one allowed row beyond the size/count cutoff to decide if there is another page. Each valid record
  fits in an empty page. Never advance past a record that was excluded for size.
- `next` carries a signed, opaque token and `cursor: null` until the last page. A token contains a version, page and
  scope ids, the access context, mode, original `since` or pin, `after`, limit, epoch and expiry. Encode compact UTF-8
  JSON as unpadded base64url and append a period and unpadded base64url HMAC-SHA-256 of that encoded segment, using a
  continuation key derived from the app secret for this purpose. Limit token length to 2,048 characters, verify the
  full MAC in constant time and reject invalid or mismatched bindings. Bind it to the authenticated user and credential
  class (session or token id), or the public link id. Every request rechecks current access.
- Keep the original expiry on every continuation (15 minutes from the first request). Check the original `since`
  or pin against the current `lowWater` on **every** page, including full continuations. If the mark passed it,
  restart with a full read. A valid expired token gets `410 resync_required` / `continuation_expired`.
- The last page returns the head seq in that transaction as `cursor`. This is a rolling scan with a starting pin and
  a consistent **final** snapshot of the scope's editable content. It does not keep a SQLite snapshot or a transaction open between HTTP requests.

A row that changes during paging is assigned a new seq above the completed range when it changes. The final state is
either the latest state seen earlier, or a later state read at its new position. If the row was deleted behind the scan,
its newer tombstone is ahead and removes it. A purge that could erase a required tombstone invalidates the scan before
a cursor can be published. Changes committed after the final transaction are left for the next delta. If continuous
editing prevents finishing before expiry, retry from the committed cursor; the server does not hold a read lock across
requests.

### Whiteboards

A board is one scope, read like a sheet: whole, page by page, then deltas. Viewport reads are unavailable in v1. A
viewport query parameter on the items route returns `400 invalid_input`, including on a public link. Cursors
cover the whole board, so clients can pan without missing items that were previously outside the screen.

### Too old, too new, or from another epoch

An incremental or continued read that cannot be completed gets `410 resync_required`, with a reason:

```json
{ "error": "resync_required", "reason": "cursor_expired", "message": "Refresh the drawing before syncing again.", "epoch": { "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c", "generation": 1 }, "lowWater": 1203, "seq": 4711 }
```

| `reason` | When | What the client does |
| --- | --- | --- |
| `cursor_expired` | The original `since` or full continuation pin is below `lowWater` | Discard staging and do a full read. Keep pending operations. |
| `continuation_expired` | A valid continuation reached its expiry | Discard staging and restart from the original committed cursor or from scratch for full mode. |
| `cursor_ahead` | `since` > the head `seq` in the same epoch: the database went back in time without a new incarnation (restored by other means) | Treat it as a new incarnation (see [Lifecycle](#lifecycle-and-recovery)). |
| `epoch_changed` | `epoch` differs from the page's | Fetch the manifest and follow [Lifecycle](#lifecycle-and-recovery) for a new incarnation or generation. |

Check epoch first, then whether the original cursor, pin or continuation position is above the head, then the
retention floor, then the token's expiry. A client that sees `cursor_ahead` MUST freeze sends and require reconciliation
before using that server again. It cannot infer a safe new write epoch by itself.

### Bytes on the wire

Stroke bytes travel as base64 inside JSON. A dense sheet of 1,000 strokes is 100–220 kB packed, about 135–295 kB as
base64, 300–550 kB with the item envelopes: one or two pages, once, then deltas of a few kB. JSON works with plain
`fetch` and `JSON.parse` in React Native and the browser, is readable in the network inspector, and needs no second
framing parser in each client. Proxy compression can reduce response overhead. Limits apply before compression.

**Not in the first release:** Binary framing. The server serves `application/json; charset=utf-8` for surface reads, including requests that name
`application/vnd.nibloft.surface+octet-stream` in `Accept`. A binary answer can be added later beside JSON if the benchmark shows decoding
or memory hurts on the iPad; the item envelope would not change.

## Writing

`POST /api/pages/:id/surface/ops` with `Content-Type: application/json`.

```json
{
  "operations": [
    {
      "opId": "0193a8f3-0a42-7f00-a001-5e9f40718293",
      "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c",
      "generation": 1,
      "baseSeq": 4711,
      "mutations": [
        {
          "op": "create",
          "item": {
            "id": "0193a8f3-0a41-7e52-b133-4d8e3f607182",
            "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
            "type": "stroke",
            "order": "a3",
            "payload": { "data": "TkkBQAABKAABAAAA" }
          }
        }
      ]
    },
    {
      "opId": "0193a8f3-2c63-7a10-9b02-6f0a51829304",
      "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c",
      "generation": 1,
      "baseSeq": 4711,
      "mutations": [
        { "op": "delete", "id": "0193a8f3-1b52-7f63-8244-5e9f40718293", "baseRev": 1 },
        {
          "op": "create",
          "item": { "id": "0193a8f3-2c64-7b20-8c13-7a1b62930415", "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60", "type": "stroke", "order": "a1", "payload": { "data": "TkkBQAABKAABAAAA" } }
        },
        {
          "op": "create",
          "item": { "id": "0193a8f3-2c65-7c30-9d24-8b2c73a41526", "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60", "type": "stroke", "order": "a1V", "payload": { "data": "TkkBQAABKAABAAAA" } }
        }
      ]
    }
  ]
}
```

The second operation is a partial erase: the stroke goes and its two remaining pieces come, together or not at all.

### An operation

| Field | |
| --- | --- |
| `opId` | Client UUID, made once when the operation is made and never reused for different content. |
| `incarnation`, `generation` | The epoch the client's view was in when it made the operation. |
| `baseSeq` | The highest **committed** page seq the client has seen with this epoch from a manifest/body or a completed item read. It provides the retention fence, not authority to replace any item's rev. The initial typed manifest supplies it for a new page. Frozen before the first send. |
| `mutations` | 1 to 2,000 changes, applied in order, all or none. |

Mutations:

| `op` | Fields | Applies when | Result |
| --- | --- | --- | --- |
| `create` | `item: { id, scopeId, type, order, payload }` | The id is not live, deleted or retired in this page; the scope is live | `rev` 1 |
| `update` | `id`, `baseRev`, and at least one of `order`, `payload` (a merge patch) | The item is live at `baseRev` and its scope is live | `rev` = `baseRev` + 1 |
| `delete` | `id`, `baseRev` | The item is live at `baseRev` and its scope is live | A tombstone, `rev` = `baseRev` + 1 |
| `addScope`, `updateScope`, `deleteScope`, `restoreScope` | See [Sheet operations](#sheet-operations) | | |

There is no blind write: `baseRev` is required wherever something exists, and a `create` never overwrites. There is no
upsert and no "undelete" of an item: a tombstone can only be read. An id appears at most once among the item targets and once among the scope targets in one operation. These are
separate namespaces. Add a new scope before its items. A sheet delete or restore cannot share an operation with
item mutations of that sheet. Sheet duplication has its own request (below).

Operations in one request are for one page (the one in the path). Each is atomic, and they are tried in request order. They may depend on earlier operations.
The first operation that does not apply stops the request: the ones after it are reported `skipped` and not
applied, so a later operation that depends on an earlier one (an update of a stroke created just before) never runs
against a state the client did not expect.

**Not in the first release:** `continueOnFailure`. Supplying this property, with either boolean value, gets a whole-request
`400 invalid_input`. Omit it and send subsequent independent operations in a separate request after reviewing the results.

### What is checked, and when

Before the transaction, with no database access:

1. Validate the top-level JSON object, 1–200 operations, at most 5,000 explicit mutations total, and a distinct canonical
   `opId` for each operation. The only top-level property accepted in the first release is `operations`. A malformed envelope,
   missing or duplicate operation id, or too many total entries gets 400 `invalid_input` for the whole request.
   A body over 5 MiB gets 413 `payload_too_large`. Accept current Fastify JSON parsing semantics, including the last
   value of a repeated JSON object member. Fastify may refuse prototype-poisoning members as a whole-request
   `400 invalid_input` before operation validation. Clients MUST send unique member names.
2. Stage validation errors *per operation* for its fields, 1–2,000 mutations, canonical ids, disallowed extra fields
   and duplicate targets. The mutation cap is `too_large`. Positive revisions, non-negative seq values and the
   32-character lowercase hexadecimal incarnation are mandatory. Empty patches without another update field are
   invalid. An accepted update of identical values still takes a new revision and seq. Error paths are relative to
   the operation, such as `mutations.3.item.payload.data` or `mutations`. Long paths may be abbreviated.
3. Validate complete create payloads and paper objects, predecode and validate submitted stroke data and compute its
   untransformed bounds. Strict base64 must round-trip to exactly the same spelling, including zero pad bits. Report
   an oversized stroke as `too_large`, a malformed base64 string as `invalid_input`, and invalid packed bytes as
   `invalid_stroke` with `strokeError: { code, offset }`. Recheck every merged payload in the transaction using
   prepared bytes when available.

Then run one synchronous outer `BEGIN IMMEDIATE` for the request:

4. Require the page's viewer role on a live chain inside the token scope, then check editor access explicitly
   (`forbidden`), the page's own lock (`locked`), type and head. A locked database does not lock the bodies of its
   rows. Recheck the admitted credential inside the transaction, including expiry, revocation, disabled accounts,
   writable token scope and current guest policy. The early Fastify hook can have run before an asynchronous body
   read. Use the freshly resolved token scope for all page checks in this transaction. Route and authentication
   errors refuse the whole request. Record the committed starting head seq.
5. For each operation, return its staged input error first, then check the epoch against the page. A mismatch is
   `stale_epoch`, even if a restored receipt has the same operation id. Look up the receipt for the same page:
   matching actor and hash returns the saved result with `replayed: true`; a mismatch is `operation_id_reused`.
6. For a new operation reject `baseSeq` above the request's starting committed head as `base_ahead`. Reject
   `baseSeq < lowWater` as `rebase_required`. Reject a new operation with no receipt capacity even if the body
   edits would fit. Receipt lookup precedes the capacity check so retries continue working at quota.
7. In a savepoint, check mutations and stage their changes in order. Check existence, type, scope liveness and
   membership, target revisions, and the sheet restoration fence. A violation returns the first failing mutation
   with committed pre-operation state where available. No intermediate savepoint state is included in the answer.
8. Check final counters and limits after all mutations. On success save the new rows, head seq, dirty flag and
   receipt together. A failure rolls back the savepoint and its seq allocations. Unexpected database failures roll
   back the entire request. Commit the outer transaction before answering.

Item creates, updates and deletes in a restored scope require `baseSeq >=` the seq assigned by that restore (the
sheet's `seq` immediately after restoration). A sheet delete or restore in a different operation is visible to the next operation of the batch.
Return `scope_changed` when the fence fails. An unchanged receipt never mutates the sheet. Item deletion clears
JSON, data and bounds on the tombstone. Update `item_seq` on each item mutation. Counters are transactional:
scope item count/bytes exclude item tombstones but include contents while the sheet is deleted; head live counts
exclude deleted scopes and their items; head retained bytes include them. Scope and item issued counts increase on
new ids only. Purging transfers ids to their retired tables and never lowers issued counts.

### Receipts

A receipt records the actor, operation hash, highest seq written and creation time. Hash the parsed operation with SHA-256 and store its first 16 bytes. Canonical JSON serializes
arrays in order, emits objects by sorting their own keys by UTF-16 code unit and writing each key/value pair directly,
and emits keys and primitive values as `JSON.stringify` would. Do not sort by constructing an object and relying on
its enumeration of numeric keys. Swift can send any valid JSON key order. Unknown payload fields are in the hash.

A retry requires the current write rights, unlocked page and matching epoch. With a matching actor and hash it
gets the original outcome, even if its item revs changed later or its base is below the purge mark. It has no new
side effects. A matching id with a different actor or hash gets `operation_id_reused`. A failed operation has no receipt
and a retry can be evaluated against new state; clients follow the answer's recovery rules.

Applied target revisions are determined by the operation. Keep receipts for at least 90 days in the current generation. Generation changes
retire all the old receipts, including on trash or restore. Instance restore fences every older receipt. Purging
raises `lowWater` past the original base of each removed receipt.

### Answer

The request answers 200 when it was processed, whatever each operation's outcome, with one result per operation in
the same order:

```json
{
  "results": [
    {
      "opId": "0193a8f3-0a42-7f00-a001-5e9f40718293",
      "outcome": "applied",
      "status": 200,
      "replayed": false,
      "items": [{ "id": "0193a8f3-0a41-7e52-b133-4d8e3f607182", "rev": 1 }],
      "scopes": []
    },
    {
      "opId": "0193a8f3-2c63-7a10-9b02-6f0a51829304",
      "outcome": "conflict",
      "status": 409,
      "error": "item_deleted",
      "message": "Someone else changed this drawing.",
      "conflicts": [
        {
          "mutation": 0,
          "target": "item",
          "id": "0193a8f3-1b52-7f63-8244-5e9f40718293",
          "baseRev": 1,
          "current": { "id": "0193a8f3-1b52-7f63-8244-5e9f40718293", "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60", "rev": 2, "deleted": true }
        }
      ]
    }
  ]
}
```

| `outcome` | `status` | Meaning |
| --- | --- | --- |
| `applied` | 200 | Committed. `items` and `scopes` give the new `rev` of each target (`deleted: true` for tombstones). `replayed` is true when this answer comes from a receipt. |
| `conflict` | 409 | Not applied, because of the state of the page. `conflicts` identifies the first failing mutation, with compact current state when available. `limit_exceeded` has an empty list and a `limit` field. Fetch the manifest and item changes before rebuilding a conflicted operation. |
| `rejected` | 400, 404, 409, 413 | Not applied. The client must resolve the error before resending it. `error` says why; `path` names the field (`mutations.3.item.payload.data`) for input errors; `epoch`, `lowWater` or `limit` are added where they help. |
| `skipped` | 424 | Not tried, because an earlier operation of the request did not apply. Send it when its dependencies are satisfied. |

A conflict entry has the zero-based mutation index, target kind, target id, optional supplied `baseRev` or
`baseItemSeq`, and `current`. A current item has `id`, `scopeId`, `rev`, and `deleted` (boolean). A current
scope has `id`, `rev`, `itemSeq` and `deleted`. A retired target has only `id` and `retired: true`. Use null
for a target that exists only in rolled-back work. An unknown target normally gets a per-operation 404.

**The answer of a write is not a pull.** It contains no page `seq` or cursor. A scope conflict may include
`itemSeq` to explain the failed precondition. The success result gives only the revisions of this operation. Between two pulls other devices may have written to the same scope; a client
that moved its cursor to "after my write" would skip their changes. After a successful write, the client's next pull
of the scope returns its own changes too (or any newer state for those ids). The
small cost of that echo is the price of a cursor that cannot be wrong.

## Sheet operations

All of these are mutations inside operations, with the same atomicity, receipts and checks. Boards accept none of them
(`invalid_input`): a board's single scope is made with the page.

| `op` | Fields | Applies when | Result |
| --- | --- | --- | --- |
| `addScope` | `scope: { id, kind: "sheet", order, height, paper }` | The id is unused, including retired ids; final counts are within limits | `rev` 1 |
| `updateScope` | `id`, `baseRev`, and at least one of `order` (reorder), `height`, `paper` (a merge patch) | The sheet is live at `baseRev` | `rev` + 1 |
| `deleteScope` | `id`, `baseRev`, `baseItemSeq` | The sheet is live at `baseRev`, its `itemSeq` is still `baseItemSeq`, and at least one live sheet remains after the operation | A tombstone, `rev` + 1 |
| `restoreScope` | `id`, `baseRev` | The sheet is a tombstone at `baseRev` and restoring it stays within the limits | Live again, `rev` + 1 |

- **Add.** The client makes the sheet's id and order key, and can draw on it offline at once: the creates of its
  strokes come after the `addScope` in the same or a later operation.
- **Reorder** is an `updateScope` of `order` with a key between the new neighbours. Moving several sheets is several
  updates in one operation.
- **Change paper or size**: `updateScope` with `paper` (merged) or `height`. Items outside a smaller sheet are kept, not
  clipped.
- **Delete** keeps the sheet as a tombstone with its items untouched (they are not tombstoned one by one): writes to
  them are refused with `scope_deleted`, authenticated reads still work. Restore can bring the items back until the tombstone is purged, at
  least 90 days after deletion. Restore stamps `restored_seq` with the sheet's new seq, so even an offline update
  whose item revision still matches must be revalidated. Purge reserves all the affected ids. `baseItemSeq` (the sheet's `itemSeq` from the client's manifest) makes the
  delete fail with `scope_changed` if someone drew on the sheet since the user looked at it, so a device that was
  offline cannot throw away a classmate's fresh writing unseen. The last live sheet cannot be deleted
  (`invalid_input`): a notebook always has a sheet.
- **Restore** exists for sheets and not for items, because losing a whole sheet of handwriting is the costly accident
  and its items are still there; it is an explicit, revision-checked change, unlike a stale write.

**Not in the first release:** `duplicateScope`. Sending it gets per-operation `400 invalid_input` at
`mutations.<index>.op`. Clients can copy a complete local sheet with `addScope` followed by explicit `create` mutations,
using the source paper, height, item order and payloads and new ids. A large copy may span multiple ordered operations.
Each operation is atomic, and a later failure can leave a partial copy. The package's optional deterministic id helper
takes the first 16 bytes of SHA-256 over the UTF-8 string `nibloft.surface.duplicate.v1\n<newScopeId>\n<sourceItemId>`,
sets version 8 and variant `10`, and formats the result as a UUID.

Applied results list mutated item and scope targets in request order within each array. Include `deleted: true` only for
deleted targets. Return `scope_not_deleted` for `restoreScope` on a live sheet at the supplied revision, `rev_mismatch` on
a revision mismatch, and `scope_deleted` for other mutations of a retained deleted sheet. An add whose target scope id is
reserved gets `scope_exists`. A last-sheet delete fails with `invalid_input` at that mutation's `id` if no other live sheet remains in the
operation's final state.

## Creating a page offline

An initialized client can make a Notebook or Whiteboard in a cached or locally drafted destination while disconnected.
In a single local transaction, reserve a new canonical page UUID, a fresh create key, and for a Notebook its initial
sheet UUID. Create the provisional frame, head and default sheet in the local store. A Whiteboard uses its page id
as its scope id. Persist the destination, exact create intent, and later gestures against those ids. A physical sheet
starts at order `a0`, height `1414.2`, and paper `{"kind":"ruled","spacing":33.33}`.

The typed JSON creation routes accept an explicit-id form. Clients that use server-assigned ids omit both identity
fields and follow the [ordinary creation rules](PAGE_TYPES.md#document-compatibility). `initialSheetId` is used with an explicit Notebook id. Supplying `id` for a typed create requires
`Idempotency-Key` (canonical UUID) and `X-Nibloft-Sync-Incarnation` (32 lowercase hex characters). Get the incarnation
from the instance's `GET /api/capabilities`, which adds this member alongside its existing `pageTypes` member:

```json
{"surfaceSync":{"schemaVersion":1,"incarnation":"5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c"}}
```

`POST /api/pages` with those headers:

```json
{
  "id": "8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6",
  "workspaceId": "dfa076a7-6aa7-4e16-a4cc-bdabca476ab1",
  "parentId": null,
  "pageType": "notebook",
  "title": "Lecture notes",
  "initialSheetId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
  "linkInParent": false
}
```

`POST /api/databases/:id/rows` uses that database as the destination:

```json
{
  "id": "8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6",
  "pageType": "notebook",
  "title": "Lecture notes",
  "values": {},
  "initialSheetId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60"
}
```

The examples show the explicit-id form (JSON with `Content-Type: application/json`). Use the session cookie or a
write-enabled personal or OAuth bearer. Only the fields shown and the following optional fields are allowed. A page
can include `icon` (a string up to 64 characters or null); `parentId` defaults to null. A row can include `after`
(a row id of 1–64 characters, null for first, omitted for last) and `links` (a map of relation property ids to
arrays of up to 20 titles, each up to 500 characters). An explicit relation in `values` takes precedence. A unique exact title match wins, otherwise a unique substring
match is linked (ignoring case, accents and surrounding whitespace). A relation the caller cannot write is skipped
when supplied through `links`. `values` defaults to an empty object, and the title can also come from the title cell.
Titles are up to 500 characters and default to an empty string. A page requires `workspaceId` even with a parent.
JSON members are case-sensitive. Invalid fields and missing or malformed explicit-id headers return
`400 invalid_input`.

Send `initialSheetId` with an explicit notebook id. Omit it for a Whiteboard. For the explicit-id page path
`linkInParent` defaults to false and true is refused. The new page appears in the navigation tree; no Document edit
is part of this create. Typed creation rejects Document body and template inputs, bypasses default row templates,
and uses the existing validation of destinations, cells, relations and row positions. A non-Document parent is a
leaf; use the row route for database destinations. A locked database can still accept a new row under existing rules.
See [Row cells](PAGE_TYPES.md#row-cells) for supported cell values and refusals.

In one synchronous write transaction, check the incarnation, key and page ID. Create the frame, head and scope,
then persist the key reservation and ordinary relational creation changes. Initial scope rev and seq are both 1, generation is 1, and
`itemSeq` and `lowWater` are zero. Dispatch any existing row-created automation after commit for the first successful
create only. The create response is `200` for both a new create and a replay: `{page}` (a page summary) or
`{row, related, people}` (a row and its readable cell dependencies).

The reservation key is (actor, `Idempotency-Key`). Hash the route identity (including the database id if used) and
parsed JSON body, including pages' workspace and parent, with the receipt hash algorithm. Keep successful
reservations across trash and purge. Replaying the same key checks the current incarnation and access again. For a
matching request with an accessible live created page, return the current authorized frame. When its original row
projection is no longer reachable through that database, return 404 and let the client check `GET /api/pages/:id`
only for a previously confirmed page. The create replay never creates again. A different request using the same key
gets `409 idempotency_key_reused`; a page id already reserved or present under another key gets
`409 page_id_unavailable` without any information about its owner, type or location. This also applies to a
permanently deleted surface page whose original ID was assigned by the server. Reserve at most 20,000
explicit-id creates per actor (replays continue to work). Exceeding that quota gets `409 limit_exceeded` with
`limit: "offlinePageCreates"`. An ordinary create path must also skip ids already reserved here.

A stale incarnation gives `409 stale_epoch` with the current `incarnation` in the error. A disabled type, unavailable
destination, invalid cell or missing permission fails with the normal creation error and stores no reservation.
Keep the draft. Offer to fix the inputs or explicitly choose another destination, preserving the original draft. Use a fresh key for a changed
request only after the previous attempt was definitively refused, or after the user resolves whether an uncertain
attempt may already have created a page. An uncertain create in an older incarnation NEVER creates automatically in
the restored database. Check the original id via an authorized frame read, then let the user recover or choose a
new destination without overwriting an existing page.

On reconnect, send creates before gestures, including a locally drafted parent before a child. Mark the create
sent durably before putting it on the wire. Retry a lost response with the same route, key, incarnation and body.
A never-sent draft on a freshly discovered instance can use the current incarnation after authenticating the
original account and rechecking the destination. After the create is acknowledged, fetch its manifest, verify
the scope ids and an unchanged initial epoch (generation 1, same incarnation). Bind the provisional operations to
that epoch with `baseSeq: 1`. If the page was replaced, trashed and restored, or its initial scope is unavailable,
keep the gestures in recovery for explicit review.
A lost or refused create blocks only its dependent drafts and gestures; other pages can keep syncing. Draft data
can be exported or explicitly copied into another authorized destination if the original create cannot succeed.

## Conflicts

The first change committed wins. A conflicting write returns a bounded description of the current target. Nothing is merged on the server, and nothing deleted comes back by accident. What
to do with a conflict is the client's decision, with the defaults below. A client SHOULD keep, with each pending
operation, the user's intent (e.g. the eraser path, the move offset) so that it can apply it again to the current state.

| Case | Server | Answer | Client (default) |
| --- | --- | --- | --- |
| Two devices add different items to one sheet | Both apply | `applied` for both | Nothing to do; both appear after the next pull. Same order key: the id decides. |
| Two devices change the same item (move, recolour, edit text) | The first applies; the second fails `baseRev` | `conflict` `rev_mismatch`, with the current item revision | Move, resize, restyle: offer to reapply the intent to the current item with a new operation. Text changed on both sides: keep the server's item and add the local text as a **new item** with a fresh id beside it after the user accepts the recovered copy. |
| One device erases an item, another changes it; erase first | The change fails | `conflict` `item_deleted`, with the tombstone | Keep the pending intent available to the user. An explicit recovered copy uses a fresh id. |
| Same, change first | The erase fails `baseRev` | `conflict` `rev_mismatch`, with the changed item revision | Show the new state and ask again before erasing an item that someone else changed. |
| Partial erase (delete S, create pieces) against whole erase of S; whole first | The partial erase fails as a unit: no piece is created | `conflict` `item_deleted` on S | Drop the operation: S is gone, its pieces would bring part of it back. |
| Same, partial erase first | The whole erase fails | `conflict` `item_deleted` on S | S is gone, but the erase intent may still cover surviving pieces. Pull and offer to retry the erase explicitly; do not treat the whole erase as acknowledged. |
| Two partial erases of the same stroke | The first applies; the second fails as a unit | `conflict` `item_deleted` on S | After a pull, offer to reapply the saved eraser path to the current drawing as a new operation. |
| Create with an id that exists (live or tombstone) | Refused | `conflict` `item_exists`, with the current state | A matching receipt is the proof of an earlier commit. Treat a collision or an ambiguous expired receipt as a conflict. For a known unsent create, allocate a new id and remap local dependents. For an uncertain create, keep it in recovery. |
| Create, update or delete with an operation older than the horizon | Refused | `rejected` `rebase_required` | Full read of the touched scopes, then [rebase](#the-client-algorithm). |
| Two devices reorder sheets | Different sheets: both apply. The same sheet: the first wins | `applied`, or `conflict` `rev_mismatch` with the sheet | Compute a new key against the current manifest and send again. |
| One device deletes a sheet, another adds strokes to it; delete first | The strokes fail | `conflict` `scope_deleted`, with the sheet tombstone | Keep the strokes locally and ask the user: restore the sheet and rebuild the gestures after fetching the manifest, or copy them to a new sheet under fresh ids. |
| Same, strokes first | The delete fails `baseItemSeq` | `conflict` `scope_changed`, with the sheet revision and `itemSeq` | Show the sheet's new content and ask again before deleting. |
| Undo of an erase, after the erase was synced | A `create` of the stroke's bytes under a **fresh id** | `applied` | See below. |

**Undo of an erase creates a new item.** Once an erase could have left the device, undo is a new revision-checked
gesture. A whole erase is undone by creating the saved bytes, order and transform under a fresh id. Undo of a partial
erase deletes the surviving pieces at their expected revs and creates the saved original under a fresh id, atomically.
If any piece changed or is gone, keep the undo intent in recovery and show the conflict. Redo targets the current id
created by undo and likewise checks its revision and uses fresh replacement ids. Undo and redo of a move use the saved
before and after transforms and the recorded revision produced by the preceding gesture.

A client MAY cancel a wholly unsent gesture and its local dependencies if it can reverse their effects atomically.
It MUST NOT try to cancel a sent operation. Resolve its receipt before sending an inverse. Keep a local gesture
journal with the item-id mapping, expected revisions, and canonical before and after values. Applying a remote update
must not add an undo step or replay a saved whole drawing. After rebuilding the PencilKit drawing, invalidate native
undo entries that reference an old drawing or changed ids, and rebuild supported undo entries from the journal.
If a native bridge cannot do this safely, clear its native undo stack on reconciliation and expose the supported
local gesture history separately. Never turn remote drawing differences into outbound edits.

## Lifecycle and recovery

| Event | Server | Client |
| --- | --- | --- |
| New generation | New epoch on the same page. Pending old writes get `stale_epoch`. | Discard cursors and revisioned cache, full-read under the new epoch, and move old outbox intents to recovery for explicit review. |
| Page or ancestor trashed | The lifecycle trigger increments the generation and head seq of affected surfaces inside the page update and sets low water to that new seq. Live ACL checks return 404. | Stop replay and hide the cached frame and body. Preserve only recoverable authored intents. |
| Page or ancestor restored | The same trigger increments affected generations again. A row requires its original live database. | Reauthorize and full-read. Require an explicit decision before rebuilding any pre-trash pending intent. |
| Permanent deletion or complete loss of access | 404 for page, body and operations; permanent deletion cascades. | Treat these cases alike. Remove private cached metadata and other people's content, stop replay, and keep only the user's pending authored payload and minimum recovery identifiers. Retry access using the page frame when requested or signaled. |
| Write access lost while viewer access remains | 403 `forbidden` or `token_read_only`. Reads remain available. | Show read-only and keep pending work in recovery. On regained write access, pull before offering to reapply. |
| Page locked | 423 `locked` on writes; reads work and edit actions are disabled. | Keep the exact outbox and wait. On unlock, reauthorize, check the epoch, pull and then resume. |
| Sheet deleted or purged | The manifest marks the sheet deleted, or later omits it. Writes can get `scope_deleted` or `not_found`. | Remove a purged scope's cache and cursor. Keep authored pending work for explicit recovery. A newly restored sheet cannot receive old writes silently. |
| Cursor or outbox too old | `cursor_expired` or `rebase_required`. | Full-read; recover old operations as described below. An unsent operation can be old before 90 days if its base was already far behind. |
| New instance incarnation | `epoch_changed`, `stale_epoch`, or a new incarnation in discovery. | Freeze all sends to the instance. Reconcile readable pages from scratch and review the local authored recovery journal. |
| Creation switch off | Existing pages read and write as usual. | Keep eligible drafts and show why new creation is blocked. |
| Sign-out, account switch or auth expiry | A missing or invalid session/token yields 401. | On expiry, keep account data quarantined until the same account signs back in. On explicit sign-out offer export of unsent authored work or discard. Never display or send another account's data. |

**Rebase.** A rebase is a new command. Pull the manifest and the relevant scopes with current access. An operation
that was never sent can keep its unused create ids if the page epoch is unchanged. For edits or erases, verify the
original targets and intent against the fresh state. Do not simply substitute the current rev. An operation that
might have reached the server and has no recoverable receipt is uncertain as a whole, including a partial erase
or lasso. Equality of an item or absence of its id is not proof of the operation's outcome. Keep its saved payload
and intent in recovery. The user can discard it, reapply a confirmed intent against current revisions, or explicitly
copy their authored work under fresh ids. Never publish cached data belonging to another author through recovery.

On a changed generation or incarnation, even a never-sent intent from the old epoch needs explicit review. Check
the frame and access before using any recovery material. Compare authored changes against the authorized fresh body
and show differences, including acknowledged edits or erases absent from the restored state. Never automatically
replay a backed-up deletion or old create. An explicit authored copy uses a new id. Keep a local record of
acknowledged authored gestures and their canonical before/after values for backup recovery. A client may prune an
acknowledged gesture once completed reads since its acknowledgement have confirmed its effect or a superseding state
in every affected scope, and its local retention period has elapsed (30 days in the web client). Keep uncertain,
failed and unsent work for recovery. Recovery across backup truncation requires a surviving client
record or a newer backup. A client seeing only `cursor_ahead` in the same incarnation freezes replay and asks for an
operator rotation; it cannot tell the server that an old epoch is new.

**How the incarnation changes on restore.** `fullBackupZip` flushes collaborative stores, uses SQLite's backup API
to create a temporary database and adds that database to the ZIP. Before zipping, open the copy, set
`sync_instance.rotate_on_start = 1`, commit, checkpoint any WAL, and close it so the marker is in the ZIP's database
file. The live database is never marked. Surface content is entirely in SQLite. Other local files are collected
separately, and the ZIP does not copy an S3 bucket.

Restore into the stopped server with no WAL or SHM left over from the previous database. Before any HTTP, event or
background work, startup consumes the mark in one FULL-synchronous transaction: generate a fresh random 128-bit
incarnation outside the restored state, set `rotated_at` to the current time and clear the mark. Restoring the same
ZIP again rotates again.
For raw database and filesystem restores, start once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`; operator instructions
must include this step. Leaving that variable set rotates on each boot. A numeric cursor detects some accidental
rollbacks but can miss one after the head catches up, so it is only a fallback. Tokens and page roles are always
checked against the current database.

## Change notification

**Events stream.** `GET /api/events` accepts a session cookie or a personal or OAuth bearer, including a read-only
token. It returns `text/event-stream` with `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`. A hint
is an unnamed SSE event with one `data:` line containing a JSON object:

```json
{ "type": "surface", "pageId": "8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6", "seq": 4711 }
```

A temporary trigger on `surface_heads` queues a page when its seq changes. The existing 150 ms timer reads the
committed head after the synchronous write callback finishes, and sends at most one hint to each eligible connection.
The trigger can run before a rollback. A spurious refetch is harmless; no uncommitted seq or body can be sent.
The server verifies the page is live and readable for each recipient. Treat `{"type":"page","pageId":"…"}`
as a reason to recheck the named frame and actions. Sessions can also receive `{"type":"pages","workspaceId":"…"}`
and `{"type":"access"}`, and `{"type":"database","pageId":"…"}` or `{"type":"comments","pageId":"…"}` when the rows,
cells, columns or views of a database, or the comments of a page, that they can read changed. Recheck open pages in the named space, or all open pages for an access hint. Hints contain
no content and are never a pull cursor. A client refreshes on reconnect because the stream has no replay log.

**Token clients.** Personal and OAuth bearers use the same allowlist. At delivery and heartbeat the server
validates that the credential still exists and the account is enabled. For a bearer, check the current token row by id, expiry, user and credential digest
captured at admission, then derive the current workspace scope from that row. Close revoked, rotated or expired
connections. For sessions, validate the original session. Apply the guest setting again at delivery.

Bearer connections receive only `surface` hints and access-checked page lock hints. Suppress the existing broad
`pages`, `access`, `database`, `comments`, `annotations` and plugin events on bearer connections. Run each page check in
`withoutTokenScope(() => withTokenScope(connectionScope, …))` using the recipient's current scope. This matters
for a session recipient too, because `withTokenScope(null, …)` alone does not clear an inherited writer scope.
Keep at most 32 open streams per user: a further stream is accepted and the user's oldest stream is closed, so that
connections a sleeping device left behind cannot lock a person out. A client whose stream ends reconnects, waiting
longer after each failure (the stream's `retry` value is the minimum). Close a stream that cannot keep up rather than
queueing hints indefinitely. A client MUST ignore event types it does not know.

A bearer client sends `Authorization: Bearer <token>`. The stream sends `retry: 5000` on connect (then, to a session,
a named event `hello` listing the hints that replace the app's frequent polling) and, every 25 seconds, a comment
`: ping`, or a named event `ping` to a session: the app takes a stream silent for a minute for lost. There are no event ids, live cursors or presence messages. If SSE is unavailable, poll the foreground page every five seconds with `If-None-Match`. Always
revalidate upon foregrounding, network recovery and SSE reconnect. Even with SSE, poll the foreground page every
30 seconds for changes such as a token losing reach that cannot safely be signaled by page id. Background polling
depends on the OS. One failing page does not stop polling or sending other pages.

## The client algorithm

The local store is keyed by server identity, account, page and id. Store remote state separately from a projected
drawing with local pending gestures and recently acknowledged effects over it. Keep the epoch, manifest, maximum
committed head seen and independent cursors. Keep dirty scopes pinned. This lets drawing proceed while reads and
writes are in flight.

1. **Commit locally.** In one device transaction persist the canonical gesture, its before/after data and intent,
   and its outbox operation with a fresh id. Capture the epoch and committed `baseSeq` from the last view used.
   Use the projected revision for a dependent gesture. A pending create predicts 1 and a pending edit predicts
   its prior rev plus one. Persist those dependencies. A new draft with no epoch holds provisional gestures until
   the create step establishes the epoch. Save the work before showing it as saved locally.
2. **Order the outbox.** Create the frame before sending its scope or item operations. Send adds before strokes
   in those scopes, and creates before dependent moves or erases. Send consecutive operations together in request
   order, keeping each gesture's id, original base, dependencies and result. Never split an atomic gesture
   to fit a batch. For 400 strokes, send several create batches and an atomic 300-item lasso, then the atomic
   erase and its undo. For conflict-sensitive sheet operations, use the `itemSeq` from a manifest that still
   matches after the relevant complete scope read.
3. **Send and retry.** Serialize sync work per page: only one push or paged pull updates the committed local state
   of a page at a time. Gestures can still be saved during either. Persist the exact operations and mark them
   sent before sending. On reconnect, first authenticate the same account, fetch the manifest and check the epoch.
   In the same epoch retry uncertain sent operations as frozen, even if a later pull could show their results.
   For an unsent operation keep its recorded revisions. Pulling newer state never silently replaces them.
4. **Apply a write result in a local transaction.** On `applied` including a receipt replay, record committed
   target revisions, promote the gesture to the acknowledged journal and remove it from the outbox atomically.
   Keep its projection until a fresh post-ack manifest and pull cover the affected scopes, without replacing an already confirmed equal or newer item revision.
   The server read then replaces that projection, including any later remote edit. A receipt alone supplies
   neither the latest state nor a synthesized timestamp or cursor.
5. **Resolve a failure.** Treat a definitive rejection or skip as known not applied by this request. A previous lost
   response remains uncertain if its receipt can no longer be checked. Pull current state for a conflict. Move a terminally failed operation and all transitive
   dependents that relied on its predicted effects to recovery, or rebuild them with new ids and checked revisions.
   A skipped operation that has no failed dependency remains eligible for the next request. Do not drop user's
   material on a terminal error such as a capacity cap or bad payload. Show which gesture needs a decision; later
   independent edits and other pages can continue. Size each request by `opsPerRequest`, `mutationsPerRequest` and
   the encoded bytes against `requestBytes` before sending, and keep an operation that alone exceeds one of them in
   recovery without sending it: the server can refuse an oversized body by closing the connection while it is still
   being sent, which looks like a network failure. On the server's own `413 payload_too_large` or whole-request
   `400 invalid_input`, nothing was applied: split between operations and keep only an operation still refused alone
   in recovery, with the later operations that rely on it. A 400 or 413 in any other form (a proxy's page, another
   body) says nothing about the operations: split to get under a lower limit, but if a single operation is still
   refused keep the outbox as it is, show it as not synced and retry later. A frozen operation keeps its id and
   frozen fields in whichever request carries it, so its receipt still matches. On 429 or 503 honor `Retry-After`
   when present. On 500, ambiguous timeout or network failure retry frozen sent entries with bounded exponential
   backoff. Permission, epoch and lock errors follow the lifecycle table.
6. **Apply a pull.** On a hint, poll, launch, successful send or reconnect fetch the manifest, check the epoch
   and fetch any kept scope that needs a read. Schedule the post-write pull so it can also cover other acknowledgements
   and hints. Force a read of the touched scope after a receipt even if it is
   empty. Stage each full or delta response in local SQLite. The final state install, final cursor and retirement
   of covered acknowledged overlays are one local transaction. If a scope disappears, drop its remote cache only
   after a successfully applied manifest and preserve its authored recovery entries. An older response cannot
   replace a newer epoch or downgrade a revision in the same epoch.

| The client stops | What happens next |
| --- | --- |
| After a local commit, before sending | The unsent outbox survives. Its original dependencies still apply. |
| During the send or after the commit before the answer | Reauthenticate, verify the epoch and retry the frozen operation. The receipt returns the committed result when still retained. |
| While recording a write answer | Only fully recorded acknowledgements are removed from the outbox. Each remaining sent operation can be checked by its receipt. |
| In the middle of a paged pull, or after the final response before its local commit | Discard staging and use the previous committed state and cursor. |
| After the server is restored from backup | Freeze pre-restore sends. Full-read the current authorized body and reconcile the local recovery journal. |

Different devices of the same account use independent operation UUIDs and cursors. Authentication identifies the
user; receipt identity also includes the page and operation UUID. No per-device echo filtering is needed.

## Derived data

**Not in the first release:** Server-made thumbnails and previews. There is no surface thumbnail URL in the
descriptor or manifest and no surface thumbnail endpoint. Clients draw their own: the iPad from the strokes it has (a
`PKDrawing` image), the web from the items it loads, at a low resolution, only for the thumbnails in view, so a strip
of 50 sheets reads sheets lazily as it scrolls. A database gallery card for a Notebook or Whiteboard row shows the
page's cover if it has one, otherwise the page-type glyph and title. Rendering needs either a client upload (an image
anyone with edit rights could set, separate from the content) or a server rasteriser (a new native dependency); neither
is worth it before the cards are used. When it is: a `surface_previews` table keyed by (scope, `itemSeq`), rendered on
the server from the strokes with the shared outline function of `@nibloft/surface` to SVG or PNG under a bounded queue,
invalidated by `itemSeq`.

**Search: titles, row cells and typed text.** Migration 0061 permits `pages.content_text` on typed pages. Store the
projection there so the existing FTS update trigger and index repair use the same text and preserve the title and cells.
The server retains the last projection time in `surface_heads.text_indexed_at`.

Set `text_dirty` when live text or sticky records change payload, membership or order, or a sheet containing them
changes visibility or position. A background worker processes up to 20 dirty heads per tick, walking them in pk order
and wrapping at the end so hot pages cannot starve others. Run every five seconds and at most once per minute for
a head. Build the first 64 KiB of UTF-8 of live item text in sheet order then item order (id breaks ties), separated
by LF and truncated at a Unicode scalar boundary. Update the projection and clear the flag in the same synchronous
transaction. Skip the FTS rewrite if the projection is unchanged. Search retains the existing permission and trash
filter. Ink alone does not dirty the projection; handwriting recognition is outside v1.

**History: none in v1** beyond the sync tombstones and restorable sheets. A versioning service could later share
unchanged stroke bytes by hash. Restoring a historical version would need a new generation.

**Duplicating and templates.** In `copyTree`'s `writeRows` transaction, copy the frame, head and only live scopes
and items, including typed descendants of Document templates. Recheck source readability, destinations and the
instance's creation switches for every new typed page before inserting any rows; a failure aborts the copy.
Give copied sheets and items fresh UUIDs and preserve their payloads. A board scope takes the new page's id.
Every copied item references its copied scope. Set rev and generation to 1 and assign fresh seq values in scope
order and then item order within each scope. Use the copying user and copy time as authorship. Start with no receipts, retired ids or tombstones. Recompute counters and mark text dirty.
The foundation forbids typed templates and applying a Document template into a typed page. Do not use `into`
to replace the Notebook or Whiteboard body in v1.

**Export and import.** The page ZIP export (`export.ts`) writes, for each Notebook or Whiteboard page the user can read,
a file with the same base path as the page's Markdown stub and suffix `.nibloft-surface.json`:

```json
{
  "format": "nibloft-surface",
  "version": 1,
  "pageId": "8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6",
  "pageType": "notebook",
  "title": "Statistics — lectures",
  "exportedAt": "2026-12-09T12:00:00.000Z",
  "scopes": [{ "id": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60", "kind": "sheet", "order": "a0", "height": 1414.2, "paper": { "kind": "ruled", "spacing": 33.33 } }],
  "items": [
    {
      "id": "0193a8f3-0a41-7e52-b133-4d8e3f607182",
      "scopeId": "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60",
      "type": "stroke",
      "order": "a3",
      "payload": { "data": "TkkBQAABKAABAAAA" },
      "createdAt": "2026-12-09T10:31:02.114Z"
    }
  ]
}
```

Export the frame's normal Markdown stub, plus live surface content only: no tombstones, revs, seq values or author
ids. In each archive write scopes and items in scope order then item order. Build the surface entry from one
authorized SQLite snapshot. Stream it into a temporary file before releasing that snapshot, then let the existing
ZIP writer stream the file and clean it up. Do not buffer an entire space's ink in memory. An invalid or missing
body fails export rather than emitting an empty surface. A missing head returns `409 surface_body_unavailable`;
a malformed stored surface that cannot be exported returns `500 internal`.

### Surface interchange

Use Import from files to upload a single exported ZIP or a standalone `.nibloft-surface.json`. In a ZIP, each surface member and
its Markdown stub share the same path stem. Version 1 accepts live Notebook sheets and Whiteboard boards with strokes, text,
sticky notes and shapes. Sheet paper, height, scope and item order, packed ink and transforms travel with the body. The destination
allocates new page, sheet and item IDs and assigns new revision and sequence values. A Whiteboard's board scope uses the new page
ID. Inert JSON inside paper and payloads stays inert.

For a mixed ZIP, Markdown supplies Document bodies and in-archive page links, database projections supply rows and display
values, and the File manifest supplies original PDFs. The job preserves the exported folder hierarchy and associates database
rows by their source IDs within the archive. Mixed hierarchies go into the workspace root or under a Document parent. A
destination database accepts a flat group of typed stubs. The importer remaps links to newly imported pages and files.

A new workspace ZIP that includes File pages alongside Documents or databases uses the mixed layout even without a drawing.
Its root `nibloft-assets.json` manifest identifies the layout, including when its attachment list is empty. The version 1
manifest records each ordinary attachment's owner projection, member path, original filename, MIME type, size and SHA-256.
This includes unlinked files. The importer verifies each declared attachment before publication. Older surface ZIPs can lack
owner metadata. Their linked files can travel with Documents that reference them, and the import report lists unused files.
[File-only imports](PAGE_TYPES.md#duplicating-exporting-and-importing-file-pages) and ordinary Markdown, CSV, HTML, Word and
text imports keep their existing behavior.

The entire typed batch is validated before publication. Unknown surface versions give `unsupported_surface_version`, unknown
item types give `unsupported_item_type`, and unsupported ZIP layouts give `unsupported_surface_layout`. Malformed surface records
give `invalid_input`. Member counts, expanded ZIP size, attachment sizes, per-surface limits and the destination's storage limit
all apply. A surface JSON member can expand to at most 512 MiB within the aggregate import limit. Storage-limit failures give
`storage_limit`. Permission and page type checks run again before publication. A failed job publishes no pages or attachment records.

Browser sessions can also send a single archive as JSON to [the surface import endpoint](API.md#typed-bodies-in-zip-exports).
The direct desktop app and phone PWA use the web import flow. The iPad and future native phone clients can consume imported
bodies through the native surface manifest, item and file endpoints.

A user export contains readable live content in the formats above. Surface version 1 has no attachment-bearing canvas items.
Document and database projections carry their usual Markdown and tabular fidelity. Destination columns can be inferred from
exported display values. Rich file-quote anchors, database relations,
people and file cells, view definitions and plugin records do not round-trip as live references. A user export omits source grants,
share links, revision history, drawing tombstones, annotations and reading state.

An instance restore uses the SQLite snapshot and matching stored files. That snapshot includes the surface tables, history,
permissions and instance accounts. Keep the original application secret so the instance can read its restored settings. Restore
the matching bucket separately when object storage is configured. Follow the [deployment restore procedure](DEPLOYMENT.md) to
reset restored device sessions before reopening access. The surface sync epoch changes on restore as described in
[Lifecycle](#lifecycle-and-recovery).

**Purge.** At startup and hourly, select expired receipts and tombstones with the age indexes. Expiry is at
`createdAt` or `deletedAt` plus 90 × 24 hours. Process one affected head at a time in a synchronous transaction.
Move each forgotten item or scope id to its retired table before deleting it. A purged sheet retires every current
item id in it, including its non-tombstone items. Raise `lowWater` to the largest prior mark, receipt seq, scope
seq or item seq removed. Increment head seq once to signal maintenance. Update receipt counts, retained scopes
and bytes; never decrease issued counts or surviving scopes' `itemSeq`. A foreground writer or read sees all or
none of this transaction. A full receipt budget returns `retryAt` no earlier than the oldest receipt's expiry;
the next startup or hourly purge makes the expired slots available.

## Public links

A public link shows Notebook and Whiteboard pages in its scope read-only. Two endpoints, beside the existing ones in
`routes/public.ts`:

- `GET /api/public/:token/pages/:pageId/surface`: the manifest.
- `GET /api/public/:token/pages/:pageId/surface/scopes/:scopeId/items`: items, full or since a cursor, as above.

Both resolve the link as the other public routes do (`resolve`: unknown, expired or password-locked links are refused
the usual way) and check `inScope(link, pageId)`, then answer like the authenticated routes, with these differences:

- No author identities: omit `createdBy`. Project known fields of the four v1 payload types and known paper fields
  only, including inside nested objects. Unknown payload fields are private data. Do not serve unfamiliar types or
  their tombstones through this v1 public projection.
- No `actions`, no `limits`; deleted sheets are not listed, and their items are not served (404).
- `lowWater`, `epoch` and cursors are kept, so the public web view can refresh with deltas.
- No write route, no events stream (the public view polls the manifest).
- Send `Cache-Control: no-store`. Use the same ETag computation over the public projection only. Rate limit these
  two routes together per IP to 120 requests per minute, with 429 and `Retry-After`. The current unlock route has
  its own limits. Unlock the link with `POST /api/public/:token/unlock` as described in [Page types](PAGE_TYPES.md#public-links).
- Follow existing link errors: 404 for unknown or out-of-scope, 410 `link_expired`, and 401 `password_required`.
  Recheck both the live link and page reach before sending content or 304, including continuations.

Publishing a Notebook publishes the handwriting in it; the share dialog says so.

## Security

- **Reach.** Every query is made through the authorised page's head: scope ids and item ids are looked up within that
  page only, so an id that belongs to another page is simply unknown (404 `not_found` for a scope in the path,
  `not_found` for a mutation target), whatever the caller can read elsewhere. Guessing ids grants nothing. The composite
  foreign key makes it impossible to store an item under another page's sheet.
- **Roles.** Reading: viewer or above. Writing: editor or above (`editor`, `full`); viewers and commenters get 403
  `forbidden` (they can already see the page, so this discloses nothing); anyone else 404. Guests follow the same rule
  on the pages shared with them, including a single shared row whose database they cannot open: the check is on the
  row's own page.
- **Ids.** Canonical lowercase UUIDs only, as above; item and operation ids are stored as 16 bytes; scope and page ids use text. Order keys: `^[0-9A-Za-z]{1,64}$`.
- **Input.** Strict base64, codec validation of every stroke, finite numbers within range, control characters refused
  in text, payload size caps, no unknown fields outside payloads and paper, JSON nesting of these objects at most 8 levels.
- **Sizes and rates.** 5 MiB per request; the limits above per item, operation, scope and page. Bearer requests already
  have a per-token limit of 300 per minute by default (`API_RATE_LIMIT`). Apply a sliding minute per authenticated
  user across credentials: 240 writes and 600 surface reads (manifest, body and item reads together). Return 429
  `too_many_requests` with `Retry-After` in whole seconds for the surface-specific limits. Expire inactive limiter
  keys. Apply write/body work caps even to a user with editor access. Instance-wide disk quotas are deployment policy;
  per-page and per-actor limits here prevent one page or create keyspace from growing without bound.
- **Answers.** `Cache-Control: private, no-cache` on authenticated reads; the manifest's ETag lets clients revalidate.
- **Audit and activity.** Content edits are not written to the audit log, as Document edits are not. Record token
  activity as `surface.edit` with the page id only when at least one operation newly commits. The generic `onSend`
  hook treats every 200 as successful, so gate this route explicitly using a committed-operation flag. Receipt-only
  retries and complete rejection do not make an activity entry. Trash and restore use the existing page audit. Pass
  the existing write route through the token gate; leave admin, sharing and public link changes outside token reach.
- **Tokens.** Additions to `ALLOWED` in `api-tokens.ts`:

  | Methods | Route | Kind |
  | --- | --- | --- |
  | `GET` | `/api/pages/:id/body` | Read (added by the page-types work) |
  | `GET` | `/api/pages/:id/surface` | Read |
  | `GET` | `/api/pages/:id/surface/scopes/:scopeId/items` | Read |
  | `POST` | `/api/pages/:id/surface/ops` | Write: refused to read-only tokens (`token_read_only`) |
  | `GET` | `/api/events` | Read, with the per-connection scope filtering described above |

  As regular expressions over the matched route: `["GET", /^\/api\/pages\/[^/]+\/surface(\/scopes\/[^/]+\/items)?$/]`,
  `["POST", /^\/api\/pages\/[^/]+\/surface\/ops$/]`, `["GET", /^\/api\/events$/]`. A token limited to other spaces gets 404 on these pages through `scopeAllows`.
- **Hints** carry a page id and a number, sent only to people who can read the page; public answers carry no identity.

## Body descriptor

`GET /api/pages/:id/body` (owned by the page-types work) answers, for these two types:

```json
{
  "pageType": "notebook",
  "schemaVersion": 1,
  "epoch": { "incarnation": "5f0c9e2ab1d84c3e9a7b6d5e4f3a2b1c", "generation": 1 },
  "seq": 4711,
  "surface": {
    "manifest": "/api/pages/8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6/surface",
    "items": "/api/pages/8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6/surface/scopes/{scopeId}/items",
    "ops": "/api/pages/8d2f1a6e-3b4c-4d5e-9f60-718293a4b5c6/surface/ops",
    "scopeCount": 12,
    "itemCount": 9034,
    "boardScopeId": null
  },
  "actions": { "read": true, "edit": true }
}
```

For a Whiteboard, `pageType` is `whiteboard` and `boardScopeId` the board's scope id. `actions.edit` is computed as in
the manifest (with `reason` when false). `schemaVersion` is the surface format: a client that does not know it shows the
page's title and properties and an "update the app" hint, and never writes. `seq` is for change detection only, never
a cursor. Counts include live scopes and items only. Supported and creatable surface types are separate entries in
`pageTypes` from discovery. Turning creation off does not disable a supported descriptor or change existing surface URLs.

## Errors

Error bodies have the usual shape, `{ "error": "<code>", "message": "…", … }`, the message in the caller's language.

**Whole request** (HTTP status of the answer):

| Status | `error` | When | Client |
| --- | --- | --- | --- |
| 400 | `invalid_input` | Malformed body, query, cursor, token or epoch; too many operations or mutations | Bug: report, don't retry as is. |
| 401 | `unauthorized`, `bad_token` | Not signed in; token unknown, revoked or expired | Sign in again; keep everything. |
| 403 | `forbidden` | Writing with the viewer or commenter role | Show read-only; keep pending work in recovery. |
| 403 | `token_not_allowed`, `token_read_only` | The token can't make this request, or can only read | Ask for a token with write access; keep everything. |
| 403 | `guest_forbidden` | Guests cannot use token routes. | Use a signed-in session where guests are enabled. |
| 401 | `guests_off` | A guest token while guests are disabled. A disabled guest session becomes unauthenticated. | Keep pending work quarantined. |
| 403 | `bad_origin` | Existing browser origin check refused a write. | Fix the request origin. |
| 404 | `not_found` | No such page or scope, no access, in the trash, or deleted | Stop; see [Lifecycle](#lifecycle-and-recovery). |
| 409 | `unsupported_page_type` | The readable page has a different type. Includes its type and body URL. | Re-read the page's type. |
| 409 | `surface_body_unavailable` | A supported typed page has no matching head. | Retain work and report an integrity error. |
| 410 | `resync_required` | Delta read: `cursor_expired`, `cursor_ahead`, `epoch_changed`, `continuation_expired` | See [above](#too-old-too-new-or-from-another-epoch). |
| 413 | `payload_too_large` | Body over 5 MiB | Split the request. |
| 415 | `request_error` | Unsupported content type | Send JSON. |
| 423 | `locked` | Writing to a locked page | Keep the outbox; send after the unlock. |
| 429 | `too_many_requests` | Rate limit | Wait `Retry-After`, or back off if the existing token limiter did not provide it. |
| 500 | `internal` | Server error | Retry with backoff. |
| 503 | `busy` | The database stayed busy past its timeout | Wait `Retry-After`, retry. |

Map Fastify's body-too-large error for this route to `413 payload_too_large` and malformed JSON to
`400 invalid_input`. For `503 busy`, the server sends `Retry-After: 1`. Creation and public link errors are listed in their sections. Follow the normal localized
error envelope for requests and per-operation problems; use machine-readable fields for branching.

**Per operation** (in `results`, the request itself answering 200):

| `outcome` | `status` | `error` | When | Client |
| --- | --- | --- | --- | --- |
| `conflict` | 409 | `rev_mismatch` | An item or scope is live at another `rev` | [Conflict rules](#conflicts). |
| `conflict` | 409 | `item_deleted` | The target item is a tombstone | Conflict rules; never re-create its id. |
| `conflict` | 409 | `item_exists` | A `create` id is already used in the page | Conflict rules. |
| `conflict` | 409 | `scope_deleted` | The target or its scope is a deleted sheet | Ask the user: restore the sheet or move the work. |
| `conflict` | 409 | `scope_exists` | An `addScope` id is already used | Handle an id collision or an uncertain create through recovery. |
| `conflict` | 409 | `scope_changed` | Stale `baseItemSeq` on delete, or an item mutation based on a view before the sheet's last restore. | Pull and ask before rebuilding. |
| `conflict` | 409 | `scope_not_deleted` | Restore targeted a live sheet at the stated revision. | Pull the manifest. |
| `conflict` | 409 | `limit_exceeded` | The operation would exceed `limit`. Receipt-capacity conflicts also give `retryAt` in UTC ISO 8601. | Keep the work and resolve capacity. For receipts, wait until the specified time and retry after revalidation. |
| `rejected` | 409 | `stale_epoch` | The operation's incarnation or generation is not the current one (`epoch` given) | [Lifecycle](#lifecycle-and-recovery): new incarnation or generation. |
| `rejected` | 409 | `rebase_required` | `baseSeq` < `lowWater` (`lowWater` given) | Full read, then rebase under the recovery rules. |
| `rejected` | 409 | `base_ahead` | `baseSeq` > committed starting seq of the request. | Freeze writes and check for a restored instance. |
| `rejected` | 409 | `operation_id_reused` | Same `opId` with other content or another person | Bug: move to recovery and report. |
| `rejected` | 404 | `not_found` | A target id or scope is not in this page | Pull and keep unresolved authored work in recovery. |
| `rejected` | 400 | `invalid_input` | Field error (`path` names it) | Bug: recovery and report. |
| `rejected` | 400 | `invalid_stroke` | Stroke bytes refused by the codec (`path` and `strokeError` identify the field, codec code and byte offset) | Bug: recovery and report. |
| `rejected` | 400 | `unsupported_item_type` | Creating an unknown type (`path` ends in `item.type`) or patching its payload (`path` ends in `payload`). | Don't create it here; keep it locally. |
| `rejected` | 413 | `too_large` | One item or operation is over its size limit | Split the operation if its parts need not be atomic; otherwise recovery. |
| `skipped` | 424 | — | An earlier operation of the request didn't apply | Send again. |

## Test plan

Exercise the server cases below against the real HTTP app and SQLite in `apps/server/test`. The client cases
cover durable local staging and native PencilKit behavior and run in the corresponding client projects.

Model and reads

1. A new Notebook has a head and one default sheet; a new Whiteboard a head and one board scope whose id is the page
   id; the head's `page_type` equals the page's.
2. Manifest lists live and deleted sheets with correct `itemSeq` and counts; `If-None-Match` gives 304 when nothing
   changed, and 200 after a stroke, a lock change and a role change.
3. Full read of a 1,000-stroke sheet with `limit=300` returns all items once across four pages, `cursor` only on the
   last page.
4. Full read while another user adds, changes and deletes items between pages: after the last page plus one delta, the
   client state equals the server state (property test with random interleavings).
5. Delta since a cursor returns exactly the changes of that scope after it, deletions as tombstones; changes on another sheet
   are absent. This sheet's final cursor can equal the new page head, but no other cursor advances.
6. Opening sheet 1 and writing to sheet 2 meanwhile: sheet 2's delta from its own older cursor still returns the write.
7. `since` below `lowWater` gives 410 `cursor_expired`; above the head gives `cursor_ahead`; another epoch gives
   `epoch_changed`; a continuation token after a generation change gives `epoch_changed`.
8. Stroke bytes round-trip byte for byte; bounds equal `strokeBounds` transformed and rounded outward.
9. Unknown payload fields are stored and returned; a merge patch from an "older client" keeps them; `null` removes a
   field.

Writes and atomicity

10. Create, update (transform, order, payload patch), delete: revs 1, 2, 3, each with a new page `seq`.
11. **Annotation defect, negative test:** a failing mutation in the middle of an operation (bad rev, invalid stroke,
    limit) leaves none of the operation's rows, counters, `seq` or receipt changed; no batch partly succeeds within an
    operation.
12. Partial erase (delete + two creates) applies as a unit; with a stale `baseRev` on the source, neither piece exists.
13. Lasso move of 300 strokes in one operation; one of them deleted by another user first: the whole move fails with
    one conflict entry, and nothing moved.
14. Operations after a failed one are `skipped` and not applied. Requests that supply `continueOnFailure` are refused.
15. 201 operations or 5,001 total mutations get a whole 400. An operation with 2,001 mutations is rejected with
    `too_large`. A 5 MiB + 1 byte body gets a whole 413.
16. Same id twice in one operation: `invalid_input`.
17. Malformed ids (uppercase, no hyphens, wrong variant), order keys, colours, non-finite numbers, lenient base64
    (URL alphabet, missing padding, whitespace, nonzero unused bits) and codec-invalid strokes are refused with the
    right `path` and codec offset when applicable. Reject unsafe keys and over-deep payloads before merging.

Receipts and retries

18. The same operation sent twice: one row written, the second answer is `replayed: true` with the same revs.
19. The same operation re-encoded with keys in another order and `1.0` for `1`: still `replayed`.
20. Same `opId`, different content: `operation_id_reused`; same `opId` from another user on the same page:
    `operation_id_reused`.
21. Server killed after commit before the answer (simulate by committing then dropping the response): the retry is
    `replayed`.
22. Replay of an applied operation after the page was locked: 423 for the request; after unlock: `replayed`.
23. Replay after the caller lost write access but can still read: 403 `forbidden`; after losing all access: 404.
24. After receipt purge (clock moved 91 days): the replay is `rebase_required`, and `lowWater` ≥ the receipt's `seq`.

Conflicts (one test per row of the [table](#conflicts))

25. Two users add different items to one sheet: both applied, same order key ordered by id.
26. Two updates of one item from the same `baseRev`: first applied, second `rev_mismatch` with the current item revision.
27. Erase then change: `item_deleted` with the tombstone; change then erase: `rev_mismatch`.
28. Partial erase vs whole erase, both orders; two partial erases of one stroke.
29. Create with a live id, with a tombstoned id: `item_exists`, nothing changed, the tombstone not revived.
30. Create after the tombstone was purged, from an operation with an old `baseSeq`: `rebase_required`, the id not
    re-created. **Annotation defect, negative test:** a stale write never revives a deleted item, tombstoned or purged.
31. Update or delete without `baseRev`: `invalid_input`. **Annotation defect, negative test:** no blind overwrite.
32. Concurrent sheet reorders (different sheets, same sheet).
33. Delete sheet then add stroke: `scope_deleted`; add stroke then delete sheet with the old `baseItemSeq`:
    `scope_changed`; restore sheet brings its items back with the same ids and revs.
34. Undo of an erase as a create with a fresh id: applied; with the old id: `item_exists`.
35. Deleting the last live sheet: refused. Board scope mutations: refused.
36. Refuse `duplicateScope` without changes. Check shared `derivedItemId` against independent SHA-256 vectors for
    the future mutation.

Cursors

37. **Annotation defect, negative test:** write answers contain no `seq`, cursor or head (assert the keys are absent at
    any depth). Device A pulls sheet 1 (cursor c), device B writes to sheet 1, device A writes to sheet 1: A's next pull
    from c returns B's change and A's own.
38. `seq` is strictly increasing per page and unique per row under many concurrent requests on two pages.

Permissions and lifecycle

39. Viewer and commenter: read yes, write 403 `forbidden`. No role: 404 everywhere, also for item reads with a guessed
    scope id.
40. Guest with a single shared row of a database they cannot open: reads and writes the row's Notebook; cannot read
    another row's items by id.
41. **Annotation defect, negative test:** a locked page refuses writes with 423 and keeps the data unchanged; reads
    still work; a database lock does not block its row's notebook, the row's own lock does.
42. Page in the trash (itself and through an ancestor): 404 for manifest, items and ops; after restore old cursors and operations get an epoch error. Verify ancestor trash, undelete and a row's
    original database requirement.
43. Page deleted for good: heads, scopes, items and receipts are gone (cascade), `PRAGMA foreign_key_check` clean.
44. Read-only token: reads work, ops `token_read_only`; token for another space: 404; OAuth token can open
    `/api/events` and receives `surface` hints only for pages its scope reaches, and no `pages` events of other spaces.
45. Item and scope ids of page A used in a request on page B: `not_found`, nothing of A disclosed or changed; an item
    cannot be inserted under page A's sheet through page B (foreign key).
46. Creation switch off: existing Notebooks still read and write.
47. Application of a Document template into a typed page still fails. A lifecycle generation change
    cuts off old operations and continuations, removes receipts, and keeps the body and its ids.
48. Incarnation: a backup copy has `rotate_on_start = 1` and the live database does not; starting on the copy rotates
    the incarnation; operations and reads from before are refused with `stale_epoch` / `epoch_changed`;
    `NIBLOFT_ROTATE_SYNC_INCARNATION=1` rotates too.
49. Purge: after 90 days tombstones, sheets and receipts are gone, `lowWater` rose to the highest `seq` removed,
    counters match a recount.

Limits

50. The 10,001st live item on a sheet, the 501st sheet, a sheet over 8 MiB: `limit_exceeded` naming the limit, nothing
    applied; a 384,001-byte stroke: `too_large`.
51. Comfort fixtures: a 1,000-stroke sheet reads in at most two pages; a 50-sheet notebook's manifest is under 20 kB;
    record timings for the benchmark.

Derived data and public links

52. Typed text appears in search after the indexer runs; strokes never mark `text_dirty`; a deleted sheet's text
    disappears.
53. `copyTree` of a notebook: fresh sheet and item IDs on the new page, rev 1, no tombstones. The copies are independent.
54. Export contains the Markdown stub and only live authorized scope data. Re-import rebuilds the live scopes and items with fresh identities.
55. Public link: manifest and items without `createdBy`, no deleted sheets, 404 out of scope, expired and
    password-locked links refused, no write route.
56. Events: a write sends a committed hint at most once per burst. Tests use two tokens of the same user with
    different scopes, a session signed in as that user, a revoked bearer and an unauthorized page lock event.
    No bearer receives plugin, annotations or broader workspace events.

Offline and adversarial tests

57. Create a Notebook offline, including its initial sheet and additional sheets. Draw 400 strokes, move 300 in an
    atomic gesture, erase and undo. Reconnect while another device writes. Verify distinct adds merge, the failed
    lasso never partly moves, and independent later gestures still sync after its dependents go to recovery.
    Repeat with a row draft, a Whiteboard, a disabled type and an inaccessible destination.
58. Drop the create response, retry with the same key, and confirm the same page and sheet. Reject changed content
    with the same key. After trash and purge the retry never creates again. An old incarnation cannot create
    automatically even if the backup lacks the original reservation.
59. End the client process after the server commits, after any intermediate pull page and just before a final local
    transaction commits. Verify the replay receipt, rollback of local staging, and no cursor advancement on a write.
60. Purge while a delta is paging after it has advanced beyond the lost tombstone. Repeat with a full read after it
    staged a now-deleted live item. Both continuations return 410 against the original base or pin. A modified token
    or a token for another page, scope, user or public link cannot skip results. A continuation expires after 15 min.
61. Restore a backup containing a matching old receipt, and retry the old operation: reject the epoch before replay.
    Reconcile a post-backup acknowledged stroke, update and erase from local recovery without auto-republishing.
62. Advance 120 days. A purged id cannot be created even with a newly chosen op id and a fresh base. An expired
    uncertain gesture remains in recovery. A predicted rev from a skipped operation never silently targets a
    similarly named remote object.
63. Restore a sheet after deletion, then replay an old uncommitted item mutation with the still-matching item rev.
    The restoration fence rejects it. A legitimate receipt replay has no side effects.
64. Max out retained scopes, retained bytes, issued identities and receipts by cycling adds and deletes.
    Under receipt pressure, existing receipts still replay. After purge the issued-id counters match all current
    and retired entries. An invalid or oversized operation returns a bounded error; no large payload is echoed.
65. PencilKit remote reconciliation cannot create an outbound gesture. Undo/redo after pulling a remotely changed
    piece conflicts explicitly and leaves the saved before/after data recoverable.
66. Verify search projection updates on item and sheet order, deletion and restore and after a title or cell edit.
    `pages.content_text` holds the bounded projection. Unknown public payload fields never appear in JSON.
67. Exercise the SQLite statements with WAL on: an external reader sees only committed heads, an inline read on a
    writer sees uncommitted values, a deferred read-to-write upgrade can fail, and rollback of a savepoint returns
    the seq and counters to the previous state. No private hint exposes a rolled-back seq. Account removal
    nulls authorship in both scope and item reads and emits a newer seq without changing the editable item rev.

## Open questions

| Question | Recommended default |
| --- | --- |
| Available guest credentials for the iPad. | Keep session-based guest access on the web. Use the existing bearer rules for member accounts until the iPad guest flow is designed. |
| Authenticated viewers reading restorable deleted sheets. | Keep v1's explicit authenticated read semantics. Public readers only see live sheets. |
| Retention and quotas for long school use. | Keep the advertised v1 values; measure churn and receipt occupancy before making limits configurable. |
| Accidental restore with no marker. | Keep the required restore rotation, with `cursor_ahead` as a fallback. Evaluate a deployment-specific external marker for raw snapshots. |
| Recovery storage after successful sync. | Keep acknowledged authored gestures locally; expose export and explicit cleanup. Measure storage cost on iPad. |
| Stronger snapshot progress on a continuously edited board. | Use the rolling read and expiry in v1. Measure restarts before adding a retained snapshot service. |
| Instance incarnation for PDF annotations. | Add it when versioning the annotation API. |

## Types for `@nibloft/surface`

Plain types and hand-written validators, no dependencies. The declarations include reserved fields for a later
release. Use the route and mutation sections above to determine which requests are available. The stroke codec (`validateStrokeBytes`, `strokeBounds`) is
specified in INK_FORMAT.md and lives in the same package.

```ts
// ---- Basics ----

/** Canonical lowercase UUID, versions 1–8, RFC 9562 variant. */
export type SurfaceId = string;
/** Fractional order key: 1–64 characters of 0-9A-Za-z, compared by character code; ties by id. */
export type OrderKey = string;
/** "#rrggbb", "#rrggbbaa" (lowercase) or a palette token such as "default". */
export type SurfaceColor = string;
export type Point = [x: number, y: number];
export type Rect = [x: number, y: number, width: number, height: number];
/** Tuple on the surface wire. The ink codec's Bounds type is a named-field object. */
export type SurfaceBounds = [minX: number, minY: number, maxX: number, maxY: number];
/** x' = a·x + c·y + tx, y' = b·x + d·y + ty. */
export type Affine = [a: number, b: number, c: number, d: number, tx: number, ty: number];

export type SurfacePageType = "notebook" | "whiteboard";
export const KNOWN_ITEM_TYPES = ["stroke", "text", "sticky", "shape"] as const;
export type KnownItemType = (typeof KNOWN_ITEM_TYPES)[number];
/** Item types are open: a client keeps types it doesn't know. */
export type ItemType = KnownItemType | (string & {});

export interface SurfaceEpoch {
  incarnation: string;
  generation: number;
}

// ---- Payloads (unknown fields are kept: every payload is open) ----

export interface StrokePayload {
  /** Standard base64 of the packed stroke (INK_FORMAT.md), at most 384,000 bytes decoded. */
  data: string;
  transform?: Affine;
  [field: string]: unknown;
}

export interface TextPayload {
  x: number;
  y: number;
  text: string;
  size: number;
  color: SurfaceColor;
  width?: number;
  align?: "left" | "center" | "right";
  [field: string]: unknown;
}

export interface StickyPayload {
  rect: Rect;
  text: string;
  color: SurfaceColor;
  size?: number;
  [field: string]: unknown;
}

type ShapeStroke = { color: SurfaceColor; width: number; [field: string]: unknown };
type ShapeExtras = { stroke: ShapeStroke; [field: string]: unknown };
export type ShapePayload = ShapeExtras & (
  | { shape: "line"; from: Point; to: Point; rect?: never; fill?: never; heads?: never }
  | { shape: "arrow"; from: Point; to: Point; heads?: "end" | "both"; rect?: never; fill?: never }
  | { shape: "rect" | "ellipse"; rect: Rect; fill?: SurfaceColor; from?: never; to?: never; heads?: never }
);

export type SurfacePayload = StrokePayload | TextPayload | StickyPayload | ShapePayload | Record<string, unknown>;

// ---- Items and scopes ----

export interface SurfaceItem<P = SurfacePayload> {
  id: SurfaceId;
  scopeId: SurfaceId;
  type: ItemType;
  order: OrderKey;
  rev: number;
  payload: P;
  bounds: SurfaceBounds;
  /** Authenticated reads only. */
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SurfaceTombstone {
  id: SurfaceId;
  rev: number;
}

export interface Paper {
  kind: "blank" | "ruled" | "grid" | "dotted" | (string & {});
  spacing?: number;
  color?: SurfaceColor;
  margin?: number;
  [field: string]: unknown;
}

export type ScopeKind = "sheet" | "board" | (string & {});

export interface SurfaceScope {
  id: SurfaceId;
  kind: ScopeKind;
  order: OrderKey;
  height: number | null;
  paper: Paper | null;
  rev: number;
  seq: number;
  itemSeq: number;
  itemCount: number;
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface SurfaceLimits {
  strokeBytes: number; // 384000
  payloadJsonBytes: number; // 32768
  textChars: number; // 10000 Unicode scalars
  paperJsonBytes: number; // 2048
  sheetItems: number; // 10000
  sheetBytes: number; // 8 MiB
  notebookSheets: number; // 500
  retainedSheets: number; // 1000
  pageBytes: number; // 256 MiB
  boardItems: number; // 20000
  boardBytes: number; // 32 MiB
  issuedItemIds: number; // 1000000
  issuedScopeIds: number; // 2000
  receiptsPerPage: number; // 1000000
  opsPerRequest: number; // 200
  mutationsPerOperation: number; // 2000
  mutationsPerRequest: number; // 5000
  requestBytes: number; // 5 MiB
  itemsPerPage: number; // 2000
  readPageBytes: number; // 4 MiB
  retentionDays: number; // 90
}

export const SURFACE_LIMITS: SurfaceLimits = {
  strokeBytes: 384_000,
  payloadJsonBytes: 32_768,
  textChars: 10_000,
  paperJsonBytes: 2 * 1024,
  sheetItems: 10_000,
  sheetBytes: 8 * 1024 * 1024,
  notebookSheets: 500,
  retainedSheets: 1_000,
  pageBytes: 256 * 1024 * 1024,
  boardItems: 20_000,
  boardBytes: 32 * 1024 * 1024,
  issuedItemIds: 1_000_000,
  issuedScopeIds: 2_000,
  receiptsPerPage: 1_000_000,
  opsPerRequest: 200,
  mutationsPerOperation: 2_000,
  mutationsPerRequest: 5_000,
  requestBytes: 5 * 1024 * 1024,
  itemsPerPage: 2_000,
  readPageBytes: 4 * 1024 * 1024,
  retentionDays: 90,
};

export type SurfaceActions = { edit: true } | { edit: false; reason: "role" | "locked" | "read_only_token" };

// ---- Reads ----

interface SurfaceManifestFields {
  pageId: string;
  pageType: SurfacePageType;
  schemaVersion: 1;
  epoch: SurfaceEpoch;
  /** Page head: change detection and baseSeq only, never a cursor. */
  seq: number;
  lowWater: number;
  scopes: SurfaceScope[];
  itemTypes: ItemType[];
}

export type SurfaceManifest = SurfaceManifestFields & {
  limits: SurfaceLimits;
  actions: SurfaceActions;
};
export type PublicSurfaceManifest = SurfaceManifestFields & {
  scopes: Omit<SurfaceScope, "createdBy">[];
};

export type SurfaceItemsQuery =
  | { next: string; since?: never; epoch?: never; limit?: never }
  | { since: string; epoch: string; limit?: string; next?: never }
  | { limit?: string; since?: never; epoch?: never; next?: never };

type SurfaceItemsPageFields = {
  scopeId: SurfaceId;
  epoch: SurfaceEpoch;
  mode: "full" | "delta";
  items: SurfaceItem[];
  deleted: SurfaceTombstone[];
};
export type SurfaceItemsPage = SurfaceItemsPageFields & (
  | { next: string; cursor: null }
  | { next: null; cursor: number }
);
export type PublicSurfaceItemsPage = Omit<SurfaceItemsPage, "items" | "next" | "cursor"> & {
  items: Omit<SurfaceItem, "createdBy">[];
} & ({ next: string; cursor: null } | { next: null; cursor: number });

export type ResyncReason = "cursor_expired" | "cursor_ahead" | "epoch_changed" | "continuation_expired";

export interface ResyncRequired {
  error: "resync_required";
  reason: ResyncReason;
  message: string;
  epoch: SurfaceEpoch;
  lowWater: number;
  seq: number;
}

export interface SurfaceBodyDescriptor {
  pageType: SurfacePageType;
  schemaVersion: number;
  epoch: SurfaceEpoch;
  seq: number;
  surface: {
    manifest: string;
    items: string; // contains "{scopeId}"
    ops: string;
    scopeCount: number;
    itemCount: number;
    boardScopeId: SurfaceId | null;
  };
  actions: { read: true } & SurfaceActions;
}

export interface SurfaceCapabilities {
  schemaVersion: 1;
  incarnation: string;
}

export type OfflineSurfaceIdentity =
  | { id: SurfaceId; pageType: "notebook"; initialSheetId: SurfaceId }
  | { id: SurfaceId; pageType: "whiteboard"; initialSheetId?: never };

export interface OfflineSurfaceCreateHeaders {
  "Idempotency-Key": SurfaceId;
  "X-Nibloft-Sync-Incarnation": string;
}

export type OfflineSurfacePageCreate = OfflineSurfaceIdentity & {
  workspaceId: string;
  parentId?: string | null;
  title?: string;
  icon?: string | null;
  linkInParent?: false;
};

export type OfflineSurfaceRowCreate = OfflineSurfaceIdentity & {
  title?: string;
  values?: Record<string, unknown>;
  links?: Record<string, string[]>;
  after?: string | null;
};

/** Events stream message. */
export interface SurfaceHint {
  type: "surface";
  pageId: string;
  seq: number;
}

// ---- Writes ----

export interface NewItem {
  id: SurfaceId;
  scopeId: SurfaceId;
  type: ItemType;
  order: OrderKey;
  payload: SurfacePayload;
}

export interface NewSheet {
  id: SurfaceId;
  kind: "sheet";
  order: OrderKey;
  height: number;
  paper: Paper;
}

/** A merge patch (RFC 7396): null removes a field. */
export type MergePatch = { [field: string]: unknown };

export type SurfaceMutation =
  | { op: "create"; item: NewItem }
  | { op: "update"; id: SurfaceId; baseRev: number; order?: OrderKey; payload?: MergePatch }
  | { op: "delete"; id: SurfaceId; baseRev: number }
  | { op: "addScope"; scope: NewSheet }
  | { op: "updateScope"; id: SurfaceId; baseRev: number; order?: OrderKey; height?: number; paper?: MergePatch }
  | { op: "deleteScope"; id: SurfaceId; baseRev: number; baseItemSeq: number }
  | { op: "restoreScope"; id: SurfaceId; baseRev: number }
  // Reserved. See Sheet operations.
  | { op: "duplicateScope"; sourceId: SurfaceId; id: SurfaceId; order: OrderKey; baseItemSeq?: number };

export interface SurfaceOperation {
  opId: SurfaceId;
  incarnation: string;
  generation: number;
  baseSeq: number;
  mutations: SurfaceMutation[];
}

export interface SurfaceOpsRequest {
  operations: SurfaceOperation[];
  /** Reserved. Omit in the first release. */
  continueOnFailure?: boolean;
}

export type ConflictCode =
  | "rev_mismatch"
  | "item_deleted"
  | "item_exists"
  | "scope_deleted"
  | "scope_exists"
  | "scope_changed"
  | "scope_not_deleted"
  | "limit_exceeded";

export type RejectCode =
  | "stale_epoch"
  | "rebase_required"
  | "base_ahead"
  | "operation_id_reused"
  | "not_found"
  | "invalid_input"
  | "invalid_stroke"
  | "unsupported_item_type"
  | "too_large";

export type RequestErrorCode =
  | "invalid_input"
  | "unauthorized"
  | "bad_token"
  | "forbidden"
  | "token_not_allowed"
  | "token_read_only"
  | "guest_forbidden"
  | "guests_off"
  | "bad_origin"
  | "not_found"
  | "unsupported_page_type"
  | "surface_body_unavailable"
  | "resync_required"
  | "request_error"
  | "payload_too_large"
  | "locked"
  | "too_many_requests"
  | "internal"
  | "busy";

export type SurfaceRequestError =
  | ResyncRequired
  | { error: "unsupported_page_type"; message: string; pageType: string | null; body: string }
  | { error: Exclude<RequestErrorCode, "resync_required" | "unsupported_page_type">; message: string };

export type PublicSurfaceLinkError = { error: "link_expired" | "password_required"; message: string };

export type OfflineSurfaceCreateError =
  | { error: "stale_epoch"; message: string; incarnation: string }
  | { error: "idempotency_key_reused" | "page_id_unavailable"; message: string }
  | { error: "limit_exceeded"; message: string; limit: "offlinePageCreates" };

type ConflictTarget = { id: SurfaceId; retired: true } | null;
export type SurfaceConflict = {
  /** Index of the first failing mutation in the operation. */
  mutation: number;
  id: SurfaceId;
  baseRev?: number;
} & (
  | { target: "item"; current: { id: SurfaceId; scopeId: SurfaceId; rev: number; deleted: boolean } | ConflictTarget }
  | { target: "scope"; baseItemSeq?: number; current: { id: SurfaceId; rev: number; itemSeq: number; deleted: boolean } | ConflictTarget }
);

export interface AppliedTarget {
  id: SurfaceId;
  rev: number;
  deleted?: true;
}

export type CapacityLimit =
  | "sheetItems" | "sheetBytes" | "notebookSheets" | "retainedSheets" | "pageBytes"
  | "boardItems" | "boardBytes" | "issuedItemIds" | "issuedScopeIds" | "receiptsPerPage";

export type SurfaceOpResult =
  | {
      opId: SurfaceId;
      outcome: "applied";
      status: 200;
      replayed: boolean;
      items: AppliedTarget[];
      scopes: AppliedTarget[];
      /** Reserved for a future server-side copy result. */
      duplicated?: { scopeId: SurfaceId; sourceId: SurfaceId; items: number }[];
    }
  | ({
      opId: SurfaceId;
      outcome: "conflict";
      status: 409;
      message: string;
    } & (
      | { error: Exclude<ConflictCode, "limit_exceeded">; conflicts: [SurfaceConflict] }
      | { error: "limit_exceeded"; conflicts: []; limit: CapacityLimit; retryAt?: string }
    ))
  | ({
      opId: SurfaceId;
      outcome: "rejected";
      message: string;
    } & (
      | { status: 400; error: "invalid_input" | "unsupported_item_type"; path: string }
      | { status: 400; error: "invalid_stroke"; path: string; strokeError: { code: string; offset: number } }
      | { status: 404; error: "not_found" }
      | { status: 409; error: "stale_epoch"; epoch: SurfaceEpoch }
      | { status: 409; error: "rebase_required"; lowWater: number }
      | { status: 409; error: "operation_id_reused" | "base_ahead" }
      | { status: 413; error: "too_large"; path: string }
    ))
  | { opId: SurfaceId; outcome: "skipped"; status: 424 };

/** Deliberately without seq, cursor or head: a write answer is not a pull. */
export interface SurfaceOpsResponse {
  results: SurfaceOpResult[];
}

// ---- Export archive ----

/** Reserved for a future import. */
export interface SurfaceImportDestination {
  id: SurfaceId;
  workspaceId: string;
  parentId?: string | null;
}

/** Reserved for a future import. */
export type SurfaceImportError =
  | { error: "unsupported_surface_version"; message: string }
  | { error: "unsupported_item_type"; message: string; itemType: string }
  | { error: "limit_exceeded"; message: string; limit: CapacityLimit | "offlinePageCreates" };

export interface SurfaceArchive {
  format: "nibloft-surface";
  version: 1;
  pageId: string;
  pageType: SurfacePageType;
  title: string;
  exportedAt: string;
  scopes: Pick<SurfaceScope, "id" | "kind" | "order" | "height" | "paper">[];
  items: (Omit<SurfaceItem, "rev" | "bounds" | "createdBy" | "updatedAt">)[];
}

// ---- Validators and helpers (signatures; the package implements them) ----

export type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; path: string; message: string; code?: "too_large" };

export declare function isCanonicalId(value: unknown): value is SurfaceId;
export declare function isOrderKey(value: unknown): value is OrderKey;
export declare function isSurfaceColor(value: unknown): value is SurfaceColor;
/** Strict RFC 4648 §4 base64 with padding, no whitespace. */
export declare function isStrictBase64(value: unknown): value is string;
/** Sort order of items and sheets: order key, then id. */
export declare function compareByOrder(a: { order: OrderKey; id: SurfaceId }, b: { order: OrderKey; id: SurfaceId }): number;
/** A key strictly between a and b (null: open end), as in fractional-indexing. It can fail for keys outside its generator domain. */
export declare function keyBetween(a: OrderKey | null, b: OrderKey | null): OrderKey;
/** Checks the shape of an operation (ids, fields, mutation count, duplicate targets) without the payloads' content. */
export declare function validateOperation(value: unknown, limits?: SurfaceLimits): Validation<SurfaceOperation>;
/** Checks a payload of a known type (stroke bytes only for base64 form; the codec checks their content). */
export declare function validatePayload(type: KnownItemType, payload: unknown, limits?: SurfaceLimits): Validation<SurfacePayload>;
export declare function validatePaper(paper: unknown): Validation<Paper>;
/** RFC 7396 merge patch, returning a new object. */
export declare function applyMergePatch(target: Record<string, unknown>, patch: MergePatch): Record<string, unknown>;
/** Sorted keys, no whitespace, numbers and strings as JSON.stringify writes them. */
export declare function canonicalJson(value: unknown): string;
/** UUIDv8 from SHA-256("nibloft.surface.duplicate.v1\n" + newScopeId + "\n" + sourceItemId); a small SHA-256 is included. */
export declare function derivedItemId(newScopeId: SurfaceId, sourceItemId: SurfaceId): SurfaceId;
/** Axis-aligned bounds of a transformed rectangle, rounded outward. */
export declare function transformBounds(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  transform: Affine | undefined,
): SurfaceBounds;
```
