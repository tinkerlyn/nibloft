# How Nibloft is built

A map of the code for whoever wants to read it, fork it or write a plugin. To run it, see
[DEPLOYMENT.md](DEPLOYMENT.md).

- [The packages and apps](#the-packages-and-apps)
- [A request, from the browser to the database](#a-request-from-the-browser-to-the-database)
- [Who can see what](#who-can-see-what)
- [Page content and collaborative editing](#page-content-and-collaborative-editing)
- [Page types and the surface store](#page-types-and-the-surface-store)
- [Annotations of files](#annotations-of-files)
- [Databases](#databases)
- [Work that runs by itself](#work-that-runs-by-itself)
- [Requests the server makes](#requests-the-server-makes)
- [Plugins](#plugins)
- [The web app](#the-web-app)
- [Tests](#tests)
- [Where to look](#where-to-look)

## The packages and apps

```
packages/shared   What the server and the web app must agree on: request shapes (zod), types, the formula
                  engine, filters and sorts of views, dates in plain words, translations (en, fr).
packages/surface  The ink codec and geometry, surface wire types, validators and ordering helpers.
apps/server       The API (Fastify), the database (SQLite through Drizzle), collaborative editing (Hocuspocus),
                  background work, the plugins that ship with the app.
apps/web          The interface (React, Vite, Tailwind, TipTap), built to static files that the server serves.
apps/desktop      The Electron app that shows a server's web app in its own window (see DESKTOP.md).
```

One process and one data folder: no separate database server, queue or cache. In production the server serves the
built web app, the API under `/api`, the collaborative editing websocket and the MCP endpoint.

## A request, from the browser to the database

1. `apps/server/src/app.ts` builds the Fastify app: security headers, rate limits, then who is asking. That is
   either a session cookie (`auth/sessions.ts`), a personal API token or an agent's OAuth token (`api-tokens.ts`).
2. With a token, the request first passes a whitelist of routes (`ALLOWED` in `api-tokens.ts`): a route that isn't
   listed is refused, so a new route is closed to tokens until someone opens it. The token's spaces are then kept
   for the whole request, and the permission checks below take them into account by themselves.
3. The route (`routes/*.ts`) reads its input with a zod schema from `packages/shared` (`parseBody`), asks for the
   role it needs (`requirePageRole`, `requireWorkspaceRole`) and calls the module that does the work
   (`pages.ts`, `databases.ts`, `buttons.ts`…).
4. Errors are `HttpError`s with a code and a translated message (`http.ts`); "not allowed to see" is answered as
   404, like "doesn't exist", so that ids can't be probed.
5. The large reads listed in `COMPRESSED_ROUTES` (`compression.ts`) leave compressed, others as they are: a new route
   is not compressed until someone lists it. Never list one that answers with a token, key or secret link.

Routes are thin on purpose: the same modules are called by the REST API, the MCP server, buttons,
automations and plugins. MCP tools (`mcp.ts` and `mcp-*.ts`) reach them through the HTTP API only, as the token's user.

## Who can see what

`apps/server/src/permissions.ts` is the single place that decides. The role someone has on a page is the best of
their role in the page's space and of any share on the page or one of its ancestors (shares are inherited),
given to them or to one of their groups. Pages
in the trash are invisible. Every route that touches a page goes through it, and so do the websocket, public
links, search results and exports. The tests in `apps/server/test/permissions.test.ts` and `security.test.ts`
cover it. Lists that would otherwise read the whole instance first narrow their SQL to what the user may reach (the
search: `reach` in `routes/search.ts`, the spaces they are in and the subtrees of pages shared with them, read from the
views below), then check each page here.

These sit beside it:

- **Public links and public forms** (`routes/public.ts`, `routes/buttons.ts`) serve people without an account, and
  only what the link names. Their password and end date are checked in `public-access.ts`, on every request: the
  password is exchanged for a cookie limited to the link's addresses and signed with the link's token and password
  hash, so a new password invalidates it. The views of a database are published as the link's author sees them, and
  not at all once they have no role on it (`public-views.ts`).
- **Calendar feeds** (`ical.ts`, `routes/calendar.ts`) are secret addresses, one per user and calendar block. They show
  what that user can read, except from spaces whose owner has turned public links off (`sharing-policy.ts`).
- **Tokens** narrow a user's rights to some spaces, read-only or not. They never widen them.
- **Home** belongs to the account. Each member has one hidden space of kind `account`
  (`own-space.ts`), made at signup, of which they are the only member: it is never listed, shared, renamed or
  deleted (those routes answer 404), and every token of the account reaches it. `checkPageMove` keeps Home in it. Every other space, the starter "Personal space" included, is of kind `shared` and ordinary.
- Quick capture files notes to an editable destination selected in My account. On upgrade, the legacy Inbox tree
  in the private account space is permanently deleted through the ordinary SQLite deletion triggers. If Home was
  nested there, startup moves Home to the root and preserves its subtree. A legacy pointer into an ordinary space
  is cleared without deleting the page. The legacy `users.inbox_page_id` column remains
  for compatibility with the deployed mobile migration chain and is always cleared by the startup migration.
- **The people directory** (`users.ts`) only lists those who share a space, a group or a page with you; administrators
  see everyone. A page shared with you gives its own people (`sharedPagePeople`): those it is shared with by name, on the
  page or on a page above it that you can open, and whoever shared it, never the others of its space. The web, the
  devices' lists and guests all use this one answer. "Who has access" names nobody from a page above that you can't open.
- **Groups** (`groups.ts`) are sets of people, made by administrators or through SCIM. A space or a page shared with
  a group (`workspace_group_members`, `page_group_permissions`) counts for everyone in it: the views
  `effective_workspace_members` and `effective_page_permissions` join them with the direct memberships and shares, and
  `permissions.ts` and the lists of spaces, shared pages and people read those views, taking the best role. A group
  is never owner of a space and never holds a guest. `groups.test.ts` covers it.
- **Access through a column** (switched off, `partialDatabases` in `permissions.ts`): the rows of a database can follow
  one of its relations, so that whoever has a share of a project can open its items. The table `access_columns` says
  which relation, and only `access-columns.ts` writes it. `row_scopes` holds the row each item points to and since when,
  `row_scope_past` where it was before; six triggers keep both in the statement that changes the item, whoever writes it,
  and `db/row-scopes.ts` compares them with the cells at every start. The view `effective_page_access` joins this with
  the shares. **Who can read a page is asked of that view**, by way of `permissions.ts` wherever possible, and never of
  `page_permissions` or `effective_page_permissions`, which are the shares alone: `access-sources.test.ts` fails for a
  new use of those. `project-access.test.ts` covers the rules, `project-leaks.test.ts` lists what each place gives.
  A project can be shared only by who has as much on its items: **whatever writes a share asks `assertMayGive`**
  (`share-limits.ts`). `project-sharing.ts` has what the share dialog says of it.
- **Part of a database.** Somebody may read single rows without a role on the database: one shared on its own, later the
  items of a shared project. `databaseAccess` (`permissions.ts`) is the one question for what they get of it, and
  `canReadAs` (`databases.ts`) asks it for related databases, so that relations, rollups and formulas are worked out from
  the rows they may read. Columns, options and the layout then go through `narrowing.ts`, which leaves out what tells of
  other rows; it holds for rows shared on their own already. Whoever has a project gets the database itself as well, made from
  their rows alone by `database-part.ts`: its answer, its views, the tag of the answer, queries, groups, exports and calendars.
  `requireDatabase` stays the question for the whole database, and says "not found" to them. Details: [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md#access-to-rows).
- **Guests** (`guests.ts`) are accounts with the role `guest`, invited on a page: never in a
  space, so `permissions.ts` gives them only the pages shared with them. What they may not do besides (tokens,
  looking people up, sharing, Home and quick capture…) is one list of routes, refused in a hook of `app.ts` for every
  request; `guests.test.ts` covers it. Their directory is the people of those pages.
- **The activity log** (`audit.ts`, table `audit_events`) is written by the routes concerned, after the change, with
  one call to `audit()`: who (name and address copied, so that a line outlives the account), the action (the list is
  `AUDIT_CATEGORIES` in `packages/shared/src/audit.ts`), the target and small facts, never page content nor secret
  values. It is only added to, emptied by age (`purgeOldAuditEvents`, every hour), and read by administrators in
  `routes/audit.ts`; `audit.test.ts` covers it.

## Page content and collaborative editing

A Document's content is a Yjs document, stored as a blob in the `pages` table (`content_state`). `collab.ts` runs
Hocuspocus on a websocket: each editor sends its changes, they are merged without conflict and saved. On every
save the server also keeps the content as ProseMirror JSON (for exports, public pages, the API's Markdown) and as
plain text (for search, SQLite FTS5). Those two are derived: only the Yjs document is the truth.

A link to a page (`pageLink`; the code still reads a `pageMention` too, which no released version ever wrote) is stored
as the page's id alone, in the Yjs document, in the JSON and in older versions: whoever may read a text may read all of it, and not every page it links to. Whatever
writes a text drops the title of such a link (`encodeContent`, `withPageTitles`), and whatever shows one asks for the
titles its reader may see, once for the whole text: `documentPageTitles` in `permissions.ts` on the server,
`GET /api/pages/:id/links` for the web's editor, the device's own catalog and
database copies on the iPad, which asks the same route for items it does not have. The search index has no titles
of links either (see [Search](#search)). Links stored with a
title by version 0.4 and before are cleaned by `page-links.ts` in the background after the upgrade, and at once when
their page is opened or changed. A page is cleaned in one go, with its older versions: about a second for 3.6 MB with 30
versions, in which the server answers nobody else. A browser tab still running such a version writes titles into the live
session, where others who have the page open receive them; they are taken out when the page is stored, up to 10 seconds
later while somebody keeps typing.

A link to an item with a key shows its key and its status too. They are looked up like the title and never stored:
`item-links.ts` on the server, `items` beside the content in the web's answers. See
[TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md#row-keys), "Keys in texts". In the editor, `keyLinks.ts` turns a key that
somebody typed or pasted into such a link, as a step of its own in the undo history. It waits while somebody else's cursor is
in the same paragraph, as far as the connection tells (Yjs awareness): a link cuts the shared text of the paragraph in two,
and Yjs can only do that by writing the second part anew, which loses or misplaces what others are typing there. Links
chosen with "@", dates, equations and new lines do the same and don't wait. An attempt to take the letters of others along
instead cost whole paragraphs when a link was undone and made again; `test/besideALink.test.ts` has what has to stay whole.

The text of a comment is a small part of Markdown (or plain text) that `packages/shared/src/comment-format.ts` reads and
writes; every list of comments comes from `comments.ts` on the server, and the web draws them with `comments/FormattedComment.tsx`,
without the editor. `comment-document.ts` beside it is what the editors of the web and the iPad app make of it and back. See [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md), "Keys in texts".

The pictures and files of comments (`comment-files.ts`, table `comment_attachments`) are kept apart from those of pages, since
whoever may comment can add them, also without editing the page. A file is given out when `comments.ts` gives its
comment to the person who asks, at that moment, and by nothing else: not as an attachment of the page, not to a public link.
What a comment is told as in a notification, an e-mail, the activity or a backlink says that it has some, not what they are
called. They are in the same store as attachments and count the same way (migration 0107); the sweep that removes files
nobody has any more also deletes those that waited a day for a comment.

Server-side writes to an existing Document (including the API's Markdown and MCP content tools) use
`writeContent` or `appendContent` in `collab.ts`, so that people with the page open see the change arrive like anyone
else's. `markdown.ts` and `markdown-in.ts` turn content into Markdown and back; `history.ts` keeps versions.

In the browser, a Document outlives its editor for a moment (`editor/document-pool.ts`): one that was just left stays
connected for up to 30 seconds, and one whose link is pointed at is connected ahead. Three at most, and none after a
loss of access, a lock, a sign-out or a closed connection. Opening one shows its text at once and beside that asks who
is signed in and what they may do with the page, as a new connection does. Nobody looks at such a page, so its
connection says that it is "aside", as its token (`aside` instead of `session`) or as a stateless message (`aside`,
`open`) when that changes. For the server, a room with only such connections is like one that nobody has open: what
was typed is stored and kept as a version at once, and nothing more is written.

### Search

`routes/search.ts` answers from three full-text indexes (SQLite FTS5) that are the same for everybody: pages with their
title, text and cells, attached files, and the notes on them. A search is made only of what its reader may read: rights are
checked before matches are counted, cut off or put in order.

- **Titles of linked pages.** A text is indexed without them (`contentSearchText`). A search looks for each word in the
  titles its reader may see, and goes from those pages to the ones that link to them, along the index of links
  (`mobile_library_links`). A word in the titles of more such pages than `MATCHES` is looked for in the texts alone.
- **Order.** `search-relevance.ts` scores a match by what is in it: how often each word occurs, by column, and how long it
  is. FTS5's own score also depends on all other texts of the instance, so it isn't used as it is. With more matches of a
  kind than `MATCHES`, those with all words in the title or name come first, then the newest; always so for whoever has only a part of a database.
- **Keys of items.** The cells of a row are indexed without an ID column that the database's layout shows only under a
  condition. Its key finds the item for whoever gets it (`key-lookup.ts`).
- **Texts of version 0.5 and before** had the titles of links in them. The first start after the upgrade lists the pages with
  links in `page_link_work`, once (the line `search-text` in `instance_settings` says so), and `page-links.ts` makes their
  texts again in the background, in short steps, after a restart from where it was. Until its turn, a page in the list is
  found by its title and cells only; a search first does those in its reader's reach, for a tenth of a second at most.

## Page types and the surface store

`pages.kind` is the structural role (`page`, `row`, `database` or `block`). The nullable `pages.page_type` column
chooses the body of a page or row. SQL NULL is the original Document body for those two kinds. Databases and
synced blocks keep their structural APIs. The frame, permissions and row properties stay in the existing model.
See [Page types](PAGE_TYPES.md) for discovery and the body descriptor.

The server's `page-types.ts` holds the supported types, creation switches and guards for typed leaves and Document
operations. JSON body creators register there. `surface-store.ts` registers Notebook and Whiteboard creation, and the
page and row routes call those creators inside the frame transaction. Files use their own multipart creation route
and write a `file_page_bodies` mapping to the primary PDF attachment in the frame transaction. The original uses the
same local or S3 storage as other attachments and the existing PDF reader.

A new type needs a shared declaration, a supported-type and creation policy entry, a versioned descriptor, and a
transactional body initializer or dedicated creation route. Add its copy and export handling and decide what its
public projection and search index contain. Keep its writes out of Document storage and cover trash, restore,
purge and backups. Register a web body once it can open the descriptor.

`surface_heads` holds each drawing's epoch generation, sequence and counters. `surface_scopes` holds its ordered
Notebook sheets or single Whiteboard board. `surface_items` holds payloads, packed ink and tombstones.
`surface_receipts` answers retries. The retired-id tables and `surface_create_keys` protect ids across purges.
`surface-ops.ts` applies each operation in a savepoint and commits its receipt with its changes.
`surface-reads.ts` pages and authenticates continuations. `surface-maintenance.ts` purges old state and indexes text.
`events.ts` sends hints about committed head changes. See [Surface sync](SURFACE_SYNC.md) for the wire contract
and storage schema.

The `@nibloft/surface` package has no runtime dependencies and imports nothing from the rest of the repository.
It implements [the ink format](INK_FORMAT.md), geometry, payload and operation validators, and order and id helpers.
Both client and server use it without pulling in each other's code.

| Existing path | Typed pages and rows |
| --- | --- |
| Collaboration, Document content and history | `collab.ts` refuses typed rooms at authentication and guards loading and storing. The content and history routes return `409 unsupported_page_type`; surface item history is limited to sync state and sheet restoration. |
| Templates and copies | Typed records cannot be templates or receive a Document template. `templates.ts` can copy typed content, including descendants of Document templates, after checking creation policy. File originals get independent attachment ids and objects. Surface copies get fresh live scopes and items, without receipts or tombstones. |
| Export and import | `export.ts` writes typed Markdown stubs plus File originals and their manifest, or a Notebook or Whiteboard JSON sidecar. Database JSON exposes row types. File interchange imports File pages or rows, ordinary imports create Documents, and the file importer refuses surface archives. |
| Search | The page and cell index includes typed frames. File extraction indexes the PDF as an attachment, with its owning page's type in search results. Surface text and sticky notes project into the page text index. Handwriting has no text projection. |
| Public links | `routes/public.ts` returns the typed frame with `content: null`. A File gets a scoped URL for its original. Notebooks and Whiteboards have an author-free public manifest and item projection. |
| REST tokens and MCP | The route allowlist and normal page checks apply to private body reads and writes. MCP reads typed metadata and row cells, creates enabled Notebook or Whiteboard frames, and uses the Document guards for Markdown writes. See [API](API.md) and [MCP](MCP.md). |
| Buttons and automations | Row actions work through the existing cell routes, including on typed rows. Create steps use ordinary page and row creation. A create-page step below a typed leaf fails the page-route guard. New File and surface rows use the normal row-added automation path. |
| Backups | `backups.ts` includes the SQLite bodies, maps and receipts in its snapshot. The copy carries an incarnation-rotation marker. Local storage backups also include files. S3 objects need their own matching restore point. See [Deployment](DEPLOYMENT.md#restoring-notebook-and-whiteboard-sync). |

## Annotations of files

The file reader's annotations (highlights, notes, ink…) are rows of `file_annotations`, tied to an attachment and
seen by whoever can read its page (`annotations.ts`, `routes/annotations.ts`). They are made to sync with devices that
work offline: ids come from the client, each change takes the next number of a counter, deletions stay as tombstones
for 90 days, and `rev` tells conflicts apart. Quotes of files in pages (`fileQuote` blocks) are read into
`annotation_references` like to-dos (triggers mark the pages, the list is rebuilt when asked for). The protocol is in
[READER.md](READER.md).

## Databases

A database is a page of kind `database`; its rows are pages too (which is why a row opens as a page, can be
shared, commented and searched). Columns, cell values, views and relations are in their own tables
(`db/schema.ts`), handled by `databases.ts`. Formulas, rollups, filters, sorts, groups and calculations are
computed by `packages/shared` (`formula.ts`, `views.ts`, `calculations.ts`), the same code on the server (API
queries, exports, automations) and in the browser (instant display, offline).

A route that returns formulas reads them through `app.reads` (`database-reads.ts`), never with `loadDatabase` or
`enrichRows` directly: it puts the reads of costly tables in a queue, so that others are answered in between
([DATABASES.md](DATABASES.md#large-tables)). Tests fail when a route forgets it.

The numbers of ID columns are given out in one place, `settleKeys` (`item-keys.ts`), inside the transaction of every
write that can create a row. Each column has a counter that only goes up (`id_counters`), and every number it gave stays
in `item_keys`, also after its row is deleted for good, so that no number is used twice. Code that creates rows in a new
way must call it in the same transaction. If the new rows bring keys, reserve them first with `reserveKeys`
(`wished-keys.ts`). A column can count by project (WEB-1, APP-1; `numbering.ts`): the cell then holds the number, and
`addKeys` puts the key beside it. A key tells that a row exists: check access to its page before showing one.

What a column means, whatever its name ("this is the assignee"), and "One entry only" are settings of the column that
only `setPropertyMeaning` (`property-meanings.ts`) changes; read them with `databaseRoles`, which checks that the column
still fits. Whether a database is a task list, and with which columns, is asked of `taskColumns` in the shared package. `syncTwin` (`databases.ts`) keeps both sides of a two-way relation right, and moves a row where the other
side takes one entry. Write relation cells through `row-creation.ts`, never directly.

How the pages of a database's rows are arranged is one document per database (`database_presentations`), read and saved
as a whole through `presentations.ts`, which also decides what of it somebody gets who can only read some of the rows. What
it means for a row is worked out by `arrangePage` in the shared package, for the web, public pages and the iPad.

Every change of a row is written down in `row_changes`: who, when, by which way, and each cell before and after (of long
texts only the length). Whoever starts a write wraps it in `recordChanges` (`row-changes.ts`) and says who does it and
by what (`change-context.ts`); triggers catch what was not announced. It is read only through
`row-change-log.ts`, which checks access to each row, and `activity.ts`, which makes the activity list of a row for one reader:
with the comments and the edits of the text, without anything they may not see. The sentences are in the shared package
(`activity.ts`), for the web and later the iPad. If something wants to react to the change, an event is written with
it: see [Work that runs by itself](#work-that-runs-by-itself).

Keys per project, page layouts, events and rights on single rows are being added in many steps. The formats those steps
share, and the order in which they change, are in [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md) (work in progress).

The schema changes through Drizzle migrations (`apps/server/migrations/`), generated with
`pnpm --filter @nibloft/server db:generate` and applied at startup.

## Work that runs by itself

Timers in the server process, each reading what is due from the database, so that a restart loses nothing.

What reacts to a change is a handler of events. It is asked in the transaction of the change; if it wants it, an event is
written (`event-handlers.ts`), and a worker delivers it afterwards, again after a failure or a restart
(`event-delivery.ts`). What it changes in Nibloft it changes once, what follows from it is counted so that no loop goes on
(`event-depth.ts`), and a person is told only what they may read at that moment (`event-readers.ts`). How to write one: [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md#writing-a-handler). The
notices are one ([how they work](TRACKER_CONTRACTS.md#watching-and-notices)); automations still have their own way, below.

| What | Where |
| --- | --- |
| Automations (a row added, a column changed, a date reached) | `automations.ts`, steps shared with buttons in `buttons.ts` |
| Recurring templates | `recurrences.ts` |
| Reminders, notifications, e-mails | `reminders.ts`, `mail.ts` |
| Notices of assignments and of what somebody watches, and the inbox | `watching.ts`, saved views `view-watching.ts`, `notices.ts`, `inbox.ts`, by e-mail `notice-mail.ts` |
| Text of attached files (PDF, OCR) for search | `extract.ts` |
| Automatic backups | `backups.ts` |
| Old lines of the activity log, expired sessions, old tombstones of annotations | `audit.ts`, `auth/sessions.ts`, `annotations.ts` (hourly, from `index.ts`) |
| Old changes of rows, in spaces with a history limit | `row-change-log.ts` (hourly, from `index.ts`) |
| Events that were delivered (14 days) or given up (90 days) | `event-delivery.ts` (hourly, from `index.ts`) |
| Plugins' scheduled tasks | `plugins.ts` |
| Timers of features for spaces, where they are on | `feature-work.ts` |
| States of web links, from who knows them (every minute, only if there is a provider) | `link-providers.ts` |
| What changed in connected GitHub repositories (every three minutes, a timer of Product management) | `github.ts`, requests in `github-api.ts` |

A button's steps run as the person who clicks it (for a public form, as the author of its link), and name only the
related rows that person can read. An automation runs as
the person who last saved or resumed it, and a recurring template runs as the person who last saved its schedule.
Each uses that account's rights at the time of the run.

## Requests the server makes

Webhooks and link previews fetch addresses that people type. They all go through `net.ts` (`outboundRequest`), which
refuses the server itself, its local network and cloud metadata addresses, checks the address at the moment the
connection is made (so a name can't change its answer in between) and every redirection. The administrator can allow
webhooks to the local network (Administration › Security). Plugins get the same function as `nibloft.net.request`.
Backup destinations go through it when their file says `publicAddressesOnly`. Requests to services the administrator
set up (SMTP, WebDAV backups, the single sign-on provider) aren't restricted.

## Plugins

A plugin is a folder with a manifest, optional `server.js` (routes, scheduled tasks, formula functions, storage)
and optional `client.js` (editor blocks, column types, app widgets, sidebar buttons, palette commands and account
sections). The signed-in app shell draws widgets once across the split view. `plugins.ts` loads the server code
and hands it the `nibloft` object with the same permission checks and modules as the app. A plugin is code
that runs in the server, so it is installed on trust. `plugin_user_store` holds plain JSON by plugin, user and
key, and the existing events stream can send plugin messages to one person's tabs. Embed providers are manifest entries
that `embeds.ts` checks when a plugin loads and `apps/web/src/plugins/embeds.ts` matches against addresses. See
[PLUGINS.md](PLUGINS.md).

A few features of the app itself (the graph, the Notion import, calendar feeds) are **modules**: a manifest without code in
the same list, naming the routes and places that go away when an administrator switches it off. The server asks
`plugins.moduleOn()` once, in the first hook of every request (`app.ts`), and answers 404; the web app asks `moduleOn()`
(`lib/modules.ts`), which starts from a meta tag in the page and follows the list of plugins. See
[Modules](PLUGINS.md#modules).

**Features for spaces** are off until an administrator makes them available and the owner of a space switches them on there
(table `space_features`). The first is Product management (`product-management.ts`), whose trackers are read through
`trackers.ts` alone and set up step by step by `tracker-setup.ts` (new ones by `new-tracker.ts`, those of databases that are there by `adopt-tracker.ts`), and whose GitHub repositories are in `github.ts`, with what their pull requests do to items in `github-items.ts`. Their routes (under
`/api/features/`), event handlers, jobs, timers and kinds of notices are declared in `space-features.ts` and only run through it (`feature-work.ts`, `feature-notices.ts`). It asks one question each time: may this person use this feature for this thing?
The web app learns which are on with the list of spaces. See [Features for spaces](PLUGINS.md#features-for-spaces).

## The web app

- `pages/` are the screens, `components/` what they share, `editor/` the TipTap editor and its blocks,
  `database/` the views and cells, `buttons/`, `comments/`, `plugins/` their features.
- A visitor downloads what they need (`lib/screens.ts`): the sign-in page and public forms come with the app itself; public
  pages, the signed-in app (`places.ts`), settings, administration and the graph are loaded when opened, or ahead of time
  with `preloadPlace(path)`. A visit draws the app once the code of its frame and of the place asked for is there, not
  through a fallback of Suspense, which React keeps on screen for 300 ms (`App.tsx`). Of the languages, only English is in
  the app's code; `lib/i18n.ts` loads the person's own before anything is drawn. Dialogs opened now and then are a file of
  their own too (`components/LateDialogs.tsx`), with the small settings of a database, the menu of a column and the editors
  of buttons and automations, so that they open without a connection once loaded. The code that reads formulas is there as
  well: only the formula editor needs it, since the server computes them. Of `packages/shared`, each file holds what its
  own code uses (`vite.chunks.ts`), whichever entry point it is imported from; so the modules of that package must do
  nothing by being imported.
- A part of a page whose code comes later goes through `components/LazyPart.tsx` (`lazyPart`), never React's `lazy()`: when
  the file can't be loaded it says so in its place, with a way to try again, or to reload if the server was updated, and
  the page around it stays. It never reloads by itself, unlike a whole screen (`components/ChunkErrorBoundary.tsx`).
  `vite.chunks.ts` keeps the number of files the app starts with small, and the libraries in files of their own, which most
  changes to the app leave alone, so that an update needn't download them again. They do change when a library is updated,
  or when the app uses another part of one or imports them in another order.
- Data comes through TanStack Query (`lib/queries.ts`, `lib/api.ts`); the server pushes "this changed" events
  (`lib/live.ts`) that refresh what is on screen. They come from triggers of the SQLite database (`events.ts`), so a new
  way of changing something needs nothing for it. Databases and comments are also asked for every minute, for what no
  event tells (the time of the last edit), and more often while there is no stream (`lib/live-stream.ts`). The tabs of a
  browser share one stream (`lib/live-worker.ts`), since without HTTP/2 a browser only opens six connections to a server.
  A cell edit carries a new random id each time, which its event repeats to the same person only: the tab that finds it
  among its own (`isOwnEdit`) shows the answer already and doesn't read again, and every other tab does.
  The iPad app has no such stream: it asks every four seconds what changed in the databases on its screen
  (`apps/mobile/src/database/model/README.md`).
- What a link opens is loaded ahead when the pointer rests on it (`lib/prefetch.ts`). Links need nothing for it; anything
  else that opens a place says which with `data-prefetch="/page/<id>"`.
- Offline (`lib/offline.ts` and the service worker): pages already opened are kept in the browser, page content
  merges when the connection returns (Yjs for Documents), and ordinary database changes wait in a queue and are replayed in order.
  A browser drops what still waits to be written when a page is closed, so the last keys typed in a Document are put in
  `localStorage` at that moment, and merged when it is opened again (`editor/document-journal.ts`). A page's title that
  isn't saved yet goes to the queue of offline edits (`keepPageEdit` in `lib/offline.ts`).
  Images and other files are asked for each time, so that access is checked, but an `ETag` spares sending them again
  (`isNotModified` in the server's `http.ts`). Signing in or out empties the browser's own cache of
  them (`session-cookie.ts`), as it does the offline copies. The service worker removes the app's files of older versions after an update.
- The last list of plugins of an account is kept too (`lib/kept-plugins.ts`), so that a page opens before the server has
  answered, or without it.
- An editor never drops a block it doesn't know: one of a plugin that was removed, that can't be read or that came after
  the tab was opened, or of a newer version. The binding between Yjs and ProseMirror would delete it from the page, for
  everyone. Instead the editor is made again with a stand-in under the block's own name (`editor/unknownBlocks.ts`), which
  keeps all it holds, shows a placeholder and gives way to the plugin when the list has it. `useSharedEditor`
  (`editor/pluginSchema.ts`) makes the editors of pages and synced blocks: it looks through a page that is there already
  before its editor is made, and compares afterwards what the editor was made of. Formatting it doesn't know can't have
  one: such a page takes no typing there, and says so. Reloading helps when the server has a newer version, not when the
  server itself doesn't know the formatting, as after going back to an older one. An editor that is made again takes over
  the cursor, the focus and what can be undone from the one that was on screen; while somebody types in a synced block or a
  table's cell, the page around it waits with that. When a tab first meets a new kind of block in an open page, at most one
  character, or a paste in the same moment, can be lost.
- Anyone who can edit a page chooses the names in it, and in a schema a name can stand for more than a block: a group
  (`inline`), formatting (`bold`), the first block of all (digits). So a stand-in is only made for a plain word that means
  nothing to the editor, only for the page it was met in, and is never what an empty place is filled with. With any
  other name the page takes no typing, as with unknown formatting. The same goes for attributes that aren't plain data (a
  shared type leads back to the whole document) and for an unknown block that holds something this version would tidy up.
  Published pages and older versions are never written back: there every unknown block becomes one of two fixed
  placeholders, whatever its name.
- `page-types/registry.ts` maps type strings to lazy authenticated and public bodies. `TypedPage.tsx` picks the body and
  keeps the shared `SurfaceFrame.tsx` visible during loading or fallback. The frame handles title and icon, row properties,
  comments, navigation and actions. File and Notebook bodies are registered here.
- `components/LayoutSlots.tsx` places the parts of a page (a row's properties and links, backlinks, comments) around its
  text, from a layout in the format of the presentation document. `PagePage.tsx` and `SurfaceFrame.tsx` each stay the
  host of their page: they bring the parts and keep the title, bar, tabs and menus. A document is arranged by
  `documentLayout`, a page that fills the window by `surfaceLayout`; without a stored layout both are the standard page. See
  [The page of an item](#the-page-of-an-item). `useRowPage` (`database/rowPage.tsx`) is the one state of an open row for its header and both columns: its cells,
  the layout in use and what somebody is editing, so that a new arrangement waits everywhere until an edit is done.
  `PinnedProperties.tsx` and `RowPropertyList` (`RowProperties.tsx`) draw from it; what no section lists stands with the
  layout's last section of properties. The columns are CSS alone (`nt-columns` in `index.css`). The text has one place that React never gives another parent nor moves, or the editor would connect again
  and lose the cursor and what can be undone; a tab without the text hides that place with CSS. The page of a row under
  a public link (`PublicItem.tsx`) uses it too, for what the server says stands there (`public-presentation.ts`); it decides nothing itself.
- `surface/ink/` handles pointer input, sample capture, outlines, rendering and erasing. `surface/notebook/` contains
  sheet layout, controls, thumbnails and print. In `surface/sync/`, `engine.ts` coordinates pulls and writes over
  `transport.ts`, `model.ts` projects the gesture journal over committed reads, `storage.ts` persists them in IndexedDB
  and coordinates writers, and `recovery.ts` prepares explicit reapplication of conflicted work. `useSurfaceStore.ts`
  connects the engine to React.
- Split view (`components/SplitView.tsx`, `lib/panes.ts`): the places of the app are listed once (`routes.tsx`) and
  drawn by the main pane, which the address bar drives, and by an optional side pane. The side pane has a router of its
  own (the outer one's location and routes are hidden from it, since React Router refuses a router in another), whose
  navigator moves the side pane and keeps its history; so pages use `useParams`, `<Link>`, `useNavigate` as usual, and
  in the side pane they read and move it. Its place is kept with the tabs (`lib/tabs.ts`); `useSidePane()` tells a
  component which pane it is in and what the other one shows.
- Every text shown is a key of `packages/shared/src/i18n/en.ts`, translated in `fr.ts`.

### The page of an item

An item's page can have tabs (`components/PageTabs.tsx`). `usePageTabs` says which one is open, `PageTabBar` is the row of
tabs, and `TabChange` does what a change of tabs needs. With one tab there is no row.

- *Which tab is open.* The address says it (`?tab=<id>`), written with `replace`: "back" leaves the page, not the tab. Without
  it, it is the tab last chosen in this browser for that database, else the first with something to show. An address that
  names a place in the text (`#block-…`, `#task-…`, `#find=…`) or a comment (`?comment=`) opens the tab with the text in the
  same render, before the editor scrolls. The place leaves the address with the text's tab. A tab with nothing to show for a
  row isn't offered; the open one stays until it is left.
- *The text is hidden, never moved.* It has the attribute `hidden` on its one place. Before that, in one place for every
  way to leave it (`TabChange.getSnapshotBeforeUpdate`), its menus are closed (`closeSuggestions`), it loses the focus, **and the
  selection is taken out of it**: Safari goes on typing at the selection wherever the focus is. The editor has its own copy of
  the selection, so the cursor is there again afterwards. Safari's own undo changes the text wherever the focus is, too (⌘Z, the
  Edit menu, a shake): `LayoutSlots` refuses it in a hidden text. The editor's undo is another one, and has all steps. Whatever
  new thing a text opens over the page has to be drawn inside it, or closed there too.
- *What measures itself has to cope with no size.* A part of a hidden text has a width of 0. Leave sizes to CSS (the image
  caption does), or wait for the first width with a `ResizeObserver` (the timeline does).
- *Scrolling.* Each tab is scrolled back to where it was left, at once. What the address asks for wins.
- *On paper* all tabs follow each other, each under its name, with the text once in its place. `usePrinting` draws the
  sections of the other tabs for that time; index.css shows the text and lets long values wrap. A tab with nothing for the paper is
  left out (`prints`). What a tab that was never opened has to load first is marked with `data-print-wait`: `printPage` waits for
  it, up to 10 seconds, from the page's menu and with Ctrl+P (`usePrintKey`). It says so on the screen, says afterwards when
  something is missing, and prints nothing when the page is left meanwhile. The print command in the browser's own menu can't
  wait, so such a view may be missing there.
- *A comment being written* is kept in `CommentDraftsContext`, outside the sections, so it is there after another tab, another
  arrangement and printing.
- *A new arrangement* waits while something is edited in a property or a comment (`useEditedProperty`), and until the click is
  done that leaves it: a page that moves between press and release loses the click. Text and title don't wait, since they never move.
  Who is writing in the text, on a canvas or in a note on a file goes along with it to its new tab (`writesInText`): what is saved
  when a field is left would else be lost with it.
- *Another layout*, because the type of the item changed, is such a new arrangement: nothing is loaded again. Its tabs are others, so the open
  one is found by its name; without one of that name the tab with the text opens.
- *A view of a database* (`database/ViewSlot.tsx`) loads its code (`ViewSection.tsx`) and its rows once it comes near the screen, or for
  printing (`data-print-wait` in `lib/print.ts`). It is the table of linked views with another owner: `ShownAt` in `database/hooks.ts` names page
  and section, and `ViewContext.within` keeps the rows to those that name the page.
- *A new kind of section* needs its kind in `presentation.ts`, a name and help text for the editor (`SINGLE_KINDS` in
  `arrange-page.ts`, `ArrangePage.tsx`), a part in `PagePage.tsx` and `SurfaceFrame.tsx`, its name in `DRAWN`
  (`LayoutSlots.tsx`), and a line in the iPad's editor. A tab with only sections of kinds that aren't in `DRAWN` isn't
  offered. A section's part is mounted when its tab is opened: what it loads is asked for then.

### An item's page on the iPad

`apps/mobile/src/database/page` draws the same page from the same document, offline too. `contents.ts` holds its rules, without a
screen: which tabs are offered, what stands on each and where. `DatabaseRowPage` brings the parts, `ItemPage` places them.

- *The text shares its tab with the other sections.* The editor scrolls by itself, so it gets the height the page leaves; what the
  layout has below the text stands above it, folded until somebody unfolds it. When that is too little (under 320 points, or 180
  above the keyboard while somebody types), the text is as high as the page, which scrolls until there is nothing but the text,
  and back when the typing ends. A drag scrolls the page until the text fills it, then the text. Every other tab is one long page.
- *The text is hidden, never moved*, as on the web: one `DocumentReader` at one place of the tree, at the size it had. Before it is
  hidden, the native editor ends the typing and closes its menus (`DocumentControl.leave`), and `comeBack` types on at the same
  place. What it says of itself between the two is late and ignored.
- *A place in the text*, from a link, or from a comment in the list (`document/passages.ts`), opens the text's tab first.
- *The tab last chosen* is kept for each database on that iPad (`database_last_tab`), like the folds. Never sent.
- *The side column* is beside the main one from 720 points on, below its sections else, folded on the tab with the text.
- *What a section loads* it asks for when it comes into sight: `useSeen` (`page/seen.ts`) knows the scrolled page, the chosen
  tab and the folds. The activity (`ActivitySection.tsx`, `model/rowActivity.ts`) is loaded that way, and again when the row's
  copy or its comments change; nothing asks at intervals. The last list is kept for the time without a connection, with a
  sentence that says how old it is. A comment in it opens in the comments on the page, or beside the page (`discussion/asked.ts`).
- *A view of a database* (`page/ViewSection.tsx`) is `DatabaseView`, the one of the database's own page, in its section mode: without title and
  settings, and as high as its rows, 448 points at most, or what the page leaves in full. Its rows are those of the one copy
  of that database. `ViewOptions.section` (`ShownAt` in `model/view.ts`) names the page and the relation, and the shared
  `prepareView` keeps the rows to it. `model/sectionViews.ts` finds the view, or asks for one that was made for the section.
- *A new arrangement* waits while a property is edited, here or in a view, a comment written or an item linked. Whoever types in the text goes along with
  it to its new tab.
- *A new kind of section* needs its name in `DrawnKind` and a part in `ItemPart` (`contents.ts`), and a case in `draw`
  (`DatabaseRowPage.tsx`). Until then it is skipped, and a tab with nothing else isn't offered.

## Tests

`apps/server/test` holds the tests (Vitest): each file starts a real app on an empty database (`helpers.ts`:
`makeApp`, `setupAdmin`, `inviteUser`) and talks to it over HTTP, as a client would. Formulas, views and dates
have unit tests in the same folder (`formula.test.ts`, `views.test.ts`…). `pnpm test` runs everything; CI runs it on every pull request.

`tracker.ts` makes a tracker of any size (projects, sprints and linked work items) through the HTTP API, for tests here
and for the iPad's real-server tests. `pnpm --filter @nibloft/server bench:tracker <empty folder> --items 3000` fills a
data folder with one, to try the app with.

Tests remove their temporary fixtures automatically. Set `NIBLOFT_KEEP_TEST_TMP=1` to keep them for debugging.
Vitest prints the location of the retained directory.

## Where to look

| To change… | Start in |
| --- | --- |
| who may do what | `apps/server/src/permissions.ts` |
| what tokens and agents reach | `apps/server/src/api-tokens.ts` |
| a table or a column of the schema | `apps/server/src/db/schema.ts`, then generate the migration |
| a request's shape | `packages/shared/src/*.ts` (the zod schema), then the route |
| a button or automation step | `packages/shared/src/buttons.ts`, `apps/server/src/buttons.ts` |
| an editor block | `apps/web/src/editor/` |
| typed bodies and the drawing protocol | `apps/server/src/page-types.ts`, `apps/web/src/page-types/`, [Surface sync](SURFACE_SYNC.md) |
| annotations of files, the reader's sync | `apps/server/src/annotations.ts`, `packages/shared/src/annotations.ts`, [READER.md](READER.md) |
| a database view or cell | `apps/web/src/database/`, `packages/shared/src/views.ts` |
| what reacts to a change | [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md#writing-a-handler), then `apps/server/src/event-handlers.ts` |
| a format of the tracker work | [TRACKER_CONTRACTS.md](TRACKER_CONTRACTS.md) first, then its file in `packages/shared/src/` |
| the instance's options | `packages/shared/src/settings.ts`, `apps/server/src/settings.ts` |
| security headers, proxies, rate limits | `apps/server/src/app.ts`, `apps/server/src/config.ts` |
