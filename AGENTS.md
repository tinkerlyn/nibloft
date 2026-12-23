# Nibloft: agent instructions

Repository: `tinkerlyn/nibloft`, under AGPL-3.0-only. It is private for now and will be made public: write code,
documentation, issues and pull requests as if they were public already, with no secrets, private addresses or
personal details.

## The private counterpart

Hosted nibloft.com has a private repository, `tinkerlyn/nibloft-cloud` (proprietary), for what only the hosted offer
needs: billing, the plan catalogue and prices, metered AI, setting up dedicated instances and hosting configuration.
It runs next to this repository's unchanged Docker image and talks to it through the HTTP API.

- Anything that has to run inside the Nibloft server belongs here, as a general feature that self-hosters can use
  too, off or unlimited by default: limits per account, feature switches, usage counters, an upgrade link, the AI
  endpoint.
- Billing, prices, plan definitions and anything else that only makes sense for nibloft.com belong in
  `tinkerlyn/nibloft-cloud`, never here.
- This repository never depends on the private one: no imports, submodules or references to its internals.

## Releases

[docs/RELEASING.md](docs/RELEASING.md): one version number for the server, web, iPad and desktop apps; betas and
stable versions cut by hand with `pnpm release`. Pull requests don't edit CHANGELOG.md; release notes are written at
release time from pull request titles and descriptions, so make those say what changes for people.

## Name and licence

The name and logo are covered by [TRADEMARK.md](TRADEMARK.md); the code by [LICENSE](LICENSE) and
[NOTICE.md](NOTICE.md), which credits Nootion, the project Nibloft is based on.

## Conventions

- Commit as `Balázs PÁRI <77191457+balazspari@users.noreply.github.com>`, never with a personal email address. A fresh
  clone needs `git config user.email` set before the first commit.
- Finished work is a feature branch with a pull request into `main`, assigned to the maintainer (`balazspari`). The
  maintainer's own agents may commit, push that branch and open the pull request without asking. They never push to
  `main`, merge, tag, release or deploy: the maintainer does that.
- More specific instructions: [apps/mobile/AGENTS.md](apps/mobile/AGENTS.md) for the iPad app. How the code is laid
  out: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Building and testing: [CONTRIBUTING.md](CONTRIBUTING.md).
