# Notice

## Nibloft

Nibloft is a modified version of **Nootion**.

- Nootion: https://github.com/btronquo/Nootion
- Author: Boris Tronquoy
- Licence: GNU Affero General Public License, version 3 only (AGPL-3.0-only)
- Forked at commit `1b2888a` (2 December 2026, 27 commits after Nootion 4.3.1), tagged `nootion-base-1b2888a` in this
  repository.

Nootion: Copyright (C) 2026 Boris Tronquoy.
Modifications for Nibloft: Copyright (C) 2026 the Nibloft authors.

The name "Nibloft" and its logo are trademarks of Archivistry B.V.; the licence does not cover them. See
[TRADEMARK.md](TRADEMARK.md).

Nibloft is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public
License as published by the Free Software Foundation, version 3 of the License. It is distributed in the hope that it
will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

## Modified version (AGPL-3.0 section 5)

This is a modified version of Nootion. It was modified starting on **3 December 2026**. Nibloft is not Nootion and is
not endorsed by its author; please report problems with Nibloft here, not to Nootion.

## Source code for network users (AGPL-3.0 section 13)

Everyone who uses Nibloft over a network can get its source code through the "Source code" link in the app (on the
sign-in page, in My account and in Administration). The link points to `SOURCE_CODE_URL`, which defaults to
https://github.com/tinkerlyn/nibloft. Whoever runs a further modified version must point it at that version's source.

## Nibloft for iPad

The iPad app is part of this modified version of Nootion by Boris Tronquoy. The combined app is licensed under the GNU
Affero General Public License, version 3 only (AGPL-3.0-only). The Nootion and Nibloft copyright notices above apply.
See [LICENSE](LICENSE) for the full text and warranty terms.

The app's [source code](https://github.com/tinkerlyn/nibloft/tree/main/apps/mobile) is in `apps/mobile`.
Third-party notices are generated for inclusion in the app bundle from its locked dependencies and the
[mobile inventory](apps/mobile/legal/README.md).

## Significant modifications

Newest last. Keep this list up to date with each significant change.

- 2026-12-03, 0.1.0: renamed Nootion to Nibloft in the interface, e-mails, package names, cookies, storage keys, the
  plugin API global, CSS classes, the desktop app and the Docker image. `NOOTION_*` environment variables became
  `NIBLOFT_*`. The default database file is `nibloft.db`. Placeholder logo.
- 2026-12-03, 0.1.0: "Based on Nootion by Boris Tronquoy" credit and a "Source code" link in the app
  (`SOURCE_CODE_URL`). Version numbering restarted at 0.1.0; Nootion's changelog moved to
  [docs/upstream/NOOTION-CHANGELOG.md](docs/upstream/NOOTION-CHANGELOG.md).
- 2026-12-03, 0.1.0: the update check is off by default (`UPDATE_CHECK=true` turns it on) and never asks Nootion's
  repository. Nootion's website (`site/`), its GitHub Pages workflow and the screenshots were removed.
- 2026-12-03, 0.1.0: CI publishes a linux/amd64 image to `ghcr.io/tinkerlyn/nibloft` once the tests pass; the desktop
  installers are built by hand only, unsigned.
- 2026-12-03, 0.1.0: a non-secret `nibloft_signed_in=1` cookie on `SESSION_HINT_COOKIE_DOMAIN` while signed in, for the
  landing page.
- 2026-12-03: a landing page for nibloft.com in `landing/` (static Cloudflare Worker, outside the app). Removed on
  2026-12-18: the landing page is kept outside this repository.
- 2026-12-07: security fixes before the source code was published (see the "Security" section of
  [CHANGELOG.md](CHANGELOG.md)): access checks in sync, imports, relations, public forms and automations; route-based
  guards; live editing sessions ended when access or a session ends; e-mail confirmation and stricter SSO linking;
  login limits; a narrower Content-Security-Policy; approved PeerTube instances; desktop IPC limited to the launcher.
- 2026-12-07: Docker and desktop releases carry licence texts and generated third-party notices. The web app links
  to the AGPL licence and the third-party notices.
- 2026-12-09: started Nibloft for iPad and its bundled licence notices.
- 2026-12-16: adapted database row suggestions and pasted page mentions from Boris Tronquoy’s
  [Nootion commit `e430d75fb57276eb87fe87534a108eccd4e96356`](https://github.com/btronquo/Nootion/commit/e430d75fb57276eb87fe87534a108eccd4e96356)
  for Nibloft’s editor, with permission-checked title search and same-instance clipboard handling (AGPL-3.0-only).
- 2026-12-16: kept drags inside embedded databases from selecting and dragging the whole editor block, adapted from
  Boris Tronquoy's [Nootion commit `dd7b8a649f7734ab8817ed315767e1cc878777a1`](https://github.com/btronquo/Nootion/commit/dd7b8a649f7734ab8817ed315767e1cc878777a1) (AGPL-3.0-only).
- 2026-12-16: restored drag and drop in the Windows desktop app. Adapted for Windows only from
  [Nootion commit `da32f08a572208a4cf74642e348dcb14c3b8fab2`](https://github.com/btronquo/Nootion/commit/da32f08a572208a4cf74642e348dcb14c3b8fab2)
  by Boris Tronquoy (2026-12-06, AGPL-3.0-only).
- 2026-12-16: adapted pinch zoom and one-finger panning for Nibloft’s web graph from Boris Tronquoy’s
  [Nootion commit `0ba41f02f576d2d7f48656c36d14f4d135338da0`](https://github.com/btronquo/Nootion/commit/0ba41f02f576d2d7f48656c36d14f4d135338da0)
  (14 December 2026, AGPL-3.0-only).
- 2026-12-16: adapted the web database fix for long links and unbroken titles from
  [Nootion commit `80357688b74c81b7e910bf1d684eb73c21ad1179`](https://github.com/btronquo/Nootion/commit/80357688b74c81b7e910bf1d684eb73c21ad1179)
  by Boris Tronquoy (2026-12-08, AGPL-3.0-only).
- 2026-12-16: adapted the template gallery and seven localized built-ins from Boris Tronquoy’s
  [Nootion at 3161f7606c3cac73ac2ec87e1d4ddeb762d15a1d](https://github.com/btronquo/Nootion/tree/3161f7606c3cac73ac2ec87e1d4ddeb762d15a1d)
  (AGPL-3.0-only) for Nibloft’s shared spaces, typed pages and retry-safe live document updates.
- 2026-12-16: ported Boris Tronquoy’s
  [Nootion web template gallery](https://github.com/btronquo/Nootion/blob/3161f7606c3cac73ac2ec87e1d4ddeb762d15a1d/apps/web/src/components/TemplateGallery.tsx)
  (AGPL-3.0-only), its palette and empty-page actions and five translations. Added a Nibloft sidebar entry,
  destination checks and account-specific retries that preserve the original language.
- 2026-12-16: adapted individual block restore in page history from Boris Tronquoy's Nootion commit
  [6f4079073d3dab376e252d10705cf769f8e3acf9](https://github.com/btronquo/Nootion/commit/6f4079073d3dab376e252d10705cf769f8e3acf9)
  (11 December 2026, AGPL-3.0-only) to Nibloft's live web editor and collaborative undo.
- 2026-12-17: removed the Tauri desktop app inherited from Nootion, to be replaced by an Electron app.
- 2026-12-17: a new Electron desktop app written for Nibloft (`apps/desktop`), structured after the desktop app of
  [T3 Code](https://github.com/pingdotgg/t3code) (MIT) without copying its code, with a server picker ported from the
  removed launcher.
- 2026-12-18: the desktop app signs in through the system browser (a loopback redirect with PKCE, RFC 8252), with
  approval endpoints on the server and an approval page in the web app modelled on the iPad's, so that single sign-on
  works with providers that refuse embedded browsers.
- 2026-12-18: removed the server and web code that only the removed Tauri desktop app used, inherited from Nootion:
  its local mode (`/api/desktop/*`, `NIBLOFT_DESKTOP_TOKEN`) and the desktop sync between two servers (`/api/sync/*`).
- 2026-12-20: added native feedback to the web app and server, including moderated suggestions, private bug
  reports, and account notifications through an optional Quackback integration.
- 2026-12-23: teams can set aside part of their storage for individual members, with each member's own part and the
  reason for a storage refusal available to clients.
- 2026-12-23: a team can have a limit on its active members, off by default, with people who wait for a place visible
  to its administration through the machine API.
- 2026-12-23: a team can ask for each new active member to be approved, off by default. The approvals and who became
  active with them are visible to its administration through the machine API.
- 2026-12-24: whoever approves new members through the machine API can find out what became of an approval, also without
  having received the answer to it.
- 2026-12-24: a team's own machine key can be allowed to find out which waiting requests belong to the same account, with
  a separate action that no key has unless it is selected.
- 2026-12-24: people who sign in through single sign-on and have no password can confirm their current e-mail address,
  with a new sign-in at the provider and a link mailed to that address, and then accept team invitations.
- 2026-12-24: the built-in Assistant, inherited from Nootion, can use the server's metered AI provider in place of its own
  provider settings (off by default), with the rate and limit shown before sending and the outcome after an unfinished
  answer.
- 2026-12-24: a personal backup includes every space the account owns, shared ones too, and scoped backups keep the text
  inside columns. Self-hosted servers can send account and team backups to S3 or WebDAV destinations listed in a file
  (off by default).
- 2026-12-24: on the iPad, an unsent draft of a page that is visible but can't be edited shows only what the person typed,
  not other people's text.
- 2026-12-24: an open team invitation ends once the person it went to belongs to the team, however they joined.
- 2026-12-24: a change to one member of a team, or to an unrelated setting, no longer ends an AI answer that somebody else
  is waiting for.
- 2026-12-24: while the server's AI provider is in use, the setup assistant and the Assistant's plugin settings say so,
  and no longer ask for a key.
- 2026-12-24: the welcome tour and the Assistant's description say what is sent: the selected text from the menu, and the
  page's title and text with the conversation from the page's chat.
- 2026-12-25: an integration can make, rotate and revoke machine keys for the teams it created, with a separate action that
  no key has unless it is selected.
- 2026-12-25: Documents can be edited in the iPad app, in a native editor that works offline and alongside the web editor.
- 2026-12-25: a database, synced block, file or other page that is no longer available locks on its own on the web, and the
  open page keeps its editor and unsaved typing; the public discovery route allows more requests, and the web asks less.
- 2026-12-25: administrators can delete someone else's account, and name the next owner of a team that would lose its only
  one. People who are a team's only owner can no longer delete themselves and leave the team without an owner.
- 2026-12-26: removed the native feedback added on 2026-12-20 from the web app and server: its pages, its API and the
  Quackback integration, and its database tables with the reports stored in them.
- 2026-12-26: embed providers are entries of a plugin's manifest instead of code in the Embeds plugin inherited from Nootion;
  pasting an address they know offers to embed it, and administrators can allow their own sites.
- 2026-12-27: administrators can switch off the graph, the Notion import and calendar feeds in Administration › Plugins; their
  data stays.
- 2026-12-27: regular expressions in formulas are matched by Nibloft's own code, with a bounded amount of work and the same
  results on the server, on the web and on the iPad.
- 2026-12-27: each formula cell can compute a fixed amount, counted in steps, and tables whose formulas take long are read
  in turns with other requests.
- 2026-12-27: the number of an ID column is never given out twice, also after its row is deleted for good; each column keeps
  its own counter, and numbers are given in the same transaction as the row.
- 2026-12-27: a public link publishes nothing of a database its author has no role on any more, until somebody with a role
  there saves its settings; its filters and the texts of buttons no longer give out rows their person can't read.
- 2026-12-27: somebody a single page is shared with sees the people of that page in the directory, on the web and on their
  devices, no longer everybody in its space.
- 2026-12-27: person and relation columns can be limited to one entry, on the web, in the iPad app and through the API; an
  item added to a second project moves there.
- 2026-12-28: somebody a few pages are shared with hears live only of changes to the part they can read, no longer of every
  change in the space, and an invitation with a lower role counts at once in open pages.
- 2026-12-27: a database can store how the pages of its rows are arranged, on the server and in the iPad's copy. No screen
  uses it yet.
- 2026-12-28: groundwork for sharing a single project with its items: access to the rows of a database can follow one of
  its relations. Switched off in the code, so nobody's access changes.
- 2026-12-28: changes to database rows are recorded (who, when, by which way, each cell before and after, of long texts only
  the length), for as long as the history limit of the space allows. Nothing shows them yet.
- 2026-12-28: the iPad app edits the columns of databases as the web does, also offline: every type, options, relations,
  rollups, formulas, "one entry only", order and deletion.
- 2026-12-28: a link to a page is stored as the page's id alone, and its title is looked up for each reader; titles that
  were stored with links before are removed after the upgrade.
- 2026-12-28: AI assistants shape databases through MCP: columns, options, views and row templates.
- 2026-12-28: rows of a database can be linked as duplicates and as related rows, beside sub-items and dependencies, and a
  relation that is there can become one of these kinds with its links.
- 2026-12-28: when the iPad app can no longer update its copy of a database, the database and its rows say so, with the
  reason and the date of what is shown.
- 2026-12-28: an ID column can count by project, with keys such as WEB-12 and APP-3 that come from a column of the
  projects, on the web, in exports, on public pages and through the API; a row that changes its project keeps its former
  key reserved.
- 2026-12-28: a relation can be filtered on exactly these rows, by their ids, and in a view on a page on "this page", on the
  web, through the API and in the iPad app, which shows them.
- 2026-12-28: a row that waits for another one that isn't done carries a mark, and views can be filtered on blocked rows.
- 2026-12-28: new rows can bring their own key, such as WEB-7, from a CSV file, through the API and through MCP; a key that a
  row has or ever had is refused. Personal and team backups contain the ID columns.
- 2026-12-28: an item is found by its key, also by one it had before: in search, the command palette, the pickers, at the
  address /item/WEB-12, through the API and by AI assistants.
- 2026-12-28: the iPad app sets filters on exact rows and on blocked rows, finds the rows by title or key, also offline, and
  sends filters of a view on a database row's page.
- 2026-12-28: the pages of a database's rows can be customised on the web: the order of properties, sections, and one
  condition under which a section or property is shown, also on public pages, in tables and in forms for new rows.
- 2026-12-28: boards can have the rows of a related database as columns and as rows of columns, empty ones included, and
  cards can be dragged between them, or moved with a menu.
- 2026-12-29: an item's page has a section with its links on the web, by kind, with a search by key or title and new items
  that are linked at once. The list of a relation cell no longer loads the whole linked database.
- 2026-12-29: the iPad app shows, sorts and finds items by their keys, also by former ones and offline, opens links to
  items, switches on numbering by project, and keeps the keys of a CSV file.
- 2026-12-29: cards in a board column and rows in a group of a list or table can be put in order by hand, by dragging, with a
  menu or with the keyboard; all views without a sort show the same order, and sorted ones say what they are sorted by.
- 2026-12-29: the iPad app shows the pages of a database's rows as they are customised on the web, also offline: the order of
  properties, sections that fold, conditions, and how many properties are hidden.
- 2026-12-29: links between rows are added and removed one by one, so that two people linking at once don't undo each other,
  and links to rows in the trash are kept when the cell is changed, on the web, in the iPad app, through the API and by AI
  assistants.
- 2026-12-29: "Customise page" in the iPad app: sections, order and conditions of the pages of a database's rows, by
  dragging or without, also offline, with both versions to choose from when somebody else changed them in between.
- 2026-12-29: options of a select, multi-select or status column can be offered for some projects only, on the web, on
  boards, in filters and forms, on public pages, through the API and by AI assistants.
- 2026-12-29: on the iPad, boards have the rows of a related database as columns, empty ones included, and cards, rows and
  lines can be put in order by hand by dragging, with a menu, with VoiceOver or with the keyboard, also offline.
- 2026-12-29: a database that is open in the iPad app follows what others change, by itself and within a few seconds: cells,
  rows, their order, views, columns and the arrangement of its pages.
- 2026-12-29: links between items in the iPad app: the section "Links" with "Link item" and "New item", also offline, the
  mark of blocked items, and "Organise rows".
- 2026-12-29: on the iPad, a setting of a view that somebody changed and changed back can be changed again: it is no longer
  answered as a conflict each time.
- 2026-12-29: the iPad app offers the options of an item's project, also offline: in pickers, filters, boards and new items; and
  sets in a column's settings what an option is offered for.
- 2026-12-29: the server can deliver changes to what reacts to them, once and in order, also after a restart. What it gave up
  is listed for administrators. Nothing uses it yet.
- 2026-12-29: "Keep offline" on a large database in the iPad app reads the texts of its rows many at a time, at a pace the
  server accepts, and holds up nothing else; a "!" on the download mark says what is the matter and offers to try again.
- 2026-12-29: the page of a database's row can have its icon beside the title or none, no cover, up to 15 properties under
  the title and a side column, chosen in "Customise page" on the web; the iPad app shows everything in one column and keeps
  these settings.
- 2026-12-29: a key such as WEB-12 written or pasted in a page on the web becomes a link that shows the item's key, title and
  status and follows them, also on public pages and in older versions; Markdown and AI assistants keep such links.
- 2026-12-30: on the iPad, a change that met a newer one can always be settled: "Replace" and the settings of a view ask again
  with the newer version, and a refused change says why. The names of views are shown whole where there is room, and items to
  link to are listed in the order of the web, also offline.
- 2026-12-30: the record of changes to rows also has imports, copies, templates, the trash, restored versions and changed
  columns, with who or what did it. A CSV import that fills a two-way relation, and changing or deleting a column
  of a large database, take a fraction of the time.
- 2026-12-30: the page of a database's row can have several tabs, each with a main and a side column that hold properties, links, the
  text, comments and backlinks, chosen in "Customise page" on the web; the iPad app shows the tabs one after the other and keeps
  them.
- 2026-12-30: reactions to new rows from a Notion import are no longer lost when the server stops during the import, and come
  before those to later changes of the same rows.
- 2026-12-30: in the iPad app, "@" finds the rows of databases by title and key, a key written in a page becomes a link with one
  tap, also offline, and links to items show key, title and status and can be opened.
- 2026-12-30: an option of a status column can also be of the category "Backlog" or "Cancelled". Cancelled items are closed:
  nobody waits for them any more, but they don't count as done. Views can be filtered on a category and grouped by category.
- 2026-12-30: the page of a database's row has a list of its activity on the web: who changed what, when and how, with its comments and
  edits of its text, as far as the reader may see them. It is a section of the page in "Customise page"; the iPad app keeps it.
- 2026-12-30: a checkbox on the page of a database's row can be ticked again on the web, with the mouse and the keyboard. The title of
  a row just added to a table is typed at once.
- 2026-12-30: a database can have several page layouts, each for the rows with certain values, such as one for bugs and one for features,
  chosen in "Customise page" on the web. Changing the value changes the page at once; the iPad app shows the matching layout.
- 2026-12-30: the page of a database's row can show a view of another database, such as the items of a project, chosen in "Customise
  page" on the web. Whoever can't open that database sees nothing of it. The iPad app leaves such a section out and keeps it.
- 2026-12-30: in the iPad app, the page of a database's row has the header, pinned properties, tabs and side column it was given on
  the web, with comments and backlinks in the page. Its text, and a first comment, can be written by whoever may, also offline.
- 2026-12-30: people are told when an item of a task list is assigned to them, and can watch pages and items: comments and
  changes of status, assignee and due date are told, several quick ones together. The web's notifications are an inbox by item,
  with "Done" and "Remind me later".
- 2026-12-30: on the iPad, a view can be grouped by the categories of a status and filtered on them, such as "not closed", also offline.
  A status shows the sign of its category before its name, and the groups of lists and timelines have the colours of the web.
- 2026-12-30: each person chooses what they watch by themselves and which notifications come by e-mail. Items assigned to them (on)
  and comments and changes of what they watch (off) are new there; access is checked again when an e-mail is sent.
- 2026-12-30: the page of a database's row can have a section with its files on the web: add them with a button, by dropping or by
  pasting, look at them, download, rename and delete them. Files can no longer be uploaded to a locked page.
- 2026-12-30: in the iPad app, a database can be used as a task list too: which columns are the status, the person responsible and
  the due date is chosen in the database's menu, also without a connection, and all three change together or not at all.
- 2026-12-30: in the iPad app, the page of a database's row shows its activity too, with the same entries as on the web. The
  entries loaded last can be read offline.
- 2026-12-30: in the iPad app, the page of a database's row shows the views of other databases that were put on it on the web. Their
  rows can be opened, changed, moved and added there, also offline once the database is on the iPad.
- 2026-12-30: a saved view can be watched: whoever does is told when an item comes into it, judged with their own rights. Whoever
  may comment on a page or item can add others to those who watch it.
- 2026-12-30: comments on the web can have formatting (bold, italic, lists, quotes, links, code) and link to pages and items, whose
  backlinks list them. It is stored as a small part of Markdown; comments from before stay plain text.
- 2026-12-30: an item opened from a public link looks as its layout says, with header, tabs and side column, and shows visitors only its
  text and public properties. Printing an item puts all its tabs on paper with whole values, without activity, files and buttons.
- 2026-12-30: in the iPad app, the page of a database's row has the section with its files too, also without a connection: they can be
  added from Photos, the camera, the Files app or by dragging, looked at, renamed and deleted, and are sent later.
- 2026-12-30: "Customise page" in the iPad app changes all that the web's does, also without a connection: the tabs with their
  columns, the header with its pinned properties, layouts for the rows with certain values, and sections with views. Sections of plugins, which the iPad can't show yet, stay.
- 2026-12-31: somebody who was given only a row of a database is no longer sent the steps of the database's buttons, such as the
  address of a webhook. They can press the buttons as before.
- 2026-12-31: comments can have pictures and files on the web: paste, drop or pick them, up to ten in a comment. Whoever may comment
  can add them, whoever can read the comment can open them, and they are deleted with it.
- 2026-12-31: a comment can be given reactions on the web, one of each of twelve signs by each person. Its author gets one notice for
  all of them.
- 2026-12-31: AI agents connected through MCP can read, write, answer and resolve comments, within the spaces of their token.
- 2026-12-31: prepared, and still switched off: whoever has one project, and no access to the database of its items, can see those
  items on the project's page, in views as a table, board, calendar or timeline, and nothing that tells of others.
- 2026-12-31: in the iPad app, notifications are the inbox of the web, by item, with every kind of notice, "Done" and "Remind me
  later", and pages and items have a bell to watch them and see who else does. All of it works without a connection.
- 2026-12-31: in the iPad app, one can watch a view of a database, add other people to those who watch a page, and choose what one
  watches by oneself and every kind of e-mail.
- 2026-12-31: in the iPad app, comments show their formatting, links to items, code, pictures, files and reactions as on the web, also
  without a connection once they were seen. Reactions can be given there, too, also offline.
- 2026-12-31: prepared, and still switched off: whoever may edit one project can add, change, copy, order and trash its items, and
  is offered nothing that belongs to other projects.
- 2026-12-31: an edited cell in a large database reaches the iPad sooner, also with columns for people: the server works out the rows
  that change and the people they name, no longer the whole database.
- 2026-12-31: prepared, and still switched off: whoever has only one project sees the versions, comments and activity of an item from
  when it came into that project, and the owner can show them what was before.
- 2026-12-31: prepared, and still switched off: whoever has only one project finds its items in the search and their to-dos in Tasks,
  and assistants find the database they have a part of. A button never tells them what is hidden from them.
- 2026-12-31: comments can be written with that formatting in the iPad app, also offline: a bar, what is typed, shortcuts, "@" for
  people, pages and items, and keys of items. Pictures and files can be added from Photos, the camera, Files, the clipboard and by
  dropping them; a comment that is written without a connection arrives once, with its files.
- 2026-12-31: prepared, and still switched off: whoever has only one project sees changes to its items at once in what they have
  open, and stops editing an item within a second when it leaves the project or their access ends. Changes to anything hidden
  aren't announced to them.
- 2026-12-31: the search is made only of what the person searching can open, also in its order. A page is still found by the
  title of a page it links to, for those who can open that one.
- 2027-01-01: the iPad's search without a connection puts results in the same order as the web.
- 2027-01-01: prepared, with nothing to see yet: a feature can be made available by an administrator and then switched on by the
  owner of each space, and works only there. There is no such feature so far.
- 2027-01-01: the section "Links" of an item takes addresses on the web, with the title of the page they lead to. They can be renamed
  and removed, and aren't copied with the item.
- 2027-01-01: the first of these features, Product management. An owner says which databases of the space are a tracker (work
  items, projects, sprints, initiatives, releases) and what their columns mean. Names don't matter, and what is missing is said.
- 2027-01-01: a new item made on the iPad gets the default template of its database as it is sent, also one made offline: values,
  title, text and pictures. What was typed on it meanwhile stays.
- 2027-01-01: prepared, with nothing to see yet: a feature for spaces, and a plugin, can put a section in the page of an item; a
  feature can also have groups in Tasks and a widget on Home. The address of a page of a feature that is off says so.
- 2027-01-01: "New item": one window, reachable from everywhere, for a new row of any database, with the template and the
  fields that fit the chosen project and type, similar items named while the title is typed, and what is half written kept.
- 2027-01-01: prepared, with nothing to see yet: what a feature for spaces does by itself. It can answer changes, do something
  regularly, finish work that was started, also after a restart, and tell people with notices that each can switch off by kind.
- 2027-01-01: an item or an ordinary page can be linked to any page under "Links", such as a specification, which shows it under
  "Linked from"; each only to those who can read both. Web links are on ordinary pages too.
- 2027-01-01: Product management sets a tracker up: a few questions, then databases for work items, projects, sprints and releases with
  a board, templates, a page for bugs and one for epics, and a first item. A setup that is interrupted goes on where it was. The
  page of a project, a sprint or a release shows how much of it is done. A page with a roadmap and changelog can be added.
- 2027-01-01: a property that stands under the title of a database page and in no section is no longer repeated under "More". A
  database in a page can be shown without its title.
- 2027-01-01: an owner can connect a space with repositories on GitHub, with a token that may only read. Links to their pull requests and
  issues then show number, title and state, and follow changes within minutes. Titles can be left out.
- 2027-01-01: "Create item from this" on selected text of a page and on a comment opens "New item" with that text, and leaves
  a link to the item at the place, which says nothing of it to who can't read it.
- 2027-01-01: a pull request with the key of an item in its branch, title or description is linked with that item by itself, for the projects
  listed for its repository. The item's card shows its state, and its status can change when one is opened and when the last one is merged.
  "Link item" offers the last pull requests, and the menu of an item copies a name for its branch.
- 2027-01-01: Product management can also use databases that are there. It shows what the columns would mean and what would be added
  before anything is written, renames and deletes nothing and keeps every value. Items can keep the numbers they have as their ID.
- 2027-01-02: many rows of a database can be selected in a table, a list or on a board, also with the keyboard, and get a status, a person or
  another value in one step. Rows that couldn't be changed are named with the reason. A try that broke off can be repeated without
  changing anything twice, and each person is told once.
- 2027-01-01: on the iPad, an item and an ordinary page take web links and links to other pages under "Links", also without a
  connection, and show what was read of them last with its date.
- 2027-01-02: prepared and switched off: a project of a tracker can be shared with its items, with a person, a group or a guest. Whoever turns that
  on for a database sees first who gets what, and nobody can give more than they have.
- 2027-01-02: the iPad app has the features of a space: an owner switches them in the settings of the space, "Trackers" stands under
  the space in the sidebar and in the command palette with the databases of each tracker, also offline, and the page of a
  project, a sprint or a release shows its progress. Setting up a tracker and GitHub stay in the browser for now.
