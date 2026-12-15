# Read-only Document view

`DocumentReader` draws a Document page or row’s body natively from the copy the download queue keeps on the iPad. It never edits and never writes to the body.

## How the body gets here

1. Opening a page calls `recordOpen(pageId)`. With automatic downloads on (the default), the queue fetches the page's verified Yjs snapshot from `GET /api/mobile/v1/documents/snapshot` and stores it in `download_pages.body`. A pinned page or space is fetched the same way. The queue also fetches the page's attachment manifest and the bytes of every attachment the body refers to.
2. `loadDocument(queue, pageId)` reads that snapshot with `queue.readDocument`, decodes it with Yjs, converts the `default` XML fragment to TipTap JSON (`readReferenceDocument`, shared with backlinks) and maps it with `readBlocks`. The result is cached per version, so reopening a recent page skips the parse.
3. Images resolve through `queue.readAsset(pageId, attachmentId)` to a verified local file. Until it is downloaded, an image shows a labelled placeholder.

Full database rows mount the reader below their properties. Most rows have no catalog frame, so the queue checks the current database replica for the opened row and its readable parent before fetching or reading it. The properties inspector keeps its **Open full page** action.

The reader uses the local copy. Offline, a downloaded page opens as before. While the first copy downloads, the reader shows the queue's progress. A page that was never downloaded and cannot be fetched now, for example offline, shows the shell's "Not available yet" message. With automatic downloads off, the reader offers **Keep offline**, which pins the page. Sign-out, recovery and lost access fence the stored body (`readDocument` returns null), and the reader shows the shell's message.

Routine checks bring a newer version. The reader re-reads when the page's download state changes, so a new version replaces the old one in place. Changes are not live while the page is open on another device; they arrive with the next check.

## What it draws

`model.ts` maps every block the web schema defines (`apps/web/src/editor/extensions.ts`):

- Drawn natively: paragraphs and headings (alignment, block colour), bold, italic, underline, strike, inline code, text colour, highlight, links (pages open in the app, other links in the system), page links, user and date mentions, hard breaks, link chips, inline equations (as source), bulleted, numbered (`start` and `a`/`A`/`i`/`I`) and to-do lists with nesting, quotes, callouts, code blocks (language label, horizontal scroll or wrap), dividers, images (attachment or HTTPS, width, alignment, crop, caption), tables (header cells, column widths, column spans), toggles and toggle headings (closed on open, local state), columns, tabs, File quotes, equations (as source), link cards and a table of contents.
- Fallback row (`PlaceholderBlock` of `docs/design/components.md`): databases and linked databases, synced blocks, files and videos open their target; calendars, buttons, drawings, widgets and unknown blocks offer the page on the web. Plugin blocks keep the plugin placeholder.

## Known gaps

- Code blocks are not syntax highlighted. Equations show their LaTeX source.
- Table cells ignore `rowspan`. Table of contents entries do not scroll to their heading.
- Database cards show the current catalog title when available and open the database as a full page. They do not embed an interactive table or reproduce a linked view’s filters.

## For the editor

- `ReadBlock.key` is `path` or `path:blockId`. It is stable for one version, and blocks keep identity per version (`React.memo`).
- The mapping reads TipTap JSON, not the guarded projection of `@nibloft/document-model`. That projection only types the core prose subset and reports everything else as an opaque block without attributes. The editor can swap one block kind at a time: render an editable block where the projection supports it and fall back to `DocumentBlock` for the rest.
- `ProseText` renders one block's inline content as one selectable `Text`, so a long press copies the block. Range selection across blocks needs the TextKit host (`modules/document-input`).
- Long pages mount the first 40 top-level blocks with the first frame and 80 more each frame after that. The pane's `ScrollView` stays the scroller, so scroll restoration and the cover and title above the body work unchanged.
