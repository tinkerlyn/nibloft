# Databases: boards by relation, exact filters, one entry only, and links between rows

Four kinds of links organise the rows of a database among themselves: sub-items, dependencies, duplicates and related
rows. They are in the **⋯** menu of the database's toolbar, under "Organise rows", for people who can edit the database.
Switching one on adds its columns. A link set on one row shows on the other row too, and a row can't be linked to itself.

Turning a kind off deletes its columns and the links in them; the rows stay. Nibloft names the columns and says how many
rows have such links before it does so. Deleting one of the two columns of a kind deletes the other as well.

## Statuses and their categories

Each option of a status column belongs to one of five categories, in this order: **Backlog**, **To do**, **In
progress**, **Done** and **Cancelled**. A new status column starts with three options, one each for To do, In progress
and Done. If you need the other two categories, open the column's menu: its options are listed by category, with a **+**
for each, and the two arrows beside an option open the list of categories to move it to.

- **Done** and **Cancelled** both close an item: nobody waits for it any more. Only "Done" counts as done. The
  progress of sub-items leaves cancelled ones out: with two done, one cancelled and one open it says `2/3`.
- A filter on a status column can ask for a category instead of an option: "Category: In progress", or, once the
  column has a cancelled option, **Closed (done or cancelled)**. "Is not closed" is a single condition, and it keeps
  working when options are added or renamed. A row without a status isn't closed.
- Views can be grouped **by category** as well as by option: "Status, by category" in the group menu. The groups come
  in the order above, for the categories the column has options of. A card moved to a category gets the first option
  offered there.
- To change the options and their categories, you need to edit the whole database, not only some of its rows.
- An import from Notion sorts the options into To do, In progress and Done, which are Notion's three groups. If some
  of them mean "cancelled", move them there afterwards.
- On the iPad it is the same, also without a connection: all five categories are there when options are edited, views are
  grouped by category and filtered on one in the view's settings, and progress and blocked items follow at once.

## Links on the page of a row

In a database with one of these kinds, the page of a row has a section **Links** under its properties. It lists what the
row is linked with, by kind: blocked by, blocks, duplicates, duplicated by, related, parent and sub-items. Each entry has
the other row's key, title and status, and opens it; the cross beside it removes the link on both rows. The columns
themselves aren't listed among the properties; tables show them as before.

- **Link item** asks for the kind, then finds a row by its key (`WEB-12`) or a part of its title, twenty at a time. The
  row itself and those it is already linked with in that kind aren't offered. If a link breaks a rule, such as a loop, Nibloft
  says why and changes nothing.
- With the keyboard, Enter takes what is marked: the item with the key you typed, else the first one found, else a new
  item. For **Sub-item** and **Duplicated by**, where a linked item leaves its previous parent or original, Enter after a
  title always makes a new item; to move an existing one, go to it with the arrow keys or click it. After its exact key,
  Enter does nothing there, and the dialog says to choose the item from the list.
- **New item** makes a row with the title you typed and links it at once. It gets the project of the row you are on, if
  the ID column numbers by project, and so its key. If the link is refused, no row is made. In a database whose IDs aren't
  numbered by a project, the new row has only its title, the link and what the default template gives. In the browser it
  needs the connection to the server, and isn't offered on the page of a row template. Existing rows can be linked in both
  cases; a link made offline is sent later.
- For **Duplicates**, you can set the status of the row you are on as well, to one that closes it, as done or as
  cancelled. Unless you choose one, it stays as it is.
- People who can only read the database see the links without a way to change them. Links to rows that you can't open
  aren't shown, and nothing says that there are any.
- **Page** and **Web link**, last in the list of *Link item*, take a page of Nibloft, such as a specification, or an address on the
  web: a ticket, a pull request, a source. See [Pages](#pages) and [Web links](#web-links).
- **On the iPad** the section is the same, with pages and web links ([on the iPad](#links-on-the-ipad)), in the place that the
  [arrangement of the page](#customising-the-page-of-a-row) gives it, and all of it works without a connection: links
  are added and removed, new items are made with their link, and both rows show it at once. A new item gets its key when it
  is sent. Without a connection, **Link item** finds the rows that are on the iPad and says so if there may be others. If the
  server refuses a change later, it is under "Changes not sent" with the reason.
- "Organise rows" is in the **⋯** menu of the database there too. It needs the connection, because the server reads and
  writes the links of all rows, also of those in the trash.

### Pages

**⋯ › Add link to a page** on the page of any row takes a page: search for it by its title or key, and it stands in the section
**Links**, under *Pages*, with its key and status if it is an item. The same works on an ordinary page, so a specification can
link its items as well as an item its specification. The pages of a database and Home have no such section.

- The page that you linked to shows this one under **Linked from**, with "Under its “Links”" below its title. The link is its own:
  it stays when the text of either page changes. It is removed where it was added, with the cross beside it.
- You can link any page, item or database that you can read. You need to be able to edit the page that gets the link, not the other
  one. Two pages are linked once, whichever of the two it was added on. A page has 100 at most.
- **Nobody sees a link to a page they can't read**, on either side: no title, no number, nothing that says there is one. Who gets the
  access later sees the link then, and who loses it no longer. A page in the trash is not shown until it is restored; deleting it
  for good removes its links.
- Copies of a page, a database or a template don't take these links along, nor do exports. Public pages never show them. They
  aren't in the item's activity or in search.
- On a locked page nobody adds or removes them. The page of a row template takes none.

### Web links

**⋯ › Add web link** on the page of any row, or of an ordinary page, takes an address: paste it, and the page shows its title
and the site it is on, in the section **Links**. It opens in a new tab. What is said of a row here holds for an ordinary page too.

- The title comes from the page itself, a moment after you added the link. If the page has none, needs a login or can't be
  reached from the internet, the address is shown. Nibloft reads the page once, when the link is added, never when somebody opens the row.
- The pencil gives the link a title of your own. An empty one brings the page's title back.
- Some addresses can say more than a title: beside it stands what it is and how it is, such as "PR #41 · merged" with a coloured
  mark. That takes a part of Nibloft that knows the address. There is one so far, for [GitHub](#github-repositories). Such a state is
  refreshed in the background, and others who have the row open see a new one at once. Point at a state that is more than a day old to see
  from when it is. Where that part is switched off, the link shows no state, and its address instead of a title that
  may be private. Both are back when it is switched on again.
- Such a link is on a row once, however its address is written: a pull request and its list of files are the same link.
- Where titles may be private, as in a closed repository, such a part only looks at links that a member of the space added. The link of somebody who has
  just this row shared with them stays a plain one. For its title and state a member removes it and adds it again.
- Everybody who can read the row sees its web links, with their titles; who can edit the row can add, rename and remove them, also
  with this one row and nothing else of the database. On a locked row nobody does. Others who have the row open see a change at once.
- A row that moves to another space leaves titles and states that a part of Nibloft gave behind. If that knows its links in the new space
  too, it is asked there within the hour. Where titles may be private, a member of the new space removes such a link and adds it again.
- A row has each address once. Capital letters in the name of the site, a slash at the end, and the usual port written out make no
  difference; `http` and `https`, `www.`, and what follows a `?` or a `#` do. Only `http` and `https` addresses are taken, and
  100 for a row at most. A name and password in a pasted address are left out.
- Copies of a row, a database or a template don't take web links along, nor do exports. A row in the trash keeps them.
- Public pages never show them. They aren't on the page of a row template or in the row's activity.
- In databases with a kind of link the section is always there for who can edit the row, and *Link item* offers pages and web
  links too. In other databases, and on ordinary pages, it comes with the first page or web link, then has *Add link* for the next
  ones, and goes with the last. The menu is the way to the first one.
- If the section was taken off the page in *Customise page*, or the row hides its properties, a link added from the menu is kept and
  a message says that the page doesn't show it. It is there once the section is.

### Links on the iPad

Items and ordinary pages have pages and web links on the iPad too, and **Linked from** stands with the backlinks.

- An item has the section **Links**, with *Add link*, also in a database without a kind of link. An ordinary page gets it with
  the first one: **Add link to a page** and **Add web link** are in the menu under the page's title.
- They aren't part of the iPad's copy of a database. It asks the server when you open the page and keeps the last answer,
  which it shows without a connection with its date ("As of …"). What you may no longer see goes from the iPad.
- Adding, renaming and removing work without a connection and are sent later. Until then a new web link shows its address;
  its title comes from the server, as does the state of a pull request or an issue. If the server refuses a change, it is
  under "Changes not sent" with the reason.
- If you lose the right to edit the page while changes of its links wait, they wait locked, like other edits, and are sent
  once the right is back. After a space's offline limit has passed, the iPad shows and takes no links of its pages until it
  has reached the server.

## Sub-items

"Sub-items" adds a **Parent item** column and its twin, **Sub-items**. A row with a parent shows under it in tables,
indented, and a parent has an arrow to fold or unfold its sub-items (remembered in your browser) and the share of
them that is done, such as `1/3`. A row counts as done when its first status column is in the "Done" category, or,
without a status column, when its first checkbox is checked. Cancelled rows are in neither number.

- To make a row a sub-item, pick its parent in the "Parent item" cell, or add rows to a parent's "Sub-items" cell.
  "Add a sub-item" in the row menu (right click or ⋮⋮) creates one directly; on the row's page, type a title
  and press Enter, or choose an existing row.
- A row has one parent at most: given as the sub-item of another row, it leaves its previous parent. A row can't be
  placed inside its own sub-items.
- With filters, a matching sub-item keeps its parents visible, greyed out, so you see where it belongs. Sorts apply
  among the sub-items of each parent, and a parent that matches stands where its own values put it, whatever its
  sub-items hold: sorted by priority, a low parent with an urgent sub-item is among the low ones.
- A row opened as a page lists its sub-items under "Links", with a progress bar and a button to add one.
- Grouped tables, boards, lists, galleries and calendars show the rows flat. The two columns are ordinary
  relations: filters, rollups (for instance the share of sub-items done), formulas, exports and the API use them as
  any other relation.

## Dependencies

"Dependencies" adds a **Blocked by** column and its twin, **Blocking**. On a timeline, an arrow goes from the end of
each row's bar to the start of every row waiting on it; it turns red when a row starts before the row it waits on
ends. A row that waits for another one which isn't closed carries a **mark** beside its title, on cards, in tables and in
lists; pointing at it names those rows. The row opened as a page names them too, with links. The mark goes when the last of
them is closed. On the iPad it is the same, also without a connection.

- "Closed" is done or cancelled: the first status column has an option of one of these two categories, or, in a database
  without a status column, the first checkbox is ticked. With neither, no row is marked.
- A row in the trash blocks nothing, and neither does one that you can't open: nothing tells you of it.
- **Blocked** in the list of filters gives a view the rows that are blocked ("is blocked"), or all the others ("is not
  blocked"). It is there while dependencies are on; switched off, the filter is skipped, and a public page that has it
  shows no rows.
- On a public page, a row has the mark when visitors are shown the link, the other row and its status.
- On the iPad, such views show the same rows, also offline, and the filter can be set there.
- Dependencies can't go round in a loop: a row can't end up waiting for itself, directly or through other rows.
- **When a row's dates move, move the rows it blocks too**: with this box ticked (under the option), moving the end
  of a row's date by some days moves the rows it blocks by as many days, then the rows they block, and so on, so the
  gaps between them stay. Changing only the start of a row moves nothing else. Times of day are kept.

## Duplicates

"Duplicates" adds a **Duplicate of** column and its twin, **Duplicated by**. A row is the duplicate of one other row at
most: given as a duplicate of another, it leaves the former one. Duplicates can't go round in a loop.

## Related rows

"Related rows" adds one column, **Related**, for rows that belong together without one coming before the other. The link
shows in the same column of both rows. Any number of rows can be related to each other, also in a circle.

## Using an existing column

A database may already have a column that links its rows to each other. **Use an existing column…**, under a kind that is
off, makes that column the kind, with its links:

- Choose the column and what it holds, for instance "Blocked by" or "Blocking".
- Links that stand on one side only are added on the other, so that both rows show them. The other side is the column's
  own if it is a two-way relation, or a new column.
- For "Related rows", which is one column, the other side of a two-way relation gives its links and stays as an ordinary
  column. You can delete it afterwards.
- If links break a rule of the kind (a row linked to itself, a loop, two parents), Nibloft lists the rows, with those in
  the trash and the row templates, and changes nothing until you have corrected them.

- "One entry only" ends on a column whose kind takes several links. The form says so before you confirm.

If the column came from Notion, importing again keeps these links. A related link that you remove in Notion stays in
Nibloft until you remove it here as well, and a link that breaks a rule of the kind is left out and named in the import's
report.

The name of the column stays yours, and it can be changed at any time, like that of the columns Nibloft adds.

## Filtering a relation on exactly these rows

"Sprint **is** Sprint 12" means that very sprint: not "Sprint 1", not another one with the same name, and still the same
one after it was renamed. Pick one row or several ("is any of"); "is not" leaves out their rows. If the
rows have an ID, such as WEB-12, the list shows it and finds them by it. The older "contains"
compares titles, and is still there; **Exactly "Sprint 12"** below its text turns it into an exact one, when a single row
fits. For rows that have all of several, add one rule for each to the advanced filter.

- In a database shown on a page, **This page** can be picked where the column links to pages of that kind. Every project
  can then have the same view of its own tasks. Copied into the database's own views, it names that page.
- A new row in a view filtered on one row is linked to it, if you may change that link.
- A row that you can't read, that is in the trash or gone is called "An item you can't see". No row counts as linked to it:
  "is" shows nothing, "is any of" the rows of the others it names, and "is not" and "is none of" leave out nothing on its
  account. Restored from the trash, the row counts again.
- On a public page, a filter that names a row which is deleted, or which the person who made the link can't read, shows no
  rows at all, also beside other filters joined by "or".
- On the iPad, exact filters are made and changed the same way, also offline, and show the same rows. Offline, the iPad
  offers all rows of the linked database if you have opened or downloaded that one; otherwise the rows it already has,
  and it says so. A row that was chosen once keeps its name there without a connection. The iPad shows a view on
  the page of an item, also one with "This page", which is set on the web for now.

## One entry only

A person or relation column can be limited to one entry: tick **One entry only** in the column's menu, for instance for
the person in charge of a task or the project it belongs to.

- Choosing another person or row then replaces the one there. Two entries are refused wherever they come from: the
  API, assistants, a CSV file, buttons and automations.
- With a two-way relation, adding a task to a second project's list moves it: the task has the new project, and the
  former one no longer lists it. A duplicated project starts without the tasks of the original.
- If rows have more than one entry when you tick it, Nibloft lists them, with those in the trash and the row templates,
  and changes nothing until you choose: correct them yourself, or keep the first entry in each.
- Changing the column's type ends the setting. In the API it is
  `PUT /api/databases/:id/properties/:propertyId/meaning` with `{ "single": true }`, and `"keep": "first"` to keep the
  first entries; an ordinary change of the column leaves it as it is.

## Task lists

**Use as a task list…** in the database's "⋯" menu tells Nibloft that every row is a task, and which columns are the status,
the person responsible and the due date. The columns can have any name.

- Nibloft suggests columns by their type and name. A status column is needed; the other two can be left out.
- Open the same dialog again to choose other columns or to stop. Stopping changes no column and no row.
- Renaming a column changes nothing. Before you delete one of the three or change its type, Nibloft says what ends. Without
  the status, the database is no longer a task list until you choose another status column.
- You need the right to edit the whole database, and it must not be locked. A copy of the database is a task list too.
- The iPad app has the same dialog, also without a connection. If somebody chose other columns in the meantime, yours wait
  under "Changes not sent", with both versions, and nothing changes until you decide. Until your choice has reached the server,
  the iPad doesn't let you change those columns in other ways, such as their names or options.
- The three columns decide [what people are told](#watching-items-and-what-you-are-told), in the browser and in the iPad app.

## Trackers

A tracker tells Nibloft that some databases of a space belong together: one with the work items, one with the projects, and
sprints, initiatives and releases if you have them. Nibloft then finds their columns by what they mean, whatever they are
called. What builds on that, such as starting and finishing a sprint, comes later.

It belongs to the feature **Product management**, which an administrator makes available in **Administration › Plugins** and an
owner of the space switches on in the space's settings ([more](PLUGINS.md#features-for-spaces)). From then on the space has
**Trackers** in the sidebar, with the databases of each under its name: that of the page above its work items.

### Setting up a new tracker

An owner of the space chooses **Set up a tracker**, in **Trackers** or in the space's settings. The dialog asks for a name, the
first project with its key (`WEB` numbers the items WEB-1, WEB-2 and so on), and how you work. The answers that are there
already make a good tracker for a small software team.

| | Software | Product | General |
| --- | --- | --- | --- |
| Types | Task, Feature, Bug, Epic | Feature, Improvement, Bug, Epic | Task, Problem, Goal |
| Statuses | Backlog, To do, In progress, In review, Done, Cancelled | the same | To do, In progress, Waiting, Done, Cancelled |
| Estimates, unless you choose otherwise | points | T-shirt sizes | none |
| Sprints | yes | no | no |
| Releases | yes | yes | no |

You get a page with the databases below it, and the board opens with a first item to try. Everything is an ordinary page,
database, view, layout and template: rename, change or delete what you like. The names are in the language of whoever sets it up.

- **Work items** have a board, a backlog, the planning of sprints, your own items and all of them by project. A bug and an epic
  have [pages](#customising-the-page-of-a-row) of their own, each type has a template, and [links between items](#links-on-the-page-of-a-row)
  are on. An item has one assignee, one project, one sprint and one release. Status, assignee and due date are those of a
  [task list](#task-lists). A template is called like its type, and so is a new item until you give it a title.
- **The page of a project, a sprint or a release** lists its items, with room for your text below, and shows how many are done.
  Cancelled items aren't counted, and whoever may read only some of the items gets the numbers of those.
- **A project you add later** is planned at first. Give it a key, in the field under its title: without one its items have no ID.
  The page of a new project says so.
- **Roadmap and changelog**, if you want one, is a page with the releases that are planned and those that are out. Nobody
  outside sees it until you publish it with **Share**. Then everyone with the link sees the releases with their name, date, status
  and notes, and can open the page of each and read its text. Work items, projects and sprints stay private. The page says so at
  its top; delete that box first.
- **Place.** At the top of the space, or below a page. There, whoever can read that page can read the tracker too. If a public
  link shows that page with its subpages, the whole tracker is public as soon as it is there. The dialog says so before you start,
  and the roadmap page at its top.
- **If it stops**, because of an error or because the server was restarted, **Trackers** says at which step. **Continue** goes on
  there, also in another browser or by another owner, and nothing is made twice. What you have changed in the meantime stays: a
  column or an option you deleted isn't made again, and your own layout, view or default template isn't replaced. Only the
  databases have to be there, unlocked: if one is missing, the message names it. **Discard** forgets the setup; what it has made
  stays and can be used.

### Using databases you have

In the same dialog, **Use existing databases** makes a tracker of databases that are there. If people have worked in them for a
while, read [Before you use a database that people work in](#before-you-use-a-database-that-people-work-in) first. Choose the one with the work items, and
those with projects, sprints and releases if you have them. Without projects, one database of them is made. You then see what
would happen, and can correct each suggestion before anything is written.

Nothing is renamed or deleted, and every value, view, layout and template stays. What is added comes next to it. The one exception are
numbers in an ID column that can't stay, or that you leave out: see "IDs".

- **Columns.** Nibloft suggests what each is for, by its type and its name. If several fit, you choose. What is missing can be added
  or left out, and the columns that aren't used are listed. Project and sprint take one entry only from then on. If an item has
  several, it is named, and you correct it first.
- **Statuses.** For each option, choose whether it means Backlog, To do, In progress, Done or Cancelled. Options without a category
  can stay so and count as To do. The category decides what is open, also in the views you have, and options are listed in the
  order of their categories.
- **IDs.** Items get them only if you say so, with the key of their project. If a column holds numbers already ("Nr" or "ID"), items
  can keep them. Two items with one number, or a number that isn't one, are named; those get the next free number, which in an ID column
  takes the place of the old one. A column of texts or numbers stays as it is.
  - For each project you see its highest number and the one that the next new item gets. A number far above the others, such as a date,
    would make all later IDs of the project long, for good. It is named, and you can have such items numbered anew.
  - **Old IDs go on working.** If you had an ID column, each ID it showed still finds its item, in links, texts and search, and no
    other item gets it. That also holds for items in the trash and for those with a new number.
  - A project can't have a key that the IDs of another database in the space begin with.
  - If two databases have shown the same IDs, such as TASK-1, a typed one offers you both items, as before, and a link or an assistant
    takes neither.
- **Items without a project** get no ID. You can put all of them into one project, or leave them.
- **Locked items** stay as they are, with two exceptions:
  - *Their ID.* If items get IDs, a locked item with a project gets one too. In an ID column, it also takes the place of a number that the item
    can't keep or that you leave out.
  - *The other side of a link.* Where a link becomes visible from both sides, locked items show it as well.

  A locked item without a project stays without one and is named, before and afterwards. Once you have unlocked it, **Trackers** offers to
  put it into the project. A locked project gets no key.
- **Links between items.** A relation between the items can become their sub-items, dependencies, duplicates or related items, as in
  [Using an existing column](#using-an-existing-column).
- **Views, templates and page layouts** are offered where you have none of the kind. A page that somebody arranged stays as it is.
- **More than 2,000 open items** bring a note about what an iPad can hold.
- **A public link** that shows one of the databases also shows what is added. The dialog names it before you start.
- **People who have only some projects** can also get the items of these. You see the list of people first, and it is never done
  without asking. Somebody who can read everything and would get to edit the items of a project is on the list too. While the server
  can't do this, **Trackers** offers it later.
- **Nobody gets a notice** about it, in the app, by e-mail or on the iPad, also if they watch an item or a view, and automations
  don't run. What changed in an item is in its activity, apart from its ID.

Databases that are locked or in another tracker are listed and can't be chosen. If somebody changes one of yours while you look at
the comparison, nothing is written, and you get the new one. No button undoes it: delete what you don't want, like anything else.
A setup that stops goes on as [above](#setting-up-a-new-tracker). If its databases are in another tracker by then, it can only be
discarded.

#### Before you use a database that people work in

No button undoes it, so take some time first.

**Be able to go back**

1. Make a [backup](DEPLOYMENT.md#verified-instance-backup-and-restore-drills) of the server, and check that it can be restored.

**Look at what is there**

2. *Trash.* Look for old projects there, and delete them for good or restore them. An item can still hold a project or sprint that is in the trash,
   although nobody sees it; the dialog names it and doesn't start. Items in the trash count as well: they keep their numbers.
3. *Numbers.* Sort the column with the numbers, highest first. Look for dates, typing errors and numbers that stand twice, and
   correct them, or let the dialog give those items new ones. The dialog doesn't name an item in the trash whose number another item has:
   it gets a new one when you restore it.
4. *An ID column.* Decide on the keys of the projects. They may be the same as the prefix of the column. Write down five IDs that
   people use, to look them up afterwards.
5. *Keys.* If the projects have a column with keys, each needs its own: 1 to 10 capital letters and digits, starting with a letter.
6. *Several entries.* Project and sprint take one entry from then on. Look for items with several, also among the templates.
7. *Columns.* If several could be meant, such as two with people, decide which is which.
8. *Statuses.* Decide what each option means: backlog, to do, in progress, done or cancelled. That changes what counts as open in the views you
   have, and the order of the options. Take pictures of the two or three views that matter most.
9. *Who sees what.* Look at who has a share on single projects, and for public links, also on the page above. What is
   added is seen there too.
10. *Locked items and projects.* Unlock those that should get a project or a key. The lock doesn't keep an ID away from an item that has a
    project, nor a new number in place of a doubled one.
11. *"Last edited".* Items that get a project count as edited now, and so do those projects. Views that filter or sort by it will show them so.
12. *How many.* With more than 2,000 open items, an iPad holds only a part of them.

**Do it**

13. Choose a time when nobody works in it, and close other windows with the database. From about 5,000 items on, it takes some minutes.
    Don't start a second setup meanwhile.

**Check afterwards**

14. Compare the number of items, and look up the five IDs.
15. Open the views from your pictures, and check one formula and one rollup.

### Choosing each column yourself

- **Add a tracker** in the space's settings adds nothing to the databases. Choose them; work items and projects are needed. A space
  can have several trackers, for example one for each team, and a database is in one at most.
- Below each database are the meanings its columns can have: project, type, priority, sprint, estimate and so on. Choose a
  column for those you want. Only columns that fit are offered: the sprint is a relation to the tracker's own sprints. Project
  and sprint take one entry only. If rows have several, Nibloft says so and asks before it keeps the first in each.
- The same choice is in the settings of a column, in the databases of a tracker. Everyone who can change the columns has it there.
- Names don't matter. Rename columns and databases as you like.
- **When something is missing**, one line says what, and what is paused until then: "The column “Sprint” was deleted. Choose
  another. Sprints are paused until then." Before you delete such a column or change its type in the browser, its dialog
  says so too. The iPad app warns as well, in general words: the column is used for "project tracking".
- A database in the trash pauses its part until it is restored. One that is moved to another space no longer counts, and counts
  again when it comes back. One that is deleted for good leaves the tracker.
- **Remove** takes away only the tracker. The databases, their rows and columns stay, and so does what the columns mean.
- The status, the person responsible and the due date come from [Use as a task list…](#task-lists). Without it, the tracker
  says that the work items have no status.

Only the owners of the space change trackers. People who were given single rows get the columns of those rows with what each
means, for example that one is the sprint, but nothing about the tracker or its other databases. Without the feature, nothing of
this is shown, and the columns keep their meanings for when it is switched on again. A copy of a database is in no tracker.

## GitHub repositories

An owner of a space can connect it with repositories on GitHub. A [web link](#web-links) to a pull request of such a repository then shows its
number and state, "PR #41 · open" and later "merged", and its title. Links to issues work the same way. It belongs to the feature **Product
management**, like [trackers](#trackers).

**To connect one**, open the settings of the space, and under Product management choose **Connect a repository**. Nibloft asks for:

- *The repository*: `acme/website`, or its address on github.com.
- *A fine-grained access token* for it. The link in the dialog opens GitHub's page to make one. Choose **only this repository**, with the right
  **Pull requests: Read-only**, and **Issues: Read-only** if links to issues should show their state too. Nothing else is needed.

Nibloft tries the token before it keeps it, and says what is wrong: GitHub doesn't know it, it may not read pull requests, or it isn't for this
repository. Classic tokens (`ghp_…`) are refused, as they can't be limited to reading or to one repository. GitHub has no way to
tell whether a fine-grained token can also write, so that is up to you; Nibloft only ever reads with it.

- **Who sees what.** Everybody who can read an item or a page reads the titles of the pull requests and issues linked on it, **also those of a
  private repository**. That includes guests, and people who were given only that item or page. Public pages show no web links. **Show number and state only** hides the titles from everybody, at once and also
  later. Every owner can hide them. Only the person whose token it is can show them, or an owner who enters a token of their own, as a token may
  read more than others can on GitHub. Only links that a member of the space added show a state. Members of the space can learn which
  repositories are connected; only its owners see the rest and change it.
- **How fresh it is.** GitHub is asked every three minutes what changed in the pull requests, and about linked issues every quarter of an hour. Open pages show a
  new state by themselves. After connecting, Nibloft first looks at all open pull requests and the 300 that changed last, and at older ones when a
  link leads to them.
- **The settings say** whose token it is, until when it is valid, when GitHub last answered, and what is wrong if it didn't. The owners get a
  notice a week before a token ends and when a repository can't be read any more. Links keep their last state then, and other repositories go on. **Enter a
  new token** repairs it.
- **The token is yours.** It is stored encrypted and never shown again, to nobody. It is deleted if you leave the space or your account is
  disabled or deleted; then another owner enters one. You can delete it yourself at any time in **My account › Sign-in and security**, also when you
  are no longer an owner of the space or it has the feature switched off. If another owner enters a token of their own, yours is deleted, and
  you get a notice. Whoever waits for a place in a full team counts as out of its spaces: their token is deleted, and doesn't come back by itself
  when they get a place.
- **Disconnect** deletes the token and everything that was read. The links become plain ones. On GitHub the token stays valid until you delete it there.
- **What deleting a token means.** It is deleted from the database. Its encrypted bytes can stay in the database's files for some time, and in backups
  from before. Nobody can read them without the server's secret (`APP_SECRET`). To be sure, delete the token on GitHub too.
- **After a move to a server with another `APP_SECRET`** the settings say that the token can't be read. Nothing is deleted: with the right secret it works
  again, and otherwise somebody enters a token again.

### Pull requests that name an item

List the projects that a repository has to do with under its name in the same settings, with **Add a project**. A pull request with the key of an item
of such a project is then linked with the item by itself, within a few minutes:

| Where the key is, such as `WEB-12` | Link | Status |
| --- | --- | --- |
| Name of the branch, at the start or after `/`: `web-12-login`, `ada/web-12` | yes | follows |
| Title | yes | follows |
| Title, after "refs", "part of" or "see", or one that begins with "Revert" | yes | stays |
| Description, after "fixes", "closes" or "resolves" | yes | follows |
| Description, anywhere else, such as "Refs WEB-12" | yes | stays |
| Commit messages, comments on GitHub | no | stays |

- **Everybody who can read the item then sees that there is such a pull request**, with its title unless titles are hidden. Keys of other projects do nothing,
  and neither does `UTF-8`. An item that changed its project is found by its old key too. A link you remove stays away, unless the key is taken out of the
  pull request and put in again later. Only the first 20,000 characters of a description are read for keys.
- **Copy branch name** in the menu of an item gives `web-12-fix-token-refresh`.
- **Link item › Pull request** offers the last pull requests, or takes the address of any. Members who can edit the item have it.
- **The card** of an item on a board says "#41 · open", or "1 of 2 merged" when it has several.

**The status** can follow. For each project, choose what an item is set to **when a pull request is opened**, and **when the last one is merged**:

- Items only go forward: nothing sets a finished item back, and a cancelled one stays so.
- Only a merge into the repository's default branch counts. With several pull requests, the item changes when the last open one is merged; those from forks
  aren't waited for. One that is closed without a merge changes nothing; change the status by hand then.
- Drafts move nothing until they are ready for review. A pull request from a fork moves nothing when it is opened, as anybody can open one in a public
  repository; when you merge it, the items it named before count. While it is open it holds no item back, and it isn't linked with an item that has 30 links
  or more, which leaves room for yours.
- "Revert" on GitHub changes no status, neither when that pull request is opened nor when it is merged: set the item back by hand.
- The change is made in the name of the person whose token it is, and only if they may edit the item at that moment. The item's activity says "from GitHub". A
  locked item stays as it is.
- What happened before the repository was connected or the project listed changes no status, and neither does what Nibloft only hears of more than a week later.

A renamed repository stays connected. 30 repositories at most can be connected with a space. The iPad app shows the title and state
of such links; connecting a space, the list of the last pull requests and "Copy branch name" are in the browser.

## Watching items, and what you are told

- **Assigned to you.** When somebody puts you into the column that the task list has as its assignee, you find it under
  [**Notifications**](#the-inbox) in the sidebar. An import tells you once how many items it gave you.
- **Watching.** The bell of a page or item turns watching on and off and shows who else watches. You are told about comments, and
  in a task list about changes of the status, the assignee and the due date. Several quick changes by one person are one
  notification, which comes five minutes after the first of them; your own never tell you anything. Many items changed at once
  are one notification, too.
- **Reactions.** The author of a [comment](EDITOR.md#comments) is told of the reactions to it, also without watching the page.
  All of them are one notification until it is read.
- **Watching a view.** The bell beside the names of the views watches the one that is open. You are told when an item comes into it:
  a new one that fits its filter, or one that is changed so that it fits. One that was in it already tells you nothing, nor does
  one that fits only because time passes, because another item changed or because of who edited it last, nor when an option or a
  column is deleted. An import tells you once how many of its items are in the view by then. A view that asks for "this page"
  can't be watched. **My account > Notifications** lists the views you watch.
- **Adding others.** If you may comment on a page or item, its bell lets you add people you know who can read it. They are told
  once that you did, and can stop at any time. Somebody who had stopped watches again when they are added.
- **By itself** you watch the items that you create, are assigned to, comment on or are mentioned in. **My account >
  Notifications** turns each of these off, for what happens from then on. An item you stopped watching stays that way.
- **By e-mail**, if the server can send any: the same page has a switch for each of five kinds. Items assigned to you, mentions,
  replies in threads you take part in, and reminders are on. Comments and changes of what you watch are off until you turn them on;
  new items in a view you watch, being added by somebody, and reactions to your comments on pages you watch belong to this kind
  too.

What you can't read any more isn't told, neither in Nibloft nor by e-mail or push. What a view shows is judged with the rights of the
person who watches it.

### The inbox

**Notifications** in the sidebar has all of it in one list, together with mentions, replies and reminders, grouped by page or item.

- **Open**, **Later** and **Done** are its three lists. A notification counts as read once you have seen it there. A reminder stays
  unread until it is done or put off.
- **Remind me later** puts a notification off: for an hour, until this evening, tomorrow morning or Monday morning. It is then back
  under **Open**, unread. **Bring back now** ends the wait.
- **Done** takes it off the list; **Move read ones to Done** does so for all you have read. They are kept under **Done** for a while.

On the iPad, **Notifications** has the same notifications and the same three lists, and pages, items and views have the bell. Reading,
putting off, marking as done, watching and the settings also work without a connection and are sent later. Adding other people needs the
connection.

### Push notifications on the iPad

The iPad app can show a push for the same five kinds as the e-mails. This works only if all of this is in place:

- somebody runs a **push relay** for the app ([runbook](../apps/push-relay/docs/runbook.md)): a service of its own, which passes the
  pushes on to Apple;
- the **app was built for that relay**. A build without one says "This build has no push notifications" in its settings. That is so
  for the builds in TestFlight up to now;
- the person running the Nibloft server has set `MOBILE_PUSH_RELAY_ORIGIN` to the same relay
  ([setup](../apps/server/src/mobile/push/README.md#self-hosted-setup)). It is off by default.

You then switch them on in the app, under **Settings › Notifications**: for the iPad, and for each kind. What you watch is off at first. The
switches for each kind are also in the browser, under **My account > Notifications**. A push says only what kind it is, without names,
titles or text; a tap opens the page or item in the app. Without all this, the notifications are still in the app's inbox.

## Links and the trash

A row in the trash isn't shown in the cells that link it, and its links stay as they are: once it is restored, both sides
have them again, whatever else was changed in those cells meanwhile. Two people can link rows in the same cell at the same
moment, and both links are kept.

In a column with one entry only, choosing another row replaces one in the trash too.

## Bringing keys from another tracker

New rows can keep the keys they had elsewhere, such as `WEB-7`, if you have full rights on the whole database.

- **From a CSV file**: give the file a column with the name of your ID column. Before anything is imported, Nibloft says
  how many keys it found and lists those it can't keep, with the line and the reason. Then choose whether to keep the keys
  or to give every row a new number.
- **Lines without a key** get the next numbers, after the highest key of the file.
- **A key is used once.** One that another row has or had is refused, also when that row is in the trash or deleted for
  good. Then nothing is imported until you correct the file.
- **In a column that counts by project**, each line also needs its project, and the key must begin with that project's key.
  In any other ID column, write the number, with or without the column's prefix.
- **The next number** goes on after the highest key. It never goes back: a lower key fills a gap and changes nothing else.

An import from Notion keeps its numbers by itself. In a column that you have since made to count by project, a row that
Notion sends for the first time keeps its ID if the row's project has that prefix as its key, and otherwise gets the
project's next number. If another row here has or had the ID, the import's report names it.

**Copies.** A copied row gets a new key. A copied database, or one made from a template, keeps the numbers of its rows and
goes on after them with counters of its own; keys that rows had before aren't copied.

The [API](API.md#wished-keys) and [assistants](MCP.md) can set a key for a single new row.

## Finding by key

An item with a key (`WEB-12` where an ID column counts by project, `TASK-12` where it has a prefix) is found by typing
the key, in any case:

- into search and the command palette, where it comes first (`WEB-1` also offers `WEB-10`, `WEB-11`…);
- into the address of your Nibloft, as `/item/WEB-12`. If two databases use the key, you choose the item;
- when you choose rows for a relation or link one with "@".

A key an item had before it moved to another project still finds it, for people who can read the whole database or that
former project. A key of an item you can't read, of one in the trash or of one deleted for good is "not found".

On the iPad, search, the pickers and links to `/item/WEB-12` in your pages find items by their present and earlier keys
also without a connection, in the databases that are on the iPad. From another app or a shortcut, `nibloft://item/WEB-12`
opens the item. An address that starts with `https://` opens in the browser there.

## Keys in a text

Write a key in a page, `WEB-12` and then a space, a punctuation mark or a new line, and it becomes a link that shows the
item's key, title and status. So do the keys in a text you paste. Undo, or Backspace right after it, gives you the key
back as plain text, and it stays that way. You can also find the item with "@", by its key or its title.

While somebody else's cursor is in the same paragraph, the key stays text, so that nothing they are writing is disturbed. It
becomes a link once they have left the paragraph, if you still have the page open. Otherwise it stays text: type the space
after it again, or choose the item with "@".

The link follows the item: a new title, another status or the key it gets in another project show at once. The item lists
the page under its backlinks. Keys work the same way in comments. Someone who can't read the item sees that there is a link, but not its key, title or status.
A key of no item you can read stays plain text, and so do keys in small letters and keys in code. The iPad app
shows such links the same way. In the text of a page there, a key doesn't become a link by itself: the item is offered under the key you
type or paste, if its database is on that iPad, and a tap makes the link.

## New item from anywhere

**New item** at the top of the sidebar, **Ctrl+Shift+Enter** (⌘⇧Enter on a Mac) and *New item* in the command palette
open one window for a row of any database in which you may add rows. The database used last is chosen. Title,
description, properties and files are filled in there, and **Ctrl+Enter** (⌘Enter) creates the item. With *Create
another*, the window stays open and keeps the project and the type. Quick capture stays what it is, one box to one saved
place; where that place is a database, **All fields…** carries the words over to this window.

- **Project and type** stand first where the database has such columns: those the database's [tracker](#trackers) names;
  otherwise, for the project, the relation that numbers the keys, then the column whose projects are shared, then a
  relation that layouts, options or conditions depend on; and for the type, a select column they depend on.
- **Fields** are those the page of such an item shows ([layouts, sections and conditions](#customising-the-page-of-a-row)),
  with the [options offered](#options-for-some-projects-only) for the project. Computed columns and links between rows
  (parent, blocked by…) are left to the item itself, and so are new options of a column. What you typed and no longer fits
  after a change of project or type isn't sent, and is there again when you change back.
- **Template:** of those that say nothing else about the project or type you chose, the one that presets most of them;
  the database's default if none presets any. A template for one project needs no setting: preset the project in it.
  Choosing a template yourself, or *Blank*, overrides this.
- **People** offered for a person column are those who can read the item once it is there.
- **Similar items:** while the title is typed, up to three rows of the database that you can read are named.
- **Files:** where the new item's own layout has the section [Files](#files) for it, they are listed there; otherwise they
  stand at the end of its text.
- **Nothing is lost by closing.** What is half written is kept in this browser, for each account, until it is saved or
  discarded. Chosen files are kept while the app stays open; after that the window asks for them again.

### Create item from this

Select text in a page, or open the ⋯ menu of a comment, and choose **Create item from this**. With text selected,
**Ctrl+Shift+Enter** (⌘⇧Enter) does the same. The window opens as above. Where you have not made an item before, it offers
the work items of the space's [tracker](#trackers), if there is just one.

- **What it starts with.** A selection of one line of up to 200 characters is the title; a longer one, and the text of a
  comment, is the description. Links to pages stay links; a page you can't read is a lock sign. Pictures and files of a
  comment stay with the comment.
- **A link at the place.** In a page, a link to the new item is put right after the selected text, which stays as it is; where
  somebody else is writing in that paragraph, at its end. From a comment, a reply in your name holds the link, which opens a
  resolved thread again like any reply. The link stores the id of the item alone: somebody who can't read the item learns
  nothing of it.
- **Back to the page.** The new item lists the page under [Links](#links-on-the-page-of-a-row), and the page lists the item.
- **Who can.** A link is put into the text only by those who can write it, so the entry on selected text is for them, and
  not on a locked page. Whoever may comment can use the entry of a comment.

## Customising the page of a row

The page of a row lists its properties in the order of the columns. **⋯ › Customise page** on any row changes that for
all rows of the database at once. The entry is there for people who may change the database's columns, while it isn't
locked.

- **Layouts.** *New layout for…* gives some rows a page of their own, for instance bugs and features. Choose the property that decides
  (a select, status, multi-select, relation, person or checkbox) and tick its values. The new layout starts as a copy of the open
  one, and everything below the list is about the layout that is open: its header, tabs and sections. The first layout whose rule fits
  a row is used, from top to bottom; the last, *All other items*, is for the rest and always stays. Drag a layout or use the arrows to change
  the order, and give it a name if you like. *Preview* shows what a row of that layout looks like, with one of your rows as the example.
  A layout whose column or options were deleted is marked as never used, until you give it another rule or delete it.
- **Header.** The icon stands above the title, beside it or not at all, and the cover can be left away. Up to 15 properties
  can stand **under the title**, in the order you choose, with their values to change right there. They stay in their
  section too, and are hidden in both places when a condition isn't met, or when they are empty and shown "when filled".
- **Tabs.** *Add tab* splits the page into several, for instance "Report", "Work" and "Discussion". Each has a name, a main
  column and a side column. Drag a tab by its handle or use the arrows to order them; when you delete one, its sections go to the
  tab next to it. With one tab the page has no row of tabs. A tab that has nothing to show for a row isn't offered there.
- **What stands on the page.** Besides sections with properties: the links between rows, the text of the page, its comments, the
  pages that link to it, its [activity](#activity) and its [files](#files), which you add with *Add something else…*. Choose the tab and the column of each, or take it off the page. The text always stays: it can go to
  another tab, and has no condition. The comments are in the panel beside the page in any case.
- **A view of a database.** *Add something else… › View of a database…* puts a table, board, list or any other view on the page: on the page
  of a project, for example, the items of that project. Choose the database and one of its views, or a new view for this place. *Shows* says
  which rows: those with this page in one of their relations, or all. The same section shows the items of the next project on
  the next project's page. Rows are opened, changed and added there as in a linked view, and a new one belongs to the project from the
  start. Filters, sorting and columns are set on the page. A new view is changed only there; one of the database's own views is changed in both places,
  and so is that of a layout you made as a copy: take the section out there and add it anew for a view of its own.
  A long view has a limited height; *Open in full* shows all of it. Whoever can't open the database sees nothing of the section, and no tab that holds nothing else.
  In print, all rows are on paper. Public pages and row templates don't show such sections.
  The iPad app shows the same rows, also without a connection once the database is on the iPad. Rows are opened, changed, moved and added there; the
  view's filters, sorting and columns are set in a browser.
- **Side column.** Sections, and the links between rows, can stand beside the text: drag a section there or choose the
  column in its settings. In a narrow window and on a phone the side column comes below the main one, and in print after it.
- **Order and sections.** Drag a property by its handle, or focus the handle and press the arrow keys; on a phone, tap
  the property and use *Move up*, *Move down* or *Section*. A section has a name, can start folded, and can be deleted: its
  properties then move to "More".
- **Always, when filled, never.** Each property in a section is shown always, only with a value, or never.
- **One condition.** A property or a section can be shown only when another property has one of the values you tick, for
  instance "when Project is Web". The other property is a select, status, multi-select, relation, person or checkbox and
  has no condition itself. If something differs from project to project, give the property the condition. If it differs
  by type, make a layout for the type, or put the properties into a section and give the section the condition. The condition of
  a property holds in every layout.
- **"More"** is the last section. It holds every property that is in no section and not under the title, and new columns.
- **Links** between rows aren't among the properties: they have a section of their own, on any tab and in either column. A
  condition can still ask about them.
- Files, notebooks and whiteboards have no header like this: there the properties under the title and the side column stand in
  the page details. With tabs, their content fills the tab with the text, and the other sections of that tab are in the details.
- The button says how many items a change is for. **Back to standard** removes the arrangement and keeps all values.

The address of a page says which tab is open, so a link you copy opens it. Otherwise the page opens on the tab you last chose
in that database, in this browser. A link to a comment, a to-do or a place in the text opens the tab with the text. Printing puts
all tabs on paper, one after the other, each under its name, with every property that is shown, also in folded sections. Comments that are
open are printed where the layout has them; resolved comments, the activity and the list of files are not.

**Under a public link** the page of an item looks as its layout says, with the header, the tabs and the side column, as far as it is public:
visitors see the text and the properties that the published views show. They never see comments, activity, files, links to other items,
backlinks or views of other databases, and nothing tells them that there are any. A tab with nothing for them isn't offered. Files,
notebooks and whiteboards show their sections one after the other above their content.

**Templates and layouts.** A template fills a new row in, and its type decides how the page looks: a row made from the template "Bug"
has the page of bugs because the template sets the type to Bug. Change the type and the page follows at once, for everybody who
can open the database and has the page open. Nothing you are typing is lost: the page waits until you leave the field. The open tab stays if the other layout has one
with the same name; otherwise the tab with the text opens.

On the page, a line such as "2 hidden properties · show" opens what is hidden, for this visit. When the value that
decides changes, the page follows at once, also when somebody else changes it. A field that you are editing stays until
you leave it.

Hidden is not deleted: the value stays, and views can filter and sort by it. It is not secret either: whoever can open
the row can show it. On **public pages**, what a condition or "never" hides isn't sent. A link to views sends a property
with a condition on the pages of the rows that meet it, unless somebody hid the column in the view by hand. What is hidden still
decides which rows a public view shows and in what order, but not as a group heading.

When a property gets a condition, it is also hidden in all tables, boards and other views, except in those filtered to
the values of its condition. Before you save, the dialog says in how many views it is hidden and in how many it stays.
"Filtered" means a filter that leaves only such rows, at the time the arrangement is saved. Show or hide the column in a
view yourself, and it stays that way there, whatever is changed in the arrangement later. The form of a button that adds
a row, and the values for quick capture, leave out what the new row wouldn't show.

The iPad app shows the pages the same way, also without a connection. There a folded section stays folded on that iPad, for
all rows of the database, as it does in a browser. **Customise page** is in the menu beside *Properties* there, and changes the same
as in a browser: *Layouts* and *Header* open screens of their own, and the list below has the tabs with their two columns, the sections
and the properties. It starts with the layout of the row you opened it from; to arrange another one, choose it under *Layouts*. Touch and
hold a handle to drag a property, section or tab, or tap it to choose the place; with VoiceOver, use the actions *Move up*, *Move down*
and *Move to…*; with a keyboard, open a property, section or tab and press the arrow keys. Sections of plugins, which the iPad can't show yet, are in the
list with a note. They stay as they are, and are added, moved and removed in a browser. A
*View of a database* shows one of the views the database has; a new view that belongs to the section alone is added in a browser. There is
no *Preview* on the iPad.

A change made without a connection shows at once on that iPad, and is sent later. Tables hide the columns with new
conditions once it is. If somebody else changed the arrangement before that, or the change can't be saved for another
reason, it waits in "Not sent": **Compare and choose** shows your arrangement and the present one, and you use yours,
change it first, or keep what is there.

A copied database has the arrangement too. If two people change the arrangement at the same time, the second one is asked
whether to load the other's or to replace it.

## Activity

The page of an item says at its end what happened to it: "Anna changed Status from Todo to In progress", "Automation “Sprint
planning” set Sprint to Sprint 13", "Ben imported this item", "Clara moved this item to the trash". The newest five stand there, **Show more**
opens the others. *All*, *Changes* and *Comments* choose what is listed.

- Several properties changed at once are one entry. It says how it was done if that wasn't in the browser: on the iPad, by a button,
  with an API token, by an automation.
- Of texts over 1,000 characters, the list says that they changed, by whom and when. Edits of the page's text are one line for each
  person and hour; what was changed is in the version history.
- Comments are listed with their beginning. Click one to open it.
- Everybody sees only what they may see: no items they can't open, no columns they don't get. Who can open an item because of its
  project sees what happened since it came there. Nothing says that something was left out.
- In **Customise page** the section can go to another place or tab, or be taken off the page. A page that is arranged already gets it
  when somebody adds it there: *Add something else…* › *Activity*.
- Changes are on record since version 0.5.0. For older items the list says at the end that there is no
  record of what happened before; their comments and versions of the text are there. If your space keeps
  history for a limited time, older entries go as well.
- The iPad app shows the same list. Without a connection, it shows the entries it loaded last, and says from when they are.
- It isn't printed with the item. Public pages never show it.

## Files

The page of an item can list the files attached to it: name, size, who added it and when. In **Customise page**, choose *Add
something else…* › *Files* in the column where the list shall stand, or give it a tab of its own.

- **Add** files with *Add a file*, drop them on the list, or paste them. In a tab without the text, what you paste goes to the list
  wherever you clicked on the page; elsewhere click the list first. You can go to another tab while files are being sent.
- Click a picture to see it large, with the arrows for the next one. Other files open in the reader, and the button beside each
  file downloads it. Its menu renames or deletes it.
- The list also has the files that are in the text of the page, marked **in the text**. Deleting one asks first, because it would be
  missing in the text; so does deleting one that the text of another page shows. Any earlier version or other page that still shows it loses it too, and a deleted file can't be brought back. A new name is for
  the list and for downloads: a file in the text keeps the name that is written there.
- Not in the list: the cover, the PDF of a File page, and files of a *File* column, also after they were taken out of it. They have
  their own places.
- Who can open the page sees its list, and who can edit the page can change it, also with this one item and nothing else of the
  database. On a locked page nobody changes the files.
- **On the iPad** the section shows the same list, also without a connection for items that were open there. Add files from Photos,
  with the camera, from the Files app or by dragging them onto the section; tap one to look at it. What is added, renamed or deleted
  without a connection shows at once and is sent later. If a text shows a file that was deleted that way, it stays, and *Changes not
  sent* asks whether it may go all the same. The mark *in the text* is as of the last time the list was read.
- It isn't printed with the item. Public pages never show it.

## Options for some projects only

An option of a select, multi-select or status column can be offered in some rows only, so that each project has statuses
of its own in one database. Open the column's menu and choose under **Offered depending on** the column that decides, for
instance Project. Each option then has a line **Offered for: all**; click it and tick the projects. The deciding column is a
select, status, multi-select, relation, person or checkbox.

- **In a row** you choose among what is offered for its project, and the options offered for all.
- **A board or filter menu** in a view filtered to exactly these projects, one or several, shows what they offer. Over all
  projects, or with a filter on a title, all are there.
- **Offered, not forbidden.** A row keeps the option it has. Move an item from Web to App, and it keeps its status, marked "not
  offered for App"; App's board shows it in a column of its own as long as a card is in it. Imports, automations, the API and
  assistants can set any option.
- **A new option** that you type on an item of App is offered for App, once the column has such limits; *Create … for all* is
  below it. If the name exists for another project, you can offer that one here too, or make a second one.
- **Equal names** are fine: where both "Done" are listed together, each says what it is for.
- **New rows** start with the first option offered of the category "To do", if the status column has such limits. A
  status from a template, a form or a board column goes first.

If you delete a project, its options are offered for "No project", that is nowhere, until you click that away or choose others.
If you delete the deciding column, or give it a type that can't decide, the options are offered everywhere again; Nibloft first
says how many that concerns. People who couldn't see an option, because it was only for a project they can't open, still
don't see it. If the project is deleted for good as well, only the owners of the space see it, until they change or delete
it. A copy of the database has only the options that whoever copies it can see. If the deciding column has limited options itself, options that depended on those take over their limits. Choosing another deciding column removes the limits, after a
question.

This is no protection: whoever can open the column's menu sees the options and what they are offered for, except for projects they can't
open. Public pages show the options of the filtered project, and never what an option is offered for.

The iPad app offers the same options as the web, also without a connection: in cells and on an item's page, in filters, and as
columns of a board. If you change an item's project there, the options of the new one are offered at once. You set what an option
is offered for in the column's settings, under the option. If somebody else changed the options before yours were sent, the iPad
shows both versions under "Changes not sent".

## Boards by relation

A board can have the rows of another database as columns: a board of tasks by **Sprint**, by **Project**, or by **Parent
item**. "Group by" in the same menu does it for the rows of columns across the board, so a board can show sprints side by
side and projects below each other.

- **Empty columns.** Sprint 13 is a column before it has a card, so cards can be dragged into it. A sprint somebody adds,
  renames or puts in the trash shows on every open board without a reload.
- **Which columns**, in the **Group** menu under "Columns shown": **All, empty ones too**, **Only with cards**, or
  **Matching a filter** on the related database, such as the sprints whose State is Open. With a filter,
  cards of the other sprints are in no column; a line below the board says how many. Rows of columns have the same choice.
  A board you group by another database starts with all; by a relation of the database to itself (parents) with those
  that have cards, since any row could be a parent.
- **A board from before this choice** keeps the columns it had, those with cards. To see the empty ones, open its
  **Group** menu and choose **All, empty ones too** under "Columns shown".
- **Order**: that of the rows in their own database, sorted by hand there. Columns moved by hand on the board keep their
  place, and the others follow. 100 are shown at first, and the rest with **Show more columns**; those that have cards
  are there from the start, in the same order.
- **Dragging a card** links it to the row of the new column instead of the one it leaves; if it has several, the others
  stay. Dropped in "No sprint" it loses only that one. Dragged to another column and another row of columns at once, it
  changes both or, if one is refused, neither. **Move to…** on the card does the same without dragging, also on a phone or
  with the keyboard (Tab to the card).
- Cards within a column can be put in [order by hand](#order-by-hand), also where you can't change the link.
- A card with several sprints is in the column of each.
- **+ New** in a column links the new card to that row, and to that of the row of columns.
- What is refused in a cell is refused on the board, with the same words, and the card goes back: a row inside its own
  sub-items, for instance. Where you can't change the link at all, cards can't be dragged to
  another column.
- A row you can't read is no column, and nothing tells you of it: a card that has only such a sprint is under "No
  sprint", like one without. A sprint in the trash counts the same way, until it is restored.
- A **public page** shows the columns that have cards. If its link doesn't show the related database, all cards are in one
  column without a value, and a filter on the columns that can't be applied shows none.
- Tables, lists and galleries grouped by a relation show the groups that have rows, ordered by title.
- **On the iPad** it is the same board: the empty columns, the choice of columns under **Group by** in the view's settings,
  and dragging a card with touch and hold, also between columns without a connection. The iPad asks the server for the
  empty columns and keeps the last answer. On a board it has never asked for, it shows the columns with cards while there
  is no connection, and a line says that the others need one.

## Order by hand

Rows can be put in order by hand: cards within a column of a board, lines within a group of a list, rows of a table, also
of a grouped one. So a backlog can be ranked, with the most important card at the top.

- **One order for the whole database.** Every view without a sort shows it: put a card above another one on the board, and
  it is above it in the table, in the list, in the gallery and on a public page too.
- **Dragging** shows a blue line where the card will land. Long columns scroll while you drag near the edge. Dropped in
  another column, a card changes column and place at once, or neither if one is refused.
- **Without a pointer**: the button on a card or line has **Move to the top**, **Move up**, **Move down** and **Move to the
  bottom**, above the columns it can go to; on phones it is always there. In a table they are in the menu of ⋮⋮. With the
  keyboard, **Alt** with **↑** or **↓** moves the focused card or line by one.
- **Sorted views** keep their sort. The board, the list or the grouped table says "Sorted by Priority", and people who may
  change the view get **Order by hand** beside it, which removes the sort. A card dropped in a sorted view changes its
  column only, and a message says so.
- **Who may**: people who can edit the whole database. A row that is locked on its own can be put in another place, but
  its cells, and so its column, stay.
- The calendar and the timeline place rows by date, and the gallery shows the order without dragging.
- **On the iPad**, touch and hold a card and drag it; in tables and lists, drag the row by the handle at its start. The ⋯
  menu of a card or row has the four moves, and so do the actions of VoiceOver, which says the new place. In a table, **Alt**
  with **↑** or **↓** on a hardware keyboard moves the row of the selected cell. In the gallery the menu has them too.

**What a drop means.** A row is put directly beside one that you see: right after the one above the line, or right before
the first one of the group if the line is at the top. "First" is therefore first among the rows of that group as you see
them, not first in the database: rows of other groups, or that a filter hides, which come earlier in the one order stay
where they are.
Since the row lands directly beside the other, nothing else is between them, and so it is there in every view without a
sort, filtered or grouped or not, for everybody. In an empty column there is no row to go by: the card keeps the place it
had. **Move to…** another column keeps it too.

Two people can order the same column at once: each change is made on the order as it then is, and both screens show the
result without a reload. If the row beside yours has gone to another column meanwhile, yours still goes beside it in the
one order. If it is in the trash, nothing changes, the column neither, and a message says that it is no longer there.
Changes made offline are sent in their order; if the row beside is gone by then, the change of the column is kept and only
the place is dropped.

Sub-items in a table are ordered under their parent. A parent that a filter hides, and that is shown for its sub-items, is
where the first of them is, and can't be moved in that view.

## Changing many rows at once

Select rows in a table, a list or on a board, and a bar at the lower edge of the view says what can be done with them.

- **Selecting.** Each row, line and card has a box; on a board it shows when you point at the card, and always on a touch screen. **Shift** with
  a click takes all between the last one and this one. **Select all … shown** takes every row of the view, also those further
  down, but not those in a group or under a parent that is folded. Only rows that you may change can be selected.
- **With the keyboard:** go to the box of a row, **Space** selects it, **Shift** and **Space** all up to it, **Enter** goes to the bar and
  **Escape** ends the selection and goes back to the box.
- **Status**, **Assignee** and **Other property** give all of them one value, or empty the cells. That works for properties with one value: text,
  numbers, dates, select, status, checkbox, web address, e-mail, phone, and people if the property takes one person. Nothing changes
  before you press the button that says how many rows it is for.
- **The result** says how many rows changed, and names those that were left as they were and why, such as a locked one.
- **If the connection breaks**, **Try again** does the rest. What was done already isn't done twice.
- **Automations** run for each row that changes, also if the server is restarted meanwhile. With more than 100 rows, this is said
  before you start.
- Everybody concerned gets **one notification** for all of it, not one for each item. Each item has its own line in the activity.
- **Duplicate** and **Move to trash** are in the same bar.

If some of the rows are in a project that doesn't offer the option you choose, the panel says how many.

## Favorite views

A saved view of a database can be a favorite of yours: open it, click its name again and choose **Add to favorites**. It
then stands in the sidebar under **Favorites**, below your favorite pages, with the name of its database. Choosing it opens
the database with that view.

- **Yours alone.** Nobody sees what you mark. Whoever may open a view may mark it, also who may only read.
- **Order.** Drag the views among themselves, or use **Move up** and **Move down** in the menu of a row, which works with
  the keyboard and on a touch screen. The same menu removes it.
- **Linked views** can be favorites too: choosing one opens the page it is on and goes to it. Views inside a synced block
  and in a section of a page layout can't be marked.
- **It follows the view.** A new name or another kind shows at once, in your other open tabs too. When you can't open the
  view any more, or its database is in the trash, it is left out, and it is back when you can again. A deleted view is
  gone for good.
- The address `…?view=<id>` opens a database with one of its views. An address that names a view it doesn't have, or one
  you can't open, shows the first view.
- Favorites are not copied with a page and are in no ZIP export or account archive. A backup of the instance has them.

## Database evaluation

`@nibloft/shared` exports `evaluateDatabaseRows` for one database at a time. Supply the ordered property definitions,
rows with titles and raw cells, and a resolver for related database schemas and their permitted rows. The environment
also supplies person names, the locale, effective time zone, a clock, and a case-insensitive lookup for available
formula functions. The evaluator uses the supplied named zone, ISO week numbering and day-first slash dates.
The server supplies its own time zone. Database views apply account date order and instance week start separately.

The resolver attaches a label to a visible row. Its raw cells may be available separately. A genuinely empty value
participates in the normal empty-cell rules. A redacted row is excluded from a relation. A redacted cell on a
visible row is read as empty. Unavailable data means the caller has yet to load a dependency. Cells that need such
data carry an `unavailable` marker. An unavailable plugin function gives the usual formula error and an
`unknown-function` marker. A caller with cached server results can use those markers to decide when to show a stale
value.

Rollups run before local formulas. Related formulas use the target row's raw values with one level of relation
access, as in the server. `snapshotDatabaseEvaluation` records dependency reads and `updateDatabaseEvaluation`
uses changed database, row and optional property IDs to update those results. Supply both raw writes for a twin
edit and a whole-row change for an insertion, removal, or change in row access. The snapshot takes a single
clock reading. An update starts a fresh snapshot after changes to root column definitions, locale, time zone,
function or person resolver identity, or a clock reading used by the last snapshot.

For other changes that affect evaluation, bump the required `contextRevision` when passing updated inputs. This
covers related schema, access and data changes that are absent from the edit list, as well as function or person
data behind the same resolver. The evaluator invalidates these inputs only when the caller bumps the revision.
Keep it stable for changes represented in the row edit list. A formula that reads nested relation labels can
depend on a whole relation column. One edit to that column can cost about as much as taking a snapshot.

`DATABASE_EVALUATOR_REVISION` identifies the result semantics. Bump it when changing coercion, formula or rollup
results, dependency or error behavior, date interpretation, or the meaning of the incomplete markers. This lets a
replica compare its evaluator with the revision of cached server results. The server exports the revision. The database replica item will carry it in the mobile projection. When adding or re-capturing golden outputs, append their checksums under the new
revision in the shared package's fixture test.

### Regular expressions in formulas

`test`, `match`, `replaceRegex` and `replaceAllRegex` take regular expressions with JavaScript's syntax and results, as
without its `u` flag: groups, named groups, references, looking ahead and behind, and `(?i:…)` to ignore case. They are
matched by `packages/shared/src/formula-pattern.ts` and never by the engine of the browser, the server or the iPad, so
that a formula gives the same result everywhere and no pattern can hold up the server. A pattern has at most 200
characters, a text at most 5,000.

The work for a text is in proportion to its length and the size of the pattern, and is taken from the cell's allowance
(below): 10 million units for all patterns of a cell together, 2 million for one use of a pattern. That is enough for a hundred usual patterns on texts of 5,000
characters, or for one on the titles of several thousand related pages. These patterns can go over it:

- a group repeated hundreds of times, such as `(\d\d,){500}` (a single character can be repeated any number of times);
- a reference to a group that could be almost any part of the text, on long texts. Removing duplicates from a list is
  the usual case: `([^,]+), (?=.*\1)` works on a list of tags of about 1,500 characters, `([^,]+),\s*\1` on any,
  `\b(\w+)\b,?\s*(?=.*\b\1\b)` on about 2,400, and `(.+) \1`, where the group could be anything, on about 450. For
  lists, `unique(split(prop("Tags"), ", "))` has no such limit. References to a word or a quotation mark right after it,
  such as `\b(\w+) \1\b`, are fine;
- on long texts, groups inside what looks ahead when the replacement uses them.

### What a formula may compute

One thread serves everybody, so each formula cell has an allowance (`packages/shared/src/formula-work.ts`): 30 million
units for everything it does, of which regular expressions can take 10 million. Each step, each item of a list, each
comparison of a sort and each character of a text takes some; a unit is about a nanosecond on a server. Units are counted
from the formula and its values only, never from time, from other cells or from what was computed before. A cell therefore
has the same result on the server, in the browser and on the iPad, whatever the other rows of its table. A cell that goes
over the allowance shows an error. A column that a formula reads has an allowance of its own.

These take, in millions of units, for a cell with as many related pages:

| Formula | 500 pages | 2,000 | 5,000 |
| --- | --- | --- | --- |
| Total of price times hours | 0.2 | 0.7 | 1.8 |
| Number of overdue tasks | 1.2 | 2.0 | 3.6 |
| Report: open tasks, sorted by date, a line for each | 1.6 | 3.8 | 8.2 |
| Tasks whose description, of 400 characters, has a word | 0.7 | 2.9 | 7.3 |
| Dates of all tasks, written out | 2.0 | 5.1 | 11.3 |
| Hours of each of 12 people, by going through the list for each | 1.8 | 7.1 | 17.7 |

Formulas that go through the whole list for each of its items take the square of its length:

| Formula | 100 pages | 200 | 300 |
| --- | --- | --- | --- |
| Items that occur more than once, comparing every item with every other | 1.9 | 7.7 | 17.2 |
| Running total by date | 4.5 | 16.3 | over |

For duplicates, `unique()` does it in one pass.

Units and prices were set by measuring. A cell that uses up its allowance takes, on a development Mac: 98 ms going through
all related pages for each of them, 76 ms writing numbers as text, 69 ms reading numbers from texts, 59 ms looking for long
texts, 48 ms sorting texts, 44 ms joining lists, and 30 ms or less with everything else, regular expressions included.
Change the allowance, a price or how work is counted only together with `DATABASE_EVALUATOR_REVISION`: they decide which
cells show an error.

### Large tables

The allowance bounds a cell, not a table: 10,000 rows of the costliest formulas are minutes of work. All reads that compute
formulas therefore go through one queue (`apps/server/src/formula-turns.ts`), which leaves time for other requests:

- A read runs at once when nothing waits. Most tables are done after that, as if there were no queue.
- A read whose formulas take more than 0.4 seconds gives way, then runs again from its start. It takes over what it has
  computed for rows, linked rows and columns that are still the same. Each run reads the database without a pause, so an
  answer never mixes values from before and after a change. All runs of a read have the same `now()`.
- Reads that have just come go first, with a short run. A read that needed more goes on when none is waiting, and at the
  latest after four turns of new ones. After a new read the queue waits 25 ms before it goes back to a long one: a page or
  an iPad that asks for one database after the other is back by then.
- Both kinds take turns by person, and by public link whoever opens it. In a turn, other new reads of the same person follow
  while they are quick, as when a page shows many databases. Of a person's own new reads, the last and the first one that
  came go in turn, so that a table just opened doesn't wait for all those before it. Long reads are finished one by one.
- Visitors who ask for the same page of a public link while it is computed share the result.
- A person or a link can have 100 reads waiting; further ones get `429 too_many_requests` with `Retry-After`. The answer to
  a change that is saved is never refused for that.
- The pictures and files of a public link don't wait in the queue: they are looked up in what the link shows, which is
  computed once for all of them, and kept until something changes. Whether the link still opens is checked for each file.
- A read ends after 2,000 runs, or when all it had computed was of no use 20 times because columns kept changing. Tables
  then open with a message in place of their formulas, so that these can be changed; other reads get `503 try_again`.
- When the server stops, waiting reads end with `503 try_again`.

A route reads formulas through `app.reads` (`apps/server/src/database-reads.ts`): `member(req, access, read)` for someone
with an account, `visitor(req, token, same, access, read)` for a public link. Before every run the session, token or device
and the account are checked, then `access`, whose result `read` gets: checks belong there, and nowhere before it. `read`
must be synchronous and may run several times: anything it writes belongs in a transaction inside it, and limits that count
requests are applied before it, or only `if (!startedOver())`. Take the time from `turnNow()`. In the tests, computing
formulas outside of it is an error, so a route that calls `loadDatabase` or `enrichRows` directly is noticed.

The web app asks a server that answers `429` or `503` three more times, each time later and never before `Retry-After`. It
then shows the server's message with a button to try again (`apps/web/src/lib/busy-read.ts`). A table already on screen
stays.

Formulas that give more than 30 million characters together show a message instead of their results, in all rows of that
answer. What would filter or sort by them, such as a query or the export of a view, is refused instead
(`422 formulas_too_long`). Sorting reads the first 1,000 characters of a text.

Not in the queue: the formulas in the steps of a button or an automation, which belong to the change the steps make. All of
one press or run have an allowance together, linked pages with formulas included (`RUN_FORMULA_WORK` in
`apps/server/src/buttons.ts`): 400 million units for all steps, worked out before the first one changes anything, and 600
million while the steps run, since they change what the formulas read. Beyond, the button is refused with a message, and an
automation stops and shows it as its last error. Twenty steps that each go through 2,000 linked pages with everyday
formulas (overdue, days left, totals, a list of labels) take up to about 130 million. Days whose time difference several
cells look up count once here, since the calendar keeps them; the allowance of a cell counts them each time, so that its
result never depends on other cells.

Measured on an Apple M3 Pro, in processor time: costly formulas are refused after 0.3 s, and those of a press that takes
all of both allowances hold the server for about 0.7 s. Reading the linked pages comes on top, about 0.07 s for 2,000 of
them, once per step. On the web, other requests are answered between the steps; an automation, or a button pressed on the
iPad, runs all its steps at once: 1.4 to 2 s for twenty steps with 2,000 linked pages each.

### Filtering by a formula without a value

An ordinary error, such as a date calculated from an empty one, counts as a cell without a value: "is empty" and "is not"
let its row through. An error that comes from a limit (too much work, a pattern that is too complex, a text that is too
long) says nothing about the row, so its result has `limit: true`. Formulas and rollups that read such a cell are in the
same error, whatever they do with it. Where rows leave the server (public links, `/query`, exports of a view, view
membership for the iPad), a condition on such a cell lets no row through; under "or", another condition still can. In the
app itself the row stays on screen, with the message in its cell.

### Loading

The server still loads rows and schemas, checks access, filters relation IDs and labels, looks up users, manages
plugin registration, and assembles responses. The evaluator reads the projection the caller supplies.
