# Read-only Document view

`DocumentReader` draws a Document page or row’s body natively from the copy the download queue keeps on the iPad. It never edits and never writes to the body. A page the person may edit opens in the [native editor](../edit/README.md) instead, which shows this view until its text is there ([the gate](../edit/README.md#the-gate)).

## How the body gets here

1. Opening a pane records a visit for ranking and checks the account's local copy. The pane asks the queue for a verified Yjs snapshot, dependencies and manifest assets. **Keep offline** pins the page. A space pin also selects its catalog pages. Both paths use the same account, authorization and storage checks.
2. `loadDocument(queue, pageId, issuer)` reads that snapshot with `queue.readDocument`, decodes it with Yjs, converts the `default` XML fragment to TipTap JSON (`readReferenceDocument`, shared with backlinks) and maps it with `readBlocks`. The snapshot is the body alone, unless the page has unsent edits from the Document editor: then it is the body with those edits on top, so the reader never shows older text than the editor did ([Body refresh](../edit/README.md#the-session-as-built)). Its `version` stays the body's, for card previews; the result is cached by `shown`, which names what is drawn, so reopening a recent page skips the parse.
3. Attachment images resolve through `queue.readAsset(pageId, attachmentId)` to a verified local file. Until it is downloaded, an image shows a labelled placeholder.

Documents, full rows and top-level Home cards use the same native renderer for `linkCards`. Each banner comes from `attrs.cards[].image`. A relative attachment path or an absolute one under the current issuer resolves through the page’s downloaded assets. Cards keep their title, description and link when a banner is missing or fails to decode. Opening a card grid never contacts external image or favicon hosts. The separate `icon` field, inline link chips, plugin embeds and database galleries do not supply card banners. An emoji in `icon` shows before the title; an uploaded icon and the site’s icon do not show.

For external HTTPS document images, card banners, page covers and pending photo covers, **Load image** names the actual image host. Tapping the card itself still opens its destination. Only the image button sends an image request. Each tap contacts that host directly, so it can see the iPad’s network address and the image URL, including any query string. There is no background retry or saved permission. While offline, the reader keeps the link and its text.

The reader checks the signed-in account, the page or row grant and the downloaded version before dispatch and again before display. Covers use the catalog page grant and the current saved or pending cover, even when the body has never been downloaded. The anonymous native GET uses the connection module’s ephemeral transport without cookies, credentials, referrer or redirect following. The address filter excludes literal IPs, local names, nonstandard ports, this account’s host and attachment routes. It does not inspect DNS answers.

External images must be a direct HTTP 200 response with a matching JPEG, PNG or WebP content type and a single, complete frame. Both profiles reject more than 16 megapixels or 8,192 pixels on either side. The byte limit applies to both the download and the re-encoded display copy.

| Use | Byte limit | Longest display edge |
| --- | ---: | ---: |
| Document images, saved covers and pending photo covers | 8 MiB | 2,048 px |
| Link card banners, including Home | 2 MiB | 720 px |

At most two document or cover requests can hold source data at a time. A further tap offers a manual retry. A serial ImageIO decoder applies orientation and re-encodes each image. Transparent images and document PNGs stay lossless PNGs after scaling. Opaque photos use JPEG. Only the display copy and the oriented original dimensions cross the native bridge. The original size determines layout unless the author set a width. Resizing the display copy never narrows the frame. Covers continue to fill their fixed banner. External images stay in memory and never enter the offline attachment manifest, replica or disk cache. Unsupported images show the accepted formats and limits.

Full database rows mount the reader below their properties. Most rows have no catalog frame, so the queue checks the current database replica for the opened row and its readable parent before fetching or reading it. The properties inspector keeps its **Open full page** action.

An existing copy opens offline. A missing copy begins loading as soon as the server is reachable. Only queued or active work shows progress. Pauses and failures show a message. The last pane to close releases its selection. A verified copy can remain in the evictable cache. Sign-out, recovery and lost access fence stored reads.

Routine checks for open pages and pins bring a newer version. The reader reads again when the download state changes.

## What it draws

`model.ts` maps every block the web schema defines (`apps/web/src/editor/extensions.ts`):

- Drawn natively: paragraphs and headings (alignment, block colour), bold, italic, underline, strike, inline code, text colour, highlight, links (pages open in the app, other links in the system), page links, user and date mentions, hard breaks, link chips, inline equations (as source), bulleted, numbered (`start` and `a`/`A`/`i`/`I`) and to-do lists with nesting, quotes, callouts, code blocks (language label, horizontal scroll or wrap), dividers, images (attachment or HTTPS, width, alignment, crop, caption), tables (header cells, column widths, column spans), toggles and toggle headings (closed on open, local state), columns, tabs, File quotes, equations (as source), link cards and a table of contents.
- Fallback row (`PlaceholderBlock` of `docs/design/components.md`): databases and linked databases, synced blocks, files and videos open their target; calendars, buttons, drawings, widgets and unknown blocks offer the page on the web. Plugin blocks keep the plugin placeholder.

## Opening at a place

A search result, a task, a contents entry and a link with `#block-…` lead to a block. `src/document/places.ts` holds what the editor and this view share:

- `Place` is a block (its `blockId`, or the Yjs ID of its element, as the search index writes it), the word found in it, or the rank of a to-do without an ID. `placeOf` reads it from a target's locator; `pageAt` makes a target for a block. `visit` counts the times the pane was sent there, so the same result opened again shows its line again.
- `locate` finds the element in the page's document. A passage of the search index can be a whole list, table or toggle: the block of text in it with the word is the place then, as on the web. A block that has gone gives nothing, and the page opens at its top.
- `readPath` is the start of that block's `key` here, `displayRefs` its ref in the editor.

`useJump` (`jump.tsx`) looks the place up in the snapshot the reader shows, once per place and visit. The body mounts every batch up to the block, and each closed toggle or hidden tab on the way opens (`Reveal`, `useJumpInto`). `Spot` registers the view of each block, line, tab and cell by its path; the nearest one found is scrolled to a fifth of the visible height. The place is measured again for two seconds, because images, equations and the page's properties can still take room above it, and a drag ends that. The colour fades in 2.5 seconds, or goes at once with Reduce Motion, and VoiceOver's focus moves to the block. Whoever owns the `ScrollView` hands it down as a `Scroller` (`src/tabs/scroller.ts`): the pane, a database row's page, or the editor while it shows this view.

The contents block lists the headings and toggle headings of the whole page, without blank ones, indented from the smallest level on the page. `apps/web/test/documentPlacesFixture.test.ts` writes the list the web's editor makes of one page to `test/document/fixtures/page-places.json`, and `test/document/places.test.ts` compares both views with it. An entry is a link to VoiceOver, named by its heading.

## Known gaps

- Code blocks are not syntax highlighted. Equations show their LaTeX source.
- Table cells ignore `rowspan`.
- A contents entry keeps the title of a page or person mentioned in its heading; the web's list leaves it out.
- Database cards show the current catalog title when available and open the database as a full page. They do not embed an interactive table or reproduce a linked view’s filters.

## For the editor

- `ReadBlock.key` is `path` or `path:blockId` (`pathOf` gives the path back). It is stable for one version, and blocks keep identity per version (`React.memo`).
- The mapping reads TipTap JSON, not the guarded projection of `@nibloft/document-model`. That projection only types the core prose subset and reports everything else as an opaque block without attributes. The editor can swap one block kind at a time: render an editable block where the projection supports it and fall back to `DocumentBlock` for the rest.
- `ProseText` renders one block's inline content as one selectable `Text`, so a long press copies the block. On a link it does the same: only a tap opens it. Range selection across blocks needs the TextKit host (`modules/document-input`).
- Long pages mount the first 40 top-level blocks with the first frame and 80 more each frame after that. The pane's `ScrollView` stays the scroller, so scroll restoration and the cover and title above the body work unchanged.
