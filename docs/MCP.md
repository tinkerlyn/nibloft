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
| `search` | Searches titles, content, values of database rows and attached files (PDFs, scans); filters: space, kind, database, author, edited since. |
| `list_spaces`, `list_pages` | The spaces it can reach, and the tree of pages and databases of one, including `pageType`. |
| `read_page` | A Document as Markdown. For other types, the title, type, canonical URL and explanation. Rows include the cells the caller can read. |
| `list_databases`, `get_database` | Databases, and a database's columns, select options and views. |
| `list_file_annotations` | The annotations made on an attached file (a PDF) in the reader, page by page: kind, color and what it means to you, the passage quoted, the comment, the author. |
| `query_database` | Rows filtered and sorted, with their type and values by column name. |
| `create_page` | A new page, with optional `pageType` and Markdown for Documents. |
| `capture_to_inbox` | Drops a quick note in your inbox, to file later (or in the page or database you chose in My account › Quick capture). |
| `append_to_page`, `replace_page_content` | Appends to or replaces a Document body. Other page types return an error that names the type. |
| `update_page`, `move_page`, `trash_page` | Renames, moves, or moves to the trash (from which you can restore it). |
| `create_database` | A new database with the columns asked for. |
| `add_database_row`, `update_database_row` | Adds a row (with optional `pageType` and Document content), or changes cells. |

With read-only access, an agent only gets the reading tools. It acts as you: it can't reach what you can't, and its
changes show at once to people who have the page open. It can't delete anything for good, change sharing, public
links, your account or the administration.

Typed page results use the same `pageType` as the HTTP API. The agent can read cells when the row was shared directly.
The create tools accept `document`, `notebook` or `whiteboard` for `pageType`. The current server creates Documents and returns an unsupported type
error for Notebook and Whiteboard. Use the multipart REST endpoint `POST /api/file-pages` to create a PDF File page or row.
See [Page types](PAGE_TYPES.md) for body discovery and the HTTP contract.

## Keeping an eye on agents

- Every version of a page written by an agent is kept in the page's **history**, marked *via Claude* (the token's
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
