# Connecting AI agents (MCP)

Nibloft has a built-in [MCP](https://modelcontextprotocol.io) server, so that Claude or another AI assistant can
search, read and write your pages and databases, as you, within the spaces you choose.

- [Connecting Claude (claude.ai, desktop and mobile apps)](#connecting-claude)
- [Connecting Claude Code or another agent](#connecting-claude-code-or-another-agent)
- [What an agent can do](#what-an-agent-can-do)
- [Shaping databases](#shaping-databases)
- [Worked example: a small tracker](#worked-example-a-small-tracker)
- [Keeping an eye on agents](#keeping-an-eye-on-agents)
- [For developers](#for-developers)

The server's address is `APP_URL` followed by `/mcp`, e.g. `https://mynibloft.example.com/mcp`. It is shown in
**My account › AI agents (MCP)**.

## Connecting Claude

Claude's custom connectors work on claude.ai and in the desktop and mobile apps.

1. Nibloft must be **reachable from the internet over HTTPS**: Claude connects from Anthropic's servers, not from your
   computer. Put Nibloft behind an HTTPS reverse proxy or a tunnel (Cloudflare Tunnel, Tailscale Funnel…) and set
   `APP_URL` to that public `https://…` address (see [DEPLOYMENT.md](DEPLOYMENT.md)). The proxy must pass on `/mcp`,
   `/oauth/…`, `/api/…` and `/.well-known/…`, which it does when it forwards everything to Nibloft.
2. In Claude, open **Settings › Connectors**, choose **Add custom connector**, give it a name and paste the server's
   address. No client id or secret is needed.
3. Claude opens a Nibloft page (sign in if asked). Choose the spaces Claude may reach and whether it may only read or
   also write, then **Allow**.

The connection then shows in **My account › API tokens** as a *connected app*. Revoke it there to disconnect Claude at
once. Signing in again from Claude asks you again.

Behind the scenes this is OAuth 2.1 with PKCE and dynamic client registration: Claude registers itself, gets a code
once you allow it, and exchanges it for an access token that lasts an hour and that it renews by itself.

## Connecting Claude Code or another agent

Agents that let you set a header (Claude Code, scripts, most MCP clients) can use a **personal token** instead, and
work on your local network too, without HTTPS:

1. In **My account › API tokens**, create a token for the spaces the agent should reach, read only or read and
   write.
2. Add the server with the token. For Claude Code:

   ```sh
   claude mcp add --transport http nibloft https://mynibloft.example.com/mcp --header "Authorization: Bearer nt_…"
   ```

Agents that only know OAuth connect as Claude does above.

## What an agent can do

| Tool | What it does |
| --- | --- |
| `search` | Searches titles, content, values of database rows and attached files (PDFs, scans). Results include the owning page's `pageType`. Notebook and Whiteboard search includes typed text and sticky notes. Filters: space, kind, database, author, edited since. |
| `list_spaces`, `list_pages` | The spaces it can reach, and the tree of pages and databases of one, including `pageType`. |
| `read_page` | A Document as Markdown. For File, Notebook and Whiteboard, metadata with the canonical URL and an explanation. Rows include the cells the caller can read. |
| `list_databases`, `get_database` | Databases, and how one is set up: its columns with their settings and options, its views with their filters, sorts and groups, its row templates with their preset values, and its row count. |
| `list_people` | The people a person column can name, with their ids. |
| `list_file_annotations` | The annotations made on an attached file (including a File page's PDF) in the reader, page by page: kind, color and what it means to you, the passage quoted, the comment, the author. |
| `query_database` | Rows filtered and sorted, with their type and values by column name. `$blocked` as the column, with `checked` or `unchecked`, finds the rows that wait for one that isn't closed (done or cancelled), or the others; so do the filters of views. |
| `read_comments` | The threads of comments on a page or row: the passage each is about, whether it is resolved, and its comments with author, date, `format`, text, reactions, and the names and addresses of its files. `openOnly` leaves out what is resolved. |
| `create_page` | A new Document, Notebook or Whiteboard, subject to the creation switch. Omit Markdown for Notebook and Whiteboard. |
| `quick_capture`, `capture_to_inbox` | Saves a note under a Document or in a database using the account’s Quick capture setting or an explicit `destinationId`. Both names use the same tool. If the destination is missing or unavailable, the tool asks for a usable destination. A token outside the saved destination’s space gets a scope error. |
| `append_to_page`, `replace_page_content` | Appends to or replaces a Document body. File, Notebook and Whiteboard return an error that names the type. |
| `update_page`, `move_page`, `trash_page` | Renames, moves or trashes the frame, including for typed pages. A typed page is a leaf and cannot be a move destination. Use the database to reorder rows. |
| `create_database` | A new database with the columns asked for. File, Notebook and Whiteboard pages cannot be its parent. |
| `add_column`, `update_column`, `delete_column` | Adds, renames, retypes, sets up and deletes [columns](#shaping-databases). |
| `update_options` | Adds, renames, recolours, orders and deletes the options of a select, multi-select or status column, and sets in which rows each is offered. |
| `create_view`, `update_view`, `delete_view` | Views of a database: layout, filters, sorts, groups, shown columns. |
| `create_row_template`, `update_row_template`, `delete_row_template` | Row templates, their preset values and text, and which one new rows start from. |
| `add_database_row`, `update_database_row` | Adds a Document, Notebook or Whiteboard row with the supplied cells, subject to the creation switch. Markdown is for Documents. `keys` gives a new row a key of your choice, such as `{ "Ref": "WEB-7" }`, under the [same rules as in the API](API.md#wished-keys). Cell updates work on all row types, including File. `update_database_row` also takes `after` or `before`, the id or key of the row to put it beside (`after: null`: before all rows), alone or with `values`, in one change: the [order by hand](DATABASES.md#order-by-hand). |
| `add_comment`, `reply_to_comment`, `resolve_comment` | Starts a thread on a page or row, answers one, and marks one as resolved or opens it again (`resolved: false`). |

A relation cell takes the ids of the linked rows. In `update_database_row` it also takes
`{ "add": ["…"], "remove": ["…"] }`, which leaves the other links as they are. That is the form to use when others may be
linking rows at the same time. A whole list replaces the links the agent can see, also one that somebody made after the
agent read the cell, and nobody is told. Links to rows in the trash, or to rows it can't read, stay and aren't mentioned:
[the same rules as in the API](API.md#links).

An item with a [key](DATABASES.md#finding-by-key) can be named by it: `read_page`, `read_comments` and `add_comment` take `WEB-12`
as `pageId`, and `update_database_row` as `rowId`; `search` puts that item first. If two databases use the same key, they ask for
`databaseId`.

Comments are read and written as in the [API](API.md#comments), with the same marks: `format` is `"markdown"` for what an agent
writes unless it says `"plain"`. They appear under your name, and people mentioned with `<@id>` or taking part in the thread are
told of them. A comment's files are listed with their names; an agent can fetch one from its `url` with the same token, but can't
send any through these tools. Changing and deleting comments isn't possible through them either.

In the text of a page, a link to such an item reads `[WEB-12 Fix login](https://…/page/<id>)`. An agent that writes it the
same way, with the key, the title or both as the words, makes a link that shows the item's present key, title and status.

Notebook and Whiteboard items use the HTTP [surface sync API](SURFACE_SYNC.md). Their frames and database cells are available through the usual MCP tools.

With read-only access, an agent only gets the reading tools. It acts as you: it can't reach what you can't, and its
changes show at once to people who have the page open. It can't delete pages or rows for good, change sharing, public
links, your account or the administration. As in the app, deleting a column or an option, and changing a column's
type, do remove what rows held there, and this can't be undone.

Typed page results use the same `pageType` as the HTTP API. The agent can read cells when the row was shared directly.
The create tools accept `document`, `notebook` or `whiteboard` for `pageType`. A Notebook starts with one sheet and a Whiteboard
with one board. An explicit row type bypasses the database's default template. Use the multipart REST endpoint
`POST /api/file-pages` to create a PDF File page or row. Get the PDF's attachment id from the REST body descriptor or a file search result
before calling `list_file_annotations`. MCP write refusals return tool errors with the API's message.
See [Page types](PAGE_TYPES.md) for body discovery and the HTTP contract.

## Shaping databases

Columns, options, views and row templates are named by their names (or ids), in the tools' arguments and in what
`get_database` answers. They need the same role on the database as in the app (editor or above), a role on the whole
database and not only on one of its rows or templates, and a locked database keeps them as they are.

Calls that change one database are carried out one after another, so that several sent at once don't undo each other.
A `create_database` that is refused at one of its columns leaves nothing behind, the other side of a relation included;
somebody who may add pages under the parent but not move them to the trash keeps both, and is told so.

Nibloft itself uses some columns: `get_database` shows their `meaning` or `oneEntryOnly`. Changing the type of such a
column, or deleting a column with a meaning, is refused at first, with what would end, as the app asks. The same call
with `"confirm": true` goes ahead. In a [task list](DATABASES.md#task-lists), `meaning` says which column is the status
(`task.status`), who is responsible (`task.assignee`) and when it is due (`task.due`). It is set in the app or through the
[HTTP API](API.md#task-lists).

An ID column that counts by project has `numberPer`: the relation, the column the keys come from and the prefix of rows
without a project.

An option can be offered in some rows only: `"offeredFor": { "column": "Project", "values": ["App"] }` in `add_column`,
`update_column` and `update_options`, `null` for all rows again. `values` are option names, titles, keys or ids of linked
rows, ids of people, or true and false. `get_database` shows it in the same form. It is what people choose from: the
row tools can set any option. Two options may share a name if each has `offeredFor`; `get_database` then shows their ids, to be used
instead of the name.

A filter on a relation takes the title of the linked row, or a part of it, as in the app. Given a row's id, the tools say
so instead of finding nothing. For exactly one row or several, whatever they are called, a filter has `rows` instead of a
`value`: `{ "column": "Sprint", "operator": "contains", "rows": [{ "id": "…" }] }`. `get_database` shows it in the same form,
with the title and key of each row you can read. A filter with a part the tools don't know is refused.

A filter on a status column can name the groups of its options instead of a value: `{ "column": "Status", "operator": "is_not",
"categories": ["done", "cancelled"] }` finds what isn't closed, with `is` or `is_not` only. `groupByCategory` (and
`subGroupByCategory`) groups a view by them rather than by option.

A board newly grouped by a relation to another database has a column for every linked row, also without cards. `relatedGroups`
in `create_view` and `update_view` changes that: `"all"`, `"used"` (those with cards, as when a board says nothing) or
`{ "filters": […] }` with columns of the related database; `relatedSubGroups` does the same for `subGroupBy`. Anywhere
else they are refused.

- **Column types:** text, number, currency, percent, date, select, multi_select, status (its options in five groups: backlog, todo, in_progress, done, cancelled), checkbox,
  url, email, phone, person, file, relation (to a database you can read; with the other side as a column there, to one
  you can edit), rollup, formula, unique_id (an ID with a prefix), created_time, last_edited_time, created_by and
  last_edited_by.
- **Settings:** currency and decimals, percent as a bar, dates with a time, the ID's prefix, a formula and how its number
  is shown, and what a rollup computes.
- **Views:** table, board, list, gallery, calendar and timeline, with filters (and / or), sorts, groups, the columns
  shown and their order, which linked rows a board has columns for, calculations, the date column and scale of calendars and timelines, and gallery cards.
  `get_database` marks a view shown by a public link as `public`: changing it changes what visitors see.
- **Row templates:** title, icon, preset cell values and text, and the default.

Not through MCP: buttons and plugin columns; "one entry only", what a column means for Nibloft, sub-items,
dependencies, duplicates and related rows (all keep what they are when a column is renamed or its options change); the views of a database shown
inside another page; column widths, folded and hand-ordered groups; files in cells; automations.

## Worked example: a small tracker

What an agent sends to build a tracker of projects and their items. The ids come from the answers.

```jsonc
// 1. Projects, and the items that belong to them. The relation adds an "Items" column to Projects.
create_database({ "spaceId": "…", "title": "Projects", "titleColumn": "Project",
  "columns": [{ "name": "Key", "type": "text" }] })                                   // → <projects>

create_database({ "spaceId": "…", "title": "Items", "titleColumn": "Task", "columns": [
  { "name": "Status", "type": "status", "options": [
    { "name": "To do", "group": "todo" }, { "name": "Doing", "group": "in_progress" }, { "name": "Done", "group": "done" }] },
  { "name": "Assignee", "type": "person" },
  { "name": "Due", "type": "date" },
  { "name": "Project", "type": "relation", "targetDatabaseId": "<projects>", "otherSideName": "Items" },
  { "name": "ID", "type": "unique_id", "prefix": "TASK" }] })                          // → <items>

// 2. A column computed from the other side of the relation.
add_column({ "databaseId": "<projects>", "name": "Item count", "type": "rollup",
  "rollup": { "relation": "Items", "column": "Status", "function": "count_all" } })

// 3. A board by status, and the items assigned to whoever looks, soonest first.
create_view({ "databaseId": "<items>", "name": "Board", "layout": "board", "groupBy": "Status" })
create_view({ "databaseId": "<items>", "name": "My open items",
  "filters": [{ "column": "Assignee", "operator": "contains", "value": "me" },
              { "column": "Status", "operator": "is_not", "value": "Done" }],
  "sorts": [{ "column": "Due" }], "columns": ["Status", "Due", "Project"] })

// 4. A template new items start from: assigned to the owner of the tracker (list_people gives the id).
list_people({})
add_database_row({ "databaseId": "<projects>", "values": { "Project": "Website", "Key": "WEB" } })  // → <website>
create_row_template({ "databaseId": "<items>", "title": "Task", "isDefault": true,
  "values": { "Status": "To do", "Assignee": ["<me>"], "Project": ["<website>"] },
  "markdown": "## Done when" })

// 5. Check the work.
get_database({ "databaseId": "<items>" })
```

## Keeping an eye on agents

- Versions of Document content written by an agent are kept in the page's **history**, marked *via Claude* (the token's
  name).
- **My account › API tokens** lists what apps and agents changed, latest first (the last 1000 changes): which page
  they created, completed, rewrote, which rows they added or changed.

## For developers

The server speaks MCP's Streamable HTTP transport, without sessions: `POST /mcp` with a JSON-RPC message and an
`Authorization: Bearer` header. Without a valid token it answers `401` with a `WWW-Authenticate` header pointing to
`/.well-known/oauth-protected-resource/mcp`, from which clients discover the OAuth server
(`/.well-known/oauth-authorization-server`): registration at `/api/oauth/register`, consent page at
`/oauth/authorize`, tokens at `/api/oauth/token` (`authorization_code` with S256 PKCE, `refresh_token`), revocation at
`/api/oauth/revoke`. Redirect addresses must be `https://…` or on `localhost`.

The tools call the [REST API](API.md) as the token's user, so they follow the same permissions and the same rate
limit (300 requests a minute, `API_RATE_LIMIT`). One tool call can take several requests: `get_database` reads each row
template on its own. All of them count, and only the first can be refused for the limit: a call is refused whole or runs
through, and leaves nothing half done.
