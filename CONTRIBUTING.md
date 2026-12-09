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
packages/shared      Types, validation, formula and view engines, translations, shared by both
apps/server/plugins  Plugins that ship with the app (see docs/PLUGINS.md)
```

After changing `apps/server/src/db/schema.ts`, create the migration with
`pnpm --filter @nibloft/server db:generate`. Migrations are applied at startup.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

## Branches and releases

Work happens on `main` (directly, or through short-lived branches merged by pull request). There is no `develop`
branch any more.

| Event | What CI does ([ci.yml](.github/workflows/ci.yml)) |
|---|---|
| Pull request | Typecheck, lint, translations, audit, tests. Only what the change touches: a change to `apps/mobile` alone gets the iPad app's typecheck, lint and tests, one to docs alone nothing. A draft is checked once it is marked ready |
| Push to `main` | Same, then publishes `ghcr.io/tinkerlyn/nibloft:main` and `:sha-<short commit>` (linux/amd64) |
| Tag `v1.2.3` | Same, then publishes `:1.2.3`, `:1.2` and `:latest` |

A release, step by step:

```bash
git switch main && git pull
# set "version" in the five package.json files, move "Unreleased" in CHANGELOG.md to the new version with its date,
# add the significant changes to NOTICE.md, commit
git tag -a v0.2.0 -m "Nibloft 0.2.0"
git push origin main v0.2.0
```

Then create the GitHub release with the version's CHANGELOG section. The "What's new" window in the app reads
`CHANGELOG.md` from the image, so its sections must keep the `## [x.y.z] - YYYY-MM-DD` headings.

The desktop installers are only built by hand (Actions › Desktop › Run workflow), see
[docs/DESKTOP.md](docs/DESKTOP.md#building-the-installers).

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

Nibloft is published under the [AGPL-3.0](LICENSE) license.
