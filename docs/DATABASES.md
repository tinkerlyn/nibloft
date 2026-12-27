# Databases: sub-items and dependencies

Two options of a database organise its rows among themselves. Both are in the **⋯** menu of the database's toolbar,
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
(below). One use of a pattern can take a fifth of it. That is enough for a hundred usual patterns on texts of 5,000
characters, or for one on the titles of several thousand related pages. These patterns can go over it:

- a group repeated hundreds of times, such as `(\d\d,){500}` (a single character can be repeated any number of times);
- a reference to a group that could be almost any part of the text, on long texts. Removing duplicates from a list is
  the usual case: `([^,]+), (?=.*\1)` works on a list of tags of about 1,500 characters, `([^,]+),\s*\1` on any,
  `\b(\w+)\b,?\s*(?=.*\b\1\b)` on about 2,400, and `(.+) \1`, where the group could be anything, on about 450. For
  lists, `unique(split(prop("Tags"), ", "))` has no such limit. References to a word or a quotation mark right after it,
  such as `\b(\w+) \1\b`, are fine;
- on long texts, groups inside what looks ahead when the replacement uses them.

### What a formula may compute

One thread serves everybody, so each formula cell has an allowance (`packages/shared/src/formula-work.ts`): 10 million
units for everything it does. Each step, each item of a list, each comparison of a sort and each character of a text
takes some; a unit is about a nanosecond on a server. Units are counted from the formula and its values only, never from
time, from other cells or from what was computed before. A cell therefore has the same result on the server, in the
browser and on the iPad, whatever the other rows of its table. A cell that goes over the allowance shows an error. A
column that a formula reads has an allowance of its own.

These take, in millions of units, for a cell with as many related pages:

| Formula | 500 pages | 2,000 | 5,000 |
| --- | --- | --- | --- |
| Total of price times hours | 0.2 | 0.6 | 1.6 |
| Number of overdue tasks | 0.8 | 2.9 | 7.0 |
| Report: open tasks, sorted by date, a line for each | 0.9 | 3.6 | 9.3 |
| Tasks whose description, of 400 characters, has a word | 1.3 | 5.4 | over |
| Dates of all tasks, written out | 1.4 | 5.3 | over |
| Hours of each of 12 people, by going through the list for each | 2.1 | 8.3 | over |

Comparing every item of a list with every other one works up to about 200 items. For duplicates, `unique()` does it in
one pass.

Units and prices were set by measuring: no function takes much more time for its units than another. The worst cells found
take 10 to 50 ms. Change the allowance, a price or how work is counted only together with
`DATABASE_EVALUATOR_REVISION`: they decide which cells show an error.

### Large tables

The allowance bounds a cell, not a table: 10,000 rows of the costliest formulas are minutes of work. The server does it in
turns with other requests (`apps/server/src/formula-turns.ts`). A read whose formulas take more than 0.4 seconds gives way,
then runs again from its start; it takes over what it has computed for rows, linked rows and columns that are still the
same. Each run reads the database without a pause, so an answer never mixes values from before and after a change, and
access is checked anew. Most tables are read in one run, as if this didn't exist.

A read that computes formulas goes through `inTurns(() => …, req)`. The function must be synchronous and may run several
times: anything it writes belongs in a transaction inside it, and limits that count requests are applied before it, or
only `if (!startedOver())`. Take the time from `turnNow()`.

Formulas that give more than 30 million characters together show a message instead of their results, in all rows of that
answer. Sorting reads the first 1,000 characters of a text.

Not in turns: a formula in a button or an automation, which reads one row. It can hold up others when that row links to
hundreds of pages whose own formulas are among the costliest.

### Loading

The server still loads rows and schemas, checks access, filters relation IDs and labels, looks up users, manages
plugin registration, and assembles responses. The evaluator reads the projection the caller supplies.
