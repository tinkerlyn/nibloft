# Databases: one entry only, sub-items and dependencies

Two options of a database, sub-items and dependencies, organise its rows among themselves. Both are in the **⋯** menu of the database's toolbar,
under "Organise rows", for people who can edit the database. Each adds two columns that link the rows of the
database to each other; turning the option off deletes those two columns (the rows stay).

## Sub-items

"Sub-items" adds a **Parent item** column and its twin, **Sub-items**. A row with a parent shows under it in tables,
indented, and a parent has an arrow to fold or unfold its sub-items (remembered in your browser) and the share of
them that is done, such as `1/3`. A row counts as done when its first status column is in the "Done" category, or,
without a status column, when its first checkbox is checked.

- To make a row a sub-item, pick its parent in the "Parent item" cell, or add rows to a parent's "Sub-items" cell.
  "Add a sub-item" in the row menu (right click or ⋮⋮) and on the row's page creates one directly.
- A row has one parent at most: given as the sub-item of another row, it leaves its previous parent. A row can't be
  placed inside its own sub-items.
- With filters, a matching sub-item keeps its parents visible, greyed out, so you see where it belongs. Sorts apply
  among the sub-items of each parent.
- A row opened as a page lists its sub-items with a progress bar, and a button to add one.
- Grouped tables, boards, lists, galleries and calendars show the rows flat. The two columns are ordinary
  relations: filters, rollups (for instance the share of sub-items done), formulas, exports and the API use them as
  any other relation.

## Dependencies

"Dependencies" adds a **Blocked by** column and its twin, **Blocking**. On a timeline, an arrow goes from the end of
each row's bar to the start of every row waiting on it; it turns red when a row starts before the row it waits on
ends. A row opened as a page says which rows it is still waiting on (those not done yet).

- Dependencies can't go round in a loop: a row can't end up waiting for itself, directly or through other rows.
- **When a row's dates move, move the rows it blocks too**: with this box ticked (under the option), moving the end
  of a row's date by some days moves the rows it blocks by as many days, then the rows they block, and so on, so the
  gaps between them stay. Changing only the start of a row moves nothing else. Times of day are kept.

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

The work for a text is in proportion to its length and the size of the pattern. Each formula cell has an allowance for
its patterns, counted in steps and not in time. It is enough for more than a hundred usual patterns on texts of 5,000
characters, or for one on the titles of several thousand related pages. A cell that goes over it shows an error. These
patterns can do that:

- a group repeated hundreds of times, such as `(\d\d,){500}` (a single character can be repeated any number of times);
- a reference to a group that could be almost any part of the text, from about 300 to 1,000 characters on. Removing
  duplicates from a list is the usual case: `([^,]+), (?=.*\1)` works on a list of tags of about 500 characters,
  `(.+) \1` on about 300, and `\b(\w+)\b,?\s*(?=.*\b\1\b)`, where the group is one word, on about 900. For lists,
  `unique(split(prop("Tags"), ", "))` has no such limit. References to a word or a quotation mark right after it, such
  as `\b(\w+) \1\b`, are fine;
- on long texts, groups inside what looks ahead when the replacement uses them.

Change the allowance or how work is counted only together with `DATABASE_EVALUATOR_REVISION`: both decide which cells
show an error.

### Loading

The server still loads rows and schemas, checks access, filters relation IDs and labels, looks up users, manages
plugin registration, and assembles responses. The evaluator reads the projection the caller supplies.
