# Connecting AI agents (MCP)

Nibloft has a built-in [MCP](https://modelcontextprotocol.io) server, so that Claude or another AI assistant can
search, read and write your pages and databases, as you, within the spaces you choose.

- [Connecting Claude (claude.ai, desktop and mobile apps)](#connecting-claude)
- [Connecting Claude Code or another agent](#connecting-claude-code-or-another-agent)
- [What an agent can do](#what-an-agent-can-do)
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
| `list_databases`, `get_database` | Databases, and a database's columns, select options, views and row count, including typed rows. |
| `list_file_annotations` | The annotations made on an attached file (including a File page's PDF) in the reader, page by page: kind, color and what it means to you, the passage quoted, the comment, the author. |
| `query_database` | Rows filtered and sorted, with their type and values by column name. |
| `create_page` | A new Document, Notebook or Whiteboard, subject to the creation switch. Omit Markdown for Notebook and Whiteboard. |
| `quick_capture`, `capture_to_inbox` | Saves a note under a Document or in a database using the account’s Quick capture setting or an explicit `destinationId`. Both names use the same tool. If the destination is missing or unavailable, the tool asks for a usable destination. A token outside the saved destination’s space gets a scope error. |
| `append_to_page`, `replace_page_content` | Appends to or replaces a Document body. File, Notebook and Whiteboard return an error that names the type. |
| `update_page`, `move_page`, `trash_page` | Renames, moves or trashes the frame, including for typed pages. A typed page is a leaf and cannot be a move destination. Use the database to reorder rows. |
| `create_database` | A new database with the columns asked for. File, Notebook and Whiteboard pages cannot be its parent. |
| `add_database_row`, `update_database_row` | Adds a Document, Notebook or Whiteboard row with the supplied cells, subject to the creation switch. Markdown is for Documents. Cell updates work on all row types, including File. |

Notebook and Whiteboard items use the HTTP [surface sync API](SURFACE_SYNC.md). Their frames and database cells are available through the usual MCP tools.

With read-only access, an agent only gets the reading tools. It acts as you: it can't reach what you can't, and its
changes show at once to people who have the page open. It can't delete anything for good, change sharing, public
links, your account or the administration.

Typed page results use the same `pageType` as the HTTP API. The agent can read cells when the row was shared directly.
The create tools accept `document`, `notebook` or `whiteboard` for `pageType`. A Notebook starts with one sheet and a Whiteboard
with one board. An explicit row type bypasses the database's default template. Use the multipart REST endpoint
`POST /api/file-pages` to create a PDF File page or row. Get the PDF's attachment id from the REST body descriptor or a file search result
before calling `list_file_annotations`. MCP write refusals return tool errors with the API's message.
See [Page types](PAGE_TYPES.md) for body discovery and the HTTP contract.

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
limit (300 requests a minute, `API_RATE_LIMIT`).
