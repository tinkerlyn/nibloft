# The shared formats of the tracker work

**Work in progress: filled in as the packages land.** Nibloft is getting what a tracker for projects needs: keys such as
`WEB-12`, page layouts, links between items, an activity list, projects shared on their own. That is built in many
packages, several of which change the same format. This page fixes those formats before anything is built on them.
**Nothing here is in use yet**, unless a section says so. Merged so far: C1.1, C1.2, C1.3, C1.6, C2.1, C2.2, C9.1, C10.1, C18.7, C21, C22, C24.1, C28.1, C28.2, E1, E2, P1.1, P11.1.

Codes such as C20 are the names of packages in the plan for this work, which isn't part of the repository. A
**Decision** is a point the plan left open, or where the code or a limit speaks against the plan; the reason stands
with it. A package that has to deviate changes this page in the same pull request.

- [Rules for all of them](#rules-for-all-of-them)
- [Meanings of columns](#meanings-of-columns)
- [Task databases](#task-databases)
- [Trackers](#trackers), and [setting one up](#setting-up-a-tracker)
- [GitHub repositories](#github-repositories)
- [Pull requests and items](#pull-requests-and-items)
- [Options for some rows only](#options-for-some-rows-only)
- [The presentation document](#the-presentation-document)
- [Row keys](#row-keys)
- [The change record and events](#the-change-record-and-events)
- [Writing a handler](#writing-a-handler), also [of a feature for spaces](#handlers-of-a-feature-for-spaces)
- [The filter tree](#the-filter-tree)
- [Device frames and commands](#device-frames-and-commands)
- [Access to rows](#access-to-rows)
- [Order of changes](#order-of-changes)

## Rules for all of them

| Format | Types and schemas | Stored in |
| --- | --- | --- |
| Meanings of columns | `@nibloft/shared/property-meanings` | the column's settings, `database_properties.config` |
| Trackers | `@nibloft/shared/trackers` | tables `trackers` and `tracker_databases` (E2) |
| Options for some rows only | `packages/shared/src/when-schema.ts`, `offered-options.ts` | the option, in the column's settings |
| Presentation document | `@nibloft/shared/presentation` | table `database_presentations` |
| Row keys | `@nibloft/shared/row-keys` | tables `id_counters` and `item_keys` (C1.1) |
| Change record and events | `@nibloft/shared/row-events` | tables `row_changes` (C9.1), `events` and `event_deliveries` (C22) |
| Filter tree | `@nibloft/shared/filter-tree` | the view's settings, `database_views.config` |

- **An unknown field is refused, not dropped.** A field that is silently dropped is lost at the next save. The one
  exception, sections of an unknown kind, is kept whole.
- **What isn't set is absent.** The stored forms have no default values and are not transformed, so reading and writing
  a value gives the same value.
- **A schema checks the form only.** Whether an id exists, fits and may be read by this person is checked by the
  server, at each use and not only when it is saved.
- **Not in the package's main entry.** Schemas are built when a file is loaded, so exporting them from `index.ts`
  would add them to what the web app loads at the start. Import them from the entries above; on the iPad through
  `apps/mobile/src/reuse/`. A package that needs one at the start says in its pull request what it costs.
- **None of these files loads `views.ts` or `databases.ts`**, because those two will import them (exact filters, meanings,
  keys). The other way round the package would fail to load; `test/import-order.test.ts` watches it. What `views.ts` and
  `filter-tree.ts` both need while loading is in `filter-operators.ts`, which imports nothing. For a constant such as
  `THIS_PAGE` import that file: it doesn't bring the schemas with it.
- **Backups.** A backup of the instance is the whole database file, so it contains everything here. Space backups and
  ZIP exports carry content only: the package that adds a format names it in [SCOPED-BACKUPS.md](SCOPED-BACKUPS.md) as
  missing there.

## Meanings of columns

**For.** Nibloft knows that a column *is* the assignee or the project, whatever its name.

**Shape.** Fields in the column's settings (`propertyConfigSchema` in `databases.ts`), beside `role` and
`twinPropertyId`, which exist already:

```
numberBy?  { relationPropertyId, keyPropertyId, prefix? }   ID column: each project counts for itself
single?    true                                             relation, person: one entry only
role?      parent | children | blocks | blockedBy | duplicates | duplicatedBy | related
meaning?   [ "task.status", "tracker.sprint", … ]           1 to 8, from COLUMN_MEANINGS

on an option of a select, multi-select or status column:
group?     backlog | todo | in_progress | done | cancelled  status only
when?      { propertyId, isAnyOf }                          "offered for" (C21), the form of the presentation document
```

`COLUMN_MEANINGS` names every meaning with the column types it fits and whether it needs `single`. `LINK_ROLES` is
the rule table of link kinds:

| Kind | Columns | Loops | Limit |
| --- | --- | --- | --- |
| Sub-items: `parent` / `children` | two | refused | one parent |
| Dependencies: `blockedBy` / `blocks` | two | refused | none |
| Duplicates: `duplicates` / `duplicatedBy` | two | refused | one original |
| Related: `related` | one, its own other side | allowed; a link to itself is refused | none |

**Rules**

- On a column that exists, `numberBy`, `single` and `meaning` are changed in one way:
  `PUT /api/databases/:id/properties/:propertyId/meaning` and a device command with the same body
  (`setPropertyMeaningInput`: absent = unchanged; `null`, `false` or `[]` = taken away). Existing rows are checked first.
  Switching `single` on while rows have several entries is refused with 409 `several_entries` and the list of those rows
  (`SeveralEntries`), those in the trash and the row templates included, because they can come back. With
  `keep: "first"` in the same body, each of them keeps its first entry.
  In an ordinary change of a column the server puts the stored values back, and in a new column it leaves them out, as
  it does today with `role` and `twinPropertyId`.
- **`role` is set by the structure route only** (C2.1): `PUT /api/databases/:id/structure` with `setStructureInput` of
  `@nibloft/shared/link-kinds` switches each kind on and off and adopts a column (`adopt: { propertyId, role }`). A role
  comes with an other side and with links that keep the rules, which one column's settings can't give. The route for
  meanings makes no columns and refuses `role`. The three meanings of a [task list](#task-databases) also have a route that
  sets them together, by the same function.
- **Adopting completes and never decides.** The column must be a relation of the database to itself, without a role or a
  meaning, its other side too. Links missing on one side are written, also in the trash. If a rule is broken, 409
  `links_conflict` names the rows (`LinkConflicts`) and nothing changes. Only an entry in the trash gives way, to a live
  one where one is allowed. A row template links to rows, and no row links back to it, whichever way the link is written
  (`syncTwin`). `single` leaves an adopted column: the kind says how many entries it takes.
- **`related` is its own other side**: `twinPropertyId` is the column's own id, so `syncTwin` keeps both rows with no
  case of its own. Code that reads "the other column" must expect the same one.
- **An import that is repeated goes through `fitLinks`** (Notion): a missing related link is no removal, because elsewhere
  it may stand on one row only; a new link that breaks a rule is left out and noted, and the row's other links stay.
- **The links of a row's page have one shape** (C2.2): `LinkedRow` of `@nibloft/shared/link-kinds`, made by `linkedRowOf`
  from the columns the reader is sent. The answer that opens a row has them beside it (`links`, a `RowLinks`), and
  `rows/search` gives the same shape when it is asked for a cell (`row`, `column`). `linkGroups` puts them in the order of
  the section. Rows that the reader can't read are in neither, and no number tells of them. The device's answers have
  neither; the iPad makes the same from its copy (C2.4: `readLinkGroups` in `database/model/links.ts`).
- **"New item" is an ordinary new row** (C2.2) with the link written from its own side (`newLinkedValues`): one operation,
  so a refused link leaves no row. It takes over the project that an ID column counts by (`numberBy`), and no other cell.
  On the iPad it is one `row.create` with the same cells, also offline.
- **Kinds are switched on and off by the route only** (C2.4), which devices have too (`operations.database.structure`). It
  isn't a command: it writes the links of all rows, also of templates and of rows in the trash, which no device has.
- **Every write asks one function**, `checkRoleLinks`, which follows the rule table. It looks for a circle in the links
  as they will be once both sides are written.
- They are read in one way: `rolesOf(database)` (C20) checks type, database, space and the ids inside at each use. A
  meaning that no longer fits counts as missing, and its feature pauses with a message.
- A meaning exists at most once per database: giving it to a second column is refused
  with 409 `meaning_taken`, and two columns that have it anyway both count as missing (`twice`). Changing a column's
  type ends its meanings and `single`. If it was one of a [tracker](#trackers), the tracker remembers what the column was called.
- `holdsOne(column)` says whether a cell takes one entry, by `single` or by the kind of link. Ask it, not `single`.
- **One entry only means one, from both sides.** Where the other side holds one entry, `syncTwin` replaces it and takes
  the row out of the former project's list, in the same transaction, also when that project is in the trash.
- **A copy takes nothing away.** A duplicated project, and one made from a row template, starts without the items of the
  original (`listsOfOwnedRows`): an item has one project, so it would leave the original otherwise.
- **Which column gives access is not a meaning.** It has a table of its own (C28.1), because settings travel with
  copies and imports, and a right must not.

**Decisions**

- *The columns of duplicates are called "Duplicate of" and "Duplicated by".* "Duplicates" alone doesn't say which of the
  two rows is the original.
- *A two-way column that becomes "Related" leaves its former other side behind*, as an ordinary one-way column with its
  links. Deleting it would take something away that nobody asked for.
- *Two projects on one item.* The plan says both that such a write is refused from both sides and that adding from the
  project's side moves the item. So: two entries written to the item's own cell are refused; adding the item to a
  second project's list moves it.
- *`single` is `true` or absent.* `parent` and `duplicates` have their limit from the rule table and don't store
  `single`, so the two can't contradict each other.
- *The command is called `property.setMeaning`*; the plan gives it no name.
- *`number.key` is set by the server only*, on the key column, in the same transaction as `numberBy`. It needs the
  right to change the structure of both databases. Somebody who sends it alone is refused. It goes when the last ID
  column that uses it is switched off, deleted or gets another type.
- *Switching `numberBy` on* makes the relation `single` in the same transaction (with `keep: "first"` where rows have
  several projects), writes the keys of the projects in capitals and gives every row its key. Keys of projects that can't
  be used are refused first: 409 `project_keys_unfit` with the list (`UnfitKeys`). `next` holds the next number by project
  id (`""`: rows without a project); lower than the present one is refused with `next_number_low`. It can be sent alone.
- *What it would give* is read before: `GET /api/databases/:id/properties/:propertyId/numbering` with the three settings
  as query, or without a query for the settings as they are (`NumberingPreview`). It counts and changes nothing. It is for
  editors of the items who may read the whole database of the projects.
- *There is one list of status categories*, `STATUS_CATEGORIES`; `STATUS_GROUPS` is the same one. The Notion import
  keeps its own list of three, as Notion has three.
- *An option of a category that a version doesn't know is never left out.* An iPad app can be older than its server.
  `statusGroupOf` counts such an option as "to do", so that every list shows it, and it keeps its own category in every
  change of the options. A device sends the category back as it came; the server takes one it doesn't know only from an
  option that has it already. The iPad app up to 0.5.0 leaves such options out, and putting options in another order there
  deletes them. That is why the version that brought "Backlog" and "Cancelled" raised the device contract to 4.
- *Done and closed are two questions* (`subitems.ts`). `rowDone`: the category "done", for progress. `rowClosed`: "done" or
  "cancelled", for whether others still wait. Both come from `rowState`, and nothing else reads the categories to decide.

**Version.** That of the column: no number of its own. On devices, the column's revision covers name, type and
settings together.

**Copies and files.** Copying a database (`copyTree`) replaces every copied id inside the settings; an id outside the
copy stays. So a tracker copied without its Projects database keeps pointing to the original one: `rolesOf` accepts
that in the same space only. A CSV or Markdown export and import carry no meanings. A backup of the instance carries
everything.

**Partial readers** (see [Access to rows](#access-to-rows)) get the settings of the columns they are sent, with
readable ids only in `when`. An option whose `when` has no readable id left counts as not offered: it is sent only if a
readable row uses it. The prefixes and "next number" of an ID column only for readable projects. Public pages get none of
`numberBy`, `meaning` and `when`, but the keys: see [Row keys](#row-keys).

**iPad.** Part of the schema frame. Changed offline by the command `property.setMeaning` (C20), based on the column's
revision, in the column editor (C20.2). A refusal of "one entry only" carries the rows that have more
(`severalEntries`), as the route's answer does. `numberBy` and `next` are changed with a connection only, through the
browser's own routes, which devices have since C1.7 (`operations.database.itemKeys`): the server counts the rows for the
preview and numbers them all in one transaction. There is no command for them. Without a connection the app shows the
settings and says why they can't be changed.

**State.** In use since C20: `single`, `meaning`, the route, the command, `rolesOf` (on the server `databaseRoles`), and
the device contract's version 3 for them; since C2.1: `role`, by the structure route; since C1.2: `numberBy` with its
preview, and `next` in the same body; since E2: `tracker.…`, in the databases of a [tracker](#trackers). The route for meanings
refuses `role` and `number.key`. It takes `tracker.…` on a database outside a tracker too: a meaning alone has no effect.

**Filled in by** C20 (`single`, `meaning`, the route, `rolesOf`), C1.2 (`numberBy`), C2.1 (link kinds), C21 (`when`),
C24.1 (task databases), C11 (categories), E2 (`tracker.…`).

## Task databases

**For.** Nibloft knows that the rows of a database are tasks: which column is the status, who is responsible and when they
are due.

**Shape.** Nothing of its own: the meanings `task.status` (a status column), `task.assignee` (a person column) and
`task.due` (a date column).

**Rules**

- **`taskColumns(database)` of `@nibloft/shared/task-columns` is the one question to ask.** It gives
  `{ status, assignee?, due? }`, or nothing when the database is no task list. The status decides: without a column that is the
  status now, there is no task list, whatever else is declared. Who is responsible and when it is due may be missing.
  Notices to the person responsible (C10.1), the Tasks place (C24.2, C24.3) and the tracker's setup (P1.1) all ask this and
  never read a meaning themselves. On the server give it `listProperties(db, databaseId)`.
- **It says nothing about access.** Whoever shows a row, counts it or tells somebody of it checks the rights on that row.
- **Which options count as done isn't declared**: it follows their category (C11). `taskColumns` gives the column, and the
  functions for categories answer the rest.
- **Several people** can stand in the column of the person responsible: all of them are. "One entry only" is a setting of its
  own, which declaring neither sets nor needs. Ask `holdsOne`.
- **Declared at once.** `PUT /api/databases/:id/task-columns` with `setTaskColumnsInput`: `{ status, assignee, due }`, each a
  column's id or `null`. It sets all three in one transaction and takes a part from the column that had it. All `null` switches
  it off, and nothing else changes. It needs what every change of the columns needs: an editor of the whole database that isn't locked.
- **Devices** use the command `properties.setTaskColumns`: the same three ids in one transaction, and in `expected` the ones the
  person saw. If others are declared by then, it is a conflict that holds the present ones, and nothing changes; if the wanted
  ones are declared already, it is applied. It has no base, so it holds after hours offline and after another sign-in. It
  says nothing of how the device saw the columns themselves, so its receipt proves none of them: until the declaration is
  through and the copy refreshed, the iPad takes no other change of a column it names.
  `property.setMeaning` still takes these meanings, for a single column.
- **When a column goes** (deleted, or another type), its part goes with it, after a question that names the task list
  (`usesOfColumn`, the same words on the web, the iPad and through MCP). What is left of the declaration stays and rests until
  there is a status again. `declaredTaskColumns` shows it to the dialog that repairs it.
- **Suggestions** come from `suggestTaskColumns`: by type and by name, in the five languages of the app. A person or date column
  whose name says something else ("Contact person", "Start date") isn't suggested, because people will be told of its rows.
- **Partial readers** who aren't sent the status column get none of the three: a lone "who is responsible" would tell of it.

**Copies and files, iPad.** As for all [meanings](#meanings-of-columns).

**Decisions.** *One route for the three*, beside the one for a single column: with three requests, one that fails would leave
half a task list, and moving a part to another column would need a fourth. *One device command for the three* (C24.4), for the
same reason: of several commands in a queue, some can be applied hours later and others refused. *It compares the declaration
and not the columns*: a column that somebody renamed meanwhile is still the one the person chose.

**State.** In use since C24.1: declaring on the web, and on the iPad since C24.4. Read by the notices (C10.1).

**Filled in by** C24.1, C24.4 (the menu on the iPad).

## Trackers

**For.** A feature finds "the sprint of this item" or "the estimates of this project" whatever the columns and databases are
called, also where a space has several trackers, and says what is missing when something is.

**Shape.** Two tables. `trackers` is a line in a space: an id, the space, the time. `tracker_databases` has a line for each of
its databases:

```
database_id   primary key   so a database is in one tracker at most
tracker_id
part          items | projects | sprints | initiatives | releases    each once per tracker
ended         { "tracker.sprint": { name, by: deleted | retyped } }  only to say what happened
```

Which column is what stands in the columns, as a [meaning](#meanings-of-columns), and nowhere else. `TRACKER_MEANINGS` of
`@nibloft/shared/trackers` says which of the seventeen count in which database, and which relation has to point to which other
database of the tracker. `ended` decides nothing.

**Rules**

- **`apps/server/src/trackers.ts` is the one way to find a column of a tracker.** No feature reads a `tracker.…` meaning itself,
  compares a column's name, or stores a column's id.
  - `trackerOf(db, pageId)`: the tracker of a database or a row, and which part it is. Start here: an item has *its* tracker.
  - `resolveTracker(db, trackerId)`, and `trackersIn(db, workspaceId)` for all of a space. Nothing may assume there is one.
  - `columnsFor(tracker, { items: ["tracker.sprint"], sprints: ["tracker.sprint_dates"] })` gives all these columns
    (`columns.items["tracker.sprint"]`), or `paused` with the reasons.
- **Ask each time.** Each call checks again that the database is there, that the column still has the type, takes one entry where
  it must, and points to the tracker's own database. Keep no answer beyond the transaction that uses it.
- **A list resolves its tracker once per database**, in the transaction that reads the rows, and then asks `columnsFor` on that
  resolved tracker, which reads nothing. `trackerOf` for each row reads all columns of all the tracker's databases each time:
  about 1 ms with 45 columns, so a second for 1,000 items.
- **It never fails and never changes anything.** What is missing is a `TrackerPause`: `{ part, meaning?, reason, name? }`. A
  feature rests then, and shows `pauseText(pause, t)`. Undefined means that there is no tracker.
- **It doesn't ask for rights or for the switch.** A route has been asked both by `space-features.ts`; what else it reads, it
  asks with `use.page`. What a partial reader is shown of the columns goes through their own view of the database, as everywhere.
- **A pause can be about another database of the tracker than the one somebody asked about**, and then holds its title or says that
  it was moved. Whoever answers a person checks their role on that one first. For one they can't read, the answer is
  `no_database`, as if there was none (`trackerDatabaseInfo`).
- **Everything that isn't a `tracker.…` meaning has its own question**, asked of a resolved part: `taskColumns(part)` for the
  status, the person responsible and the due date, `keyColumn(part.properties)` for the ID, and `role` for links. A tracker
  repeats none.
- **A database counts where it is.** In another space it is `moved`: unused, its title not told, and free for a tracker there. In the
  trash it is `trashed`. Both are undone when it comes back. Deleted for good, its line goes with it, and with the space
  the tracker goes.
- **Choosing a column** in the settings (`setTrackerColumn`) takes the meaning from the column that had it and sets what it needs,
  `single`, through `setPropertyMeaning`, with the same refusals (`several_entries`). Nothing else writes meanings.
- **Who.** Members of the space read trackers, owners change them. Adding a database needs the right to edit it. Whoever lacks a role on
  one of a tracker's databases isn't told of the tracker.

**Routes**, under `/api/features/product_management`, each declared as [a feature's routes](PLUGINS.md#making-a-feature-for-spaces)
are: `GET` and `POST /spaces/:spaceId/trackers`, `PATCH` and `DELETE /trackers/:trackerId`, `PUT /trackers/:trackerId/columns`, and
`GET /databases/:databaseId` for the settings of a column. All but the last answer with the trackers of the space. A database that is in
another tracker of the space is refused with 409 `database_in_tracker`.

**Decisions**

- *Tables, not the feature's settings.* The plan has a tracker as a line in the settings of the feature. Settings are one
  value that an owner changes in a general route and that no deletion reaches: two requests at once could put a database in two
  trackers, and a deleted database would leave its id. As a key, `database_id` rules out both, and finds the tracker of an item
  without reading all of them.
- *A tracker has no name.* It is called as its work items are.
- *A meaning without a tracker stays.* Removing a tracker, or switching the feature off, doesn't touch the columns.
- *A missing column isn't always a fault.* The settings say so only where something else rests without it, or where there was one
  (`isWorthSaying`).

**Copies and files.** A copied database carries its meanings and is in no tracker, so nothing counts twice. Trackers are in a
backup of the instance, not in that of a space.

**iPad.** The ids of each tracker's databases come with the frame that says which features are on
([`mobile/personal/README.md`](../apps/server/src/mobile/personal/README.md), `spaceFeatures`), and "Trackers" in the sidebar lists
them with the names of the iPad's own list of pages (`apps/mobile/src/features/trackers/lists.ts`). `trackerLists` in `trackers.ts`
reads them without looking at a column: what rests or is missing isn't said there. Meanings travel with the columns, and the server
keeps those a device doesn't know: a meaning isn't part of an ordinary change of a column.

**State.** In use since E2, by the settings of the space and of a column, and since P1.1 by the setup and the share that is done.

**Filled in by** E2; read by P1.1 and everything after it.

### Setting up a tracker

**For.** One way to make a tracker with many pages, columns and views in it that can stop anywhere and go on, started in one
browser and finished in another or on an iPad.

**Shape.** A line in `tracker_setups`: the id (given by the client), the space, `kind`, the answers, the language, and the steps
with their state, `waiting`, `done` or `open`. `failed` has the last step that went wrong and a sentence for people. Shared types
and the questions' defaults: `@nibloft/shared/tracker-setup`.

**Rules**

- **What a setup creates has its id from the setup's id and a name** (`work.id("page")`), always the same one. The next steps find
  it by that, and a second one can't be made.
- **A step is one transaction** (`write(tx, work)`) that also marks it done. What can't wait inside one, such as a change to a
  text that people have open, is a step with `run(work)`, which has to do nothing when it is done a second time.
- **Each step asks again** whether the person is an owner and the feature is on. If not, the answer is the 404 of a setup that
  doesn't exist, and the setup stays where it is. An error in a step is no error of the request: the answer is the setup, `stopped`,
  with `failed`.
- **A step that can't be done yet**, by this server or with what there is, says so with `possible(db, work)`. It is then `open`,
  the setup is finished without it, and `offers` names it once it can be done. `continue` does it. So far this is `sharing`: the
  column of the project [gives access](#access-to-rows), while sharing single projects is switched on for the server and the
  column is there and holds one project. A step with `agreed(db, work, seen)` also needs somebody to have seen what it does: see
  below. `sharing` has it in both kinds of setup: a tracker that is offered it later may have projects that are shared.
- **A step that has left something** says so by what its `run` returns: new answers, which are stored. It stays `open` and is offered
  once `possible` says that it can go on. `left` of the plan names these items in the setup's answer.
- **Nobody is told of each item.** A setup writes its changes with `quiet` (`recordChanges`). They are in the activity like any other,
  which leaves out ID columns as always;
  handlers get `RowOffer.quiet`, and notices, and with them e-mail and push, leave such a change out.
- **An owner's changes win.** Between two steps anything can be changed or deleted. A step of `new-tracker.ts` takes what is there
  from `whatIsLeft` and leaves out what needs a missing column or option; a stored presentation, a default template, a meaning,
  a numbering, a column that gives access and a view that somebody touched stay. It can't do without its databases: `requireParts`
  answers 409 `tracker_setup_missing` with the name of the one that is gone, moved away or locked.
- **A database has a view from the start**, a plain table, which the step `views` arranges if nobody has touched it. A setup that is
  discarded early leaves nothing that can't be opened.
- **Another page is written to** (the link below a chosen page) only if the tracker still lies below it and the person may edit it.
- **Everything goes through the functions that routes use** for pages, databases, columns, views, layouts, templates and rows. Nothing
  is written past them.
- **Two requests for one setup** wait for each other. The same id sent twice is one setup.

**Routes**, under `/api/features/product_management`, all for owners and the same 404 for anyone else:

| Route | |
| --- | --- |
| `GET /spaces/:spaceId/setups` | those with something left to do: stopped, or with an offer |
| `POST /spaces/:spaceId/setups` | `{ id, kind, answers }`, answers missing get the defaults; does all of it and answers `{ setup }` |
| `POST /setups/:setupId/continue` | goes on where it stopped, or does what is offered; `{ seen }` where that needs a list to be seen |
| `GET /setups/:setupId/access` | `{ access }`: who would get access to items through which project, or null |
| `GET /spaces/:spaceId/adoptable` | `{ databases, suggested }`: those the person can read, each that can't be used with its `refusal` |
| `POST /spaces/:spaceId/comparison` | a draft; `{ comparison }`: what would be done. It writes nothing |
| `DELETE /setups/:setupId` | forgets the setup; what it made stays |

`GET /progress/:pageId`, for readers of a project, sprint or release, is `{ done, started, total, cancelled, databaseId }`
of the items the person may read, or null.

**To add another way of setting up**: its answers in `startSetupInput`, its steps in a file of its own as a `SetupPlan`, and a
line in `PLANS` (`tracker-setup.ts`). A step with a new name needs the name in `SETUP_STEPS` and a text
`trackerSetup.step.<name>` in all languages. There are two: `new-tracker.ts`, and `adopt-tracker.ts` for databases that are there.

**Decisions**

- *Projects, sprints and releases have no column back to their items.* Such a column holds 500 entries, and a project has more.
  Their pages have a section with the items instead.
- *The releases lie below the roadmap page* where there is one. A public link reaches what lies below its page and nothing else.
- *Every template is called like its type*, also the one that new items get, and so they are called like it until somebody names
  them. A template has no name apart from the title that it gives.
- *A tracker is called like the page above its work items*, for those who can read that page, or else like the work items.

**iPad.** What is made is made of ordinary databases, so the app shows it, and the progress of a project, a sprint or a release as
the server counts it, with a connection: the iPad's copy may lack some of the items. The setup isn't in the app yet; "Trackers" there
leads an owner to the browser.

**Filled in by** P1.1; using existing databases by P1.2.

### Using existing databases

**For.** A tracker of databases that people have, without a value, name, view, layout or template of theirs becoming another.

**Shape.** The client holds a draft (`adoptDraftInput` in `@nibloft/shared/tracker-adopt`): the databases, and only what somebody
chose themselves. The server answers a comparison (`adopt-comparison.ts`): the same answers complete, with its suggestions; what
fits each column; what is added and what stays unused; what can't be done and why, with the rows; and `basis`, which stands for all
of it. The setup (`kind: "adopt"`) is started with these `answers` and that `basis`.

**Rules**

- **The comparison is made again when the setup starts.** Another `basis` is refused with 409 `tracker_comparison_changed`, and
  nothing is written: the client shows the new one. A column, an option, a view or a project that changed gives another basis. An
  item that somebody adds doesn't, unless it changes what was shown by name.
- **Nothing is guessed silently.** A column is suggested by its type and name, in all languages of the app. If several fit equally
  well, `choice` is missing and the comparison is `blocked` until somebody chooses; starting it is 409 `adopt_blocked`.
- **Which databases.** In this space, each once, unlocked, editable by the person and in no other tracker. Otherwise 404 for what
  they can't read and 409 `database_locked`, `database_no_edit` or `database_in_tracker` for the rest. Each step asks again for
  each database, also `assign`, which writes in portions of 50 items.
- **Steps that could touch a cell run in `addingOnly`**: every value there was has to be there afterwards, and a list may only have
  got longer. Otherwise nothing of the step is kept. Problems that the comparison names are found by trying a change and undoing it.
- **What somebody changed since the start stays**: a meaning that another column got, and the category of an option.
- **A setup is refused when it goes on** (409 `tracker_setup_replaced`) if one of its databases is in a tracker that it didn't make: it
  would add everything a second time. It can only be discarded.
- **Locked items get no project and locked projects no key.** `assign` leaves locked items, remembers them in its answers (`locked`) and
  offers them, and only them, once one is unlocked. What the server works out is written to them all the same, as everywhere: the ID of an
  item that has a project, also in place of a number in the ID column that it can't keep, and the other side of a link.
- **Numbers that items keep** are planned by `planNumbers` (`adopt-numbers.ts`), which the comparison and the step `numbers` both
  call, and given by `claimKeys` (`wished-keys.ts`) once the ID column counts by project and before it gives out any, with the rules of
  [keys that an import brings](#row-keys). Of two items that claim one, the one that was found by it until now keeps it; otherwise
  the one in the trash gives way, then the later one. The text or number column they came from isn't changed.
- **An ID that found an item goes on finding it, and no other item ever gets it.** That holds in links, texts, search, MCP and the
  API, for items in the trash too, and whatever the key of a project is. So the former texts of an ID column (TASK-12) are
  reserved before any number is given out, also where a project's key is the same as the prefix, without moving the counters: a counter
  passes over a number whose key is there (`freeNumber`). Whoever may read an item finds it by what its own column showed, also
  with only a part of the database: that names no project.
- **An ID that two databases have shown stays unclear.** Where one item has to be meant (links, a request that takes a row, MCP), a text that the
  column itself showed counts as much as a present key (`theOne` in `key-lookup.ts`), so adopting one of the databases doesn't make TASK-1
  the other one's item. The price: if somebody gives a new database the old prefix, its first IDs are unclear there as well.
- **A key that IDs of another database in the space begin with** isn't suggested for a project, and is refused (`used`) if IDs are
  wanted: one ID would mean two items.
- **Where each project goes on** is in `numbers.counts`: its highest number, the next one, and `stray` for numbers far above the rest
  (`strayNumbers`). A project in `numbers.leaveOut` doesn't keep those: such an item gets a new number, and its old one stays as a former key.
- **Access is given only to a list that was seen.** `projectAccess` (`project-access.ts`) names who would get the items of which
  project, also those who can read all items and would get to write, and how many items each project will have then, with a
  `fingerprint` of people, groups and invitations with their roles. Saying yes sends it as `share`, or later as
  `seen` of `continue`. If the list is another one by then, the step stays `open` and the offer shows the new list.

**To be told of more columns**: a meaning added to `TRACKER_MEANINGS` needs its names in `adopt-names.ts`.

**Filled in by** P1.2. The setting of a database shows the same list (C28.9, [Sharing one project](#sharing-one-project)).

## GitHub repositories

**For.** Links to pull requests and issues say how they are, and what is stored about them lets later packages link items by key and change a
status when something is merged, without asking GitHub again.

**Shape.** Three tables, all in `github.ts`. `github_connections` is a repository connected with a space: GitHub's number for it, its name now and
before, whether titles are shown, where reading has got to, and what is wrong. `github_tokens` has the secret of each, apart from it, with who entered it and
when it ends. `github_items` is what GitHub said of each pull request, and of issues that a link leads to:

```
connection_id, number     primary key: pull requests and issues are counted together
kind                      pull | issue
title, description        also where only number and state are shown; then nothing sends them. A description is cut at 20,000 characters
open, reason              reason: of a closed issue, "completed", "not_planned"…
draft, merged_at, branch, base, fork     of pull requests; fork: its branch is in another repository
created_at, updated_at, closed_at        GitHub's times
```

**Rules.**

- *The reference* of the link provider is `<number of the repository>#<number>`, so a renamed repository stays the same thing. `recognise` knows only
  repositories connected with that space, and never asks.
- *Where a change arrives.* `GitHub.keep` stores one pull request or issue and is the only place that writes `github_items`. It runs in the transaction that
  changes the links, with the state from before at hand. What follows from a change belongs there: a stop then loses neither or both. It can see the same
  state twice (a page is read again after a stop), and everything there is to see is new to it in the first look: **what acts on a change must compare with
  what was before, and do nothing for a repository's first look** (`read_until` is null until that is over).
- *Regular asking* is the feature's timer, every three minutes for each connection, four of a space at a time. The list of pull requests comes newest change
  first, with the ETag of its first page; "not modified" isn't counted by GitHub. It is read as far as `read_until`, the time of the newest change that was read
  completely. After each page `reading` says where to go on. `read_until` moves only with the last page, so whatever a stop cuts off is read
  again. What changes meanwhile comes to the top of the list, which is after `read_until`. Each page is taken whole, as a change can come into the
  list a moment after a later one.
- *The first look* reads the 300 pull requests that changed last, and all open ones. Another one is asked about when a link leads to it. After 40 changed links
  there is a pause of 200 ms, as a burst of over 100 pages is announced to nobody.
- *Once a day* all open ones are read, oldest first. One that is known as open and isn't among them is asked about by itself. The repository itself is asked
  about too: its number has to be the same. One that was renamed is followed; another one that has its old name is not. An issue doesn't say which
  repository it is in, so the repository is also asked about before an issue is stored.
- *Issues* aren't in the rounds: each linked one is asked about every quarter of an hour, with an ETag. That takes the right to read issues, and a link says "not
  accessible" without it.
- *Of two answers* the one with GitHub's later `updated_at` counts.
- *Limits.* The last 200 requests of an hour are left to the person, whose limit it is. `retry-after` and the end of the hour are waited for. Without an
  answer the pauses grow from 3 minutes to an hour. Each connection has its own.
- *The token* is only ever sent in a GET to `githubApiUrl`, also after a redirection. That is `https://api.github.com`; `GITHUB_API_URL` changes it
  for tests, and then addresses in the own network are allowed. No request can change it. The token is encrypted with a key of its own, is in no answer, log line
  or error (errors of `github-api.ts` have a fixed text).
- *It is its person's.* It is used only while they are a member of the space and can sign in, which is asked before each request and whenever an answer is
  stored: a round takes over a minute at times. Whoever is taken out of a space or leaves it loses it in the
  same transaction (`forgetLeavers`). `tidy` looks every minute for those whose membership ended another way (a group, a team, an account), also where the
  feature is off. They can delete it themselves at any time in their account, whatever their role is now: `GET` and `DELETE /api/auth/me/github-tokens`, which
  aren't routes of the feature, so they work while it is off. Somebody who waits for a place in a full team counts as out of the space, so their token is
  deleted and doesn't come back by itself. Another owner's token replaces it, and the first one is deleted.
- *A server with another `APP_SECRET`* can't read it. It is **never deleted for that**: the connection has the problem `secret`, nothing is asked, and with the
  right secret the next round goes on.
- *Deleting it* takes it out of the table and overwrites it there (`secure_delete`). Emptying the log of writes is tried at once and then every minute, without
  waiting for who reads the database (a backup), as the whole server would wait. So its encrypted bytes can stay in the database's files for some time, and stay in
  backups from before. Nobody can read them without `APP_SECRET`.
- *After each answer* the connection is looked at again in the transaction that writes: it is there, its token is the one that was used, and the feature is on.
  Otherwise the answer counts for nothing.
- *Hidden titles.* Every owner can hide titles. Only the person whose token it is can show them, or an owner who enters a token of their own: it may read more than
  others can on GitHub. **Anything that offers pull requests to choose from, such as the list of the last ones, must respect `titles` in the same way**, for
  branches and descriptions as well: else it is another way to what was hidden.
- *Who may what.* Owners connect, change and disconnect, and read the details. Members read which repositories there are. Guests, and people with a page or a
  project only, get the 404 of a space they aren't in. The activity log says that a repository was connected, and not which.
- *Notices* (`github_token`) go to the owners when a token ends within seven days, and when a connection stops for a reason that needs somebody. Each is sent
  once, also if GitHub doesn't answer for a while in between. Whoever entered a token is told when another owner's takes its
  place. A notice is about a page: the work items of a tracker, else a page at the top of the space. It doesn't name the repository.
- *What GitHub sends is the text of strangers.* Titles and branches lose control and direction characters and are cut; so are descriptions, which keep their
  line breaks. What isn't a pull request or an issue of that repository isn't stored.

**Copies and files.** They are in a backup of the instance, not in that of a space, and no copy of a space or database takes them along.

**iPad.** Nothing in the app, and nothing is sent to a device.

**State.** In use since P11.1, by the web links of items and pages and the settings of a space.

**Filled in by** P11.1. What follows from a pull request for the items it names: [Pull requests and items](#pull-requests-and-items). P11.3 is the iPad's part;
the GitHub App with its webhooks is P6.

## Pull requests and items

**For.** A pull request that says `WEB-12` is linked with that item by itself, the item says how far it is, and its status can follow.

**Shape.** One table, `github_projects`: which projects a repository is connected with, and what opening and merging do to the status of their items.

```
connection_id, project_id   primary key; the project is a row of a tracker's projects, of any tracker of the space
opened, merged              an option of the status of the work items, or null: nothing
looked                      whether what was known before the project was listed has been gone through for its keys
```

`keysOfPull` (`packages/shared/src/pull-keys.ts`) says which keys a pull request has and whether each **moves** its item: in the branch at the start or after
`/`, anywhere in the title, and in the description after "fixes", "closes" or "resolves" they do; any other key in the description only links, and so does one
in the title after "refs", "part of" or "see". The title and the branch of a "Revert" (`Revert "WEB-12 …"`, `revert-41-…`) have those of the one it takes
back, and only link. Of a description the first 20,000 characters are known. Comments in the description (`<!-- -->`), commit messages and comments on GitHub
don't count. `Following` (`github-items.ts`) does the rest. `keep` calls it in the transaction that stores the pull request.

**Rules.**

- *Which item.* A key counts if the project that gave it, or the one the item is in now, is connected with this repository. So `UTF-8` links nothing, and an
  item that changed its project is still found by its old key. Its status follows the rule of the project it is in **now**, and none if that one isn't connected.
- *In whose name.* Links and changes are made with the rights of the person whose token it is, **as they are at that moment** (`requireRow`, `assertUnlocked`).
  What they may not do is left out without a word, as the item itself may be something that nobody may be told of.
- *A link made by itself* is one that a member added (`by_member`): it shows a state, and becomes plain when its item moves to another space. A plain link that
  was there, such as a guest's, becomes that one. It tells every reader of the item that there is such a pull request, which the settings say.
- *Nothing twice, without a mark of its own.* Each step compares with the pull request as it was stored before, in the transaction that stores the new one. A
  key that was in it before was dealt with then, so a link that somebody removed stays away, until the key is taken out of the pull request and, in a later
  round, put in again. A repository's first look and a project that is listed later (`catchUp`) make links only.
- *Opened*: an open pull request that isn't a draft, when it is opened, becomes ready, is opened again, or names the item anew.
- *Merged*: into the default branch as GitHub names it in the same answer, and when no other pull request that does this item is open, in any repository of
  the space. Drafts hold it up too; those from forks, those that only refer to it, and those linked by hand don't. One that is closed without a merge does
  nothing, also not for a merge that it held up.
- *The order that they are heard in* says nothing: of two in one page of an answer the merged one is stored last (`take`), and one that turns out to have
  ended before another was merged, on another page or in another repository, lets that merge count after all (`makeWay`).
- *Forks.* Anybody can open a pull request from a fork of a public repository and write any key in it. It is linked as any other. Opening it moves nothing,
  and it **never holds an item back**; merging it, which takes somebody of the repository, moves the items it named before the merge. It adds no link to an
  item that has 30 (`ROOM_FOR_FORKS`), so that strangers can't use up the links a page can have.
- *News only.* What was so before the repository was connected moves nothing, and neither does what happened over 7 days ago: a token that had ended, or a server that was off,
  doesn't set items back to work that people have long gone on with.
- *Forward only*, by the order of the options: to a later category, or a later status in the same one. A cancelled item stays so, and "cancelled" can't be chosen for a rule.
- *The change* goes through `prepareRowEdit` and `writeRowEdit` with the source `github`. In notices it counts as automatic: nobody is named, and the person whose
  token it is is told like anybody else. Automations hear of it after it is stored.
- *One item that fails* (a savepoint each) holds up neither the others nor the reading.
- *What people are told.* `GET /databases/:id/pull-requests` has number and state by item, for the cards of a board, of the links those items show anyway. `GET
  /pages/:id/pull-requests` has the last ones of the space's repositories to choose from, for members who may edit the page: with no title where those are hidden, never
  branch or description, and **without saying which items they name**, as the reader may not know of them.
- *Projects* of a connection are shown to owners, each those they can read.

**Copies and files.** As for the repositories.

**iPad.** Nothing yet, as the app shows no web links. Items move there as with any other change.

**State.** In use since P11.2, by the page and the card of an item, "Link item" and the settings of a space.

**Filled in by** P11.2. P11.3 is the iPad's part; what the GitHub App of P6 hears goes the same way, through `keep`.

## Options for some rows only

**For.** An item of App offers App's statuses, a board of App has App's columns, and a board of all projects has all.

**Shape.** One more field of an option in the column's settings (`selectOptionSchema`), for select, multi-select and status:

```
option  { id, name, color, group?, when? }
when    { propertyId, isAnyOf: [ option, row or person ids; "true" or "false" for a checkbox ] }
```

It is the condition of the presentation document, with the same schema (`showWhenSchema`) and the same evaluation
(`conditionHolds`). All options of a column name 3,000 values together at most (`OPTION_CONDITIONS_MAX`).

**Offered, not forbidden.** `when` says what there is to choose, never what a cell may hold. A row keeps what it has, also
after it moves to another project; imports, automations, the API and assistants may write any option. The picker keeps
showing such a value, marked "not offered for App", and a board gives it a column where a card has it.

**What is offered where** is one function, `offeredOptions(column, context)`, and nothing else decides it:

| Context | Used for |
| --- | --- |
| `{ properties, values }` of a row | the picker, closing an item from the links |
| the same of a draft | forms for new rows, `withStartingStatus` |
| `offersOfView(ctx, config)` | the board's columns (`optionsOfBoard`) and the filter menus: what the view's filters leave for the controlling column in *every* row. Filters that aren't exact offer all |
| `null` | all options, in their order: a step or trigger of an automation, whose row isn't known; the editor of the column |

What only looks up a value that is there (cells, groups of a table, sorting, charts, exports) reads the options themselves.
A column without any `when` behaves, and is sent, as if this didn't exist.

**Rules**

- *Absent is unchanged, `null` is everywhere.* A write that has an option without `when` leaves its condition alone, so
  an app that knows nothing of it can't remove it. `when: null` removes it.
- *Judged when it is new.* The server refuses (`400 bad_option_condition`) a controlling column that isn't of this database, can't control,
  is the column itself or depends on it in a circle, and values that don't exist or that the person can't read, with the
  same words. What the person was sent isn't judged again: a column must save after a project was deleted. An id that is
  stored and wasn't sent to them gets the answer of one that doesn't exist.
- *Names.* Several options may have one name, each for its own project; where they stand side by side, they say what for.
  A name written to a cell means the one offered in that row, else the first (`namedOption`). An id is always exact.
- *A new option* typed on an item of App is offered for App, but only in a column that has conditions already.
- *The status a new row starts with*: the first one offered of the category "To do", in a status column with conditions
  only. The server gives it, whichever way the row is made, imports excepted; a status that was sent, `null` too, or that a
  template has, stays. A form that shows it before saving uses `withStartingStatus`, which lets it follow when the project
  changes.

**Decisions**

- *One controlling column for each column in the editor.* It is chosen once, below the options, and is that of the first
  condition; choosing another removes the conditions, after a question. The stored form names it in each option, so that
  an editor for several needs no migration. A tool can store several today, and all of them are evaluated.
- *A controlling column that is gone, or has a type that can't control:* the option is offered everywhere, as a page shows
  a property whose condition lost its column. A condition on a relation or a person stays stored, and is shown to be cleaned
  up; one on options or a checkbox is taken off (`settleOptions`). Who sees such an option: see the next heading.
- *A value that is gone* (a deleted project): the option is offered for the others in its list, and nowhere when there is none:
  App must not begin to offer what was left over from Web. The editor shows "No project" and takes it away with one click.

**What is gone gives nothing away.** An option that carries a condition doesn't become visible to somebody because the thing
that its condition names is gone: the controlling column deleted or of a type that can't control, the project in the trash,
restored or deleted for good, the related database too, or an option that it depends on.

- *The column is there:* as ever, the reader is asked about in the related database. While that is in the trash, those who
  could open it are told.
- *The column is gone:* each row or person that the condition names is asked about by itself. Who can open the project has the
  option, now offered everywhere; for anybody else it is as before, as if it didn't exist.
- *Nobody can say any more*, because the column is gone and the project was deleted for good, or because the database of the
  projects was: only owners of the space get the option, to tidy up. For a project in the trash, only those owners who could open
  it. While it exists, whoever can't open it doesn't get the option, owner of the items' space or not. Others get it where a row
  has it, without its condition.
- *A condition on options* can't be asked about once they are gone, so it is settled when they go (`settleOptions`): if one of
  the options it named was offered everywhere, the limit ends; if all were limited themselves, their limit takes its place.
  One on people is detached from its column when that is deleted or gets any other type: what it becomes later has no say.
- *A new column is never the old one.* A device chooses the ids of its columns. Limits that still name a deleted column of
  that id are detached first (`releaseOldLimits`).
- *Filters of a view* that name an option become its name when the column becomes a text, except an option with a condition
  that no row has: that filter keeps the id, and matches what it matched.
- *Partial readers lose something:* whoever has one row, and can't read its project, could choose that project's options. Once the
  column is gone they no longer can.
- *Public pages* get an option whose limit is still stored only where a row that is published has it. Where the limit ended
  because an option it named was offered everywhere, they get it like any other.
- A new row starts with a status that its maker is sent, never with another.

**Copies and files.** Copies replace ids of columns and rows inside the copy; a project outside stays. A copy carries only the
options that its maker is sent (`copyTree`): one that they can't see isn't in it, nor in the order of its groups, and one that a row has comes
without its condition. Nobody could tell later, in another space, who may know of the rest. A CSV has names only.

**Partial readers** get what the table in [Access to rows](#access-to-rows) says. *Whole readers who can't read every project*
get the same treatment here (`readableOptions`): of `when`, the values they can read; an option offered for hidden ones
only when a row has it, and then without `when`. Nothing says that something is missing. When they save the column,
what they weren't sent stays as it is (`withUnsentOptions`), its place included: the web, the API, MCP and `property.update` of a
device go through `optionsToStore`. They can't delete or widen such an option.

**Lists from before.** What somebody is sent can grow while they have a list open: a project is shared with them, or comes back
from the trash. So a save says which options its list was made from, `optionsBefore` (`[{ id, when? }]`, next to `config`), and only
those can go by being left out; a condition that is as it was then is no change (`fromOlderOptions`). It is the client's word and only ever
narrows what the save may do. The web and MCP always send it. A device's base revision covers the options as they were sent, so
an old list is a conflict there. A request without `optionsBefore` can't take away an option the person is sent with
a condition, nor a value of one: `409 options_changed`. Other options go as in any column, so that the answer says nothing of hidden
ones.

**Public pages** never get `when`. A view that offers fewer options than the columns sent have says which in `optionGroups`
(option ids). An option that no row has is sent if the view is filtered to what it is offered for, or if visitors can read
a row of it.

**iPad.** `when` is part of a column's settings in the frame, whose form is unchanged. The pickers, boards and filters use the
functions above on the copy, so they answer as the web does, also offline.

- *Names.* The copy of a whole database names the rows and people that conditions name, as it does for the arrangement: only those
  the person can read. An id without a name is shown as "No project". A copy of one row or a part has no conditions.
- *Starting status.* The iPad works out the same one as the server (`withStartingStatus`) and shows it until the server's row is
  there. It isn't sent: the server decides. While the row isn't sent, a change of its project brings the status along, unless
  somebody chose one. That status is sent with the change; if the server refuses it, because the option was deleted meanwhile,
  the change goes out again without it (`sync/followedStatus.ts`).
- *Editing.* An option is sent with its condition, `when: null` ends it, and leaving it out keeps it. Of several edits that wait,
  a condition that one of them ended stays ended.

**Filled in by** C21, C21.2 (the iPad).

## The presentation document

**For.** How the pages of a database's rows look: layouts, sections, and conditions under which a property is shown.

**Shape** (`presentationDocumentSchema`)

```
{ format: 1,
  layouts:    [ { id, name, when?, header?, tabs: [ { id, name, main: [ section… ], side: [ section… ] } ] } ],
  properties: { propertyId: when } }

when     { propertyId, isAnyOf: [ option, row or person ids; "true" or "false" for a checkbox ] }
header   { icon: above | beside | none, cover: true | false, pinned: [ propertyId… ] }
section  { id, kind, title, folded, when?, … }
  properties                                         items: [ { propertyId, show: always | filled | never } ]
  text, links, comments, files, backlinks, activity  nothing more
  view                                               databaseId, viewId, within?
  plugin                                             pluginId, name, fallback
```

| Limit | |
| --- | --- |
| The document as JSON | 192 KB (`PRESENTATION_MAX_BYTES`) |
| Layouts, and tabs in each | 20 |
| Sections in each column of a tab | 50 |
| Pinned properties | 15 |
| Values in a condition | 500 |

**Rules**

- *Saved and refused as a whole.* `PUT /api/databases/:id/presentation` takes `{ baseVersion, document }` from people
  who may change the database's structure. If somebody saved in between, the answer is 409.
- *One condition, one property, a list of values.* It holds when the cell contains one of them; an empty cell never
  meets it. A property that has a condition can't control anything, so there are no chains.
- *The layout of a row* is the first one whose condition holds, else the one without a condition, else the standard
  page. A document may have one layout without a condition at most, and its place in the list says nothing: it is always asked last.
  - *A layout whose column is gone, or no longer can control, is used for no row* (C5), and neither is one whose options were all
    deleted. This differs from other conditions: they show more then, while this one would take the page of every row. It stays
    stored, and the editor flags it (`ruleCanHold`). `ruleIsTaken` flags one whose values are all taken by the layouts before it.
  - *The type decides, never the template.* A template fills in the type, and no template names a layout.
  - *When the layout of an open page changes*, for whatever reason, the open tab stays if the new layout has one of the same
    name with something to show, else the tab with the text opens. Ids of tabs say nothing between two layouts.
- In a layout, a property stands in one section at most, and the text in one. Properties in no section and not in the
  header appear in the last section, "More".
- *Tabs and sections* (C4.3). A layout has 1 to 20 tabs. With one, the page has no row of tabs. The kinds are `properties`, `text`,
  `links`, `comments`, `backlinks`, `activity` (C9.2), `files` (C4.5), `view` and `plugin`. The text stands
  in a layout at most once. The editor also gives a page one section of links, comments, files, backlinks and activity at most; the API takes more.
  - **A layout that names the `text` says everything that is on the page.** What it leaves out isn't shown, except that a
    layout always has one section of properties: without one, "More" stands at the top of the text's tab.
  - **A layout that doesn't name it** is one for properties alone, as version 0.5.0 stored them: links (if no section has them), text,
    backlinks and activity follow in the main column of its first tab. `completeLayout` is this rule, and the only place that has it; migration
    0102 took other sections out of such layouts as the API had accepted and nothing had shown.
  - The text takes no `when`: a page is never without it. The editors put it in main columns only.
  - No `comments` section takes comments from nobody: a document has them in the panel beside it either way, and a page that
    fills the window shows them in the details of the text's tab.
  - A section or tab with nothing to show for a row isn't drawn; `shownTabs` says which tabs are offered. One with only sections
    that the web has no part for isn't (`isDrawn`), and stays stored as it is. Whether something is hidden doesn't count as
    something to show.
  - A tab without a name is called "Tab 2", by its place in the document. The ids of tabs are in addresses (`?tab=`): keep them.
- *The header* (C4.2). `icon` says where the page's icon stands, `cover: false` leaves the cover away, and `pinned` lists the
  properties under the title, in that order. A pinned property that is in a section too is shown there as well, and what hides
  it there (a condition, that of its section, "never", empty and "when filled") hides it in the header: it counts as hidden
  once. The title is always on top. No `header`, or one like the standard (`STANDARD_HEADER`: icon above, cover, nothing
  pinned), is the standard page; the editor doesn't store such a one.
- *The side column* (C4.2) stands beside the main one where there is room, else below it, and after it on paper. "More" and
  the hidden properties stand with the layout's last section of properties, in whichever column that is. A `links` section in
  `side` puts the row's links there; a layout that names none has them under the properties of the main column.
- A section of a kind this version doesn't know is kept and skipped.
- An id that no longer exists is skipped when reading and stays stored: deleting a column doesn't rewrite the
  document.
- **A layout is not protection.** A property hidden by a condition still reaches people who may read the row. Public
  pages are different: there the server evaluates the conditions and sends only what is visible. A hidden value still
  decides which rows a public view shows and in which order, because the author of the view chose that. That holds for
  `$blocked` too, which reads the status of *other* rows: a view filtered on it shows which rows are blocked though the
  status and the links are hidden. Nothing that would print a hidden value is sent: no cell, file, group heading or
  result of a formula, and the mark "blocked" only where the link, the blocker and its status are all sent. Where a column
  that says when a row was made or last changed is hidden, the row, its page and its drawing carry neither time.

**What it means for a row** is one function, `arrangePage` in `@nibloft/shared/page-arrangement`: the document, the
columns and the cells of the row give the sections to show and the hidden columns with the reason. The web, the server
(public pages) and the iPad use it, and nothing else evaluates a condition (`conditionHolds`, `hiddenProperties`, in
`@nibloft/shared/show-when`). It is given the cells that the reader gets, so that a row they can't read counts for
nothing. Its `pinned` are the columns to show in the header. `resolveLayout` finds the layout of a row, and `headerOf` its
header. Whoever keeps a page as it is while somebody edits passes the `layout` they hold together with that document. Columns that have another place on the page are left out with `elsewhere`; conditions still ask about them. Since C2.2
those are the columns of links (`isLinkColumn`): the web's section "Links" shows them, the editor doesn't list them, and
`withoutColumns` takes them out of a document that had placed or limited one. The iPad does the same since C2.4
(`rowSections`). The steps of an editor (move, add a section, limit) are in `@nibloft/shared/arrange-page`. They leave alone what the editor
doesn't show. They arrange the layout without a condition; `inLayout` takes a step in another one, by giving it that layout alone
(`layoutAlone`, `withLayoutAlone`). `addLayout`, `moveLayout`, `limitLayout`, `renameLayout` and `deleteLayout` change the list. The
conditions of properties belong to all layouts, so whoever asks which columns can still have one asks about the whole document.

An editor with both columns names the column in a step (`addSection`, `moveSection`, `stepSectionInColumns`). One that shows the
sections as one list, as the iPad's, names none: a moved section then stays in its column as long as its new place
touches it, and no other section changes its column.

**Tables.** When a column gets a condition and had none, `settleViews` (`apps/server/src/conditional-columns.ts`) hides it
in every view of the database, linked ones too and whether or not the view lists it, except where a filter that every row
passes leaves only rows that meet it: a relation "is" with rows of the condition only, a select or status "is", a
multi-select or person "contains", a checkbox. An older filter on a title counts when every row that it fits is in the
condition. It is judged when the arrangement is saved, not when a filter changes later. New views start with these
columns hidden.

- `auto` on a view's column says that the server decides whether it shows. Later saves change only such columns, and those
  that a view doesn't list. When the condition is removed they come back; with `placed`, to their place and width.
- *A person's change ends that.* The server compares what a client writes with what is stored (`columnsByHand`): a column
  that was shown, hidden or resized loses the mark, and no later save touches it. So clients need to know nothing of the
  marks, may leave them out, and can't set them. `auto: false` in a written entry says that it is somebody's choice though
  it looks the same: a list of columns from an assistant does that.
- *A column that was hidden by hand* before it got its condition stays so.
- *When the controlling column is deleted* or gets a type that can't control, the views show the column again at once, as
  the pages do.
- `POST /api/databases/:id/presentation/preview` says before saving in how many views a column goes away and in how many
  it stays. Views on pages that the person can't read are changed too, but not counted.

**Decisions**

- *192 KB, not 256.* A device sends its commands in batches of 256 KB at most (`MOBILE_COMMAND_BATCH_MAX_BYTES`), and
  the server refuses a larger one. A document of 256 KB could never be saved from an iPad. 20 layouts that each list
  128 columns, the most a device takes, need about 184 KB.
- *Sections have an id.* Which sections a person has folded, and dragging one, need a name for it that survives a
  change of order.
- *A condition whose controlling column is gone:* in the app it counts as met, so that nothing disappears without a
  way back; on public pages it counts as not met. The rule of a layout counts as not met everywhere.
- *"Back to standard" stores `null` and raises the version.* If the line were deleted, version numbers would begin
  again, and a device with an old version could overwrite a newer document.
- *A space has several layouts without a condition* (C7), because there a page chooses its layout by id. The rule "one at
  most" holds for databases; C7 loosens the schema for a space.
- *A `view` section* (C5) shows one view of a database on the page of each row. `within` is a relation of the shown database that leads
  to the rows of this one: only rows that name the page in it are shown, and a new one names it from the start. It is kept in the
  section and not among the view's filters, so the same layout works on every page, and nobody can take it off with a filter. Without
  `within` all rows of the view are there. With one whose column is gone there are none, never all.
  - *Who owns the view.* `viewId` is either one of the shown database's own views, which is then the same in both places, or a view that
    belongs to the section: its owner is the database whose layout it is (`ownerPageId`) and the section (`ownerBlockId`). A view
    that lies on any other page is refused, and never shown: its name and filters are for the readers of that page. Whoever may
    change the layout may change such a view on any of the pages. Between "Add" and saving the layout, and after the section is
    taken out, it counts as left behind (`orphaned_at`) and is deleted after 30 days, as those of linked views are.
  - *Who sees it.* `presentationFor` leaves out the sections whose database the reader can't open, and the tabs that then have nothing
    else. Nothing tells them that there was one. When such a person saves the layout, `withClosed` puts back what they weren't
    told, in its place. What they save is judged by what they were told: ids of the hidden are answered like ids that don't exist, and
    one they use for something of theirs leaves the hidden section there, under a new id. One limit: somebody who got the access between opening the editor and saving counts as told, and takes the section out.
  - *Reading it.* `GET /api/databases/:id?page=…&section=…` answers for the page, the section and the database together
    (`shownInSection`), and like something that doesn't exist when one of them isn't for the reader. `ViewContext.within` is the
    condition; the web, exports and groups of a relation use it.
  - *Somebody with one project alone* (C28.3, while the switch is on) gets the section with their part of the database of items:
    `opensPart` tells `presentations.ts` so, for the browser only. A device gets none until C28.8.
  - *On the iPad* (C5.2) the rows come from the copy of the shown database, with `ViewContext.within`. A view that isn't among those of the
    copy was made for the section: `GET /api/mobile/v1/database/section` tells it, with the checks of the web's route and without the
    rows, and it is kept beside the copy (`database_section_views`), once for all pages. It is asked for when the section comes into
    sight, when the copy got something new and when a connection is back. After a failure it is asked for up to five more times,
    never sooner than the server wants (`Retry-After`). Its settings are changed on the web. The iPad's editor
    lists such sections and keeps them when it saves (C6.4).
  - *Not there:* on public pages, and on row templates (no row names one).
- *A `plugin` section* (C5) has a title, the id of a plugin or of a feature for spaces, which of its sections it is (`name`) and
  the sentence to show without it (`fallback`). It is accepted and kept everywhere. The web draws what the feature or the plugin
  declares for that id and name ([Places in the web app](PLUGINS.md#places-in-the-web-app)); without one, and where it is off or not
  allowed, the title and that sentence, or that it isn't available. It is on public pages and on row templates in neither case,
  and on paper only where its declaration says so. "Customise page" lists one that is there and doesn't offer to add one.
- *Pages whose body fills the window* (files, notebooks, whiteboards) have a bar with icon and title instead of a header: pinned
  properties and the side column stand in their details, one below the other, and `icon` and `cover` say nothing there. With tabs,
  the body fills the text's tab, and that tab's other sections are the details.
- *Public pages* (C4.4) are sent no document. The server picks the layout of the row and sends what is left of it for visitors
  (`PublicLayout`, built by `publicPresentation` in `apps/server/src/public-presentation.ts` and nowhere else): where the icon stands,
  the pinned properties, and tabs with columns that hold the text and the sections with properties. Sections of every other kind
  are left out without a trace, also for a kind that comes later, until it is added there on purpose. A tab with nothing left
  isn't there, a tab alone has no name, and a side column with nothing beside it is the main one. No ids of layouts or tabs, no
  conditions and no other layouts are sent. The layout only orders and leaves away: which properties visitors get at all is up to
  the published views (`publicationOf`). The columns that link rows (`isLinkColumn`) belong to the links section, which isn't
  public. A property that isn't shown on the page isn't named in the answer either.
- *On paper* (C4.4) all tabs follow each other, each under its name where there is more than one, the side column after the main one, with
  folded sections open. Never activity and files, nor resolved comments, nor a tab with nothing else.

**Version.** A whole number per database that goes up by one with each save, 0 before the first. `format` changes only
with a migration that rewrites all documents. New optional fields and kinds don't change it.

**Copies and files.** `copyTree` copies the document with the ids of columns, views, pages and rows replaced; option
ids stay the same in copies. A condition on a project outside the copy keeps the original project, as relation cells
do. The copy starts at version 1. File exports don't contain it.

**Partial readers** get a narrowed document with `version: null`, so that a hidden change can't be noticed and nothing
can be saved over it: a header with the columns they get, also when no section is left; conditions with readable ids only; without sections, layouts and columns that then depend on
nothing readable, and without sections of an unknown kind, whose ids nobody can check. Whoever may only read the row gets the one
layout it has, without its rule and its name; whoever may change it gets those for the options they are sent. A section with a
condition on options they aren't sent comes without its title, and a tab with only such sections without its name. The answer is
`GET /api/databases/:id/presentation?row=…`, open to readers of the database or of that row. One function decides what
somebody gets, for the route, the device and live events: `presentationFor` in `apps/server/src/presentations.ts`. *What
a partial reader gets depends on the row* (C28.2): a column limited to another project is there for a row that has a
value in it, and an option that a condition names for a row that uses it. Never keep the document of one row for another, and read it
again when the cells of the row are others.

**In the browser.** `GET /api/databases/:id` carries the document beside the database, as `presentation`. Otherwise the
first row opened from a table would wait for another request (31 ms more on a connection with a delay of 50 ms). The page
of a row, `GET /api/pages/:id`, carries it beside the page in the same way (what this person gets of it, and nothing when
they aren't told the database): the layout decides what stands above the title, so a row opened by its address has its own
header from the first moment. Its cells come later. Until then, an arranged page leaves out what stands under the title,
the text too, and all of itself where only the cells tell which layout it has or whether its side column is empty
(`waits` in `apps/web/src/database/rowPage.tsx`): nothing moves once it was shown. A row without an arrangement waits for
nothing. The event
`{ type: "presentation", pageId, databaseId }` tells of a change; a partial reader gets it, with the id of a row they can
read, only when their part changed. Whole readers have one document for each database (`presentationKey`); a part
(`version: null`) is kept by row and never shown on another (`apps/web/src/database/presentation.ts`).

**iPad.** A frame `{ type: "presentation", databaseId, version, document }` in every copy of a database, with `null`
when there is none. Changed offline by the command `presentation.update` with the payload `{ databaseId, document }`.
The server checks the document with its schema when it carries the command out: the command's own schema is in the web
app's start files, and a wrong document is refused alone, not with everything sent along with it. What the change is
based on stands in `base.presentation`, as in every other command, not in the payload: a revision that stands for the
version, or `{ commandId }` of the earlier command. So a second change made offline names the first one and needs no
guess at the version it will have. On a conflict it appears in "Not sent", with the present document to choose from;
several changes made on top of each other are one entry there, the last, with the reason of the first. Somebody who may
still read the database but no longer change it keeps theirs there too. The page of a row is arranged on the device,
by `arrangePage` and the document of that row's copy, with the changes made there, so a changed value applies at once and
offline. The hidden columns of views are the server's: they follow when the new arrangement has been sent. Copies of a
whole database also carry the names of the rows and people that conditions name. The editor
(`apps/mobile/src/database/presentation`) takes the same steps as the web's, `arrange-page.ts` in the shared package, and
asks the preview route while there is a connection. The page of a row has the header, the tabs and the side column of the web
([ARCHITECTURE.md](ARCHITECTURE.md#an-items-page-on-the-ipad)), and the layout of its type (`resolveLayout`), which it follows when
that changes. The editor arranges all layouts with their rules, header, tabs and columns, one at a time, as the web's does. A section of
a kind that the page doesn't draw on the iPad (`drawn` in `database/page/contents.ts`) is listed there with a note and goes back
unchanged; with the kind in `drawn` it can be moved and changed. For a section with a view it offers the views in the iPad's copy of the
shown database, so not one made for a section (`shownDatabase.ts`). `presentation.update` saves through the same function as the browser's
route (`savePresentation`), so sections and tabs that the person isn't told of stay with a save from the iPad too.

**Filled in by** C3.1 (table, route, frame, command), C3.2 (`properties`, conditions), C6.1 (the page on the iPad), C6.2 (header, tabs, columns, comments and activity there), C6.3 and C6.4 (the editor there), C5.2 (views there), C4.2 (header, side column), C4.3 (tabs,
sections), C5 (several layouts, `view`), C7 (pages outside databases: a space as a second kind of owner).

## Row keys

**For.** `WEB-12`: each project counts for itself, no key is used twice, and an old key still finds its row.

**Shape.** The ID cell keeps its number, which is what is sorted and compared. The key travels beside the cells:

```
{ values: { <ID column>: 12 }, keys: { <ID column>: "WEB-12" } }
```

A project key has 1 to 10 letters from A to Z and digits, a letter first; it is typed in any case and stored in
capitals (`projectKeySchema`). A row's key is a project key, `-` and the number (`rowKeySchema`).

**Keys of other rows** (C1.2). `keys` has the same form wherever a row is described:

| Place | Where the key stands |
| --- | --- |
| The row itself | `DatabaseRow.keys` |
| A formula, and formulas over related rows | `EvaluationRow.keys`; the evaluator gives formulas the text of `rowKeyText` |
| A relation cell | `RelatedRow.keys`. Shown is the key of the first ID column of the other database |
| A rollup of an ID column with `numberBy` | The list holds the finished texts instead of numbers, which `rowKeyText` leaves as they are. Without `numberBy` it holds the numbers, as today |
| The frame `relatedRow` | `raw.keys` only; the app fills in `label.keys` from it, as nothing is sent twice |
| A row that only a filter names (C8.1) | `RelatedRow.keys` and `raw.keys`, as for the rows in cells |
| The list of rows to choose from (`rows/search`) | `FoundRow.key`: the finished text of the first ID column, also of one that counts all rows together. It finds rows as well: present keys by any part, a former key only typed in full and only for whoever may know it (`findByKey`) |

Related rows are in an answer only if the reader may read them, and their keys come with them.

**Rules**

- **One function gives the text people see**: `rowKeyText(config, value, key)`. Cells, exports, buttons, MCP, search,
  filters and formulas all call it. It is in a file of its own, because `views.ts` can't import `databases.ts`.
- **Where there is a key, it is shown**, whatever the settings say. They decide only what is shown without one.
- **Public pages** get `keys` for the ID columns they show, and no `numberBy`. A key left behind by a former project is
  not among them: a visitor's `CanRead` is marked (`visitor`), because its `grants` says `true` for what the link reaches.
- Whoever doesn't get the whole settings of a column with `numberBy` (public pages, partial readers) doesn't get the prefix
  it had before either: a row without its key would show a made-up one.
- Only the server writes `keys`. A client can wish for one when it makes a row (C1.6, next rule), and never change one.
- **Wished keys** (`wished-keys.ts`): `reserveKeys` writes them into `item_keys`, without a row, before any number of the
  request is given out, and raises the counter where needed. `claim` then gives each to its row, right after the row is
  inserted, and `settleKeys` finds it there. It is all one transaction, so nothing stays reserved without a row. A key in
  the table is refused, whoever has or had it. A column that was switched has keys of both forms, "12" and "TASK-12", which
  are the same text to people: whoever looks for a key looks for both (`sameText`). `keys` of a
  request isn't part of `createRowInput`, which is also the form of the iPad's command.
- Numbers are given out by `settleKeys` alone, inside the transaction of the write (C1.1). Counters only go up, and a
  key stays reserved when its row is deleted for good.
- **On the server one function reads them**: `addKeys` (`item-keys.ts`), called by `enrichRows`. It has the one place that
  asks who reads. It comes before the relations are cut down to what they may read (`keepReadableRelations`), and an answer
  has the keys of the columns it sends only (`onlyKeys`).
- Text conditions compare the key, number conditions the number (`FilterKind` `"key"`). Sorting: prefix, then number. So a
  filter saved on the number of an ID column gives the rows it gave.
- If the relation or the key column loses its meaning, keys stay and new rows get none. Choosing a column again gives every
  row a key; the former ones stay reserved for it.
- **Another key column is refused** (`project_key_used`) while rows have the keys of the one there is: it would give every
  row a new key. Changing the keys of projects is C1.5.
- **A row keeps its last key** when its project is cleared or deleted for good. In another project it gets a new one, and
  back in a former project its old one.
- **The key of a project** is one of a kind among all projects, those in the trash included, and can't be changed or
  cleared while rows of the project show it (until C1.5). It is checked in `settleKeys`, so in every way of writing. A
  project that gets its first key gives it to the rows it has. A copy of a project, and a row made from a template, starts
  without a key.
- A row whose key changes while its number stays is written again with its cells in another order: open screens, devices
  and the search index only notice a change of `pages.props`.

**Decisions**

- *`keys` holds only columns with `numberBy`*, and is absent when there is none. The text of any other ID column
  follows from its prefix and number, and sending it with each row would cost room in the device copy.
- *A row without a key shows its bare number*, never a key put together from what the reader happens to know. After
  switching on, the server gives every row with a project its key, so this is the case of rows without a project.
- *Letters from A to Z only.* A key is typed into addresses and messages. The older `prefix` of a plain column still
  accepts other letters, so an old key can look different from `rowKeySchema`: it is found, never sent in `keys`.
- *`item_keys` holds "12", not "TASK-12", for plain columns* (C1.1; the plan expected the whole text). When `numberBy`
  is switched on, the old texts are therefore written with their prefix as old keys, in capitals ("Task" and `TASK` are
  the same key). When somebody switches it on by hand, this leaves out a prefix that a project has as its key; a tracker made
  of databases that are there [reserves those too](#using-existing-databases).
- *Switching off* gives a row the number `item_keys` has for it from before, else the next one. Where rows without a
  project counted on with the prefix of the column, they keep these numbers, and no other row gets them. Keys stay reserved,
  and switching on again gives them back.
- *The number of a counter that isn't stored* starts after the highest number `item_keys` has with that prefix.

**Version.** None: a key changes with its row.

**Copies and files.** A copied row gets a new key. A copied database keeps its numbers and gets counters of its own;
old keys aren't copied. Exports contain the whole key. An import can bring keys (C1.6): they are reserved before any
number is given out, and a conflict is reported, never overwritten. A CSV file's keys count only with `keepKeys`: without
it the column is left out and named, as the iPad's import expects.

**Partial readers** get the current key of the rows they may read. An old key only if `item_keys` names its project
and they may read that project; an empty project counts as hidden, and so does one in the trash. `mayKnowFormerKey`
(`item-keys.ts`) is the one function for it, for what a row's `keys` holds and for what a typed key finds. Prefixes and
"next number" only for readable projects. The key of a hidden row gets the same answer as one that never existed, and a
refusal names the key and nothing else. One exception: what the ID column itself showed before it counted by project (TASK-12) finds
the row for everybody who may read it, as it did before; it is still not sent in `keys`. Search shows cell text only from the columns they are sent.

**Finding by key** (C1.3). `findByKey` (`apps/server/src/key-lookup.ts`) is the one place that says what a typed key
finds for a person; the route `GET /api/items/by-key/:key`, search, the routes that take a row and the MCP tools go
through it. `parseItemKey` (shared) says what has the form of a key: a project key or the prefix of a plain column, `-`,
a number, in any case. `item_keys` is the index of current and old keys; a plain column has its numbers there ("12") and
its prefix in its settings, so its former prefixes are not found. No item: 404, the same for a key of nothing, of an
item the person can't read, of one in the trash and of one deleted for good. An item is judged by the role on it; an
old key, or one left behind by a former project, needs the whole database or a role on the project `item_keys` names.
Keys are only looked for in the databases the person reads as a whole and in the rows shared with them, so what others
have neither takes a place among the matches nor costs time that would show.
Among the keys that only begin with what was typed, the lookup stops after 20 rows whose ID column the person isn't sent,
so a longer key behind them is found only when typed in full.
On the web, `/item/:key` opens the one match, or offers the choice.

**Keys in texts** (C1.4). A link to an item is stored like any link to a page: `pageLink` with `attrs.pageId`, nothing
else. No key, title or status is ever in the document, so nothing had to be migrated and an older app shows the title.
`itemMarks` (`apps/server/src/item-links.ts`) is the one place that says what a person may see of the linked items: key
and status (`ItemMark` in `@nibloft/shared/link-kinds`), by the id of the page. An item that isn't there and one that they
can't read are left out alike. The status is the item's status column; without one there is the key alone, and a row
without a key has no entry. `items` comes with:

- `GET /api/pages/:id/links`, for all links of a text at once, and with `?ids=` for up to 50 written since;
- `GET /api/pages/:id/content`, `GET /api/pages/:id/history/:versionId` (also as the device's `/content/history/version`) and the
  page of a public link, whose visitors get only what the published database shows them.

Texts without marks (Markdown, search extracts, backlinks, mentions, reminders, to-dos) have "WEB-12 Fix login" in place
of the title. Markdown has `[WEB-12 Fix login](address of the page)`; `withPageLinks` makes it a `pageLink` again when the
words are the key, the title or both, for the person who writes. The search index has neither: a search finds a page by the
titles of the items it links to, not by their keys.
`GET /api/items/by-keys?keys=WEB-1,WEB-2` (up to 50, for the browser) answers `items`, `{ asked, page, item }`, for the keys
that name one item for the person; a key of none, of a hidden one or of several is left out without a word. What the
person can reach is looked up once for all the keys (`itemsOfKeys`), and an account may ask 120 times a minute. The web asks it
about keys typed or pasted. "@" asks `GET /api/search?kind=row&rowTitles=1&q=`.
The event `database` makes the web read the links of the open texts that link to one of its rows.
On the iPad (C1.8) a typed or pasted key is offered as a link and "@" finds rows, both in the app's own copy, without a
connection; `by-keys` is not open to devices. A link shows what that copy says. For items that are not in it the app asks
`GET /api/pages/:id/links?ids=`, open to devices where discovery has `operations.documents.links`, with the browser's answer
for the same person; it is kept in memory only. Without either, the link says "Not on this iPad" and no title.

**Links and formatting in comments** (C23.1). `comments.format` is "plain" or "markdown", and what the latter means is in one
place, `@nibloft/shared/comment-format`: `parseComment` gives blocks, `writeComment` their text, and reading what was written
gives the same blocks. Nothing makes HTML of a comment: the web draws the blocks with its own elements, and
`commentHref` lets addresses through.

- *A link to a page is `[@](/page/<id>)`.* The server drops the words it was sent with (`storedComment`), so no title or key is
  stored. `comment_links` has the targets of each comment, written with it (`noteCommentLinks`) and gone with it; `listBacklinks`
  adds the pages of the comments that a person may read, from the time their part of the page's history begins.
- *Comments are listed by one function*, `listComments` (`apps/server/src/comments.ts`): for the panel, the iPad's two copies,
  the activity list, notices, their e-mails and backlinks. It gives those from `historyStart` on, and the reader's own whenever
  they wrote them. Whoever asks for one comment, its files or a thread asks `givenThread` or `threadForReader`: what isn't given
  is "not found", also with a right to write. See "The past" in "Partial readers".
- *Without its formatting* a comment is `commentAsText`, by `commentTexts` for a reader, and within the spaces of the token that
  asks (what is made for somebody else goes through `withoutTokenScope`): notices, push, e-mail, the activity list and
  backlinks. The signs of bold, italic, code and links go; those of lists and quotes stay. A page is its key and title, or 🔒.
- *Devices.* A comment comes with `format: "markdown"` when it has that and with no `format` otherwise, so a plain one is the frame it
  was. The iPad app draws the blocks of `parseComment` with its own elements, as the web does (C23.4); an older one shows
  the text without its signs, or as it is stored. Discovery has `operations.personal.commentFormats`: `comment.create`,
  `comment.reply` and `comment.edit` then take a `format`, as the browser's routes do. Without one (an app from before), a new
  comment is plain and an edit keeps the format. Contract version 4 stays.
- *Writing on the iPad* (C23.4): `CommentEditing` in `@nibloft/document-model/comment` is the comment while it is written, with the
  keys of the web's editor. What is stored of it goes through `@nibloft/shared/comment-document` on both.
- *Whom "@" offers* there: `GET /api/mobile/v1/personal/comments/people?pageId=`, to whoever may comment on the page, with the people
  that the browser's list has for them.
- *Both must look the same*: `packages/shared/test/fixtures/comment-looks.json` has comments, hostile ones among them, with what is
  shown of each. The web's test and the iPad's (`commentFormat.test.tsx`, `looks.test.tsx`) draw all of them. `comment-typed.json` there has what
  is typed and what is stored of it, for both editors.

**Pictures, files and reactions of comments on devices** (C23.4). A comment comes with `files` and `reactions` when it has any,
in both of the iPad's copies, by `listComments` like the comment itself.

- *Files:* discovery has `operations.personal.commentFiles`. `GET /api/mobile/v1/personal/comments/file?id=` answers with a picture's
  smaller copy (`&w=640`) or a part of the file (`Range`, 2 MiB at most), to whom `listComments` gives the comment; for everybody
  else, and for a file that no comment has, it says the same as for one that doesn't exist. The app fetches a file when a
  discussion shows it, or when it is opened, and keeps it (`comment_files` in the replica, 200 MB at most) until the comment goes, the
  access ends or the person signs out.
- *Files that are added on a device:* discovery has `operations.personal.commentFileWrites`. They come over the upload in parts
  (`target: { kind: "commentFile", pageId, key }`), from whoever may comment on the page, and wait there for their comment like a
  browser's: a day, then they go. `comment.create`, `comment.reply` and `comment.edit` take `files`, the ids of all of the comment's. The
  id comes from the account and `key` (`commentFileIdOf`), so the comment is whole on the device before anything is sent, and a file that is sent
  again is the same one. A comment never comes without its files: the command is refused with `comment_file_missing`, whatever the reason
  (gone after its day, somebody else's, of another page), and the app sends the files again.
- *Reactions:* discovery has `operations.personal.commentReactions`. The command `comment.react` (`{ id, sign, given }`) says how it is
  to be, not that it changes, so that it can come twice; whoever may comment may send it. A reaction makes the comments of the page
  new for the devices that have them. So does a new name of somebody who gave one.

**iPad.** `keys` is a field of the row frame. A related row (`relatedRow`) comes with the number of its first ID column in
`raw.values`, and that column in `relatedSchema`, as far as the reader gets the column (C8.5): the app finds and shows such
a row by its key without a connection. The app never makes a key: a row made offline shows an empty ID until it
is synced. A row that had other keys has them in `formerKeys`, a field of the row frame that is left out when there are
none, and that `mayKnowFormerKey` decides like the web's lookup; about 30 bytes for each such row. When somebody gains
access to a former project, its key comes with the row's next change.
The app looks keys up in its own copy: `database_row_keys` (`apps/mobile/src/database/model/rowKeys.ts`), written in the
transaction that writes the row's frame and removed with it. It holds nothing that the frames don't, so search, the pickers
and `/item/WEB-12` work without a connection. A row whose frame comes with fewer keys loses the others. Rows that are
there as related rows only are found by the pickers, not by search. While the server answers, it has the last word on a link
to an item: devices have the route above, with the browser's answer for the same person. When a share of a
project ends, the device loses its keys at the next refresh, with access to a part on or off.

**Filled in by** C1.1 (tables, `settleKeys`), C1.2 (`numberBy`, `keys`, all places that show an ID), C1.3 (find by key,
in use), C1.4 and C1.8 (links in texts),
C1.5 (change a project's key), C1.6 (imports, wished keys), C1.7 (iPad).

## The change record and events

**For.** A change is described once, with the same fields, whatever caused it, and written down in up to two places, in
the transaction of the change:

- **The change record** (`row_changes`, C9.1): always. Kept long, holds little. People see it as "activity".
- **An event** (`events`, C22): only if a handler wants this change: notices, automations, plugins, GitHub. Holds what
  the handlers need, and is deleted soon after.

The table, the kinds of values and the rule for writing events follow the measurement of package 0.4.

**Shape** (`recordedChangeSchema`, `rowEventSchema`)

| Field | In `row_changes` | |
| --- | --- | --- |
| `operationId` | `operation`, 16 bytes | The same for everything one operation wrote, written like a UUID. From an iPad: the command's id |
| `at` | `at` | Milliseconds since 1970 |
| `kind` | `kind`, number | `row.created`, `row.changed`, `row.moved`, `row.trashed`, `row.restored` |
| `source` | `source`, number | `web`, `ipad`, `api`, `agent`, `automation`, `button`, `form`, `recurrence`, `import`, `plugin`, `github`, `other_side`, `date_shift`, `column`, `copy`, `repair`, `unknown` |
| `depth` | `depth` | 0 for a person's action. It ends loops |
| `causeId` | `cause` | The line of the record that a handler reacted to, or null |
| `actorId` | `actor_id` | The person responsible, or null when nobody is known or the account was deleted |
| `executor` | `executor`, `type:id` | What carried it out for them, or null |
| `databaseId`, `rowId` | `database_id`, `row_id` | |
| `cells` | `cells`, JSON | By column id, `[before, after, labels?]`; null for a new row |

A line of the record has its number as `id` as well. An event has its own `id`, the line's number as `changeId`, and
`snapshot`: cells of the row after the change, or null.

```sql
CREATE TABLE row_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  operation BLOB NOT NULL,
  kind INTEGER NOT NULL, source INTEGER NOT NULL, depth INTEGER NOT NULL, cause INTEGER,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, executor TEXT,
  database_id TEXT NOT NULL,
  row_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  cells TEXT
);
CREATE INDEX row_changes_row ON row_changes(row_id, id);
CREATE INDEX row_changes_database ON row_changes(database_id, id);
```

**What a cell holds**

| Value | Record | Event |
| --- | --- | --- |
| Text, number, date, one option, checkbox | before and after | the same |
| A text over 1,000 characters | `{ "length": 20000 }` | in full |
| A list: relation, several options, people, files | `[removed ids, added ids]` | the same |
| A column that got another type | whole values before and after, also when one is a list | the same |

`labels` is `{ column, names?, databaseId?, by? }`: the column's name, the names of options and files by id, and once per
relation the other database. `by` (since C9.2) says that the cell changed with its column: this was `deleted`, got another
`type`, or lost the `option` the cell had. Older lines don't have it. **Never the title of a row or the name of a person.**

**Rules for the record**

- **One line per changed row and operation.** Several writes to a cell become one entry, with the first "before" and
  the last "after". Lines are never changed.
- **Recording wraps the whole operation**: `recordChanges(tx, context, () => …)`. Whoever starts it gives the context
  (`changeContextSchema`: operation, source, depth, cause, actor, executor), and everything written until its end is
  noted. Small functions among the writers know neither the person nor the source, and nobody guesses them from
  `updated_by`. The lines are written at the end, **inside the same savepoint**, so a part that is rolled back leaves
  none.
- A new row, an imported one too, has a line without cells. What it held at first follows from its present cells and
  the later lines.
- The title of the row is a cell as well, under the id of the database's title column. Row templates have no lines.
- *An earlier state* is the present one with the "before" of every later line put back, newest first. No starting point
  is stored, only since when a database is recorded (`recordedSince`, `row_change_starts`): since it was added here or
  the record began, and later once old lines were deleted. The date of the database itself says less: the Notion import
  brings the original one. An earlier state can't give back long texts, the order inside a list, and what is older than
  that time.
- *Formulas and rollups have no lines.* They aren't stored in the row and follow from its cells.
- *Size*: 100,000 **lines** of the everyday mix (options, numbers, dates, people, one cell each) take at most 45 MB with
  the indexes. Moving an item to another project writes three lines, for the item and both projects, so 100,000 such
  moves take about 133 MB.
- *How the lines come about.* Temporary triggers on `pages` tell the recorder the first time an operation touches a row,
  and how it was. At the end the recorder compares that with how the row is then. So every write inside an operation is
  noted, by whichever function, and `recordChanges` inside another one is a part of the outer one. What the server
  tidies up in other rows runs in `tidying(source, …)`.
- *An operation of many transactions* (the Notion import, which adds all rows first and fills them later) gives each of them
  the same context and says `unfinished`. A new row then has its one line all the same: filling it writes no other,
  unless somebody changed the row in between. Handlers of events are asked about it when it is complete (`finishRows`);
  until then it is in `unannounced_rows` ("New rows that aren't complete yet" below).
  A row that was there before can get more than one line, if other rows are linked to it at different moments.
- *What cells meant* is taken from the column as it is, and from how it was before the operation. So a deleted column still
  has its name in the lines, and a deleted option too.
- *The net*: triggers note what no operation announced, with the source `unknown` and no actor. They are SQL alone, and
  silent while an operation is recorded, so a change is never written down twice. In their lines there are the cells
  that changed, without `labels`, and **lists are whole**, before and after. As `operation` they write
  `randomblob(16)`: each line is an operation of its own. Texts over 1,000 characters they shorten like everybody else.
  The functions that read the record even this out. What the net catches makes no event. **Nothing of the server ends in
  it**: `test/setup.ts` fails every test in which that happens, and `test/row-change-places.test.ts` lists every place
  that changes rows and fails when there is a new one. In the record of a database there are still lines of it, from before
  C9.4.
- *Writing many linked rows*: an import belongs directly in `recordChanges`, which is its transaction (`immediate`). A
  second one inside or around it makes each import into the same database slower than the last. It writes the other side
  of its links once per row there, at the end (`syncTwinsOfNewRows`), and not once per imported row. So an item that two
  lines of the file name, where it can have one project only, goes straight to the last one and takes no number in the first.
- *What many rows cost*: one line per row, also when a column changes. With 20,000 rows that is 20,000 lines and 7 to 8 MB
  for a changed type, a deleted option or a deleted column, and 3 to 4 s of work (5 to 8 s on a busy computer) in which the
  server answers nobody else. Loops over rows prepare their `UPDATE` once: compiling it again for each row, with all the
  triggers of `pages`, took about five times as long as everything else.
- *Characters* are counted as SQLite's `length()` does (`textLength`), so an emoji is one and not two as in
  JavaScript. Otherwise a text the net keeps could be refused when it is read.
- A change of order alone inside a list writes no line: nothing was added or removed. The recorder leaves the cell out,
  and the line if no cell is left.
- A row deleted for good takes its lines with it. Otherwise they stay as long as the row, or as the history limit of
  the space allows.
- *Old lines* go every hour (`cleanRowChanges`) in spaces with a history limit, under the same review and grace period as
  page versions (HISTORY-RETENTION.md). Without a limit they stay.
- `kind` and `source` are stored as the position in their lists in `row-events.ts`. New ones are added at the end.
- *Reading*: only `changesOfRow` and `changesOfDatabase` (`row-change-log.ts`), which ask for the reader and check the
  role on each row, and the activity list (`activity.ts`, below). The first two give what is stored: nothing of them goes to
  anybody as it is.

**The activity list** (C9.2): `GET /api/pages/:id/activity?filter=all|changes|comments&cursor=…` gives 50 entries of a row, newest
first, for the browser, API tokens and, since C6.2, devices (discovery flag `database.activity`), which get what the browser gets.

- *From three places*, merged by time: the change record, the comments (one entry each, with the beginning of the text), and
  the versions of the page's text (one entry per person, hour and token, a restored version its own).
- *Three questions for each entry*, all asked on the server; a client leaves nothing out itself.
  1. The role on the row (`requirePageRole`). Else 404, as for a page that isn't there. The same for pages that are no rows.
  2. The time: nothing before `historyStart`. Of the line with which the row came to the reader, only the column that gives
     access is told, since the other cells changed while the row wasn't theirs. A version of the text counts only when
     the one before it is from their time too: it says who edited since that one. A comment counts by its own time, and says
     "commented" instead of "replied" where the beginning of its thread isn't given. A link to an item is told of from when that
     item was theirs, too.
  3. Each value. Columns are those the row itself is sent with (`readableColumns`, `narrowedToRow`); each related row is
     checked by itself; option names are those the column is sent with. See "Partial readers" for what is gone.
- *Nothing says that something is missing.* An entry with nothing left isn't sent. The pages are counted after that, so each is
  full. Ids are hashes, and a cursor is the time and the id of the last entry that was **sent**: a number of the record
  would tell how much happened in between. `unrecorded` (the first line is gone, or there never was one) is told only to
  who may see all of the past.
- *No limit to what is read for one answer.* A page that ended early would say that there is something the reader isn't sent,
  and one that said "nothing more" would leave out what they may see. After every 1,000 lines others get their answers, and
  the reader's access is asked for anew. 50,000 lines that aren't for a reader take half a
  second to a second, and nobody else waits longer than about 0.1 s.
- *A comment of somebody else that was deleted* (`comment.deleted`, by who has full access to the page) is a line of the record, with
  whose it was and when it was written, and never its text. It counts as a comment for the filter, and is told only to who was given
  the comment. Deleting one's own leaves no line. In the entry its author is a person taken out of a cell without a column, so
  that every app draws it.
- *Numbers the server gives* (`unique_id`) are left out for everybody: they'd name the key in the former project.
- *Who did it.* `person` is responsible, `via` carried it out. The name of an automation goes to editors of its database, that
  of a button to who is sent its column, that of a plugin to everybody. That of a token goes to its owner and to who has the whole of
  every database above the page (`mayNameTokens`), here and in the versions of a page; others get `agent: ""` or
  `via.name: null`, and are shown "via the API".
- *Sentences* are made by `activityLine` (`@nibloft/shared/activity`), from the kind, the source and the cells, for every app.
  It gives keys of texts, not texts. **A new kind or source needs its sentence there**, and a line in the test beside it.
- *Live.* No event of its own: the web asks again when the row, a comment on it or the reader's rights change, and only
  while the list is on the screen. Edits of the text show when it asks the next time.
- *Not on paper.* No way of printing an item prints its activity, nor the name of a tab that has nothing else.
- *What it can't say.* There is no source for templates, so a row made from one reads as made by the person. A CSV import reads like
  any other.

**The web links of a page** (C12.1): `web-links.ts`, table `external_links`, routes under `/api/pages/:id/web-links`, for the browser and API
tokens. They aren't open to devices yet (C12.5), nor in the device's copy of a database.

- *Access* is the role on this page and nothing else, as with files. Every refusal is the 404 of a page that isn't there.
- *One line for each address on a page.* `address` is what an address is known by, and `webLinkAddress` of `@nibloft/shared` the only
  place that makes it; `url` is what opens. A provider finds its links by `reference`, its own name for the thing (below).
- *Two titles.* `title` is what the address says of itself, `name` what somebody called it; people see `name`, else `title`, else
  the address. So whoever refreshes a link writes `title` and never has to ask whether it was renamed.
- *`by_member`* says whether who added the link was a member of the space then ("Writing a link provider" says what for); false after a move to another space. Who it was isn't kept.
- *`provider`, `reference`, `kind`, `state`, `data` and `refresh_at` are empty* without a provider that knows the address. `checked_at` says
  when the page was read, or from when the provider's last answer is: the date of the state.
- *The server reads an address once*, after the answer to adding it, through `fetchLinkPreview`, and not at all if a provider knows it.
  One budget for each person, `app.pageReadAllowed`, counts this and link previews. Reading the links, or the row, never
  fetches anything.
- *They come with the row*, as `webLinks` beside it, so that the page needs no request more. The event `web-links` names the page, goes to the people
  who can read it, and has their open page read the row again. Its trigger looks at the title, the name, the kind, the state, and a date that was over a day old.
- *The section "Links" comes with the first one* in a database without a kind of link; layouts say nothing of it, as their `links` section
  is stored in every database. "Add web link" in the page's menu (`useAddLinks`) is the way to the first. An ordinary page has
  the section too (`PageSectionLinks`), and asks `GET …/web-links` for it.
- *Nothing copies them*: of two items with one pull request both would follow it. No public answer, export or MCP tool has them.
- *Not in the change record.* It knows cells, making and trashing, and a deleted comment; a web link is none of these.

**The pages linked to a page** (C12.3): `added-links.ts`, table `page_links`, routes under `/api/pages/:id/page-links`, for the
browser and API tokens. They aren't open to devices yet (C12.5), nor in the device's copy of a database. Not to be confused with
the links in a text (`page-links.ts`, table `links`).

- *One row for each pair*, on the page it was added to (`page_id`): that page has it under "Links", the other one (`target_id`)
  under "Linked from". The same pair the other way round is refused, in `addPageLink`; only the same way round is a key of the table.
- *Access* is the role on both ends. Reading asks for the ends one by one (`pageReader`), so a page that somebody can't read, or one
  in the trash, is in no list and in no count. Adding and removing need editor on the holder and viewer on the other, and every
  refusal is the 404 of a page that isn't there, before anything is said about the other page. The limit of 100 counts only what the
  person adding can read.
- *Live.* The event `page-links` names one end and goes to the people who can read both; the other end gets one of its own. A new
  title, trashing and moving are told by the events for those, after which the web asks again.
- *Nothing copies them*: duplicates, templates, exports, the backup of a space, public answers and MCP are without them.
- *Not in the change record*, as web links: it knows cells, making and trashing, and a deleted comment.

**The files of a page** (C4.5): `GET /api/pages/:id/attachments` gives what is attached to a page (`page-files.ts`), for the browser,
devices and API tokens; `PATCH` and `DELETE /api/pages/:id/attachments/:fileId` rename and delete one, for the browser and devices.

- *It is on no page by itself.* `files` isn't one of the standard sections: somebody puts it there in "Customise page".
- *Which files*: those whose `page_id` is the page, but for what another part of the page shows and would break without: its cover,
  the PDF of a File page, a cover a device is still choosing, and files that are in a cell of the row, or were according to the change
  record. Taking a file out of a cell can be undone, and not everybody who reads the row is sent every column.
- *Access* is the role on this page, and nothing else is asked: a guest with one item has its files, though the database is "not
  found" for them. Every refusal is the 404 of a page that isn't there; a locked page answers 423 to who may edit it.
- *In the text* is decided on the server for each answer: the ids that stand in the stored text and, while somebody has the page
  open, in the text as it is being typed. The client sends and loads nothing for it. It is looked at again when a file is deleted
  (409 `file_in_text`, `file_in_other_text`, unless `?used=1`), so a list that is a moment old can't delete one in use unasked.
- *Live*: the event `files` with the page, to the people who can read it. A page made in the same burst sends none.
  Edits of the text send none either: the mark changes when the list is read the next time, which is also when the window gets the
  focus.
- *On devices* (C4.6, `operations.assets.pageFiles`) the same routes answer, with the same checks. A change by a device carries
  the generation and an `Idempotency-Key` like its other online writes, so one sent twice happens once. Files are added through
  the upload stages with the target `attachment`, which takes rows too. The event `files` doesn't reach devices: the frame of a row
  has `files`, a digest of the ids and names its section would list, and triggers on `attachments` put a changed row into the
  journal, so that a copy on the screen hears of it with everything else. It is there only in databases with a layout that has the
  section. The mark "in the text" isn't in it.
- *Not on paper, not on public pages*, like the activity: neither the list nor the name of the section or of a tab with nothing else.

**Rules for events** (C22)

- *An event only if somebody wants it.* At the end of the operation each handler is asked once per changed row, in the
  transaction: a short look at the change and its own tables, nothing outside, no code of third-party plugins. So the change
  and its event are one transaction. For the new rows of a Notion import, that transaction notes that handlers still have
  to be asked: see "New rows that aren't complete yet" below.
- `snapshot` holds the columns that handlers named, only for the row changed directly and never for the other side of
  a link.
- `event_deliveries` has one line per event and interested handler: `state` (waiting, done, given up), `attempts`,
  `next_at` (from when on it may be taken: at once, after a failure, or when the time of the attempt under way is over),
  `effects`, `error`, and `decision`: what the handler decided when the change was written, for example the automations
  that apply, with their versions (C16.1). A worker takes a line for a limited time. If the server stops, the line is
  taken again.
- So a handler runs **at least once**. One that changes Nibloft stores its effect key in the same transaction and
  does nothing the second time. The keys are in `effects` of its line, each with a few ids that the change gave, so a key is
  the event, the handler, and a name for what was done: every automation has a name of its own. A handler that calls
  something outside must bear a repetition.
- Ten attempts within a day (after 10 s, 1, 5 and 30 minutes, 1, 2, 4, 8 and 8 hours), then the line is given up and
  listed for administrators. A failing handler delays no other.
- Events of one row arrive in their order; different rows don't wait for each other. So while one attempt waits for the
  next, the later events of the same row wait too, for that handler only.
- What a handler writes is an operation of its own, with the depth of its event plus one and `causeId` = `changeId`. A
  change with a depth of 5 is offered to nobody (`MAX_EVENT_DEPTH`). The server keeps count itself while a handler runs
  (`event-depth.ts`), so one that forgets to say it doesn't go on forever.
- What the worker writes about a line doesn't wait for the disk; effects do. If the power fails, a line may be delivered
  again.
- Finished events are deleted after 14 days, given-up ones after 90. The history limit doesn't touch them. A row that is
  deleted for good takes its events with it, waiting ones too.
- **The two tables hold other events too**, with content of their own and not this shape: comments (C10.1), also those on
  plain pages, and work from outside (GitHub, P6.2). So the tables don't require a database, a row or a line of the
  record.

**New rows that aren't complete yet.** The Notion import adds all rows first and fills them later, and handlers should
hear of a new row when it has its cells. So the transaction that adds a row also puts it, with the number of its line, in
`unannounced_rows`. Whoever takes it off that list asks the handlers in the same transaction, with the operation, source
and person of its line. So `row.created` comes once, and before everything else about the row:

- *When the import is over*, also if it stops with an error (`finishRows`).
- *When somebody else changes the row before that*: a new name, the trash. First comes `row.created`, with the row as it
  was until then, and then their change.
- *When the server starts* (`announceRowsLeftBehind`), for the rows of an import that its end cut off, whether by a
  restart, an update or a crash. The server doesn't wait for this: it already answers and imports while these rows are
  announced, and a change to one of them announces it first, as above. After a restored backup that Nibloft notices,
  handlers inside Nibloft are asked too; what goes outside is given up and listed like other waiting deliveries.

**A new row can therefore be incomplete.** In the last two cases `row.created` can come with a part of the cells, or none.
The rest follows as `row.changed`: from the import that still runs, or from the next one, if somebody starts it. So a
handler that waits for a value on a new row also has to listen to `row.changed` (C10.1, C16.1).

A row that is deleted for good leaves the list with its line. The hourly cleaning leaves the lines of rows on the list
alone (`cleanRowChanges`).

**Where each source is set**

| Source | What | Set by |
| --- | --- | --- |
| `web`, `ipad`, `api`, `agent` | What a person, a script or an agent does with rows: cells, titles, new rows (from a row template and from a file too), trash and restore, an old version whose title comes back, undoing an import. **Changing a column too**: the rows whose cells change with its type, a deleted option or a deleted column have the source of whoever changed it, on both sides of a two-way relation | `requestChange(req)` for requests: the login or the token says which. `commandChange` for commands of the iPad, under the command's id. `withChangeOrigin` for its online actions (`mobile/access/operations.ts`), `newOperation("ipad", …)` for files it sends |
| `automation`, `button`, `form`, `recurrence` | Steps and rows they make | `withChangeOrigin` around the requests that the server sends itself (`automations.ts`, `routes/automations.ts`, `routes/buttons.ts`, `recurrences.ts`), and the steps of the iPad (`mobile/parity/actions/execute.ts`) |
| `plugin` | Whatever a plugin does through the API, and the timer | `withChangeOrigin` around the plugin's requests (`app.ts`), `mobile/personal/timer.ts`. `executor` names the plugin |
| `import` | New rows from CSV, files, ZIP archives, PDFs, notebooks and whiteboards, and from Notion; also what a later Notion import changes in rows and columns that are there. `executor` is `import` for people, scripts and automations alike, `actorId` is who started it | `importing(change)`: `routes/databases.ts` (CSV), `routes/import-files.ts`, `routes/surfaces.ts`, `routes/notion.ts` |
| `copy` | A duplicated row; the rows in a duplicated page, in a page made from a template or the gallery, and in the example content. `executor` stays: a token, a plugin | `copying(change)`: `routes/databases.ts`, `routes/pages.ts`, `routes/gallery.ts`, `routes/home.ts`. On the iPad `commandChange`, by the type of the command |
| `other_side` | The row on the other side of a link, and the one that lost it | `tidying` in `syncTwin` and `syncTwinsOfNewRows` (`databases.ts`), and at the end of the Notion import |
| `date_shift` | Dates of the rows that wait for a row | `tidying` in `subitems.ts` |
| `column` | What the server does by itself because a column has a new meaning: numbers given, cells cut to one entry, the links of a kind completed, or removed when it is switched off | `tidying` in `link-kinds.ts`, `property-meanings.ts`, `item-keys.ts`, `database-mutations.ts` |
| `github`, `repair` | Nothing so far. A plugin or a repair that writes rows inside the server passes its own | |
| `unknown` | The net: only lines from before C9.4 | |

`row.moved` isn't written so far: rows can't be moved to another database.

**What isn't recorded, on purpose**: the order of rows (a drag would write a line that nobody wants to read), the text of
a page (it has its versions), icon and cover, whether a page is locked, row templates, file annotations, search texts and
"last edited". A database or a page that goes to the trash with rows in it writes no lines for them: they are as they were,
and come back with it. The space a database is moved to isn't a change of its rows either. A file that gets another name in
its cell isn't noted: the list holds the same file.

**Decisions**

- *`kind` says what happened, `source` how it came about.* The plan has "import", "copy" and "other side" in both lists.
  An import makes `row.created` with the source `import`.
- *What the server tidies up has a source of its own* (`other_side`, `date_shift`, `column`) in the operation of the
  person, with the same actor, depth and cause. If a row is changed directly and tidied up in one operation, it has one
  line, with the direct source.
- *More sources than the plan names.* With `form` and `recurrence` nobody with an account acts at that moment, `column`
  is the server's own work after a column changed, and `unknown` is the net.
- *A changed column has the source of the person*, not `column`: they changed those cells, from the web, the iPad or by an
  agent. Its rows share one operation, so a list can still show "changed the type of Size, 312 rows" as one entry.
- *No kind for "deleted for good"*: the line would vanish with the row.
- *Two lists mean removed and added; a list beside anything else is whole.* So one form is enough, and nobody has to
  know the column's type at that time.
- *Each step of a button or an automation is an operation*, on the iPad as on the web, where each is a request. The
  `executor` holds them together.
- *An answer to a public form has no actor*: its steps run as the author of the form, who didn't fill it in.
- *Requests can't say where they come from.* `requestChange` takes the source from the login or the token. For what the
  server asks of itself (a button, an automation, a recurring template, a plugin) it is kept in the process
  (`withChangeOrigin`).
- *Operations have a UUID of their own.* The id that the web sends with an edit (`x-nibloft-edit`) can be another text
  and doesn't fit into 16 bytes.
- *Neither a space nor a project is stored.* The space would be wrong after a database moves. The project at an earlier
  time follows from the lines of its column, for rights from `row_scope_past` (C28.1).

**Version.** None. A new optional label needs nothing. Any other change of the stored form comes with a migration of
the record, which is kept for years; waiting events are converted or read in both forms.

**Copies and files.** Never copied or exported: a copy starts with `row.created`, source `copy`. A backup of an account
or a team (SCOPED-BACKUPS.md) doesn't have the record or the events either. A backup of the instance contains all of it.
After it is restored, waiting deliveries inside Nibloft go on: what they had done came back with them. Those that go
outside may have gone out since, so they are given up and listed for administrators, in the transaction that gives the
sync a new incarnation at the first start (`mobile/changes/generation.ts`). The server is sure to notice by itself only a backup
that Nibloft made, by the mark in it, and a database without the file beside it (`nibloft.db.mobile-generation`). After any
other restore, `NIBLOFT_ROTATE_SYNC_INCARNATION=1` has to tell it (DEPLOYMENT.md), also when an older database is put beside
a newer file: that file moves on only when a device syncs or the server starts, so it often doesn't show the difference.
Without that, e-mails and web requests that were waiting go out again.

**Partial readers.** Nobody gets a line or an event as it is. An activity list is made for its reader: the role on the
row; nothing before `historyStart`; each related row checked by itself. What they can't read is left out, an entry with
nothing left isn't sent, and the line of a move doesn't name the former project. A target that no longer exists is
shown to whole readers only. For events, rights are checked at delivery, on the row as it is then (`forPerson`). An earlier
state is calculated on the server only and never sent.

*Deleted columns and options.* The record keeps their names. Once they are gone, nobody can tell whether they were hidden
from this reader, so they count as hidden for everybody without a role on the whole database (`grants(databaseId)` isn't
`true`), whatever that person could read before:

- The cells of a deleted column, with its name and those of its options, go to whole readers only.
- So does the name of a deleted option of a column that is still there. Others who are sent the column get the change without
  that name.
- A column or an option that is there and isn't sent to somebody is never named to them, whole reader or not. So the
  reader of the record looks at the stored column to tell "deleted" from "not sent".

The activity list does this (`isGone` and `readCell` in `activity.ts`); the functions of `row-change-log.ts` give what is stored.
Where a name is held back, the entry says that the column changed and nothing else, whether the option was deleted or isn't sent.
`eventForPerson` is stricter, and leaves both out for everybody.

**iPad.** Gets neither. Its commands are recorded like changes on the web, with the source `ipad`. It loads the
activity list online, when the section comes into sight, and keeps the entries it was sent (`database_row_activity`) for the
time without a connection: the plain list, without a filter. They go with the row's copy, and as soon as the server answers that the
row can't be read.

**In use:** the change record, since C9.1, and for every way of writing rows since C9.4 (the table above):
`row-changes.ts` (writing, the net), `row-change-log.ts` (reading, old lines), `change-context.ts` (who and by what) on the
server. The delivery of events, since C22: `event-handlers.ts` (the question), `event-delivery.ts` (the worker, cleaning,
the list of what was given up), `event-readers.ts` (what a person may know). The first handler is that of the notices (below).

**Filled in by** C9.1 (table, `recordChanges`, everyday ways of writing, the net), C22 (events, delivery), C9.2 (the
list), C9.3 (time in status), C10.1 (watching), C9.4 (all other ways of writing), E3.1 (space features), C16.1
(automations).

## Writing a handler

A handler is what reacts to changes: notices, automations, web requests. It is code of this repository, registered once
when the server is built (`app.ts`):

```ts
app.eventDelivery.register<{ watchers: string[] }>({
  name: "notices", // stored with each line: never rename it, never reuse it
  label: () => t("notices.title"), // what administrators read when a delivery was given up
  reach: "inside", // "outside": an e-mail, a web request
  rows: (tx) => {
    // Once for each operation: what all its rows have in common.
    const watched = watchersByRow(tx);
    // Once for each changed row. null: no.
    return (change) => {
      const watchers = watched(change.rowId);
      return watchers.length ? { decision: { watchers }, snapshot: [] } : null;
    };
  },
  deliver: ({ event, decision, once, forPerson }) => {
    for (const userId of decision.watchers)
      once(`notice ${userId}`, (tx) => {
        const theirs = forPerson(userId);
        if (theirs) insertNotice(tx, theirs);
      });
  },
});
```

**The question** (`rows`) runs in the transaction of the person's change, for every change of every database.

- Short: a look at the change and at tables of its own. It calls nothing outside and changes no row. If it throws, that is
  logged, the change goes through, and the handler gets no event.
- `change` has the fields of the record, with `cells` in full, and `before` and `after`: all stored cells of the row, the
  title too. Those two are read when they are asked for, so look at `kind`, `source`, `depth`, `databaseId` and `cells`
  first. A new row has no `cells` and no `before`: look at `after`.
- An operation can have thousands of rows. What is the same for all of them belongs in the outer function.
- `decision` is JSON and comes back at the delivery, perhaps after an update of the server: read it as something an
  earlier version may have written. What was decided with a value of now belongs in it. Conditions are checked here, with
  `before` and `after`, not later. If it can't be stored as JSON, that counts as a question that failed.
- **`decision` isn't filtered.** The question sees every cell, whoever may read it. Put ids and names of rules in it, never a
  value that a person gets: a value for a person goes through `snapshot` and `forPerson`.
- `snapshot` names columns whose value is kept with the event. The handler gets the columns it named, not those of others.
  A row with the source `other_side` never has one.
- *What isn't a change of a row* is announced by whoever writes it, in its transaction:
  `announceEvent(tx, { kind: "comment.created", pageId, actorId, content: { commentId } })`, and asked about through
  `others` instead of `rows`. `content` holds ids, no texts of others and no titles. `order` puts events in a row that belong
  together without a page. What a request announces takes the depth of `requestChange(req)`.

**The delivery** (`deliver`) runs later, outside the request, with nobody signed in and no language set.

- *Inside Nibloft*, a change that the handler writes itself goes through `once(effect, (tx) => …)`. The change and the name of
  the effect are one transaction, so it is made once however often the handler runs. `write` can't wait for anything.
- *What it gave*: `once` returns what `write` returned when it was done, now or at an earlier attempt. So a step that adds a row
  returns its id, and the next step has it after a restart, too. It is kept with the delivery as JSON of at most 2,000
  characters: ids, no texts of others. Nothing comes back as `null`.
- *Where the transaction is somebody else's*, `claim(tx, effect)` does the same: false means it was done before. It throws if no
  transaction is open. `if (claim(db, "step")) await call()` would be wrong: a stop in between loses the step for good.
- *Changes of rows* also say where they come from: `recordChanges(tx, delivery.context("automation", actorId, executor),
  () => …)` inside `once`. For requests to the server's own API give that context to `withChangeOrigin`.
- *Loops.* Whatever a handler writes or announces, also through the server's own API and after a wait, counts as at least one step
  further from the person than its event, with the event as its cause, even if it forgets the context. After five steps nobody
  is asked any more. That ends a loop, but it still allows a wide tree: five handlers that each answer every change of the
  others can make thousands of changes out of one. So a handler that changes rows by itself, such as the automations (C16.1),
  says no to everything with a `depth` above 0, unless reacting to reactions is its purpose.
- *Outside*: say `reach: "outside"`, and give the receiver `key`. It is the same at each attempt and never that of another
  delivery. A handler does one or the other: one that changes Nibloft **and** calls something outside would repeat the call
  whenever a later step fails. Let it announce an event of its own inside `once`, and let a second handler, outside, send it.
  Then each request has its own ten attempts and doesn't hold up the automation.
- *One target must not hold up another*, so each has an `order` of its own. Events with the same `order` wait for each other, and
  without one all that have the same `pageId` do: a target that is down would keep all other requests about that row waiting.

  ```ts
  once("step 3", (tx) =>
    announceEvent(tx, { kind: "webhook.requested", pageId: event.pageId, order: `webhook ${automationId} ${step}`, content }),
  );
  ```
- *A failure* is thrown. The next attempt comes by itself. `signal` ends when the time of the attempt is over (`seconds`, 60 if
  not said): give it to `fetch`. An error is kept for administrators as its kind only (`TypeError`), because its text may
  quote a cell. To tell them more, throw a `DeliveryError`, whose text is shown as it is and must hold nothing of a cell, a
  title or an address. What can never succeed isn't a failure: return.
- *Several rows at once* (`parallel`, 4 if not said), so a slow answer for one row doesn't hold up another. But the server has
  one thread, which all handlers share with the requests: what `deliver` does without waiting should take milliseconds.
- *A stop of the server* gives what is under way five seconds, while the API still answers. Then it is taken again after the next
  start, once the time of the attempt is over.

**Steps through the server's own API** (for C16.1). An automation makes its changes through the same routes as a person, so that
rights and rules are the same. Then the transaction is the route's, and each kind of step is kept from happening twice in its own
way. None of this is built yet, except where it says so.

- *Change cells* (`PATCH /databases/:id/rows/:rowId`): the route writes in one `recordChanges`. The claim has to get in there:
  hand it over in the process, beside the origin that `withChangeOrigin` carries, never in a header. The route calls it as the
  first thing in that transaction. If it says false, the route writes nothing and answers as if it had. Refused or undone, the
  claim is undone with it. The same way works for every route that writes in one transaction.
- *Add a row, create a page* (`POST /databases/:id/rows`, `POST /pages`): these take an `Idempotency-Key`, stored in the same
  transaction as the row, for 30 days, and answer a repeated request with the row that was made then. Give them `key` with the
  step, such as `${key}-2` (letters, digits, hyphens and underscores only). **The repeated request has to be the same**: with other
  content it is refused with 409 (`idempotency_key_reused`). So a value worked out from "now" or from a cell that may change since
  has to be fixed first: the time in `decision`, a short value as the result of a `once` before the step. An administrator can try
  a given-up delivery again for 90 days: after 30 the row would be made a second time, unless the id of the first was kept
  with a `once` after the step.
- *Write content* (`PUT` or `POST /pages/:id/content`): **no transaction can hold the claim.** If somebody has the page open, the text
  goes into the live document, which is stored by itself (`collab.ts`, `editContent`). So "once" can't be promised here, and
  C16.1 has to choose and say so where people read it: *at most once* (`once("step 2", () => undefined)` before the request: a
  stop in between leaves the text out) or *at least once* (the same after it: a stop in between adds the text twice).
  Replacing the whole content can be repeated without harm; adding to the end can't.

**Rights.** `event` says only which page, when, by whom. What the event holds comes in two ways:

- `forPerson(userId)` gives what this person may know **now**, or null: no role on the item any more, account disabled, item in
  the trash, from before `historyStart`, or nothing left that they may see. Hidden columns, related rows they can't read and
  names of options they aren't sent are gone. Of the change that brought an item into a project of theirs (`entranceOf`) they get
  the access column and what was added to lists, no value from before. Whatever writes to a person (notice, e-mail, push) takes its result, the type
  `PersonalEvent`, and never the event. Of something that isn't a change of a row it says that it happened, without the
  content: read what the ids name with that person's rights. Call it as late as possible, inside `once`.
- `unfiltered()` gives everything, whoever may read it. It is for work that nobody is shown and whose rights are checked
  elsewhere, such as an automation, which asks for the role of its owner. `test/event-delivery.test.ts` has the list of files
  that may use it, each with its reason.
- `decision` comes back as it was stored, and what `once` returns too: neither is filtered.

Two things `forPerson` leaves to the handler:

- Its rights are those of now, but the values are those of the change: a cell that was changed again since is told as it was then.
- `actorId` is only an id. Whether the reader may know that person, by name or at all, is for the handler to check.

The tables are never sent to a client. The one exception is the list for administrators (`/api/admin/event-deliveries`, in
Administration › Activity log while there is something in it): the handler's label, times, attempts and the reason, without the
row and without anything of a cell.

**Tests.** `await app.eventDelivery.idle()` looks for work and resolves when none is due. To be past a wait:
`UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'`. `test/event-delivery.test.ts` has examples of each rule here.

### Handlers of a feature for spaces

A handler that belongs to a [feature for spaces](PLUGINS.md#features-for-spaces) isn't registered in `app.ts`. The feature
lists it in `space-features.ts`, and `feature-work.ts` registers it behind the question whether the feature is on. How to write one,
and jobs, timers and notices, is in [What a feature does by itself](PLUGINS.md#what-a-feature-does-by-itself). Product management has
one of each for GitHub, and no handler yet. Jobs and rounds of timers are events too, named `job.<name>` and `timer.<name>`, so all that is said above holds for them.

- It has no question of its own: `wants` says as data which changes it is told of. Ours looks at a database once for each
  operation, and keeps no event where the feature is off.
- Before each attempt and with each `once` the same is asked again. If the answer is no, the event counts as done, also when
  the handler failed because of it: that is nothing for administrators to look at.
- **What waits while somebody switches the feature off is dropped** in the same transaction, in the space or for the
  whole server. It doesn't come back with the feature: nobody expects a request about last week's change. A handler
  that is at work at that moment can change nothing more; one that calls something outside may have done so already.
- *What was given up stays listed.* An administrator's retry is refused while the feature is off there (409 `feature_off`), as it
  would do nothing and look as if it had. Once the feature is on again it is delivered: somebody asked for just that.
- *`events.workspace_id`* is for what is about a space and no page of it. With neither, an event reaches no handler of a feature. It
  goes with its space, as others go with their page.
- *`event_deliveries.space`* is the space at the time of the change, and decides only whose turn it is. Whether the feature is on is
  asked of the space where the page is now.
- *After a move* to another space, `decision.columns` can name columns as they were where the change was made, while `space` is where the
  item is now. Read the columns again before writing.
- *For plugins of others (E3.2)*: `wants.events` takes any name, also `notice.given`, which holds whose notice it is, and the jobs and timers
  of other features. A plugin needs a fixed list of names it may ask for. And what a handler gets (`decision`, `keep`, `unfiltered()`) isn't filtered
  by anybody's rights: the events of a plugin have to go through `forPerson` for the account it works for.
- *Lines of timers go as soon as they are done* (`brief`): with a round a minute they would be thousands.
- *Known limit*: if the plugin policy forbids a feature and allows it again while an event waits for its next attempt, the event is
  still delivered. A policy is only asked about at the delivery; changing it doesn't look for what waits.

**Decisions**

- *One time for "taken until" and "next try"* (`next_at`): both say from when on the line may be taken.
- *Effect keys are on the line, not in a table of their own*: they are needed exactly as long as it is.
- *A given-up line lets the next events of its row through.* An administrator who tries it again later accepts that it comes
  after them.
- *Outside work caused by inside work after a restore isn't caught*: an automation that was waiting when the backup was made
  runs again and announces its web request again. Its `key` is a new one. A receiver that must not see that twice needs an
  identification made from the first event, in `content`.
- *The question isn't bounded in time*: it is code of this repository. A slow one makes every save slow.

**Known limits**

- After a line is given up, the next event of the same row begins with ten attempts of its own. If a target is gone for good, its
  queue empties at one event a day. For web requests (C27): give events older than a day only one attempt.
- Thousands of events waiting behind one that fails make each look for work slower (10 ms with 8,000).
- After the clock was far ahead, lines taken then wait until that time comes.
- A question that fails is logged for each row of an import, and the server's log has the whole error, which can quote a cell.
- All handlers are given the same `cells`. Don't change them.
- `forPerson` judges columns by the database of the event. If rows can be moved to another database one day, look at it again.

## Writing a link provider

A link provider knows some addresses on the web and says more of them than their title: "PR #41 · merged". It is code of this
repository (`LinkProvider` in `apps/server/src/link-providers.ts`, C12.2). A feature for spaces lists its own under `linkProviders`; one
that belongs to no feature and is always on goes into `LINK_PROVIDERS`. The first is GitHub (`github.ts`, [GitHub repositories](#github-repositories)).
The one in `test/link-providers.test.ts` shows each rule, and the one below is an example in few lines, not GitHub's.

```ts
linkProviders: (app) => [
  {
    id: "github", // stored with each link: never rename it
    name: () => "GitHub",
    privateTitles: true,
    kinds: { pull: (reference) => `PR #${reference.split("#")[1]}` },
    states: {
      open: { label: () => t("github.open"), tone: "green" },
      merged: { label: () => t("github.merged"), tone: "purple" },
    },
    recognise: (url, space) => pullRequestOf(url, connectedRepositories(app.db, space.workspaceId)), // { reference: "owner/repository#41", kind: "pull" }
    refresh: async (links, { space, signal }) => {
      const found = await askGitHub(links, space.settings(), signal);
      return found.map((pull) => ({ reference: pull.reference, title: pull.title, state: pull.merged ? "merged" : "open" }));
    },
  },
],
```

- **The reference** is the provider's own name for a thing: the same for all spellings of its address, and with everything that
  `refresh` needs, as it is all it gets beside the kind. Lower case, if capitals make no difference there. 300 characters at most.
  A second link with the same reference on a page is refused like a second address, once the provider has looked at the first.
- **`recognise`** must be fast and wait for nothing: the whole server waits while it runs. It is called once while a person's link is written, and
  for every link that nobody knows when they are looked through. So it looks at the address and perhaps at tables of its own. Say null for what the connection of this space can't read: the link then gets the title of its page, as without a provider. If it
  throws, the link is added as a plain one. The first provider that knows an address keeps it.
- **`apart`** is for a provider with several connections in a space, each with a token of its own: it says by which of them a reference is
  read. Those of each are then asked about, fail and wait by themselves, so an expired token of one holds up none of the others. Left out, all links of a
  host in a space are one. It gets the reference only and is called for every waiting link, so it must be as fast as `recognise`.
- **`refresh`** gets up to 25 references of one space and one host (and of one connection, with `apart`), each once, and gives a list with `reference`, `state` and, if it
  wants, `title`, `kind` and `data`. What is left out of an answer stays as it was; `title: null` takes the title away ("show number and state only").
  A thing left out of the list altogether keeps its state with its date, and is asked about again in the next turn. **Leave out a link that you
  can't handle instead of throwing**: a throw holds up all links of its host in the space.
- **Who added the link counts, if `privateTitles`.** Such a provider knows a link only if a member of the space added it, whatever their role.
  Somebody who can edit a single item could otherwise add one address after the other and read the titles of everything the space is connected to.
  A guest's link is a plain one (`by_member` in the table), also in later rounds and when they become a member. A member who wants its
  state removes it and adds it again. Who may read the item reads the titles of its links as before. Links from before
  the column was there count as a guest's. What counts is the moment of adding: a member who leaves the space and keeps the item by a share
  goes on reading the states and titles of the links they added, also of a connection that came later.
- **What it says is the text of a stranger.** Titles are cut at 300 characters and lose control and direction characters. An entry
  with a state or a kind that isn't declared, or with over 4,000 characters of `data`, is refused as a whole. `data` is for the
  provider's own use and is sent to nobody.
- **When it is asked.** `refresh_at` is the queue, so nothing is lost in a restart. A new link comes first, a fraction of a second after it was
  added. Then each comes again after `every` (15 minutes if not said), those that waited longest first. At most four requests run at once, and no
  more than 300 links a minute for a provider and 100 for a host (the host of the links, in all spaces together). If there are more links than that
  allows, the turns take longer. Links from before the provider was there are looked through in its first round in a space, and again every hour.
  The date of an answer is when it was asked for.
- **When it fails**: throw. An answer that is no list, or has nothing usable in it, and one that takes over 30 seconds, are failures too. Then this
  host in this space (with `apart`: that connection) waits for 1, 5, 15, 30, 60, 120 and then always 360 minutes, and nothing else waits with it. Those
  it was asked about then come one at a time, after the others, so one link that it chokes on doesn't take others along. `new SlowDown(seconds)` is for "come
  back later", a day at most. Its links keep their state with its date. Administrators see the provider, since when and why under "Not
  delivered" in Administration › Activity log while it lasts; the reason is the kind of the error only, or the text of a `DeliveryError`.
- **When the connection is new or repaired** call `app.linkProviders.again(id, workspaceId)` after storing it: pauses are over, old links are
  looked through, and all are asked about at once. An answer that was under way counts for nothing. A space where the feature comes back gets the same by itself.
- **When a connection is gone** call `app.linkProviders.release(db, id, workspaceId)` in the transaction that removes it. The links it knew in that space are
  plain again, without their title and state; names that people gave stay. Where a space has several connections, a fourth argument
  says which references were of this one: `(reference) => reference.startsWith("owner/repository#")`. What `recognise` still knows is found
  again within the hour, so it mustn't know what nobody can read there any more. Switching the feature off needs no such call.
- **When the provider tells of a change**, by a call from outside or regular asking of its own:
  `app.linkProviders.linksChanged(db, "github", { reference, state, title }, workspaceIds)`. It changes all links to it and gives their number. `db` can
  be the transaction of `once`. **`workspaceIds` are the spaces whose own connection told it.** Somebody in another space can have a link to the
  same private thing by guessing its address, and must not get its title from a connection that isn't theirs. `"everywhere"` is for what anybody can read there.
  An answer of `refresh` that was under way doesn't replace what came this way.
  A fifth argument, `asOf`, is the time when it was so, if that isn't now: that of the event for a call from outside, that of the question for regular asking
  (not when the thing was last changed). What is known from later stays, whatever arrives last, and the link is asked about in the next round; of two from the same moment the last one to arrive
  counts. A time still to come counts as now, and a link whose news is over `every` old is asked about in the next round.
  **Send the title along**, if you know it: a link that had no answer yet otherwise shows its state beside a bare address until the next look.
- **The feature is asked about each time**: before a round, before an answer is stored, in `linksChanged`, and when the links are read. Where it is off
  the links are plain, and their stored state waits. So does the title, if `privateTitles`.
- **Live.** A new title, kind or state sends `web-links` for each page that has the link. If more than 100 pages change within 150 milliseconds,
  nobody is told, as with every burst: they show it when they are read next.
- **Not built on the delivery of events (C22) or the timers of features (E1).** A delivery is given up after a day, while a link is refreshed for
  as long as it exists; and a feature's timer goes through its spaces one after the other, so one slow provider would hold up the next
  space. What is used of them is E1's question and C22's way of naming errors to administrators.
- **A page that moves to another space** has plain links there, without the title too: both came through a connection of the old space. They
  are looked through within the hour, but not by a provider with `privateTitles`: `by_member` is false after a move. Who added them can be a stranger in
  the new space who still has the page by a share, and whoever moves it may never have seen them. A member adds those again that should have a state.

**Tests.** `await app.linkProviders.idle()` runs a round and what follows from it. Time is `Date.now()`, so `vi.useFakeTimers({ toFake: ["Date"] })`
gets past a pause.

**Filled in by** C12.2. E3.1 makes it a formal step of a feature, P11.1 is the first provider and added `apart`, P11.2 goes on with it, C12.5 shows states on the iPad.

## Watching and notices

People watch pages and rows, and are told of what happens there and when an item is assigned to them. Which columns count is
what `taskColumns` says (above): another column of people tells nobody.

**Tables.** `view_watches` has a line for each person who watches a saved view; stopping deletes it, as nobody watches one by
itself. `page_watches` has a line for each person and page: watching or not, why, since when. Off is a line, too: whoever
stopped doesn't start again by itself. A line says nothing of access. `notifications` has the notices of assignments and of
watching. Mentions, replies and reminders stay in `comment_notifications`, `page_mentions` and `reminders`, which the pushes of the
iPad read.

**Watching begins by itself** (`watchByItself`, rows only) for whoever makes a row, comments on it, is assigned to it or is
mentioned by name (not with a group). `users.watch_prefs` turns a reason off (`{ "assigned": false }`; missing is on), set
with `PUT /api/account/watching`. What is watched already stays. Lines of a file, a form or an automation make nobody watch as their maker.

**What tells whom**, never whoever did it:

| What | Who | Shown as |
| --- | --- | --- |
| Added to the column "Responsible" | that person, watching or not | assigned |
| Status, due date, who is responsible | those who watch | the change, from what it was to what it is |
| A new comment | those who watch and have no mention or reply for it | comment |
| A mention, a reply | that person, as before | mention, reply |
| Added to those who watch by somebody (`POST /api/pages/:id/watch/people`) | that person | added |
| Somebody reacted to a comment | its author, watching or not | reaction, with who gave which sign |
| An item came into a saved view | those who watch the view, whether they watch the item or not | entered, with the views |
| A feature for spaces tells something | whom it names, if they can read the page and want that kind | feature, with its sentence |

Of an automation or a recurrence (`depth` above 0, or that source) only assignments and the status are told, without a name;
whoever set it off isn't told. What a copy or a form writes counts like a change by hand. Rows that come with a copy of a page
and its database are nobody's news.

*An import* tells each person once for each database: "Ben imported 5,000 items assigned to you", on the page of the database.
The line has `imported` in its content, and the items are counted from the change record when it is given: those that are still
there and still theirs. A single one becomes a notice of that item. They watch each of them. Whoever reads only a part of the
database gets a notice for each item instead: the number would tell of items they don't know of.

*Many rows changed at once* ([above](#changing-many-rows)) are one notice for each person, with what automations did because of it. Their lines
wait side by side, with the operation in `group_key`, until the last one is due and no event of the operation is on its way. Then each is looked
at like any other, and `giveMany` makes one of what is left: of the strongest kind, `many.items` says of how many, `many.more` how many others
were changed that they watch. It is on the page of the database; whoever reads only a part of it gets it on the first of the
items, and only items they can read are counted. A single one is a notice of that item. One e-mail and one push, as for any notice.

**Watching a view** (`view-watching.ts`). The question looks up the watched views of the database (one query for each operation) and
asks of a changed row only whether a column changed that a filter reads, through formulas, rollups and `$blocked` too
(`storedInputs`, `blockedInputs`). A cell that changed with its column (`labels.by`: an option or the column was deleted, or got
another type) doesn't count: one act on a column is no news of each item that had it. It keeps those columns with the event; who
made or last edited the row, and when, is no cell and is read from the page. The delivery works out for each watcher, with their
rights and as "me", whether the view shows the row as it was after the change and whether it did before (the change undone).
Only "not before, but now" is told; a new row, or one moved from another database, was not there before. At the giving the view has
to show the row still. All of it goes through `viewFor`: whoever can open the database, and of a linked view the page it lies on.
A view of a layout's section and one whose filter names "this page" can't be watched. Whoever has only a part of a database gets
no views of it today, so nothing is told or named through one, not even of items they can read. *When a part gets views,* `viewFor` is the
place; then `viewsEntered` also has to take what `forPerson` cut from the change that brought a row to them as "not before".

*Not told:* what comes in because time passes, or because another row changed (a rollup, the title of a linked page, a blocker
that is closed or opened again), an item that is restored, and a change of the view's filter. Nor what an edit brings into a view
only because of who edited it last, or when: how that was before isn't recorded. *An import* is one line for each view, counted as
its rows are delivered, and once more when it is given (`broughtInto`): those that the view shows then with the watcher's rights, and
didn't show before the import. A single one becomes a notice of that item; if none is left, nothing is told.

**Reactions to a comment** (`noteReaction`) are written into their line in the transaction of the reaction, without an event. The
line is the comment's (`group_key`: its id), so all of them, whoever they are of, are one notice: while it waits, and after it was
given until it is read. It holds who gave which sign. `reactionsLeft` compares that with what the comment still has, when the
notice is given and each time it is read, so one that was taken back is told nowhere, and a notice of which nothing is left isn't
there. A sign that is in a line already isn't told again when it is taken back and given anew. By e-mail it belongs to `watched`, and only
while they watch the page. Pushes do the same.

**Of a feature for spaces** (`feature-notices.ts`, `noteFeature`). One kind, `feature`, for all of them: `content.feature` has the
key (`<feature>.<kind>`) and the sentence in each language, written down when it was told. So the inbox runs no code of a feature, a notice
can still be read when the feature is gone, and a device needs to know nothing about it (`text` in its frame). Switches are by key and place in
`users.feature_notice_prefs` (`GET` and `PUT /api/account/feature-notices`); a missing one is as `FEATURE_NOTICE_DEFAULTS` says. Whether
the feature is on, and the kind wanted, is asked when it tells, when the notice is given and before the e-mail (`FeatureWanted`), the
rights as with all others. What was given stays after the feature is switched off. A kind is offered only to members of a space where
the feature is on, and to people who were told something of that kind: to others it would say that the space uses it. *Not a push:* a new kind of
push needs a new version of the contract with the relay.

**Adding others** needs the role commenter. Offered and accepted are only people whom the one who adds knows and who can read the
page then (`addableWatchers`); anybody else is refused alike (`not_addable`), whether they exist or not. Whoever watches already
isn't told. *Decided:* somebody who had stopped watches again when a person adds them, unlike with what begins by itself: somebody
asked for it, and the notice says who. That they had stopped isn't shown.

**From change to notice** (`notices.ts`):

1. *The question*, in the transaction of the change, makes people watch and notes who might be told: ids only.
2. *The delivery* asks `forPerson` for each of them, and writes only what it gives into a line that waits. The line is found by
   person, page, doer, and whether it is a comment (`group_key`), so what the same person does next joins it: from the first
   value to the last.
3. *The giving*: five minutes after the first change (`ready_at`) a worker looks once more. Are they still allowed to read the
   page, and was it in their part of its history? Is the assignment, the change or the comment still there, do they still watch?
   What is left is given (`delivered_at`); if nothing is, the line goes. The wait is in the table, so a restart changes nothing.
   After a stop, a line waits for events of its page that are still on their way, unless they failed several times.
4. *The inbox* (`inbox.ts`, `GET /api/notices`) reads all four tables and applies the rights of that moment again. What cannot be
   read isn't there and isn't counted.

Read and later are in the tables themselves (`read_at`, `later_until`), and so is done for `notifications` and `reminders`. Done for
mentions and replies is `mobile_personal_notification_dismissals`, where the iPad notes it, too. Notices of `notifications` that
were done 90 days ago are deleted.

**By e-mail** (`notice-mail.ts`). The giving announces the event `notice.given` (`GivenNotice`) for handlers with
`reach: "outside"`: by then changes are joined and the wait is over. The content is ids, and `about`: `assigned`, `watched` or
both, the kinds that people choose from (`ACCOUNT_EMAIL_KINDS`; `users.email_prefs`, a missing one is as `EMAIL_DEFAULTS` says).
The handler `notice-mail` wants it if mail is set up and one of its kinds is on, and when it sends, it reads the notice through
the inbox's own function (`readGiven`), so whatever the inbox wouldn't show at that moment isn't in the e-mail, and a person who
lost access gets none. Each notice is a stream of its own: one that can't be sent holds up no other. It is sent at least once: a
stop between sending and noting it sends it again. Notices of an import that are given one by one share a `batch`, and the last
one announces them together: one e-mail.

**Live.** `{ type: "notices" }` to the person whose inbox changed, `{ type: "watching", pageId }` to those who can read a page whose
watchers changed.

**iPad** (C10.4). The personal stream has every kind of notice as frame `notice` when the app asks for it (`includeNotices`,
[`mobile/personal/README.md`](../apps/server/src/mobile/personal/README.md)); without that it sends the old three as before. `deviceNotices` reads them
with the inbox's own rules, so a device is never sent more than the browser shows. A frame has times instead of a list: both the
server's inbox and the app get the list from `noticeState`. A notice also says by what its reader reaches the item (`source`), because
the app has no list of all rows: it hides a notice once neither the page nor its `source` is in its catalog, before the server has
taken it away. What is done with notices, and watching a page, are commands without a base (`notices.read`, `notices.done`,
`notices.later`, `page.watch`, `view.watch`). They count from the time they were made, which is in their id: what was decided since, here or
in the browser, stays. Two things have no record of when they were decided, and there the last to arrive counts: that a reminder was put
off, and that somebody stopped watching a view. `putOff` says what the rule means for "later". Who watches a page comes from the
browser's route when the page is open, and the last answer is kept (`page_watching`) until the page goes. What a notice says can
change without a write to it, as when a reaction is taken back: `0039_s23_notices` moves the stream's clock then.
Watched views (`watched_views`, C10.6) are asked for and kept the same way, with no name of what the account can't open there.
Adding others needs a connection: whom one may add is only true at that moment, so it isn't kept. What one watches by oneself
and the kinds of e-mail are fields of `preferences.set` (`watch.*`, `email.*`). A new kind of notice
needs its words in `noticeSentence` and a symbol in `NoticeLine.tsx` of the app; the frames carry any kind of `NOTICE_KINDS`. It
needs no higher contract version: an app from before keeps a kind it doesn't know as it came, with all that the server says of
it, and shows it once an update knows it. Until then the browser counts one more than that app. The sign of a reaction that it
doesn't know is left out, and the colour of an option is grey. A field that is there today has to keep its form: another one is
refused, and with it the whole answer. Apps built before this was so (0.5.1 and earlier) don't ask for `notice` frames.

**As pushes to the iPad** (`notice-push.ts`, C10.3). A second handler for the same event, `reach: "inside"`: all it does is put the id of
the notice into the outbox (`mobile_push_events`), for each iPad of the person that wants one of its kinds. A notice about both kinds is one
push, that about the assignment. The rights, whether they still watch, and whether it was read or done meanwhile are asked when it is sent
and when it is tapped (`eventDestination`), with the same function as for the e-mail (`noticeFor`). The relay and Apple get
the kind and nothing else: no title, no name, no id, no number for the icon. The kinds are those of the e-mail, chosen for each
iPad, in the app and at `/api/account/push`. The app starts with all of them but `watched`.
What was put off comes back as a push, too: the worker looks every few seconds for a `later_until` that was reached in the last five
minutes, in all four tables. Such an event has `again` and the time as its version, and goes out as `reminder_due`, whatever it was
about. It is sent if nobody did, read or put it off again since. Several that come back together are one push.
Several pushes of one kind that wait together are sent as the first of them. If that one is given up, the next that is still news is sent.
A server asks its relay which kinds it takes ([contract](../packages/mobile-push-contract/README.md#wire-rules)) and sends an older one only the first
three; the app shows the others when it is opened. A new kind of push needs a new version of that contract, a bit in `categoryBits`,
the CHECK and the bits in the trigger of `0041_s25_push_kinds`, and its text in the app's `Localizable.strings`.

**Later packages.** *Automations (C16.1)* get the same events, `comment.created` too.

**In use** since C10.1, e-mail and settings since C10.2, views and adding others since C10.5, on the server and on the web; the
inbox and watching pages on the iPad since C10.4, the settings, views and adding others there since C10.6,
pushes since C10.3, one notice for many rows since C13.1.

## The filter tree

**For.** One filter per saved view instead of today's three lists.

**Shape** (`filterTreeSchema`), in the view's settings as `filter`

```
{ mode: and | or, items: [ condition | { mode: and | or, items: [ condition… ] } … ] }

condition  { propertyId, operator, and at most one of
             value       text or number, as today
             values      ids, only with the operator any_of
             rowIds      exact rows of a relation, or "@page"; only with contains and not_contains
             categories  status categories; only with is and is_not }
```

One level of groups, 50 conditions in a group, 100 in all, with 1,000 ids in all `values` and `rowIds` together.
`propertyId` can be a reserved field: `$pageType` or `$blocked` (with `checked` and `unchecked`).

**Rules**

- **Several ids mean "one of them".** `contains` with `rowIds` and `any_of` hold when the cell has at least one of them,
  also in columns with several values; `not_contains` holds when it has none.
- With `rowIds` only the ids count. No title is stored, and a row is never looked up by its title.
- *"This page"* is `@page` in `rowIds`. The server puts in the page of the placement whose access it has just checked,
  never one named in the request. A query without a page answers "this view needs a page".
- *"Is blocked"* (`$blocked`) is worked out by `openBlockers` in `subitems.ts` from the rows the evaluation is given, which
  are those the reader may read, once per evaluation. A blocker that isn't among them blocks nothing. What "closed" means to
  it stands in `holdsUp` there, and nowhere else. It reads two columns of *other* rows (`blockedInputs`): whoever evaluates
  row by row works the view out anew when any row changed. Without dependencies it is a condition without effect.
- A condition without effect (no value yet, column gone) is **skipped**, as today: neither true nor false. A group with
  nothing left is skipped too. A tree with nothing left lets every row through.
- *Public pages fail closed*: an unknown operator, a deleted target or a condition that doesn't fit anywhere in the
  tree means no rows. For conditions with `rowIds` this holds already (C8.1): each row they name must be a live one of the
  relation's database that the link's author can read. Beside other conditions, an "or" list goes on with the remaining
  ones today; from C14.1 on it doesn't.
- **The database's own views have no page.** They can't store `@page` (400 `view_needs_page`), and a copy of a placed view
  made there gets the page's id instead. Evaluated without a page all the same, such a condition lets no row through,
  with either operator.
- *Titles.* The answer with the views carries the titles of the rows they name in `related`, those the reader can read. A
  missing one is hidden, in the trash or gone: nobody is told which.
- One function in `shared` evaluates it: web, API, charts, exports, public pages, device lists, iPad.
- A new row in a filtered view gets the values that every row of the view must have: from the conditions of an "and"
  root, and from groups with a single active condition.

**From the three lists to the tree** (C14.1). Until then the lists stay, and C8.1 (`rowIds`), C2.3 (`$blocked`) and C11
(`categories`) add their fields to `viewFilterSchema`. That schema drops fields it doesn't know, so a field must be
declared there first. The migration then only wraps:

```
{ mode: "and", items: [ …simpleFilters, { mode: filterMode ?? "and", items: filters } ] }
```

The group is left out if there are no advanced filters, and `filter` if there are none at all. Conditions keep their
order and content, those without effect included. It rewrites the stored JSON of **every** view, also of linked views
and of views in the trash, and removes the three lists. `filterConditionSchema` accepts every condition that today's
schema accepts.

**Decisions**

- *Empty lists are refused.* If the last entry of `rowIds` could be taken out and stored, "none of these" would read as
  "no condition" and show everything.
- *`any_of` is new and `is` stays as it is*, with one value. So the migration changes no condition.
- *100 conditions*, because two full lists of today have 50 each and must fit. *1,000 ids*, because the text that
  identifies a device's list, and a batch of commands, may have 256 KB.
- *`categories` is a kind of value, not an operator per category*, so "not closed" is one condition:
  `is_not` with `done` and `cancelled`. A row without a status, or whose option is gone, is in no category.
- *Grouping by category* is a setting beside the column, `groupCategories` and `subGroupCategories`, so that `groupBy` stays a
  column's id. An app that doesn't know it groups by option. The keys of the groups are `$` and the category.
- *Whoever narrows a row's cells evaluates afterwards.* A filter moved into SQL has to join the readable ids, or "is
  empty" gives another result.

**Version.** None: it is a field of the view's settings. Every key there has its own revision on devices
(`config:filter`).

**Copies and files.** `copyTree` replaces the ids inside; a condition on a row outside the copy keeps it, and `@page`
stays. File exports contain the rows, not the filter.

**Which rows of a relation are groups** (C8.2). `relatedGroups` (of `groupBy`) and `relatedSubGroups` (of `subGroupBy`) in
the settings of a board: `"all"`, `"used"`, or `{ filters, filterMode? }` on the columns of the related database, without
`rowIds`. Absent: those used, as on every board from before the setting (`relatedGroupsOf`). Grouping a board by a relation
to another database writes `"all"` (`groupedBy`, in the app and for assistants).

- The rows come from `GET /api/databases/:id/groups` (`relation-groups.ts`, server), those the reader may read, in the
  manual order of their database, 100 at a time. The first answer has `later`: the ids of rows beyond it that a card links
  to, in the same order, so that no column changes its place when the next ones are asked for. Only for whoever reads
  all cards. Without these rows `groupRows` gives the groups that cells name, by title.
- The filter is evaluated on the server only, and said of the whole related database: who reads a part of it gets the
  view without the setting, and all the rows they may read.
- A change of the grouping column takes order, folding and this setting with it (`groupedBy`).
- A drag is one `PATCH` of the row with the cells of both groupings, from `moveInput`: of a relation only the link the
  card leaves and the one it gets (see [Writing links](#writing-links)). Its place among the cards (`after` or `before`,
  C8.3) goes in the same request, never a second one.
- `canMoveBetweenGroups` still says no to relations: it is what lists and tables go by. `takesDroppedRows` says yes, for
  whoever asks for the groups: the boards of the web and of the iPad.
- *Public pages fail closed*: a related database that isn't published names no column, and a filter that can't be
  evaluated as the author of the link gives none. Cards in no column shown aren't published.

**The order by hand** (C8.3). One per database, `pages.position`, shown by all views without a sort. The API takes and
gives places, never positions: `after` or `before` a row, in `PATCH` of the row, in `…/move`, in the device command
`row.setCells` and in `update_database_row` of MCP.

- *A place is said relative to one row the person sees*: right after the one above, or right before the first of the group
  (`placeAt`, shared). Both rows are then neighbours in the one order, so they are in every view that shows them.
  `after: null`, before all rows, isn't "first in this group": it would pass the rows of the others.
- *Positions have gaps* (`row-order.ts`, server). A move writes the moved row alone; where no number is left between two
  rows, those around are spread out again, as few as will do. A database numbered one by one, as before, is spread
  out once on one side of the place, by the first move into the middle of it.
- *The last to arrive holds.* A place has no revision to compare: it is said relative to a row, not to a state. A row that
  went to another group is still a place. One in the trash, of another database or unreadable is `unknown_place`,
  and then nothing of the request is written.
- *In the change record* a move alone has no line, as before; with cells it is their one operation.
- *Rights*: an editor of the whole database, since the order is everybody's. Somebody with a part of it gets the answer
  of a database they can't read, whatever row they name.

**Partial readers** get views only on pages they can read, and of those none that names a hidden row or has a text
condition on a relation: such a condition compares titles, and nobody can tell whether it names a hidden project. The same
holds for a text condition on a rollup or formula that reads a relation, a column with conditional options or, for whoever
doesn't know everybody, people; for one on a column they aren't sent; and for one that names a person they don't know or an
option offered for hidden things alone. Saving such a condition is refused like one that names nothing. The places of the views are
counted anew, a list of settings that nothing is left in isn't sent, and the tag is made from the settings as they are sent.
People with a role on the whole database see "an item you can't see" for a target they can't read.

**iPad.** Part of the view frame, evaluated on the device. The rows named in `rowIds` are part of the copy, as related
rows without values if no cell names them. The text
that says what a device's list was computed from (`mobileViewMembershipBasis`) is made from the **parsed** tree, whose
keys have one order. The iPad's menu makes the same conditions through `view.update` (C8.5), with the functions the web's
menu uses (`packages/shared/src/relation-filter.ts`). The rows to choose come from the copy and, with a connection, from
`GET /api/mobile/v1/database/rows`, which answers like the web's search. A condition the app doesn't know is kept where it
is when the others are changed, and the view shows the server's list. The titles of rows chosen on the device travel with
the command in its queue (`effect.view.named`), never to the server.

**The iPad's boards and order** (C8.6). The same shared functions as on the web split, order and place the rows. The rows
of another database that are groups come from `GET /api/mobile/v1/database/groups`, which answers like the web's; the last
answer is kept for each view and relation (`database_related_groups`) and goes with the access to the related database or
row. It is asked for after a refresh of the copy, when the board opens and when its setting changes, never on a timer.
- *A drag is one `row.setCells`*: the cells of both groupings and the place, from `cardMoveWrites` and `placeInGap`. On the
  device `withRowPlaced` shows it until its receipt is part of the copy.
- *A neighbour that is gone* (`unknown_place`, or a neighbour made here that was refused) never costs the cells: they go
  out again without the place, under a new wire ID, and what depends on them after them. A place alone is forgotten.
- *A list of groups that only lost some* (`groupOrder`, `collapsedGroups` and those of the rows of columns): when a view
  edit conflicts and the server's list differs from the one it was made on only by groups that are missing, the device
  sends it again without them (`withoutGoneGroups`). Any other difference is another person's change, and stays a conflict.
- *Conditions*: one of a kind the app doesn't have goes out as it was (`foreignFilter`); one of a known kind with a value
  that can't be right is refused on the device, also among those of `relatedGroups`.

**Filled in by** C8.1 (`rowIds`, `@page`: done, in the lists of today), C8.5 (the iPad's menu: done), C2.3 (`$blocked`:
done, in the lists of today), C8.2 (groups of a relation: done), C11 (`categories`: done, in the lists of today and the iPad's editor), C14.1 (the tree, `any_of`, the
migration), C14.3 and C14.5 (the editors).

## Changing many rows

**For.** The same values for many rows at once: `POST /api/databases/:id/rows/bulk` with `{ operation, ids, values }`
(`bulkEditInput` in `packages/shared/src/bulk-edit.ts`), `changeRows` in `row-operations.ts` on the server.

**One service for a change to a row** (`row-edit.ts`). `prepareRowChange` asks everything that decides whether somebody may make the
change, `writeRowChange` writes it, in one transaction. The change of one row, the one of many, a button of a device and what a pull request
does to the status of its item go through it. New code that changes cells for somebody uses it too, instead of asking some of these questions itself.

- **Each row is judged by itself**, in the words that a change of this row alone gets. What is refused for one holds up no other.
  The answer has one line for each id that was sent, in that order, and nothing else: `changed`, `unchanged` (it had these
  values), `refused` with `reason` and `message`, or `not_found`. A row that somebody can't read is `not_found` like one that doesn't
  exist, and nothing of it is stored. A value that a row's project doesn't offer is written as in a change of one row.
- **The whole request is refused** for what is the same in every row: a column that isn't for many (`not_for_many_rows`), or
  the operation id of another change (`operation_reused`). `isBulkColumn` says which columns are for many: those with one value,
  not the title, not lists, relations or files, nor the key of a project.
- **In steps.** A step is a transaction of at most 100 rows and 80 ms, whichever ends first. Steps of all such changes of the server
  run one after another, with a pause after each (`inTurn`), so others have their turn however many changes there are. Before each step, the
  session or token and the rights are asked anew (`recheckRequest`).
- **Keys** are looked up together, 50 at a time and in the same turns (`itemsOfKeys` with the database), not one by one: each look reads
  all that somebody can reach. A key finds what it finds alone.
- **Nothing twice.** `row_operations` has the operation under the person and the id they gave it, `row_operation_rows` what
  became of each row, written in the step that did it. The same request again answers for these rows from there, also if the cell
  has another value by now, and does the rest. A refusal stays one: whoever unlocked the row sends a new operation. Only `not_found` is
  looked for again. More than 500 rows are several requests with one id. Kept for 30 days.
- **One operation** in the change record, with a line for each row that changed; `row_operation_rows.change_id` names it, for taking
  the change back. Dates move dependent rows as always, except rows of the same request: they get their own date.
- **Automations** run for each row as if it was changed by hand, without the request waiting for them. Those a row sets off are
  written down with its change (`row_operation_rows.automations`) and taken out once they ran, so what a stop of the server leaves runs at the next
  start (`resumeRowsChanged`), once for each row. One that was under way when the server stopped isn't begun again: its run says
  so. One that was edited meanwhile doesn't run. Above `BULK_AUTOMATIONS_TOLD` rows the web says so before it starts. *Known fault:* after a
  change of one row, an automation that hasn't run when the server stops is lost, as before.
- **Notices:** one for each person ([below](#watching-and-notices)).
- **API tokens** follow the rules for one row: read-only ones are refused, a database outside their space is not found. The list of
  what a token did has one line for the request, on the database.

**Known limit.** For somebody with a part of a large database a row takes much longer than for others, as their rights on all their rows are read anew
for each (`partOf` in `permissions.ts`). It holds up nobody else. To be solved before `partialDatabases` goes on.

**On the web.** `selection.tsx` has the one model of what has the focus and what is selected in a view; keys for it belong there.
`SelectionBar.tsx` loads with the first selected row.

**Later.** Lists (add, take out, replace), relations, sprint, project and undo are C13.2: `values` then takes the `{ add, remove }`
[form](#writing-links) that one row knows, and `isBulkColumn` lets these columns through. The iPad's command is C13.3 and calls `changeRows`' parts
with one operation id. Whatever changes many rows for somebody (the end of a sprint) uses this, with an id that is the same when it is tried again.

**Filled in by** C13.1.

## Writing links

**For.** Every write of a relation cell. A cell is a list of row ids, and can hold entries that its writer isn't sent: rows in
the trash, and rows they may not read. **A write never removes those, and its answer never tells of them.**

**Two forms**, for the same cell in the same place (`values` of a row):

| Form | Who writes it | What it does |
| --- | --- | --- |
| Change: `{ add?, remove? }` (`LinkChange`, [`link-changes.ts`](../packages/shared/src/link-changes.ts)) | the web app everywhere, the iPad since C2.4 except for a new entry in a cell that takes one, whoever knows what they add | Applies to the cell as it is stored. Two at once both land. |
| List: `[ids]` or `null` | API scripts, assistants, CSV, automations, templates, the iPad for a new entry in a cell that takes one ("Parent", "Duplicates") or with a server that takes no changes | Replaces the entries the writer is sent. The others stay, each after the entry it followed. |

**On the server** both go through `linkWrites` (`link-writes.ts`), in `prepareRowEdit`, so every way of writing an existing
row has them. It reads the cell in the turn that writes it. `cellEntries` says what somebody is sent of a cell, by
`canReadAs`. Which of its entries come and go, as its writer sees them, is `edit`: what somebody with rights on a part may do is
asked of that ([Writing with rights on a part](#writing-with-rights-on-a-part)), so a refusal tells of no hidden entry.

- The limits and rules (500, one entry only, circles, the other side) are checked on the result. The 500 count what the
  writer can see, and only when something is added, so that a refusal doesn't tell of the others and an overfull cell can
  still be cut down.
- Only rows that are newly linked are checked. A hidden or trashed one under `add` is refused like an unknown id. Under
  `remove`, what the writer can't know of is passed over in silence, like a row that isn't linked.
- *Trashed entries.* Who has a role on the whole related database may name one under `remove`: it goes, on both sides. In a
  list it may still be named, since the list may be from before; leaving it out keeps it.
- *One entry only* is the exception: a new entry takes the place of a hidden one. Refusing it would tell of the hidden
  one, and two would break the rule. Emptying the cell keeps the hidden one.
- Ids of rows deleted for good are dropped at the next write.
- One write is one operation in the change record, with what was added and removed.

**On the web** `writtenCell`, `joinedInput` and `changeWithout` lay a change over the cell shown, join two that wait
offline, and take out of one what a later one decided. Never read a list, change it and write it back.

**On the iPad** a command with `{ add, remove }` needs no base and never conflicts (`operations.commands.linkChanges`). The
section "Links", the cell editor (`linkChange` in `cells/advanced/registry.ts`) and a card dragged to another sprint write
such commands. **Not for a new entry in a cell that takes one**, as "Parent" and "Duplicates" are: that goes out as a list,
and only taking the entry out is a change. A list has a signed base, the cell *as the iPad's copy has it*: what somebody else linked meanwhile makes it
wait in "Changes not sent" instead of being lost. A row that goes to the trash is no such change: the server knows the base
from before it, and the app is told of the trashed rows (`trashed`, asked for with `trashedLinks`).

In the queue `values` keep the whole list, as
it looks on this iPad, and `effect.links` says by field what is added and removed: that goes out in place of the list, the
cell has no base, and it isn't compared with the server's. It waits for an earlier edit of the same cell, so that two drags
sent again stay in order. A list written over a change that still waits becomes a change itself (`linksAfter`). An editor
passes `links` to `DatabaseModel.setCells` beside the values. The other row shows a link at once: `reciprocalEdits` lays what
the queue adds and removes over the rows named, by the same changes. Of a link that was edited on both rows, both show what
was done last. The server ends there too, except with a list: an earlier edit of the *other* row can have changed the cell
under its base, and then it waits in "Changes not sent", also when one person made both. *Example:* offline, "Sub-item C" on
A and then "Parent B" on C. Known since C2.4, and not solved.

## Device frames and commands

**For.** What the iPad's copy of a database contains (frames) and how it sends changes (commands). Both exist:
[`mobile-database.ts`](../packages/shared/src/mobile-database.ts),
[`mobile-commands.ts`](../packages/shared/src/mobile-commands.ts),
[`mobile-personal.ts`](../packages/shared/src/mobile-personal.ts).

**The version.** Server and app are released together from one commit and support each other's present version only.
The server names the version it speaks and the lowest one it accepts; the app has the same two numbers.

- **A release that changes frames or commands raises the version by one, once, and sets all four numbers to it**:
  `contractVersion` and `minContractVersion` in `apps/server/src/mobile/discovery.ts` and in
  `apps/mobile/src/connection/discovery.ts`. *Decision:* the plan names the server's two only. The app has to
  refuse an older server too, or it would wait for frames that never come.
- Nothing is adapted for an older app: it says that it must be updated. The server is deployed first, then the app is
  given out.
- After such an update the app loads its copy again completely, without a new sign-in.

**Adding a field to a frame**

1. Type in `shared`, server projection and the app's reading and storing, in **one** pull request. The app stops at a
   frame it doesn't know, and the real-server tests would fail on `main`. The screen can come later.
2. It says what a partial reader gets, and has a line in `project-leaks`.
3. A change of its source writes an entry into the device journal, for full copies and for small changes.
4. It counts against the size of the copy (`apps/server/src/mobile/database/limits.ts`: 8 MB, 500 KB per frame). A
   field for each row says how many bytes it adds.

**Nothing is sent twice** (C18.7). In the frame of a row:

- `row.values` leaves out empty cells (`null`). A missing cell is empty. An emptied cell arrives as the row's new frame
  without it, since a frame always replaces the whole one before it. An empty list, as "Created by" has when nobody is
  known, isn't `null` and is sent.
- `computed` holds formulas and rollups alone, and leaves out an empty one unless it is marked `partial` or `clock`. A
  missing one is empty.
- A relation never has a computed value: the one in `row.values` is what formulas, rollups and views use. Hidden ids are
  taken out before the server works anything out, so the two never differed. A relation with hidden links alone is left
  out like an empty one, and nothing in the frame tells them apart.

The frame of a related row (`relatedRow`) still sends its empty values: there a missing one means "not available", and the
app doesn't calculate with it. A new field follows the same rule: what the app can work out from the frame isn't sent.

**Adding a frame.** As above, and: its key in `mobileDatabaseFrameKey`, its kind in the app's list
(`apps/mobile/src/database/model/selection.ts`), and it is always sent, with `null` for "none", so that "missing" never
has to be interpreted.

**Adding a command**

1. A strict object in `mobile-commands.ts`: `id`, `dependsOn`, `base`, `type`, `payload`. The payload is the body of
   the route with the same effect, without a version, which belongs into `base`. Both call the same function.
2. `base` names the state the person saw, by field: `p:<column>` for a cell, `config:<key>` for a view's setting. A new
   thing that can be changed gets a revision, which for a document stands for its version. A command that builds on one
   still waiting names it there: `{ commandId }`.
3. Repeating it changes nothing: the receipt is stored in the transaction of the change.
4. A command fits into a batch of 256 KB. So a format that a command carries has a lower limit.
5. An answer or a conflict names nothing the person can't read.

**Revisions are proofs.** The server signs what it sent and compares it when a command arrives. If the way a value is
stored, hashed or signed changes, all commands waiting on devices end in a conflict. They aren't lost, but
people have to enter them again from "Not sent". So this is avoided, and a package that can't avoid it says so.

The proofs of a database's columns (settings, cells, order) come with its copy, only the changed ones in a small change
(`propertyRevisions`, C20.2), so every column can be changed offline. The proofs of cells and order stay good through the
same device's own later changes. They name every column by its id and count the places of all, so they never go to
somebody who reads a part of the database (C28.8).

**Changes that wait on a device survive the update.** The queue stores commands in the form of the app that made them,
and sends them after the update, to the new server. So:

- *A new optional field or a new command* needs nothing.
- *A field that is renamed, removed, narrowed or newly required* needs a migration of the app's own database, in the
  same pull request, that rewrites waiting commands with their bases. Otherwise the server refuses them, and the
  person finds them in "Not sent". C14.1 is the first case: a waiting `view.update` with `filters`, `filterMode` or
  `simpleFilters` becomes one with `filter`.
- *What can't be rewritten* goes to "Not sent" with its reason. Nothing is dropped silently.
- The test starts with a queue filled by the previous release.

**Copies, exports, restore.** After an instance is restored from a backup, devices load again completely.

**Partial readers.** Frames are narrowed by the function that narrows the web's answers. A frame says "partial", never
what is missing.

*The list of pages* (catalog, C28.7) of somebody with a project and no role on the database of its items has:

- the shared project, in the sidebar, once. Its items are never there;
- an item only where the list needs it, as for whoever has the whole database: as a favourite, a recent page, the home page or
  the destination of captures, and for the links from and to it. It has no place in the sidebar;
- as `parentId` of a row its database, also where that isn't listed, as the browser is told. The shared project opens by it, with
  its fields and its items (C28.10). With `partialDatabases` off, `null` then;
- the pages below the items they can read, with the role they have there and no parent;
- the database as a page with `partial: true`, role `viewer`, no parent and no place in the sidebar. `position` and
  `editVersion` are 0 and it has no dates and no proofs, since those would tell of changes to hidden items;
- an item or a project that somebody has without its database (shared by itself, whatever `partialDatabases` says, or an item
  through its project) with `position` 0 and an `editVersion` that only its own changes raise.

*The copy of a database* (C28.8) is made from the answer of the browser's own functions (`readPart`, `viewsOfPart`), so both say
the same. The row frames hold the rows they may read, each with its `role` where it is more than reading; the schema frame has
`part` with what the browser is told of writing: `createIn`, `accessPropertyId` and `limits`. The limits of the copy of a part
count what is in it, so a project opens in a database that is too large for a device. That is said of this copy alone, not
of the copy of one item, nor of a database read as a whole that links to the items. An item that leaves the project is a
removed row. A share that starts, changes or ends is `grants_changed`. A copy has the sections of a layout that show a database
they have a part of, and `/database/section`, `/database/groups` and the export answer for a part as the browser does. Without
formula texts, and without `propertyRevisions`: these name all columns.

*Rights in a copy* (C28.10). Who reads the whole database and may change some of its items only gets the same three as `rights`:
`part` says that rows and columns may be missing, `rights` that nothing is. Each row has its `role` there too. The copy of one
row for its editor has `rights` with the limits of that row. Without either, the role on the database holds for all rows. The
app judges by them with the browser's own rules (`packages/shared/src/row-rights.ts`), also without a connection. The people
offered in a person cell of a row (`GET …/database/people` with `rowId`) are those of the browser for that row.

`partial` on a page is a new field of a frame. The version stays as it is, because no server sends the field while
`partialDatabases` is off. **Whoever switches it on raises the version in the same release**, by C28.11 at the latest: the
app of 0.6.0 refuses a list of pages with a field it doesn't know. An app that knows the field needs no change of its
database, since it stores the frame as it came.

*The journal* (device migration 0042) has an entry `project_row`, with the project as its parent, for each item that enters
or leaves a project and has or had pages below it or is somebody's favourite or the like, and `project_setting`, with the
database of projects, when `access_columns` changes. The library links have a clock of the kind `project` for the same. **All
three count only for people with a share of a project itself** (`changes/relevance.ts`, `library/links.ts`). An entry or clock of
the project's page would also reach whoever has the list of projects or a page below one: they would get a new cursor, or an
answer that takes longer, because of an item they may not know of. Without an access column nothing is written.

*Open until the switch goes on:*

- An item that enters or leaves a project changes `updatedAt` of that project, through the relation back, so the project's
  frame is sent again to everybody who has the project in their list.
- `/catalog/revisions` names the item as the `parentId` of a page below it, where the frame says `null`. It is the same for
  whoever has the whole database, and the item is readable: the list just doesn't hold rows it has no use for.
- An item in the trash that is moved or deleted for good makes the links of its project's readers check again, without a change.
- Nothing turns an existing row into a template. If a route ever does, the pages below it disappear for the project's readers,
  and the journal has to tell them: today it doesn't.

**Filled in by** every package with a part for the iPad, in the order below.

## Access to rows

**For.** People who may read some rows of a database and have no role on the database: today with a row shared on its
own, later (C28) with all items of a shared project. This page calls them *partial readers*, and *whole readers* those
with a role on the database.

**The rule: everything a person receives is computed only from rows they may read.** Every title, id, number, sum,
count, order and version. Nothing says that something was left out. A hidden id and an invented id get the same answer.

**The single functions.** Names and shapes are fixed here; until their package they don't exist. Those of C28.1 and C28.2
do.

| Function | Answers | From |
| --- | --- | --- |
| `databaseAccess(db, userId, databaseId)` | What somebody may do with a database and its rows; null = "not found" | C28.2 |
| `canReadAs(db, userId)`: `CanRead` | May this database, `row` or part of it be read? It remembers its answers: make one for each answer | C28.2 |
| `narrowDatabase(part, reader)` (shared) | Columns and presentation document without what a partial reader must not get. On the server through `narrowing.ts` | C28.2, C28.3 |
| `openedDatabase`, `readPart`, `loadPart` (`database-part.ts`) | The database as it is opened: whole, part, or "not found"; the rows and columns of a part; the answer with its views | C28.3 |
| `partVersion(part, place)` | The tag of a part's answer, made from nothing but what is in it. Ask it before `loadPart` | C28.3 |
| `viewOfPart`, `settingsFromPart`, `asSent` | A view by its id, or "not found"; settings somebody with a part saves for a view; that view as they get it | C28.3 |
| `getPageRole`, `roleFromChain`, `pageRolesFromChains` | The role on a page, through shares and projects | C28.1 |
| `partsOf(db, userId)`, `hasProjectsIn`, `databasesWithProjectsOf` | The databases somebody opens a part of, with `createIn`; whether they have a project in one; and in which they may have one, which costs little and is more than they can open | C28.5 |
| `historyStart(db, userId, pageId)`, `historyStarts` for several | From when on somebody may see an item's past, in milliseconds; 0 = everything, null = nothing. For a page below an item, that of the item | C28.2, C28.6 |
| `listComments`, `givenThread` (`comments.ts`), `threadForReader` (`routes/comments.ts`) | The comments somebody is given, and a thread as they are given it | C28.6 |
| `listVersions(db, userId, pageId)`, `requireVersion` (`history.ts`) | The versions somebody is given. `getSnapshot` asks nothing: for the server itself | C28.6 |
| `projectHistory`, `showEarlierHistory` (`access-columns.ts`) | From when on people with only the project see an item's past, for who may show them all of it; and doing that. The web offers it after a move | C28.6, C28.9 |
| `createPartEvents` (`part-events.ts`): `take`, `deliver`, `givenComments` | Who with a part of a database is told by a live event that it changed, and who of the readers of a page that its comments did | C28.5 |
| `projectReaders(db, userIds, projectsId, workspaceId, restored)`, `projectsOfRows`, `sharedAmong`, `databasesWithProjects` | For several people or rows at once: who has which projects; which project each item is in; who has a page shared directly; every pair of databases | C28.5 |
| `entranceOf(db, rowId, databaseId, start)` | The line of the record with which an item came to somebody whose past of it begins at `start`: what it was before isn't theirs | C10.1 |
| `setAccessColumn(tx, userId, databaseId, propertyId, { earlierHistory })` | The only one that writes which column gives access. Refuses while `partialDatabases` is off. Routes go through `changeAccess`, which shows the list first | C28.1, C28.9 |
| `assertMayGive`, `mayGive` (`share-limits.ts`) | Whether somebody may share a page with a role, by what comes along with it | C28.9 |
| `itemsShared`, `sharedThrough`, `beforeItemMoves`, `beforePageMoves` (`project-sharing.ts`) | What the share dialog says of a project and of an item, and who can open something from now on that was moved | C28.9 |

```ts
type DatabaseAccess =
  | {
      kind: "whole"; // a role on the database itself: every row, column and view
      page: PageMeta;
      role: PageRole;
      more: ReadonlyMap<string, PageRole>; // rows on which they have more than `role`
      createIn: "anywhere" | ReadonlySet<string>; // "anywhere" as an editor, else projects in which they may make a row
      roleOf(rowId: string): PageRole;
    }
  | {
      kind: "part"; // no role on the database
      page: PageMeta;
      rows: ReadonlyMap<string, PageRole>; // exactly the rows they can read; none in an empty project
      projects: ReadonlyMap<string, PageRole>; // live projects shared with this person directly
      opens: boolean; // at least one project: they get the database itself
      createIn: ReadonlySet<string>;
      roleOf(rowId: string): PageRole | null;
      grants: string; // fingerprint of the shares, not of the rows
    };
// databaseAccess(…): DatabaseAccess | null — null is "not found"
```

**Rules**

- Ask `kind` first. `rows` exists only for a part, where it is everything: an empty one means no row, never all of them.
  For somebody with the whole, `more` only raises the role on single rows. It and `createIn` cost queries, and are worked
  out when they are asked for.
- `CanRead.grants(databaseId)` is false for nothing, true for the whole, and for a part a text that changes with the
  shares behind it, never with the rows. Whatever is kept for later compares it: a device's copy, the tag of an answer, an
  export at its end. `true` and nothing else means "send the columns as they are".
- Never conclude from a role on the database that a row may be read, or the reverse. `requireDatabase` keeps meaning
  "the whole database": structure, automations and import stay behind it.
- One readable row allows its title and values in relations of other rows. Only `opens` allows the frame of the
  database: title, columns, list of rows, live events, device copy.
- The role of a single row comes from `getPageRole` of the row. In an answer it is `role` on the row where it is higher than the
  database's, and `roleOfRow(database, row)` (shared) reads it: a button that changes a row asks that, one that makes a row or
  changes the order asks `mayMakeRows` (web), and one that changes a column asks `database.role`.
- A part is asked for by `kind`, and then read through `database-part.ts`: never `loadDatabase` with fewer rows. Its columns,
  options and views are made from its rows, so whatever is added to the answer of a database is added there too, or stays away.
- Rows are filtered **before** counting, limits, pages and sorting, in SQL where a limit is in SQL.
- *Links*: the choice of a new target is checked, the server's tidying up isn't. The other side is always written, also
  in hidden rows, and the answer doesn't mention it.
- *The past* of an item reached only through a project begins when it entered a project they may read: versions,
  activity, comments with their files and reactions, time in status, notices about any of these. What they wrote themselves is
  always there. A thread that is older is given without its quote, and as begun and, if it was resolved then, resolved when the item
  came, by nobody: somebody may have answered in it since. What the item is *now* isn't the past: its text and cells, its files, tasks and
  reminders in the text.
- Nothing tells that there was more: no number, no "next page", no version that names who edited before the first one given. Only
  the anchor of an older thread stays, since the text has the mark anyway.
- Notices are cut in two places: `linesOf` (`inbox.ts`), for every list and number in the browser, and `laterItems`
  (`mobile/personal/sidebar.ts`), for the number on the iPad's icon, which has a query of its own.
  Both go by when a comment was written, not by when somebody was told of it. A push asks again before it is sent.
- Lists of threads leave out what isn't given in SQL (`threadsGiven`), so that they don't take longer for it, and pass the `start`
  they know on to `listComments` instead of looking it up for each thread.
- *Finding.* The search looks at what the view below gives, for the text, title, cells and key of an item, and files and
  notes on them. For whoever has a part of a database, what has the words in its title or name comes first, then the newest. For
  everybody the order depends on what they can read alone (see "Search" in [ARCHITECTURE.md](ARCHITECTURE.md)). Tasks asks for
  the pages of somebody once, however many items there are.
- *Live events.* A message holds no more than an id, and still says that something happened. So whoever has a part is told only of
  a change to something they are given, before or after it: `part-events.ts` keeps what was there before, and compares what each
  person sees. A hidden item, column, option, view, comment or end of a relation that changes is told to nobody but those who can
  see it, and neither is a place in the order that leaves their own rows in the same order. The event names the database, never the
  item. An item that comes or goes for somebody is `access`, which makes a window ask for everything again. Whatever is added to
  the answer of a part gets its trigger there, or open windows keep the old state.
- *Editing sessions* end when the right on the page does, whoever changed it and however: triggers on `row_scopes`, `pages`
  and `access_columns` have the open rooms looked at again after the transaction (`recheckRooms` in `collab.ts`). The connection
  of whoever may no longer write is set to read only before it is closed, so nothing of theirs is stored that arrives after the
  change. What was typed before it is stored; what wasn't sent yet stays in that browser. Who keeps the right to write is only asked
  to connect again, and what they had sent is stored: they may be closing the page, and then nothing sends it again. This doesn't ask `partialDatabases`, since it only takes something away.
- *Lists of databases* name a part only for who asks for it with `?partial=1`, marked `partial` and with `createIn`: whoever knows
  only whole databases would offer what is refused. The path above an item begins at the item. It has the id of its database, for
  who has a project in it, and never the title.
- *People* somebody may choose from are those of the pages shared with them (`knownUserIds`). A person that an item names isn't one of
  them for that: the list has e-mail addresses.
- Who can read a page is asked of the view `effective_page_access`. No new SQL reads `page_permissions`,
  `page_group_permissions` or `effective_page_permissions` for that: `access-sources.test.ts` (server) fails until the
  use is on its list, with the reason.
- Ask that view with the person or the pages given as values, or through `permissions.ts`. Never for one page inside a
  query over others (`WHERE page_id = p.id`): SQLite then works out the shares of everybody first. `project-access-scale`
  checks the plans of the most common requests. For many pages of one person give a list (`page_id IN (SELECT value FROM
  json_each(?))`); joined to another table it is as slow.
- The access column is in the table `access_columns`. An answer carries `accessPropertyId` for whole
  readers, and beside `createIn` for whoever may make rows in some projects: they fill it in.
- The access column is a relation that takes one entry only (`holdsOne`). `setAccessColumn` asks for it, and while
  access follows the column it can't be changed to several entries or pointed elsewhere (`access_follows`) before access
  is switched off. Deleting the column switches it off: the web shows first who loses the items. An item that ends up with two projects is in neither.
- `row_scopes` holds the project of each item and since when, `row_scope_past` the earlier ones. Triggers write both, in
  the statement that changes the item, and nothing else does. A row that is inserted with its project was made there
  (`since` = 0). Whatever makes a row in several statements calls `madeInItsScope` at the end, in the same transaction.
  A migration that makes `pages` anew, or replaces its triggers, puts back those of `src/db/row-scopes.ts` (server), and
  those of the device migration 0042, which are on `pages`, `row_scopes` and `access_columns`.
- *An iPad's list of pages and its links* read who was given what from the temporary table `mobile_page_rights`
  (`mobile/catalog/rights.ts`). It is filled for one person, used and emptied again in one go. It has the pages shared with
  them, and of the items they reach through a project only those that can make a difference to the list. `direct` tells the
  two apart: what is shared itself stands in the sidebar.
- The times of a row only go up. `since` equals the `until` before it exactly when the row went straight from one project
  to the other; after any gap it is later.
- `partialDatabases`, a constant, stays off until C28.11. It is asked in `databaseAccess`, for the setting and everything about sharing a project (`canShareProjects`), for the names of
  tokens, "others have access" and the databases of somebody's projects in `permissions.ts`, for earlier history in `access-columns.ts`, and for writing
  in `row-rights.ts` and nowhere else (`access-sources.test.ts`). What only *removes* something from an answer doesn't wait for it.

**What is left out**

| Part | A partial reader gets |
| --- | --- |
| Columns | All, except those limited to other projects. Such a column is sent if a readable row has a value there, or if it is meant for a row they may edit (its condition holds there): it is theirs to fill in, and comes without that condition. What a formula or a rollup gives is no value. Places are counted anew. A formula comes without its expression, which may name a hidden option or project; in the iPad's copy of one row only where it names a column left out, until C28.8. A rollup of one comes without `targetPropertyId`, unless the column is sent with it as its target (`namedTargets`) |
| Options | Those a readable row uses, and those they may choose: offered (`when`) in a row they may edit. `when` names what they can read; an option offered only for something hidden comes without `when`. If a condition of a view names one that is offered everywhere, or for something they can read, the condition stays and the option isn't sent: the browser says "another option". A view that names one offered for hidden things alone is withheld. The iPad has the option **without name and colour** in its copy, shows it as "hidden option" and sends it back as `{ id, group? }`; the server leaves name and colour as stored (C20.2) |
| ID column | Current keys of readable rows. Prefixes and "next number" of readable projects only |
| Views of the database | None, not even their names, also where a section of a layout shows one: there is a plain table then. Views made for a page they can read: those that [name nothing hidden](#the-filter-tree). Where none is left there is one table that isn't stored (`UNSAVED_VIEW`, with an empty id and name), of the rows of that page. It says nothing of whether others are stored. The first change by an editor of the page stores it, with `config` in `POST …/views` |
| Watching a view, the presentation of the whole database | Nothing: "not found", as for the database itself |
| Order and folding of groups | Groups that readable rows have. For a relation this holds for whole readers too (C8.2): keys of related rows they can't read, or that are in the trash, are left out of the settings they get (`readableGroups`), and kept when they save the view (`keepUnreadGroups`): each behind the nearest group that stood before it, so an order they didn't change stays as it was. The same on the web, in a device's copy of a view, and in the revisions and answers of its commands (`viewState`) |
| Relations, rollups, formulas | From readable rows |
| Button columns | Label, question and form, not the steps; `runs` says whether there are any |
| Row templates | Those of a readable project, without hidden ids |
| Which views are public | Nothing |

The answer says what the reader is, not what is missing: `role: "viewer"`, `partial: true`, `createIn` (the projects in
which they may make a row), and `role` on each row where it is higher.

This is done for **every** database whose columns are in an answer, so also for the targets of rollups. Values are worked out
with all columns first, and cells are cut down to the columns sent afterwards.

A change is judged by the columns the person gets (`columnsToWrite`): an option that isn't offered, or a column left out,
is refused like one that doesn't exist.

**The standing leak test.** The suite `project-leaks` has the plan as a table (`test/project-leaks-matrix.ts`), a tracker
to ask about (`test/project-leaks-data.ts`: everything hidden has the word HIDDEN in it, and its id on a list) and three
general tests: it searches every answer for hidden texts and ids (`searched`, `withoutTrace`); it changes only hidden rows
and expects equal answers, ETag and order included; and it lists all routes, each by its method and path, so that a new one
fails until it is entered.
`test/project-leaks-device.test.ts` keeps the list of pages and the links of an iPad up to date in two ways, by the changes it
is told of and by reading them anew, and expects the same of both: that finds a change that the journal tells the wrong people.
All of it runs with `partialDatabases` off and on. **Each package adds its routes, live events and frames in the same pull
request**, and a review checks that first. To take over a line of the table: remove its `pending` and write
`describe(line("…"))` with the same name; without one of the two the suite fails.

**Copies, exports, restore.** An export holds what the person who makes it may read. A copy or an import never has an
access column until somebody switches it on. A backup of the instance contains the setting.

**iPad.** The copy holds readable rows only. When a share ends, the copy is removed at the next connection and what the
person typed stays in "Not sent". A device that is offline keeps its last copy until then.

**Filled in by** C28.0 (repairs to sharing as it is today), C28.1 to C28.11.

## Sharing one project

**For.** Giving somebody a project with its items, and the setting that makes items follow their project. All of it is there only while
`partialDatabases` is on: with it off the routes answer "not found" and nothing is offered.

**The setting** is `GET` and `PUT /api/databases/:id/access-column`.

- An editor of the items' database is told which column it is. Setting it takes full access to that database **and** to the one the column
  points to; switching it off takes full access to the items alone, since it only takes away.
- **`PUT` without `confirm` changes nothing** and answers with an `AccessPreview`: whom it concerns (every person, group and open
  invitation, by project, with its number of items), the columns and options they will see, and a `confirm`. Only the same `confirm`
  sent back carries it out. If the list is another one by then, it is refused with 409 `access_changed` and the new list.
- The names are for people with full access to the projects too. Who switches it off without that gets `access: null`.
- There is no way from one column to another in one step: off first, which says who loses what.
- **It isn't a meaning.** Copies, imports and restored exports of a database don't have it. Duplicating a tracker answers
  `accessOff`, and the browser says so.

**Nobody gives more than they have.** Full access to a page is enough to share it. A project takes its items along, so every place that
writes a share of a page asks `assertMayGive` first. A new one has to as well:

| Who | What they may share of a project |
| --- | --- |
| Viewer, commenter or editor of the project | Nothing, as with any page |
| Full access to this one project, nothing on the items' database | This project, as far as their own access to its items goes: up to editor |
| Full access to the projects, a role on the items' database | Any project, up to that role on the items |
| Full access to the projects, no access to the items | No project: `share_beyond_own` |
| The same, and a share of one project that isn't full access | Not that one either: whoever shared it didn't give the right to pass its items on |
| Guest | Nothing |

- Giving somebody *less* than they have, or nothing, is always allowed. Making an editor's share "full" is giving more, though it is the
  same on the items: with it they could share the project on.
- **An invitation is judged when it is used**, by what its sender has then. Until then its page says nothing but the title. Afterwards the
  answer names the page (`pageId`), and the browser goes there.
- "Full" on a project is "editor" on its items (`roleOnItems`).

**What the share dialog gets**, in the answer of `GET /api/pages/:id/shares`:

- `itemsShared`, on a project, for who manages its sharing: of each database whether its items come along, how many there are, the most this
  person may give on them, and the names that will be seen. `shown` is false where the page of the project has no table of its items: people with the
  project alone have no other place to find them. `POST /api/pages/:id/items-section` adds one.
- `through`, on an item or a page below it: who has it by its project, for readers of that project. `others` says to somebody with full
  access to the item, and no way to open the projects, only that there may be people; it is the same with any project and with none.
- `manyProjects` on a person or group with `MANY_PROJECTS` or more of them: the dialog advises to share the whole databases.

**Turning `partialDatabases` off again is no way back.** It closes the lists, not the items: whoever has one project keeps opening its
items by their address, and changing them as an editor, and finds them in the search and in comments. The setting then answers 404, so
only taking away the shares or deleting the column ends it. So switch the setting of each database off first, or empty `access_columns`.
Trackers that were set up before the switch goes on are offered `sharing`, with the list of who has a project already.

**After a move** the answer has `readers`: the title of the project, how many people can open the item or page from now on, and whether
there is a past they don't see. Only for editors of the whole database who can open that project. An assistant gets it as `newReaders`.
[Many rows at once](#changing-many-rows) can't be given another project yet; once they can (C13.2), their answer has to say it too.

**Filled in by** C28.9. The same on the iPad: C28.11.

## Writing with rights on a part

**For.** Writes by an editor of some rows of a database who is no editor of the database: with a project, or with a row shared on
its own, and whether or not they may read the rest. Here *partial editors*. All rules are in `row-rights.ts` (server); nothing of
it applies while `partialDatabases` is off.

**The rule: the choice of a new target is checked, the server's tidying up isn't.** What can't be read is refused in the words for
what doesn't exist, before anything else is said of the request.

| | Case | What happens |
| --- | --- | --- |
| W1 | New row | It names exactly one project of `createIn`: in its cells, by the view it is added in (`links`), or by a template that was asked for. None or several: `project_needed`. Hidden or invented: `unknown_row`. One they may only read: `link_needs_editor`. Who has no project: "not found". Wished keys stay with full access |
| W2 | Another project | The same. An item is never left without a project: clearing the cell is `project_needed` too. Where the only project is one they can't read, clearing changes nothing |
| W3 | A relation cell with hidden entries | They stay, whichever [form](#writing-links) is sent |
| W4 | New entries in a relation | Rows they can read; where the link shows on both sides, or has a role, rows they may edit. Taking out an entry they see takes no right on that row |
| W5 | The project's own list of items | Adding one is W2, seen from the other side: they need to be an editor of the item. None can be taken out |
| W6 | The other side, and what one entry only pushes out | Always tidied, in hidden rows too. The answer says nothing of it |
| W7 | Dates that move with others | Rows they may not edit stay, and with them what waits for those. The answer names none |
| W8 | Order by hand | For whoever may make rows, beside a row they can read; a hidden place is `unknown_place`. "First" is, for a partial reader, before the first other row they have |
| W9 | Circles | Refused, also through hidden rows, without naming any |
| W10 | Trash | An editor of a row may move it there; bringing it back takes full access. A project can be trashed, restored and deleted, and have its key changed, only by editors of the database it is in: `needs_whole_database` |
| W11 | Copy | As W1, with the project of the original. Links that they may not make are left out |
| W12 | Template | They have those whose project is in `createIn`, for rows of that project. What it sets is stored even if hidden, and not in the answer. The default one is used where its project is the one named, and else left out without a word |
| W13 | People in a cell | Those who can read the row as the change leaves it. `GET …/rows/:rowId/people` lists them. Whoever is there already stays |
| W14 | Files, notebooks, whiteboards | As W1; a file in a cell as the cell |
| W15 | Buttons | Read the row as it is sent to who presses. If a step takes the row out of their reach, or their access ends meanwhile, the next ones read nothing of it. A column they aren't sent is left as it is, as if it weren't there. A name finds the people they know, and whom the owner of a column's button wrote there. A refusal quotes nothing of the steps of such a button |
| W16 | Import, columns, views of the database, automations, templates themselves, earlier history | "Not found" |

- **Ask `linkRules`**, once for each request, which rows somebody may link in a column, never a role on the related database. The
  picker (`findRows`) and the groups of a board (`relationGroups`: `writable`, `readOnly`) offer what it allows.
- **Ask `requireRowMaker`** before a row is made or moved. With `within` set, each new row has to be in one of its projects.
- **What a page is told beforehand**, so that nothing is offered that would be refused. In the answer of the database, and beside
  a single row in the browser: `createIn` and `accessPropertyId`; `limits` (`CellLimits`) with the columns they can't write
  (`fixed`), those that can't lose an entry (`kept`) and whether only readers can be named (`readers`). Templates have their
  `project`. A page has `mayTrash` where the role on it doesn't say it. On the web `rowRights.ts` reads all of it.
- **Devices** have a copy of a part and the same rules since C28.8: their commands go through `requireRowMaker`, `prepareRowEdit`
  and `checkPlace` like everything else. A command is answered with a reason and the words of the refusal, without its code, and
  "not found" is `no_permission` there.
- **What a command is compared with** is what the person is sent (`target()` in `commands/revisions.ts`, `viewState` and
  `positionState` in `commands/database.ts`). A relation to a database they don't read as a whole has a proof of the entries they
  are sent alone; so have the settings of a view and the place of a row, for who has no role on the database. A column they
  aren't sent has no proof. So a change to what is hidden is no conflict, and the write keeps the hidden part. A new kind of
  value that can have hidden parts gets its proof in the same way.
- **A command sent again** after its row left is answered without a value of the row (`replayPageCommand`).
- A new way of writing a row gets its lines in `project-leaks-writes.test.ts` (server): in the browser, with an API token, through
  an assistant, with a button and with an iPad's commands. Proofs and conflicts are in `project-leaks-commands.test.ts`.

**Filled in by** C28.4. C28.5 (buttons: people, hidden columns, refusals). C28.8 (the device's commands).

## Order of changes

Different files don't mean different contracts. Changes to one of these ten are merged in the order given, never at the
same time.

| Contract | Files | Order |
| --- | --- | --- |
| Rights, and which rows somebody may read | `permissions.ts`, `databases.ts` (server) | C28.0, C28.1, C28.2, C28.3, C28.4, C28.5, C28.6, C28.9, C28.11 |
| Links stored in texts | `collab.ts`, `markdown-in.ts` (server), `editor/nodes.ts` (web) | C1.9, C1.4, C23.1, C28.6, C12.4 |
| Column settings | `databases.ts` (shared) | C20, C1.2, C2.1, C21, C24.1, C11, E2 |
| Row writes | `row-creation.ts`, `databases.ts` (server) | C1.1, C20, C9.1, C1.2, C2.1, C1.6, C9.4, C28.4, C19.1, C13.1 |
| View evaluation | `views.ts` (shared) | C1.2, C8.1, C2.3, C21, C8.2, C11, C14.1, C18.1 |
| Device frames and commands | `mobile-database.ts`, `mobile-commands.ts`, `mobile-personal.ts` (shared), `mobile/database/store.ts` (server) | C20, C28.2, C3.1, C1.2, C2.1, C8.1, C18.7, C8.6, C18.9, C23.1, C10.1, C23.2, C23.3, C10.4, E1, C28.7, C28.8, C26, C19.1, C19.5, C13.3, C24.3, C14.1, C18.4, C18.10, C15.2, C16.3, C7, C14.6 |
| Presentation document | `presentation.ts` (shared) | C3.1, C3.2, C4.2, C4.3, C5, C7 |
| Events | `row-events.ts` (shared), the tables of C9.1 and C22 | C9.1, C22, C10.1, E3.1, C16.1 |
| Item page and property editor of the iPad | `database/DatabaseRowPage.tsx`, `database/schema/` (iPad) | C20.2, C6.1, C1.7, C2.4, C21.2, C6.3, C6.2, C11.2, C24.4, C4.6, C5.2, C6.4, C12.5, P11.3, C28.10, P2.2 |
| Text editor of the iPad | `document/edit/` (iPad), `apps/mobile/modules/document-input/`, `packages/document-model/` | C6.2, C1.8, C25.2, C29.1, C29.2, C5.3, C29.10, C29.8, C29.3, C29.4, C29.11, C29.9, C29.5, C29.6, C29.7, C29.12, C29.13, C29.14 |

- **Migrations are merged one after another.** Drizzle skips a migration without any message if it is merged later but
  has an earlier `when`. So the later package generates its migration again after the earlier one is merged. The device
  journal has its own names and checksums; both are checked. A device migration that needs a table of a new main migration
  gets a line in `apps/server/test/old-migrations.ts`, else the tests that upgrade from older servers fail. The app's own
  database on the iPad has migrations too, and the same holds for them.
- **One evaluator revision and one step of the device contract per release.**
