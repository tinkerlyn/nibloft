# Contributing to Nibloft

Nibloft is a private project run by its owner, who is also its only administrator. It is free software under the
[AGPL-3.0](LICENSE), based on [Nootion](https://github.com/btronquo/Nootion) by Boris Tronquoy (see
[NOTICE.md](NOTICE.md)).

## Reporting a bug or suggesting an idea

Open an issue with the matching template. For a bug, include the version (at the bottom of the Administration page),
your setup and the steps to reproduce it.

For a security issue, don't open a public issue: see [SECURITY.md](SECURITY.md).

## Building it yourself

Requirements: Node.js 22 and pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm dev          # server on :3000, interface on http://localhost:5173
pnpm test         # automated tests
pnpm typecheck
pnpm lint         # mistakes the compiler doesn't see (ESLint)
pnpm format       # formatting (Prettier, 160 columns)
```

Code layout:

```
apps/server          Fastify API + Drizzle + SQLite (tests in apps/server/test)
apps/web             React + Vite + Tailwind + TipTap interface
apps/desktop         Electron app that shows a Nibloft server in its own window (docs/DESKTOP.md)
packages/shared      Types, validation, formula and view engines, translations, shared by both
apps/server/plugins  Plugins that ship with the app (see docs/PLUGINS.md)
```

After changing `apps/server/src/db/schema.ts`, create the migration with
`pnpm --filter @nibloft/server db:generate`. Migrations are applied at startup.

The iPad's Document editor has an acceptance harness that edits the same page from a real browser and from the iPad's
code, outside `pnpm test`: install its browser once with
`pnpm --filter @nibloft/mobile exec playwright-core install --only-shell chromium`, then run
`pnpm --filter @nibloft/mobile test:mixed` (see apps/mobile/src/document/edit/README.md, "Acceptance harness"). No
CI job runs it: run it yourself after changing the iPad's editor session, journal, sender or purge, or
`packages/document-model`.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

## Branches and releases

Work happens on `main` (directly, or through short-lived branches merged by pull request). There is no `develop`
branch and there are no nightly builds.

| Event | What CI does ([ci.yml](.github/workflows/ci.yml)) |
|---|---|
| Pull request | Typecheck, lint, translations, audit, tests. Only what the change touches: a change to `apps/mobile` alone gets the iPad app's typecheck, lint and tests, one to docs alone nothing. A draft is checked once it is marked ready |
| Push to `main` | Same, then publishes `ghcr.io/tinkerlyn/nibloft:main` and `:sha-<short commit>` (linux/amd64) |
| Tag `v1.2.3-beta.1` | Same, then publishes `:1.2.3-beta.1` and `:beta` |
| Tag `v1.2.3` | Same, then publishes `:1.2.3`, `:1.2` and `:latest` |

GitHub Actions is switched off while the repository is private, so for now these run on a maintainer's computer.

Releases are betas and stable versions cut by hand, with one version number for the server, web, iPad and desktop apps.
How to cut them, and the rules around them: [docs/RELEASING.md](docs/RELEASING.md). Pull requests don't edit
`CHANGELOG.md`: the release notes are written from their titles and descriptions at release time. They do still add
significant changes, and code adapted from Nootion, to the list in [NOTICE.md](NOTICE.md).

The desktop app (`apps/desktop`, Electron) runs from the code with `pnpm --filter @nibloft/desktop desktop:dev`, next
to a server started by `pnpm dev`, and is tested with `pnpm --filter @nibloft/desktop test`. See
[docs/DESKTOP.md](docs/DESKTOP.md).

## Translations

The interface is translated into English, French, German, Spanish and Italian. To add a language or finish one, see
[docs/TRANSLATING.md](docs/TRANSLATING.md); a partial translation is welcome, missing texts are shown in English.
For reference, here is how the interface texts work:

Every text shown to users goes through `t("key")` (from `@nibloft/shared`), never a literal string.
The catalogues live in `packages/shared/src/i18n/`:

- `en.ts` is the reference: add new keys there first.
- `fr.ts` must have exactly the same keys (TypeScript and a test check it). The other languages may lack keys:
  `pnpm i18n:check` lists, per language, what is missing and what must be fixed.
- `{name}` placeholders are filled from the second argument of `t()`; a message with plural forms (`{ one, other }`,
  plus `few`, `many`… where a language has them) is chosen by the `count` parameter.

## License

Nibloft is published under the [AGPL-3.0](LICENSE) license. The name and logo are covered by
[TRADEMARK.md](TRADEMARK.md).
