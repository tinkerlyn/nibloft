# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/).

Nibloft started from Nootion 4.3.1 (plus unreleased changes, commit `1b2888a`). Nootion's own history is kept in
[docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).

## [Unreleased]

## [0.6.0] - 2027-01-01

- **A page made for each kind of item**: "Customise page" now arranges the whole page of a database's items: the look of the header, properties pinned under the title, a side column and tabs. Tabs can hold sections of properties, the text, comments, files, activity, and views of other databases, such as the items of a project. Bugs can have another page than features. Public links and printing follow the layout.
- **Who changed what**: Every item has an Activity list: who changed what, when and how, with the comments among the changes. It goes back to the update to 0.5.0, when Nibloft began to record changes.
- **Know when something concerns you**: Say in a database's menu, under "Use as a task list…", who is responsible, and people are told when an item is assigned to them. The bell on pages, items and views tells you what happens there. The inbox groups notices by item, and you choose each kind, also for e-mail.
- **Comments that say more**: Format a comment, paste a screenshot, attach files, link pages and items, or answer with a reaction. Whoever has full access to a page can delete other people's comments. AI agents can read, write, answer and resolve comments through MCP.
- **Backlog, Cancelled and links from keys**: A status can now be "Backlog" or "Cancelled". Cancelled items are closed without counting as done, and one filter finds everything that isn't closed. Write WEB-12 in a page and it becomes a link with the item's title and status.
- **All of this on the iPad** (iPad): Item pages with their tabs and "Customise page", files, activity, notices, the bell and comments with formatting, pictures and reactions, most of it also offline. The app can also alert you with a push when an item is assigned to you; the TestFlight build doesn't do that yet, because no push service runs for it so far.
- **Smoother on the iPad** (iPad): "Keep offline" on a large database finishes by itself and holds up nothing else. The text of items can be written wherever you may edit them, and the inspector's buttons answer in a narrow window.

[All changes in 0.6.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.6.0)

## [0.5.1] - 2026-12-31

- **Button settings stay with the database**: Somebody who was given a single row of a database, without access to the database itself, was sent the settings of its buttons along with the row, including the address of a webhook. They now get only what a button looks like, and can still press it. If you shared single rows of a database whose buttons call a webhook, update and then renew those webhook addresses.
- **Checkboxes on an item's page**: A checkbox among the properties on an item's page can be ticked and unticked again.

[All changes in 0.5.1](https://github.com/tinkerlyn/nibloft/releases/tag/v0.5.1)

## [0.5.0] - 2026-12-29

- **Keys for items**: An ID column can number by project, so items are called WEB-12 or APP-3. Search finds an item by its key, `/item/WEB-12` in the address bar opens it, and an item that moved to another project is still found by its old key.
- **Links between items**: Besides sub-items and dependencies, items can now be linked as duplicates or as related. An item's page lists all its links under "Links", where you add an existing item or make a new one, and a mark shows which items are still blocked. Switch on the kinds you need under "Organise rows" in the database's menu.
- **Pages and options that fit each project**: "Customise page" puts an item's properties in your order and into sections, and shows some of them only for certain projects or types. A select or status column can offer some of its options for certain projects only.
- **Boards by sprint, and your own order**: Group a board by a relation, such as sprints or projects, and drag cards between the columns. Empty sprints can be columns too; on a board you already have, choose "All, empty ones too" in its "Group" menu. In views without a sort, you put cards and rows in order by hand, and everybody sees that order.
- **All of this on the iPad** (iPad): Keys, links, customised pages, boards and columns work in the app, also offline. A few settings, such as "Organise rows" and numbering by project, need a connection. A database you have open now follows what others change within seconds.
- **Typing is kept in more cases**: Your last words stay when you close a page at once, and are sent when you open it again in the same browser. Your cursor stays in place when somebody else types before it, and synced blocks take typing without a connection.
- **Sharing gives away less**: Somebody with one shared page now sees only the people of that page, no longer everybody in the space. Links hide the titles of pages the reader may not see, and public pages and buttons leave out what the person behind them can't read.

[All changes in 0.5.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.5.0)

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
