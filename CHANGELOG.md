# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/).

Nibloft started from Nootion 4.3.1 (plus unreleased changes, commit `1b2888a`). Nootion's own history is kept in
[docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).

## [Unreleased]

### Fixed

- Galleries and pages with large photos (covers, images in pages, carousels) are no longer slow to scroll, hover or
  open: attached images are shown from smaller, compressed copies (WebP, at most as wide as where they're shown),
  made once by the server and kept in `cache/images` of the data folder. Downloads and the full-screen viewer still
  get the original. `/api/attachments/<id>?w=640` asks for such a copy.

- A database or page inside a database row no longer shows at the top of the sidebar (or of shared and public page
  trees, and the library): it is reached through its row, like the row itself.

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
