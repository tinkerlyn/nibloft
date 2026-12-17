# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/).

Nibloft started from Nootion 4.3.1 (plus unreleased changes, commit `1b2888a`). Nootion's own history is kept in
[docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).

## [Unreleased]

### Added

- **Sidebar brand header and shortcut order (web)**: the app name and logo now sit in a header at the top of the sidebar
  and the account button shows only you. In My account › Appearance, drag the shortcuts (or use the arrow keys on a
  handle) to put them in your order, and tick "Full-width shortcut buttons" to show one labelled row per shortcut
  instead of compact icons. Both choices, like the brand header toggle, are saved per account on the device.
- **Page from template in the "+" menus**: the "+" beside a space or a page lists Empty page, then Page from template
  (which opens the gallery with that space or page as the destination, so the template becomes a subpage), then the
  other page types. The separate sidebar entry for the gallery is gone; the command palette still opens it.
- **Headings, lists and alignment in the selection toolbar**: a menu turns the selected lines into text or a heading
  (table cells included), two buttons make them a bulleted or numbered list, and a new alignment menu sets them left,
  centred, right or justified (Ctrl+Shift+L, E, R, J), handy in tables. On phones, the editing bar gets a numbered list
  button and the alignment menu. See [docs/EDITOR.md](docs/EDITOR.md#headings-lists-and-alignment-from-the-selection-toolbar).
- **Table tools**. Insert rows above or below a cell and columns to either side. Select adjacent cells to merge them,
  split a merged cell, or highlight the first column as a header.
- **File pages**: a page or a database row can be a PDF. Choose File beside New page or New row and pick the PDF: the
  page opens straight in the reader, with its title, icon, properties, comments, sharing and trash like any other
  page. Highlights and pen notes are kept with the page and reach other people as they are made. A database can mix
  Documents and Files, marks each row's type and filters by it; New row in a view filtered to Files asks for a PDF. A
  public link shows the PDF without its annotations. Duplicating copies the PDF and starts with no annotations, and
  page, space and database exports carry the original PDF, which imports bring back. An administrator switches File
  pages on in Administration › Page types; switched off, they are no longer offered, and the ones that exist keep
  working. A File page holds no subpages and cannot become a Document, and its PDF cannot be replaced. For programs,
  the API reports each page's type and what the server offers, and File creation can be retried safely. See
  [Page types](docs/PAGE_TYPES.md).

- **Notebook pages**: a page or a database row can be a notebook of handwritten sheets. Choose Notebook beside New
  page or New row and it opens on its first sheet, A4 portrait with ruled lines. Write with the pen, mark with the
  highlighter, rub out with the eraser, undo and redo, and choose blank, ruled, grid or dotted paper for each sheet.
  The sheets are listed at the side as small pictures, where you add, duplicate, reorder and delete them. What you
  write is saved as you go and reaches other people who have the notebook open within seconds. Without a connection,
  your strokes are kept on the device and sent when it is back. A locked page, a viewer and a public link show the
  notebook without the tools. Duplicating copies the sheets, and exports carry the notebook as a data file beside the
  page. Search finds a notebook by its title, not by its handwriting.
- **Whiteboard pages**: a page or a database row can be a whiteboard, a canvas without edges. Move around it by
  dragging and zoom with the wheel, a pinch or the zoom control. Draw with the pen and highlighter, and add sticky
  notes, text, rectangles, ellipses, lines and arrows; select items to move, resize, restyle, reorder, duplicate or
  delete them. Changes are saved as you go, reach other people within seconds and wait on the device while you are
  offline. Search finds a whiteboard by its title and by the text of its notes.
- **Notebook and Whiteboard are switched on per type**, like File pages, in Administration › Page types. Both hold no
  subpages and keep their type for good. Page history, templates, Markdown export of the content and the block editor
  tools of connected AI assistants do not apply to them: each of those answers with a clear refusal instead of an
  empty document. For programs, the content is read and written through a documented sync interface with safe
  retries, described in [Surface sync](docs/SURFACE_SYNC.md) and [Ink format](docs/INK_FORMAT.md).

- **More places for plugins**. Enabled plugins can add a widget that follows you through the app, a sidebar button
  you can hide in Appearance, commands in the palette and a section in My account. Plugin authors can read the
  focused page and signed-in person, open an app path in the focused pane, keep personal settings, send live updates
  to one person’s tabs and read database presets like Quick capture. See [docs/PLUGINS.md](docs/PLUGINS.md).
- **Timer and time tracking**: start a Pomodoro, countdown or stopwatch from the sidebar or command palette. The
  floating controls follow you between pages. A personal tracker can save time to a database of your choice, and
  the Study and Client work templates set up databases and pickers for you. Stop saves tracked time, and Discard
  asks before dropping it. See [docs/TIMER.md](docs/TIMER.md).
- **Hide sidebar items**, in My account › Appearance › Sidebar: untick Search, Quick capture, Home, Notifications,
  Tasks, All pages, Graph, Favorites, Shared with me, New space or Trash to take it out of your sidebar, on every
  device you sign in on. Keyboard shortcuts and the command palette still reach them.
- **Where quick notes go**, in My account › Quick capture: your inbox as before, or a page or a database of your
  choice. Under a page, each note becomes a subpage; in a database, a new row titled by the note's first line, with the
  rest in its page and the columns you preset filled in ("today" for a date, an option's name, `{{user}}`…). This also
  applies to notes shared to the installed app and to the `capture_to_inbox` tool of connected AI assistants. Should the
  page be deleted or out of reach, notes go to the inbox again.
- **Licence notices** for the dependencies in Docker images and desktop installers, also available alongside the
  AGPL licence on the sign-in page, in My account and in Administration.
- **Date order**, in My account › Language: day first (23/01/2027) or month first (01/23/2027), or automatic, as
  before (the month first in English only). It decides how a typed date is read, after `@` in a page and in buttons'
  steps, so `@23/01/2027` works in English. In English with the day first, dates are also written the British way
  ("23 Jan 2027"), the clock keeping its 12 hours.
- **Database block titles, styled**: the ⋯ menu of a database or linked view in a page now styles its title like the
  page's own text: default, text or heading 1–3; bold, italic, underline, strikethrough; one of the nine colors.
  "Collapsible" puts a chevron before the title that folds the rows away, like a toggle heading (each reader's own, kept
  in the browser). "Hide link" makes the title plain text, not a blue link to the database (and takes the open button
  away); "Hide icon" leaves out the database's icon and the linked-view marker.
- **PDF reader**: PDFs attached to pages open in the app, in a tab or beside the page in the split view. Smooth on
  long files (only the pages on screen are drawn), sharp on every screen, with selectable text, working links, fit
  width or page, pinch and Ctrl/⌘+wheel zoom, find (Ctrl/⌘+F), the outline and page thumbnails, and the place where you
  stopped. Select text to highlight, underline, strike, comment or copy it; frame an area; pin a note with a double
  click in a margin; write with a pen or a highlighter (with an Apple Pencil, fingers only scroll). Annotations are
  listed by page, filtered by colour or author, and arrive live from others. "Quote" puts the passage in the page open
  beside the file, as a quote block whose "p. 12 →" opens the file there; PDF blocks in pages become cards with their
  first page. My account has a new Reading section (what each colour means, the opening zoom, where quotes go, dimmed
  pages in dark mode). Search finds annotations and opens them. See [docs/READER.md](docs/READER.md#web-reader).
- **Annotations of attached files, on the server** (for the coming PDF reader, on the web and later on an iPad): highlights,
  underlines, strikes, notes pinned on a page, regions and handwriting, in eight colors whose meaning each person
  names ("Key term", "Example"…). Annotating needs the "commenter" role on the file's page; changing other people's
  annotations, "editor". Made to sync: ids come from the device, writes can be replayed safely, changes are read back
  from a cursor, conflicts are told apart. Also where each person stopped reading a file, their reader settings, the
  pages that quote a passage of a file (a new `fileQuote` block, exported to Markdown as a quote with its page), search
  in annotations, small pictures of PDF pages, and an MCP tool `list_file_annotations`. See
  [docs/READER.md](docs/READER.md).
- **Split view**: two places side by side, a page and another page (or the same one, edited in both), the tasks, the
  graph, a database… "Open to the side" in a page's ⋯ menu, the sidebar's menu and a tab's menu; Alt/Option+click on a
  page in the sidebar, a page link or a link card; or drag a page from the sidebar onto the right half of the content.
  Links followed in the side pane stay in it, with a back button in its slim header (swap the panes, open in the main
  pane, close). The divider resizes them (double-click: two halves). Ctrl/⌘+Shift+\\ opens the page shown to the side
  or closes the side pane, Ctrl/⌘+Alt+\\ goes to the other pane; the command palette has the same. Each tab keeps its
  own side pane, remembered on the device; narrow windows show one pane and keep the other for later.
- **Compact database blocks**: a database or linked view in a page has a ⋯ menu at the right of its title, with
  "Hide layout selectors" (the view tabs and their +) and "Hide action buttons" (Filter, Sort, Group, Properties,
  Templates, Automations, the filter chips). With both on, the rows come right under the title, for narrow places such
  as columns. The filters, sorts and groups still apply. Each block keeps its own choice, also on public links.
- **Links, three ways**: a link can be shown as text (as before), as a **chip** (an icon and a name in a small box,
  in the line) or as **cards** (image, title and description, side by side like a gallery, opening in a new tab).
  Pointing at a link, or putting the cursor in it, shows its toolbar: open, switch style, edit, copy, remove. The
  link's dialog (also Ctrl/Cmd+K, the link button, `/link` and `/link cards`) edits its address, its text, its icon
  (an emoji, an uploaded icon or the site's), and a card's description and image (uploaded, or the page's own).
  Pasting a web address offers to show it as a chip or a card; both fill in their title, image and icon from the
  linked page, read by the server (never on the local network). Links placed one after another as cards share one
  grid; drag a card to reorder. Exported to Markdown as links.
- **Tabs block** (`/tabs`): a row of tabs in a page, each holding any blocks, one shown at a time. Tabs are added,
  renamed, reordered (by dragging or from their menu) and deleted in the row of tabs, with the keyboard too. Which tab
  is open is each reader's own, as with toggles. Links to a block, the table of contents, comments, search results
  and the browser's find open the tab their target is in. Every tab is printed under its title. Exported to Markdown
  as a titled section per tab, read back by the import from files; Notion's tabs are imported as tabs. See
  [docs/EDITOR.md](docs/EDITOR.md#tabs-content-side-by-side).
- Choosing a search result found in a page's content scrolls the page to the first word found.
- **Page properties of a database row** (row page's ⋯ menu): show all of its properties under the title, hide the
  empty ones, or hide them all. Each row keeps its own choice, also on public links and through the desktop sync.
- **Spaces in the sidebar**: drag a space by its name to change the order of your spaces (each person keeps their
  own order), and give a space an icon, an emoji or an uploaded image, by clicking the icon before its name (owners
  only, the personal space too) or in the space's settings.
- **Grouping in galleries, lists and timelines**: "Group" splits the cards, lines or bars by a column, as in tables,
  each group with its title, how many rows it holds and an arrow to fold it. "New page" in a group fills in its value.
- **Groups on boards**: besides the column per value, a board's cards can be grouped by another column, in rows across
  the columns. A card dragged to another row takes that row's value.
- **Groups in your own order**: drag a group by its title (or the ⋮⋮ beside it) to move it, in tables, lists,
  galleries and timelines, and a board's columns and rows of columns too. Each view keeps its own order; groups that
  appear later (a new option, a new value) take their usual place, and "Group" › "Reset group order" brings back the
  usual order.
- **First day of the week** (Administration › Branding): Monday (the default) or Sunday, for everyone, in calendars,
  date pickers, timelines and the "this week" filter. Calendars used to follow the language, so started on Sunday in
  English.

### Changed

- **Plainer sidebar brand and evenly spread shortcuts (web)**: the logo and name at the top of the sidebar remain a link to
  Home but no longer light up like a button on hover. Compact shortcut icons now fill the sidebar width: when they do not
  fit in one row they are split into rows of nearly equal size (8 become 4 + 4, not 6 + 2), and a few icons share the
  whole row instead of leaving empty space.

- **Page padding**: pages, lists, settings, the graph and the headers of the PDF reader, notebooks and whiteboards share
  one set of comfortable gutters (`--nt-gutter*` in `index.css`) that grow with the width of the pane, with the sidebar
  open or collapsed. Full-width pages keep a gutter, and headers no longer touch the sidebar.
- **"New shared space" is now "New space"** in every language.
- **The personal space is an ordinary space.** Every new member still starts with a space called "Personal space",
  but its owner can now rename it, share it with people and groups, leave it once someone else owns it, or delete it,
  on the web and on the iPad, like any other space. Existing personal spaces keep the name their owner saw, in the
  owner's language. Pages moved into it are no longer described as private: whoever you share the space with sees
  them.
- **Home and the inbox belong to your account, not to a space.** They live in a private area of the account that no
  one else can see or join, so sharing or renaming a space never shares them. They can't be moved into a space; the
  pages under them and the notes in the inbox can. Every API token and the MCP server reach the inbox, whatever spaces
  the token was given. Existing home pages and inboxes are moved there when the server starts. The inbox now has its
  own shortcut below Home, on the web and on the iPad (it can be hidden in My account › Sidebar), and the quick
  capture button has a new icon. Trash lists what was deleted there under "Private".
- **A row in the trash** comes back only while its database is live: restore the database first. It used to land at
  the top of the space, outside any database.
- **Administration and My account, one section per page**: the menu on the left (a row of tabs on phones) now opens
  each section on its own page, at its own address (`/admin/sso`, `/account/security`…), instead of scrolling one long
  page. My account gets the same menu; its parts are grouped into Profile, Sign-in and security, Language, Appearance,
  Reading, E-mails, Import, Demo page, Connected services, AI agents and API, and Delete data. Old links to a section
  (`/admin#sso`, `/account#mcp`) still open the right page.
- **New rows take the values of the view's filters**, so they stay in the view they were added from (a linked view on
  a course page, for example). Relation filters now count too: a row added under "Course contains Biological
  psychology" is linked to that course, found in the related database by its title (the same title, or else the only
  one containing the text; nothing is linked when several match). Text "contains", numbers "≥" and "≤" and date
  filters ("is", "on or after", "between", "within"…) fill their cell as well, and so does Templates › a template.
- The sidebar is roomier: more space inside each row, between rows and after the icons.
- Databases no longer carry a mark of their own: no database icon on their icon in the sidebar, tabs, breadcrumb or
  search, and no "Database" badge under their title. A database without an icon shows the page icon.
- A click on the comment thread already open in the comments panel shows its passage again, opening the tab or the
  toggle it is in.

### Fixed

- **Table handles**. One handle at the upper left moves the whole table and opens its block menu. Markdown export
  keeps cells aligned across merged rows and columns.

- **Saving no longer slows down as an instance grows**: every save while typing, rename, deleted page and database row
  read the whole search index to find the page's old entry, which took about 20 ms per save with 100,000 pages and
  rows (and seconds for a batch of rows), and more as the instance grew. It now takes a fraction of a millisecond,
  whatever the size. The search index (pages, rows, files and annotations) is rebuilt once when the server starts after
  the update.
- **Search finds your own pages on an instance shared by many people**: it kept the 300 best matches of the whole
  instance before leaving out what you can't read, so for a common word other people's pages could take every place
  and yours went missing. It now only looks at the spaces you're in and the pages shared with you (with their
  subpages), within a token's spaces, before ranking; the same goes for files, annotations, the "without words" list and
  the database filter. Searches are faster too: with 500 people, each with 30 pages and a 200-row database, a search
  takes about 54 ms instead of 153 (median), and 4 ms instead of 100 with filters only.
- **The PDF reader no longer flashes** when you select text, highlight, or open an annotation: every page on screen
  was wiped and drawn again at each of these, several times for one highlight. Thumbnails in the side panel were too.
- **PDFs open again** in the reader, and in a page's PDF cards, with files kept in a bucket that sends browsers
  straight to it (`FILES_S3_REDIRECT`): the reader got "The file couldn't be opened." for every PDF, as it can't follow
  the redirect to the bucket. The server now sends files itself to the app's scripts, and still sends tabs, images and
  videos to the bucket. A PDF in a database's file column opens in the reader, not in a new tab.
- **Turn into** (in a block's menu, from its dots) is offered for toggles and toggle headings too, and lists every
  block of text the "/" menu has: toggles and toggle headings 1–3 were missing. A toggle turned into another toggle
  keeps what it holds; turned into anything else, its title becomes that block and what it held follows it. A line,
  list item or quote turned into a toggle becomes its title, its other lines go inside. A toggle given another heading
  or a color shows it at once, not only after the page is opened again.
- A list item in a toggle (in a tab, a column or the page) keeps its block handle while the pointer goes left to it: on
  the way, over the item's bullet, the handle jumped up to the toggle's title, so the item's own couldn't be reached.
- The block handle ("+" and dots) is level with the middle of the block's first line, instead of a little above it
  (more beside headings and toggles).

- The arrow of a toggle (or toggle heading) in a tab or a column can be clicked again: the block handle went beside
  its title, over the arrow. It now goes left of the arrow, as for a toggle elsewhere in the page.

- Galleries and pages with large photos (covers, images in pages, carousels) are no longer slow to scroll, hover or
  open: attached images are shown from smaller, compressed copies (WebP, at most as wide as where they're shown),
  made once by the server and kept in `cache/images` of the data folder. Downloads and the full-screen viewer still
  get the original. `/api/attachments/<id>?w=640` asks for such a copy.

- A database or page inside a database row no longer shows at the top of the sidebar (or of shared and public page
  trees, and the library): it is reached through its row, like the row itself.

### Security

A security review before publishing the source code found the problems below; most came with Nootion. Upgrading
needs two things from administrators: public form links have to be **republished once** by whoever made them, and
PeerTube videos only play from the instances listed in Administration › Security (Framatube by default).

- **Who can change what.** A member could, through the desktop sync, move columns and views out of another space's
  database, put rows or pages under another space's pages, turn a column into a relation to a database they could only
  read, permanently delete live pages, or attach a deleted file again by its id; and pull the settings of a database
  moved to another space. Pushed changes now stay inside the pushed space, follow the same rules as the app, are
  credited to the pusher, and only empty the trash. A file import could be sent to another space by giving its target
  after the file. Two-way relations, duplicated rows and rows made from a template only write backlinks into databases
  the person may edit.
- **Encoded addresses.** Guests, API tokens and the cross-site check looked at the address as sent, so
  `/api/%77orkspaces` got past them (a guest could create a space or look members up). They now look at the route the
  request reaches.
- **Live editing after losing access.** Removing someone from a group, deleting a group, group shares, SCIM changes
  and turning guests off now end their open editing sessions; moving or trashing a page ends those of that page only.
  Signing out and changing or resetting a password close the sockets of the sessions that ended.
- **Running as someone else.** A public form ran whatever steps its button had at the time, as the link's author, so
  any editor could change them: a form now pauses when its steps or fields change until its author republishes it, and
  checks the author can still edit what it writes to. Person fields in public forms no longer tell whether an e-mail
  has an account. Resuming or editing an automation makes it run as you; one whose account is disabled or lost access
  pauses itself and says why.
- **Accounts.** Changing your e-mail address needs your password and, when e-mails are set up, a confirmation link.
  Single sign-on only links an existing account by e-mail when both sides vouch for the address (a provider that
  doesn't say must be trusted explicitly, see [docs/SSO.md](docs/SSO.md)). Existing addresses count as confirmed.
  Wrong passwords from unknown browsers can no longer keep someone else locked out: a browser that signed in before has
  its own allowance, while the account-wide limit for others stays at 20 in 15 minutes.
- **Outgoing requests and heavy work.** Notion imports only download from Notion's own file hosts, through the same
  checks as other outgoing requests (no local addresses, redirects checked). Word documents and archives are measured
  before they are unpacked. PDF page images check the page number, and PDF rendering, text extraction and OCR share a
  small queue with time and size limits.
- **The browser.** The Content-Security-Policy only lets the interface connect to Nibloft, the weather service and
  origins enabled plugins declare (`connectOrigins` in a plugin's manifest). PeerTube players only from approved
  instances; `/embed` frames are rebuilt from known providers' links; links such as `/\evil.com` are no longer taken
  for internal ones. When a session ends, the offline copy of pages and files is cleared; unsynced edits stay locked
  until the same person signs back in.
- **Desktop app.** Pages from a server can no longer call the app's own commands (list, add or open servers, start the
  local server). The local server listens on 127.0.0.1 only, gets its token through a private pipe, and only the app can
  create its first account.

## [0.1.0] - 2026-12-03

### Added

- First version of Nibloft, a calm study workspace, based on Nootion by Boris Tronquoy: pages, databases, notes and
  everything else Nootion 4.3.1 does.
- `SESSION_HINT_COOKIE_DOMAIN`: while someone is signed in, a cookie `nibloft_signed_in=1` on that domain tells the
  landing page to offer "Open workspace" instead of "Log in". It holds nothing else, and goes with the session.
- "Based on Nootion by Boris Tronquoy" and a "Source code" link on the sign-in page, in My account and at the bottom
  of the administration page. The link is set with `SOURCE_CODE_URL`.

### Changed

- The app is called Nibloft everywhere: interface, e-mails, installed app, desktop app, plugin API (`nibloft`),
  cookies and the Docker image (`ghcr.io/tinkerlyn/nibloft`).
- Environment variables starting with `NOOTION_` now start with `NIBLOFT_`. The others keep their names.
- The database file of a new server is `nibloft.db`.
- The update check is off unless `UPDATE_CHECK=true`.
