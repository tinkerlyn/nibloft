# Nibloft

A calm study workspace: notes, pages and databases in one quiet place, at [app.nibloft.com](https://app.nibloft.com).

> **Status: early baseline.** Nibloft 0.1.0 is a fork of [Nootion](https://github.com/btronquo/Nootion), taken at
> commit `1b2888a` on 2026-12-02 and renamed. It does what Nootion does today; the study-specific work comes next.
> Expect rough edges, and changes between versions without migration paths until 1.0.

## What it is

Nibloft is a self-hosted web app with a single administrator (the owner), who invites the people who use it.

- **Pages made of blocks**: text, headings, to-dos, toggles, tabs, callouts, tables, code, equations, Mermaid diagrams,
  drawings, images, files and embeds. Live collaboration, comments, mentions, page history and templates.
- **Pages of other kinds**: a page or a database row can also be a [PDF, a handwritten notebook or a
  whiteboard](docs/PAGE_TYPES.md), opened directly and shared, commented and organised like any page. An administrator
  switches each kind on.
- **Databases**: table, board, list, gallery, calendar and timeline views, with filters, sorts, groups, formulas,
  relations, rollups, sub-items and dependencies.
- **Finding things**: search across pages and the text of attached PDFs and images (OCR), backlinks, a graph, and a
  command palette.
- **Timer and time tracking**: [Pomodoro, countdown and stopwatch](docs/TIMER.md), with optional logging to a database.
- **Planning**: tasks, reminders by notification and e-mail, recurring pages, and a home page with widgets.
- **Accounts**: invitations, passwords with two-factor authentication, passkeys, optional single sign-on, guests on
  single pages, groups and an activity log.
- **In and out**: imports from Notion, Markdown, HTML, Word and CSV; exports; scheduled backups.
- **Everywhere**: installable on phones (PWA) with offline use, an [iPad app](apps/mobile/README.md), a
  [desktop app](docs/DESKTOP.md) for Windows, macOS and Linux, a REST API, an MCP server for AI assistants, and plugins.

## Running it

The app ships as one Docker image, `ghcr.io/tinkerlyn/nibloft` (linux/amd64), built by GitHub Actions:

| Tag | What it is |
| --- | --- |
| `main` | The latest commit on `main` that passed the tests |
| `sha-<short sha>` | A given commit on `main` |
| `0.1.0`, `0.1` | A release (git tag `v0.1.0`) |
| `latest` | The latest release |

```bash
docker run -d --name nibloft -p 3000:3000 \
  -e APP_URL=https://app.example.com \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -v nibloft-data:/data \
  ghcr.io/tinkerlyn/nibloft:main
```

Open `APP_URL` and create the administrator account; a setup assistant walks through the main settings.
The container listens on port 3000, keeps everything in `/data` (SQLite database `nibloft.db`, attached files,
backups) and runs as UID 1000. `APP_SECRET` must be kept: it signs sessions and encrypts the secrets stored in the
database.

Main settings:

| Variable | Default | |
| --- | --- | --- |
| `APP_URL` | `http://localhost:3000` | Address people open, without a trailing `/` |
| `APP_SECRET` | (required) | At least 16 random characters, generated once |
| `DATA_DIR` | `/data` | Database and files |
| `FILES_S3_*` | (off) | Attached files in an S3-compatible bucket (Cloudflare R2, …) instead of `/data` |
| `TRUST_PROXY` | local networks | Which reverse proxies to believe about the visitor's address |
| `SESSION_HINT_COOKIE_DOMAIN` | (off) | Sets `nibloft_signed_in=1` on that domain while signed in, for the landing page (`nibloft.com` in production) |
| `SOURCE_CODE_URL` | `https://github.com/tinkerlyn/nibloft` | The "Source code" link shown in the app (AGPL §13) |
| `UPDATE_CHECK` | `false` | `true` to look for new releases on GitHub |

All of them, with HTTPS, backups, S3 storage and security notes: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

The production deployment (app.nibloft.com behind a Cloudflare tunnel, files in Cloudflare R2) is managed outside
this repository. The landing page at nibloft.com lives in [`landing/`](landing/).

## Development

Requirements: Node.js 22 and pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm dev          # server on :3000, interface on http://localhost:5173
pnpm test         # automated tests
pnpm typecheck
pnpm lint         # ESLint
pnpm i18n:check   # translations against en.ts
pnpm format       # Prettier
pnpm build
```

After changing `apps/server/src/db/schema.ts`, run `pnpm --filter @nibloft/server db:generate` to create the
migration; migrations run at startup. Interface texts live in `packages/shared/src/i18n/` (`en.ts` is the reference).

```
apps/server      Fastify API, Drizzle, SQLite
apps/web         React, Vite and Tailwind interface
apps/desktop     Electron app that shows a Nibloft server's web app in its own window
apps/mobile      Expo (React Native) iPad app
apps/push-relay  Relay that delivers the iPad app's push notifications
packages/shared  Types, validation, formulas, views and translations shared by both
docker/          Dockerfile
docs/            Guides (deployment, editor, databases, API, MCP, SSO, plugins, architecture…)
landing/         Static landing page for nibloft.com (Cloudflare Worker), outside the pnpm workspace
```

## Documentation

| Guide | |
| --- | --- |
| [Deployment](docs/DEPLOYMENT.md) | Docker, variables, updates, HTTPS and security, S3 storage, passkeys, e-mail, imports |
| [Writing, finding and printing](docs/EDITOR.md) | Editor, equations, tabs, synced blocks, linked views, tasks, search, guests, public links |
| [Databases](docs/DATABASES.md) | Sub-items and dependencies |
| [Page types](docs/PAGE_TYPES.md) | File, Notebook and Whiteboard pages; the [sync contract](docs/SURFACE_SYNC.md) and [ink format](docs/INK_FORMAT.md) for other clients |
| [Timer and time tracking](docs/TIMER.md) | Timer modes, personal trackers and templates |
| [Buttons](docs/BUTTONS.md) | Buttons, automations and forms |
| [AI assistant](docs/AI_ASSISTANT.md) | Services, settings and privacy |
| [Desktop app](docs/DESKTOP.md) | Installing, updates, running and building the Electron app, signing |
| [Single sign-on](docs/SSO.md) | OpenID Connect and SCIM |
| [API](docs/API.md) and [MCP](docs/MCP.md) | REST API with tokens, and AI agents |
| [Plugins](docs/PLUGINS.md) | Writing your own; [Nextcloud](docs/NEXTCLOUD.md), [Google Calendar](docs/GOOGLE_CALENDAR.md), [QA](docs/QA.md), [Map](docs/MAP.md) |
| [Translating](docs/TRANSLATING.md) | Adding or finishing a language |
| [Architecture](docs/ARCHITECTURE.md) | Finding your way in the code |

What changed in each version: [CHANGELOG.md](CHANGELOG.md).

## Credits

Nibloft is based on **[Nootion](https://github.com/btronquo/Nootion) by Boris Tronquoy**, forked at commit
`1b2888a` on 2026-12-02. Almost everything you see in Nibloft today is Boris's work: the editor, the databases, the
sync, the desktop app, the care in the details and the thorough documentation and tests. Thank you, Boris, for
building it so well and for publishing it under a free licence so that others can build on it.

Nootion's history up to the fork is in [docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md), and
what Nibloft changed since is listed in [NOTICE.md](NOTICE.md).

## License

[AGPL-3.0-only](LICENSE), like Nootion. If you run a modified version for others, offer them its source code (the app's
"Source code" link, set with `SOURCE_CODE_URL`). See [NOTICE.md](NOTICE.md).

"Nibloft" and its logo are trademarks of Archivistry B.V. You can use and change the code freely under the licence; a
modified version you distribute or host needs its own name and logo. See [TRADEMARK.md](TRADEMARK.md).
