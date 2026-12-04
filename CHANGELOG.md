# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/).

Nibloft started from Nootion 4.3.1 (plus unreleased changes, commit `1b2888a`). Nootion's own history is kept in
[docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).

## [Unreleased]

### Added

- **Tabs block** (`/tabs`): a row of tabs in a page, each holding any blocks, one shown at a time. Tabs are added,
  renamed, reordered (by dragging or from their menu) and deleted in the row of tabs, with the keyboard too. Which tab
  is open is each reader's own, as with toggles. Links to a block, the table of contents, comments, search results
  and the browser's find open the tab their target is in. Every tab is printed under its title. Exported to Markdown
  as a titled section per tab, read back by the import from files; Notion's tabs are imported as tabs. See
  [docs/EDITOR.md](docs/EDITOR.md#tabs-content-side-by-side).
- Choosing a search result found in a page's content scrolls the page to the first word found.
- **Spaces in the sidebar**: drag a space by its name to change the order of your spaces (each person keeps their
  own order), and give a space an icon, an emoji or an uploaded image, by clicking the icon before its name (owners
  only, the personal space too) or in the space's settings.

### Changed

- The sidebar is roomier: more space inside each row, between rows and after the icons.
- Databases no longer carry a mark of their own: no database icon on their icon in the sidebar, tabs, breadcrumb or
  search, and no "Database" badge under their title. A database without an icon shows the page icon.
- A click on the comment thread already open in the comments panel shows its passage again, opening the tab or the
  toggle it is in.

### Fixed

- The arrow of a toggle (or toggle heading) in a tab or a column can be clicked again: the block handle went beside
  its title, over the arrow. It now goes left of the arrow, as for a toggle elsewhere in the page.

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
