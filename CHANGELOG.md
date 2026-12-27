# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/).

Nibloft started from Nootion 4.3.1 (plus unreleased changes, commit `1b2888a`). Nootion's own history is kept in
[docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).

## [Unreleased]

## [0.4.0] - 2026-12-27

- **Pages open faster**: The app downloads much less when it starts. Rest the pointer on a link and the page starts loading before you click, and going back to a Document you just left shows it at once. PDFs, Notebooks and Whiteboards open without a loading flash.
- **Other people's changes show within about a second**: An open database used to look for changes every five seconds, and comments every twenty. Your own edits in a database show at once and no longer jump back while they are saved.
- **Many tabs, and pages offline**: Pages keep loading with many tabs open, also on home servers where six were too many. A Document you can edit and have opened before shows its text after a reload without a connection. Images you have already seen are not downloaded again.
- **Imports keep everything on a page**: Deeply nested lists, images of a gallery and extra cells of a CSV file are no longer left out, and a file too large for one page is attached to it. The import report says where something was simplified.
- **Large files and texts no longer stall the server**: Large or malformed files, texts and link previews could make Nibloft unresponsive for everyone. Buttons and automations also insert a row's text as it is, without filling in placeholders found inside it. If you run a server, we recommend updating.
- **More in your language**: The "/" menu names its blocks in French, German, Spanish and Italian, and the English words still work. The plugins that come with Nibloft now also speak German, Spanish and Italian.
- **Embeds and built-in features**: Paste a Spotify, Figma or CodePen link and choose Embed, and visitors of public pages see embeds again. Administrators can allow their own sites, and switch off the graph, the Notion import and calendar feeds.

[All changes in 0.4.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.4.0)

## [0.3.1] - 2026-12-26

- **Images no longer restart the server**: A server that keeps its files in an S3 bucket could restart when someone opened a page with images, which reconnected everyone's editors and broke off uploads. 0.3.0 and 0.2.0 are affected, so update if you use a bucket.
- **A broken export stops only itself**: A file transfer that breaks during an export or a backup no longer restarts the server for everyone.
- **Protected public links leave nothing behind**: Browsers no longer keep files and images from a public link with a password or an end date. Someone at the same computer can't reopen them after the link ends or without the password.

[All changes in 0.3.1](https://github.com/tinkerlyn/nibloft/releases/tag/v0.3.1)

## [0.3.0] - 2026-12-26

- **Write Documents on the iPad** (iPad): Edit text, lists, to-dos, quotes, callouts, code blocks and toggles in a native editor, also offline and while others work on the same page. The editor is new, and tables, images and other special blocks can only be viewed there for now.
- **Boards, calendars and timelines** (iPad): Database views open as they do in the browser, and you can drag cards and entries to move or reschedule them.
- **Public links show only what you choose**: Pick which views of a database a public link shows. Visitors get the rows and columns of those views and nothing else.
- **PDFs, Notebooks and Whiteboards** (iPad): Search a PDF and highlight its text, add, move and delete Notebook sheets, and put text, sticky notes and shapes on a Whiteboard.
- **Pinned panes**: With two panes side by side, pin one to keep it in place. Links, the sidebar and search then open pages in the other one.
- **Typing is kept in more cases**: The editor reconnects and saves your text when someone moves the page you have open, and a tab left open during an update no longer reloads by itself while you type.
- **Accounts and teams**: Administrators can delete someone's account and choose the next owner of their team. Through a new API, a server can also have teams with their own spaces, and limits for each account or team.

[All changes in 0.3.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.3.0)

## [0.2.0] - 2026-12-18

- **Nibloft for iPad** (iPad): A new iPad app where you can read pages, edit databases, comment and write with Apple Pencil, even offline.
- **Desktop app**: Use Nibloft on macOS, Windows and Linux, with built-in updates and SSO sign-in through your browser.
- **Notebook and Whiteboard pages**: A page or database row can now be a Notebook or a Whiteboard for handwriting and drawing.
- **PDF pages**: Add a PDF as a page or row, then read it, highlight it, mark it up and quote it.
- **Split view**: Open two places side by side.
- **Floating timer**: Time your work with a floating timer and save the time you track to your own databases.
- **Quick capture**: Send quick notes to a page or database of your choice, set up in My account.

[All changes in 0.2.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.2.0)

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
