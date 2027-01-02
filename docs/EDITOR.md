# Writing, finding and printing

This page explains, for everyday users, the editor and search features that are not obvious at first sight:
selecting several blocks, text colours, headings, lists and alignment from the selection toolbar, code blocks, equations, tabs, the list of all your to-dos, locking a page or a database, the command palette,
search filters and saved searches, and printing a page or saving it as PDF. Importing Markdown, HTML, Word or CSV
files is described in
[DEPLOYMENT.md](DEPLOYMENT.md#importing-from-files).

## Embedding videos and links

Use `/video` for video files and HTTPS links to supported players. PeerTube videos play when their
origin is listed under **Administration › Security › Trusted PeerTube origins**. Existing videos from
other PeerTube instances appear as links on read-only pages.

Use `/embed` to show content from a supported provider or a preview card for other links. For Google
Maps, paste the HTTPS address from **Share › Embed a map** on `google.com`, or paste the iframe snippet.

## Selecting several blocks

Several blocks can be selected at once, to copy, cut, delete, duplicate or move them together. Selected blocks are
shown on a light blue background.

- **Draw a rectangle**: press in the margin of the page (left or right of the text, or below it) and drag over the
  blocks. Inside a list, the rectangle selects the items it touches.
- **Escape**: while typing, selects the block the cursor is in. **Shift+↑** and **Shift+↓** then add the block above
  or below (or take it back off). **Escape** again unselects them.
- **Shift+click**: with blocks selected, a click with Shift held on another block (or on its handle ⋮⋮) selects
  everything in between.
- **Ctrl+A** (⌘A): a first press selects the text of the block, a second one every block of the page.

With blocks selected:

| Action | Keys |
| --- | --- |
| Copy, cut, paste over them | Ctrl+C, Ctrl+X, Ctrl+V |
| Delete | Delete or Backspace |
| Duplicate | Ctrl+D |
| Move up or down | Ctrl+Shift+↑ / ↓ |
| Select the block above or below instead | ↑ / ↓ |
| Go back to typing, at the end of the last one | Enter |

Typing a letter does not replace the selected blocks. To move them elsewhere on the page, drag the handle (⋮⋮) of any
of them: they all follow. A click on that handle opens a menu for all of them: colour, copy, cut, duplicate, move up
or down, delete. On Mac, use ⌘ instead of Ctrl.

## Text colour and highlight

Select some text: the selection toolbar has an **A** button. It opens the nine colours that blocks already have,
twice: once for the **text** itself, once for a **highlight** behind it. *Default* and *No highlight* take them off.

- **Ctrl+Shift+H** (⌘⇧H on a Mac) highlights the selection in yellow, or removes the highlight.
- On a phone, the editing bar above the keyboard has the same **A** button.
- Colours show on public pages, in the page history and through the API.
- In Markdown (export, import, API), a highlight is written between `==`: `==important==`.

## Headings, lists and alignment from the selection toolbar

The selection toolbar starts with a menu naming what the selected lines are (**Text**, **Heading 1**, **Heading 2**,
**Heading 3**); pick another to change every selected line at once. Lines keep their colour, their alignment and the
links to them. It works in table cells too. A list item becomes a heading by leaving its list.

After the link button come **Bulleted list** and **Numbered list**, which put the selected lines in a list or take them
out of it, and the **alignment** menu: left, centre, right or justified. Alignment applies to paragraphs and headings,
also inside table cells: select a whole column of cells to align it in one go.

| Alignment | Keys |
| --- | --- |
| Left | Ctrl+Shift+L |
| Centre | Ctrl+Shift+E |
| Right | Ctrl+Shift+R |
| Justified | Ctrl+Shift+J |

On a phone, the editing bar above the keyboard has a numbered list button and the same alignment menu. Alignment shows
on public pages and in the page history; Markdown has no way to write it, so a Markdown export leaves it out.

## Code blocks

Type ` ``` ` or choose *Code* in the "/" menu. The menu above the block picks the language of the code:

- **Auto** (the default) guesses the language as you type, and shows what it found ("Auto · Python").
- Type in the menu to find one of about 35 languages; **Plain text** turns colours off.
- **Copy** copies the whole block; **Wrap lines** shows long lines on several lines instead of scrolling sideways.
- **Tab** indents inside a code block.

Each language is downloaded the first time a block uses it, so pages without code load nothing more. Public pages
show the colours too. Code blocks imported from Markdown (` ```python `) or from other tools keep their language.

## Equations

Equations are written in LaTeX and drawn as they would be on paper.

- **A block equation**, centred on its own line: type `$$` then a space at the start of an empty line, or choose
  *Equation* in the "/" menu. Its editor opens at once.
- **An equation in a line of text**: type it between dollars, `$\pi r^2$`; the closing `$` turns it into an
  equation. *Inline equation* in the "/" menu does the same. Prices are left alone: in "between $5 and $10" nothing
  changes, because an equation may not start or end with a space and a `$` followed by a digit does not close one.
  Type `\$` for a dollar that should never start an equation.
- **Click an equation** (or select it and press Enter) to change it: a small editor shows the LaTeX and the drawing
  as you type. A mistake is explained under it ("Expected '}'…") and the equation shows its LaTeX in red until it is
  fixed. Enter closes the editor of an inline equation; a block takes several lines and closes with Ctrl+Enter (⌘↩)
  or *Done*. An equation left empty is removed.

The drawing library is downloaded the first time a page shows an equation, so pages without one load nothing more.
Equations show on public pages, in the history, in print and in the dark theme. Search finds a page by the LaTeX of
its equations. For safety, commands that would make links or add HTML (`\href`, `\url`, `\includegraphics`…)
are not drawn.

In Markdown (export, import, API), an inline equation is written `$…$` and a block between two `$$` lines;
` ```math ` blocks are read as equations too. Equations from other tools' exports (HTML pages drawn with KaTeX, the
API import) are kept as equations.

## Tables

Choose **3 × 3 table** from the "/" menu to insert a table. Hover over the table to show its handle at the upper
left. Drag the grip to move the whole table, click it for the block menu, or click **+** to add a block below it.

- Click a cell to show the table toolbar. Use the arrows to insert a row above or below the cell, or a column to
  its left or right. The toolbar also lets you delete a row, column or the whole table.
- Drag across adjacent cells to select them, then choose **Merge cells**. Click a merged cell and choose **Split cell**
  to restore its grid.
- Use **Toggle header row** and **Toggle header column** to highlight the first row or first column.

## Tabs: content side by side

A **tabs block** shows a row of tabs, each with content of its own, one at a time: the steps of a procedure, the same
instructions for Windows, macOS and Linux, a summary and its details.

- **/tabs** in the "/" menu (*/onglets* in French, */registerkarte*, */pestañas* or */schede* work too) inserts a block
  with two tabs, the cursor in the first one. A tab holds any blocks: text, lists, images, databases, columns, even
  another tabs block.
- **Click** a tab to open it. A click on the open tab shows its menu: **Rename**, **Move left**, **Move right** and
  **Delete tab**. **Double-click** a tab to rename it. A tab without a name shows "Tab 2" in grey.
- **+** at the end of the row adds a tab, ready to be named. Drag a tab along the row to put it elsewhere.
- Deleting a tab deletes its content too (**Ctrl+Z** brings both back), and the tab beside it opens. The last tab
  left isn't deleted with its content: **Remove the tabs, keep the content** leaves its blocks in the page. As in an
  empty column, **Backspace** at the start of an empty tab removes it.
- With the keyboard, once a tab has the focus (after a click on it): **← →** go from tab to tab, **Home** and
  **End** to the first and the last, **↓** into the open tab's content, **F2** renames, **Ctrl+Shift+← →** (⌘⇧ on a
  Mac) moves the tab, **Shift+F10** opens its menu, and **Ctrl+Z** undoes there too (right after deleting a tab from
  its menu, say).
- Which tab is open is each reader's own, as for toggles: opening one changes nothing for the others and makes no new
  version of the page. Reloading the page opens the first tab again.
- A hidden tab opens by itself when it holds what you go to: a link to a block, a heading of the table of contents, a
  comment chosen in the comments panel (chosen again once you've switched tabs), a search result, the browser's find
  (**Ctrl+F**), or the cursor moved there by undo.
- Several people can write in different tabs at the same time. When a tab someone has open is deleted, they see the
  one beside it.
- Readers of a public link, and people who may only read or comment, switch tabs too.
- On a phone the row of tabs scrolls sideways, without moving the page.
- **Printed**, every tab is shown, one after the other, under its title.
- **Exports** to Markdown (and the Markdown of the API, the MCP server and the assistant) write each tab as a section:
  its title as a heading, then its content, between `<!-- tabs -->` and `<!-- /tabs -->` comments that Markdown
  readers don't show. The import from files reads them back as tabs. Notion's tabs are imported as tabs, with their
  emoji in the title. Markdown sent through the API keeps those lines as text, as it does for toggles.
- Moving a tab removes it and adds it again for the others, as when a block is dragged elsewhere: what someone else
  types in that tab at that very moment can be lost, and comments on its text stay in the comments panel but no longer
  mark their passage.

## Tasks: all your to-dos in one list

**Tasks**, in the sidebar under *Notifications*, lists every to-do still unchecked in the pages you can read, in all
your spaces and in the pages shared with you. To-dos are the checkboxes of the editor (type `[]` or choose *To-do
list* in the "/" menu). Besides them, it lists every database row [assigned to you](#rows-assigned-to-you).

- **By page** (the default) shows the to-dos page by page, the pages changed last first, in the order of each page. Rows
  come before them, by database.
- **By date** sorts them by the first date written in their line (`@friday`, `@2026-12-01`): *Overdue* (in red),
  *Today*, *Next 7 days*, *Later* and *No date*. Each to-do then says which page it is in. Only a date chosen in the
  `@` menu counts: a date typed as plain text ("12/12/2026") stays text, and its to-do goes under *No date*. Whether
  `@03/04` is 3 April or 4 March depends on *Date order* in My account › Language.
- **By project** is there once a row of yours belongs to a project. What belongs to none comes last.
- Filters: a **space**, **Mentioning me** (to-dos with your `@name`) and **With a date**.
- **Check a box** in the list and it is checked in its page, for everyone who has it open, and kept in the page's
  history. A repeating to-do behaves as in its page: it unchecks by itself on its next day, with its date moved.
- **Click the text** to open the page at that to-do: the page scrolls to it and shows it for a moment.
- **Done lately**, at the bottom, lists what was checked in the last 7 days, here or in the pages: uncheck one to put
  it back on the list.

You can only check the to-dos of pages you may edit; the others show a box you can't click. To-dos of templates and
of pages in the trash are not listed. The home page has a **Tasks** widget with the first to-dos (the dated ones
first) and a link to the whole list; add it to any page with *Tasks* in the "/" menu. Rows assigned to you are in it too.

### Rows assigned to you

Every row you are responsible for is in the list, from every [task list](DATABASES.md#task-lists) whose rows you can read, a
tracker's items included, whatever its columns are called. It shows the row's key, title, status and due date, and where
it is from.

- **Check its box** and its status becomes the one that counts as done (category *Done*). If the list has several, you choose
  which. It is the same change as in the database: it is in the row's activity, and its automations run.
- It then is under **Done lately** for 7 days. Uncheck it there, and its status is the first of the category *To do*. Cancelled
  rows aren't listed.
- You see a row only as long as you can read it. If only the row or its project is shared with you, it is listed too; you aren't
  told what its database is called unless you can open it. You need the right to edit a row to check its box.
- The soonest 200 are listed first, and **Show more** adds 200 at a time, up to 2,000.
- *Mentioning me* leaves rows in the list, as all of them are yours.
- The iPad app doesn't show rows in Tasks yet.

## Page covers from photo libraries

*Add a cover* (or *Change cover*) opens the gallery (gradients, an upload, a link) and one tab per photo library the
server offers. Type a few words, press Enter, and click a photo: it becomes the cover, with its photographer credited
at the bottom ("Photo: Jane Doe · CC BY 2.0 · Openverse"), as each library requires.

- **Openverse** (photos under free licences) works without any setting. Photos whose licence forbids commercial use
  are left out, unless an administrator allows them.
- **Unsplash** and **Pexels** appear once an administrator saves a key of their own in *Administration › Cover
  images* (free keys, created on unsplash.com/developers and pexels.com/api). Searches go through the server: the
  keys never reach browsers.
- Photos from Openverse and Pexels, and pasted links, are **copied into the page's files**: the cover shows without a
  connection (offline mode, the iPad app). Unsplash photos stay links, because Unsplash's API rules ask to show them
  from its servers: they need a connection.
- When a cover is removed or replaced, its file is deleted unless the page's content, its history or another page
  still shows it.

## Locking a page or a database

A reference page (a procedure, a contract, a checklist used by everyone) can be changed by accident. Lock it: in the
page's **⋯** menu, turn on **Lock page** (or *Lock database*), or type "lock" in the command palette.

- A locked page shows a **Locked** padlock at the top. Its content, title, icon and cover are read-only for
  everyone, you included, until someone unlocks it.
- Anyone who can edit the page can unlock it: click the padlock, or turn the switch off in the menu. The lock
  prevents mistakes; it is not a permission (sharing decides who can edit).
- A **locked database** keeps its columns, views (filters, sorts, groups, widths) and row templates as they are,
  and shows the padlock beside its view tabs, also where it is shown inside another page. Its rows can still be
  added, filled in and deleted; only existing options can be picked in a select column.
- A row opened as a page can be locked on its own: its cells and content are then read-only.
- Comments, favourites, sharing, moving and exporting still work on a locked page. Its to-dos show in **Tasks** but
  can't be checked from there. A version from the history is restored once the page is unlocked.
- People who have the page open see it switch to read-only (or back) at once.

The server refuses the changes too, not only the interface: the API answers `423 Locked`, and the live editor opens
the page read-only.

## Linked views: a database shown in another page

A **linked view** shows a database that lives elsewhere, inside any page, with filters, sorts and views of its own.
Typical use: one "Tasks" database, and in each project page a view of it showing only that project's tasks.

- Type **/linked view** (or *Linked view* in the "/" menu), then pick the database in the list that appears.
- The view starts as a copy of the database's first view. Filter, sort, group, hide columns or add views (board,
  calendar, timeline…) as usual: it changes only this block, never the database's own views or other linked views.
- Rows are the database's: adding, editing or deleting a row here does it in the database, for everyone.
- The title (with a link icon) is the database's and opens it. Renaming happens in the database itself.
- Who sees what doesn't change: someone who can't read the database sees a notice instead. The editors of the page
  may change the linked view's views even if they can only read the database; its rows stay read-only for them.
- Deleting the block removes its views after 30 days, so that undo or the page's history bring it back intact.
  Duplicating the page, or making pages from a template, copies the linked view with its filters.
- A linked view's views belong to its page: locking the database doesn't freeze them, locking the page does.

## Synced blocks: the same content in several pages

A **synced block** shows the same blocks in several pages: a notice, a checklist, a list of contacts written once and
kept up to date everywhere. Editing it in any page changes it in all of them, live.

- In a block's menu (the dots left of it), **Turn into synced block** (*Synchroniser ce bloc* in French) turns that block into a
  synced block in place. A list item takes its whole list with it.
- **Copy synced block**, in the block's menu or in the bar that appears when the mouse is over it, copies it: paste
  it in another page and both copies show the same content. Copying it with the keyboard (select it with its dots,
  then Ctrl+C) works too.
- **/synced** (or *Synced block* in the "/" menu) makes a new, empty synced block, or shows one already used
  elsewhere: the list shows the start of each one and the page it comes from, and can be searched.
- A synced block has a thin orange frame when the mouse is over it, and its bar says **Synced in 3 pages**: a click
  lists those pages, the one it lives in marked "original".
- Removing a copy leaves the others as they are. **Unsync** turns one copy into ordinary blocks, with the content it
  had; the other copies stay synced.
- Its content lives in the page where it was made: someone who can read the page showing it but not that page sees
  "No access to this content" instead. Moving that page to the trash does the same for the copies elsewhere, until
  it is restored.
- Inside a synced block, the "/" menu has everything except new subpages, databases and synced blocks.
- Search finds the words of a synced block and leads to the page where it lives; a link inside it counts as a link
  from that page. Exports, public pages and the Markdown of the API write its content in each page that shows it
  (a public page only shows it if whoever made the link can read it). Duplicating a page, or making one from a
  template, copies the synced blocks made in it as new ones. Synced blocks work offline like any page.
- The import from other tools keeps synced blocks synced: the original and its copies become one synced block. A copy
  whose original was left out of the import becomes the original.

## Comments

Comment on a passage or on the whole page; people with the role *Can comment* can, too. Type "@" to mention somebody,
who is told, or to link to a page or an item. The key of an item, such as `WEB-12`, becomes a link as well, with the item's
title and status, and the item lists the page under its backlinks. Whoever can't read the page linked to sees only that
there is a link.

Comments can have **bold** and *italic* text, lists, quotes, links, code and blocks of code: with the buttons under the
field, the usual shortcuts, or by typing the signs of Markdown (`**bold**`, `- ` for a list, `> ` for a quote, ` ``` `
for a block of code). After you paste several lines, such as an error message, a button makes them a block of code.
**Enter** sends the comment, and in a list, a quote or code it goes on there; **Shift+Enter** starts a new line and
**Ctrl+Enter** (⌘Enter) sends from anywhere. Comments from before stay as they were written. Notifications and e-mails
show a comment's text without its formatting.

- **Pictures and files.** Paste a screenshot, drop a file or choose one, up to ten for a comment; it needs no words then. A picture
  stands in the text where you put it, other files are saved with a click. They belong to the comment: whoever can read it can open
  them, they aren't in the page's [list of files](DATABASES.md#files), and public links never show them. They count towards the
  storage of the space.
- **Reactions.** Whoever may comment can answer a comment with one or more of twelve signs, such as 👍 or ✅, and take them back.
  Pointing at a sign, or opening it, says who gave it. The author of the comment is told.
- **Changing and deleting.** Only its author can change a comment. Its author can delete it, and so can everybody with full access to
  the page; in a space these are its owners and editors. Its files and reactions go with it, and the last comment of a thread takes the
  thread with it. On an item of a database, the [Activity](DATABASES.md#activity) list then says that somebody else's comment was
  deleted, and by whom, without its text.
- **On the iPad** comments look the same, and are written with the same formatting, pictures, files and reactions, also without a
  connection. Two things are only in the browser: starting a thread about a passage of the text, and deleting a comment of somebody
  else.

Who is told of comments, and how, is under [Watching items](DATABASES.md#watching-items-and-what-you-are-told).

## Command palette (Ctrl+K)

**Ctrl+K** (⌘K on a Mac), or *Search* in the sidebar, opens one box for both finding pages and doing things.

- With nothing typed, it lists the actions you used last, then your **saved searches**.
- Typing finds pages (see below) and, above them, the **actions** whose name matches: new page or database (in the
  open page's space or another one), new item, quick capture, add a subpage, go to Home, Notifications, Tasks, All pages, Graph,
  Trash, My account or Administration, change the theme or the language, and the open page's own actions (share,
  favorite, comments, history, full width, duplicate, move to, copy link, export, print).
- Start with **>** to list actions only.
- **↑ ↓** choose, **Enter** opens the page or runs the action, **Esc** closes.

Matching ignores accents and case, and the actions used most recently come first. Actions you can't do (editing a
read-only page, for example) are not listed.

## Search

Search looks in page titles and content (every tab of a tabs block, and its title, included), in attached files
(PDF, images and scans, text files), and in the **values of databases**: searching "Dupont" also finds the invoice
whose "Customer" cell says Dupont. Such a result shows the database and the row ("Invoices › INV-12"), with the
matching cells under it ("Customer: Dupont · Status: Paid"). Text, number, select, status, person, link, e-mail,
phone, file and ID columns are searched.

Choosing a result found in a page's content opens the page at the first word found, opening the tab or the toggle it
is in.

### Filters

The filters under the search box narrow the results. They can be combined:

| Filter | What it keeps |
| --- | --- |
| Space | Pages of one space (shown when you belong to several). |
| Type | Pages, databases, database rows or files. |
| Database | Rows of one database. |
| Author | Pages created by you, or by someone else. |
| Edited | Pages changed in the last 24 hours, 7 days, 30 days or 12 months. |

With filters and no words, the latest changed pages that match are listed, for example "the rows of Invoices
changed in the last 7 days". The **×** at the end clears every filter.

### Saved searches

Once words or filters are set, **Save** (the bookmark next to the search box) keeps the search under a name. Saved
searches are listed when the box is empty: choose one to run it again, or remove it with its **×**. Each person has
their own.

The REST API (`GET /api/search`) and the MCP server's search take the same filters: see [API.md](API.md).

## Printing and saving as PDF

Choose **Print / Save as PDF** in the page menu (**…** at the top right), or press **Ctrl+P** (⌘P). Only the page is
printed: no sidebar, buttons or handles, on white even with the dark theme.

- Toggles are printed open, tabs print each tab under its title, and databases print all their rows (not only the
  first ones loaded), in the view shown.
- The page of an item is printed with all its tabs, one after the other (see [DATABASES.md](DATABASES.md)).
- Rows and blocks are not cut across two sheets.
- What is still loading is waited for, up to ten seconds, and Nibloft says so. If a part is missing on paper after that, it says that
  too. Leaving the page meanwhile cancels the print. Printing from the browser's own menu doesn't wait.
- **New sheet before**: nothing, each heading 1, or each heading 1 and 2.
- **Write the address of links**: the address is printed after each link, for a paper copy.

To get a PDF, choose **Save as PDF** as the printer in the browser's print window. The PDF is made by the browser,
so nothing more runs on the server.

## Guests

To share a page with someone outside the team, without giving them access to the rest, open **Share** › **Invite a
guest**, type their e-mail address and choose what they may do: **Can view**, **Can comment** or **Can edit**
(never full access: a guest doesn't manage a page). They get an e-mail with a link valid 7 days; without e-mail set
up on the server, or to send it another way, copy the link shown. The e-mailed link verifies the address when
accepted. The copyable link lets the guest join with an unverified address. If the address already belongs to a
verified account, the page is shared with it immediately.
For someone you already work with, you can select their account directly from the people picker.

Until the person has made their account, the invitation shows in the share window as *Invitation pending*, with ✕ to
cancel it; inviting the same address again sends a new link. Putting the page in the trash makes the link stop
working.

A guest signs in like anyone, but only sees the pages shared with them and their subpages, listed under **Shared
with me**, which is their home. They are in no space and have no quick capture, tasks, library or
graph; in the people lists (sharing, mentions, person columns) they only see the people the page is shared with, and
they can't make API tokens, connect apps, import, nor share or publish a page. With **Can edit** they write in the
page and add subpages to it. Several pages can be shared with the same guest, from each page's share window.

Administrators see guests apart, in **Administration › Guests**, with the pages each one sees. **Make a member**
gives the person a space of their own, as every new member gets, and lets them be added to spaces; the pages shared with them stay shared. The same
section has **Allow guests**: turned off, nobody can invite a guest, pending invitations stop working and guests can't
sign in, until it is turned on again.

## Groups of people

A group is a set of people (*Marketing*, *Accounting*, *Team A*…) to share with all at once. Groups are made by
administrators in **Administration › Groups**: type a name, **Create the group**, then open it to add people with
**Add someone…** or take them out with ✕. The same place renames or deletes a group and shows what it opens (its
spaces and pages, with the access). Guests are never in a group.

- **A shared space**: in the space's settings, the list under **Members** offers the groups after the people. A
  group is given the role *Editor*, *Commenter* or *Viewer*, never *Owner* (owners are named one by one). Everyone in
  the group then sees the space in their sidebar, with that role.
- **A page**: in **Share**, pick the group in the same list as people and choose the access. Its subpages are shared
  too, as for a person; the group shows with its number of members.
- **Mentions**: type `@` and the group's name in a page; everyone in the group who can read the page gets a
  notification (*Boris mentioned Marketing in…*), and a to-do with `@Marketing` shows in their **Tasks** when they
  filter on those mentioning them.

Someone's access is the best of their own and their groups': in a space as *Viewer* and in a group that edits it,
they edit. Someone added to a group later gets its access at once; someone taken out loses it (unless the space or
page is shared with them otherwise). Deleting a group closes what it opened, nothing else. Someone in a space only
through a group leaves it by leaving the group, so **Leave the space** asks an administrator to do it.

With SCIM (see [SSO.md](SSO.md)), the company's directory can make and fill groups itself; they are marked *From the
directory* in Administration.

## Public links: databases

A public link to a database, or to a page with databases, publishes **views**. Visitors get the rows and columns those
views show, and nothing else: filtered rows and hidden columns never leave the server.

- Under the link's address, **Databases** lists the views. Tick those to publish. Sharing a database starts with the view
  you are looking at.
- A row visitors get can be opened: its page, its subpages and its files are public too. Its page is arranged as in the app, with
  the text and properties alone: no comments, activity, links or lists of files.
- A column that groups a view, or places its rows on a calendar or timeline, counts as shown even if it is hidden.
- A published view stays live: changing its filters or columns, or adding a column, changes what visitors see. It has a
  **Public** badge next to the view tabs.
- A filter that can't work any more (its column was deleted or has another type, or its option was deleted) lets no row
  through for visitors, until the filter is changed. A filter on an option of a select column goes on
  working when the column becomes text: it then looks for the option's name.
- **Everything in the databases** publishes every row and column, including those the views hide.

## Public links: password and end date

**Share** › **Public link** gives an address anyone can open without an account, read-only. Under the address, two
options protect it:

- **Ask for a password**: type a password (at least 4 characters) and save. Visitors first see a small page asking
  for it; once typed, their browser remembers it for 12 hours, for this link only (the page, its subpages, its files
  and its databases). Changing the password asks every visitor again; unticking the box opens the link to anyone
  who has the address. The password is never shown again, only that there is one.
- **Stops working**: never, after 1, 7 or 30 days, or on a date (the end of that day). After the end, the address
  shows "This link has expired" and nothing of the page. In the share window the address is greyed and struck
  through, with **Extend by 7 days**; any other choice in the list works too. The address stays the same, so it
  works again as soon as it is extended.

Wrong passwords are limited to 10 a minute for each link, whoever types them. The answers of a protected link are not
kept in the browser's offline copy.

Public forms of buttons have the same two options, under their address (see [BUTTONS.md](BUTTONS.md#public-link)).
