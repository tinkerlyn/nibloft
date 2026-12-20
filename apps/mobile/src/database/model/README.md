# Database replica and view model

D03 opens the model with `openAccountDatabaseModel(identity)` from `src/sync/native.ts`. The model uses that account's SQLite replica and command outbox. The active account sync loop advances the local view clock. Mounted databases and rows show cached data immediately and refresh automatically while the account server is reachable. Periodic background projection reads require an effective page or space pin, or a loaded selection with an uncovered receipt or uncertain definition command. A linked placement follows its host pin and needs access to both pages. A row pin never selects the entire source database. Viewing leases, checkpoints and held failures protect the cache. Tests can pass a replica, command engine, transport and clock directly to `DatabaseModel`.

- `follow(selection)` keeps one source database, one linked placement, or one shared row. A selection is `{ databaseId }`, `{ databaseId, owner: { pageId, blockId } }` or `{ databaseId, rowId }`. The caller decides which opened, pinned or downloaded pages to follow. `refresh(selection)` fetches the latest complete batch. `cancelRefresh(selection)` cancels a pull and its staged data. `unfollow(selection)` releases the projection and drops applied receipts the remaining selections no longer need.
- `openView(selection, { viewId, folded, weekStartsOn })` returns a handle. It can read the first saved view or an explicit view ID. Pass the signed-in week preference as 0 for Sunday or 1 for Monday. `read(offset, limit, group?)` returns up to 250 rows plus the schema, view metadata, total, groups, summaries and read/write capabilities. Group windows use the group's key. An unavailable or revoked selection returns `undefined`. A row-only selection has a null view and at most one row. `readRow(id)` reads a row and its layout metadata within the selection, even when the current view filters it out. `readRowWindow(id)` includes the referenced labels for that row. On a cold handle it evaluates the row and its authorized dependencies without building the view index, so consumers can open its inspector without materializing a surrounding window. On an open grid it preserves the layout metadata for the mounted row. View metadata includes the rollup target formats and evaluation time zone. `indexOf(id, group?)` gives its zero-based position or -1. `evaluatedAt` uses the device view clock and `serverEvaluatedAt` is the projection clock.
- `subscribe(listener)` reports affected row IDs and whether ordering, filtering, grouping, or summaries may change. Writes to unrelated databases do not notify the view. A null row list requests a window reload, such as after a changed schema or a replacement snapshot. An `unavailable` notice clears the previous window immediately. Call `close()` when the view is released. Treat returned values as read-only.
- `createRow(selection, { id, title, values, after, pageType })` takes a client-generated UUID. The optional `after` selects the preceding row, null places the row first and omission appends it. `setCells(selection, rowId, values)` edits columns by property ID. Both return durable command IDs. The next read includes the optimistic values. `readWriteFailures(selection)` returns the outbox's refusal and conflict details with property names while the schema is cached. Conflicts show the server fields supplied by the receipt, then the projection's fields after a fresh pull.
- `setClock(epochMilliseconds)` invalidates the open views for that instant. It defaults to the current account clock and is called during foreground sync. Consumers can call it at local date boundaries while offline. Tests use an explicit clock to match the browser and server.

## Person picker directory

`model.people` keeps the person picker's directory per followed database or shared row (`src/people/store.ts`). When the server advertises `operations.database.people`, the picker shows the kept copy at once and reads `GET /database/people` again while online, with the kept revision as `If-None-Match`. The list is the browser picker's, for this account, names only. Against an older server the picker offers the signed-in account, as before. The copy goes with the selection when it is unfollowed, denied or cleared, when the catalog purges the page, on a grant reset, in account recovery and with the replica at sign-out. A refusal of the directory route removes it at once. Migration **504** adds the `person_directories` table and nothing else; on a replica without it the directory lasts for the app session only.

## What the device computes

The model uses the shared evaluator for formulas and rollups, including authorized related rows from the projection and local edits to separately followed databases. Projected relation IDs already omit unreadable targets. It applies the shared browser filter, sort, group, sub-item and calculation functions with the projection's locale and time zone. Direct and reciprocal local relation edits are reflected where the needed rows are present. The device retains only view columns, derived cells, IDs and dependency references in the open view index. It reads complete row bodies from SQLite in chunks for evaluation and only materializes full rows for the requested window.

A cell mark includes `source` (`server` or `missing`), a partial reason and a `stale` flag. Missing local inputs, unsupported plugin functions, evaluator revision mismatches and results flagged by the server can use the server's cached value. If there is no cached value, the cell reads as null with a missing mark. Cached clock-dependent values can become stale, as can values affected by unconfirmed local inputs. An order or filter depending on partial results makes `ordering` read `disabled`. The window then exposes the replicated manual order and marks summaries partial. The projection carries no server-sorted result for that view. Existing rows cannot be reordered offline because the command stream exposes only row creation with initial placement.

The signed revisions needed for existing-row edits come from the revisions endpoint. On first delivery, the outbox checks signed field revisions or compares the projected value and row creation time. A field clock may be ahead of the projected row timestamp. When the server advertises `exactCellBases`, the outbox can skip matching cells on the same live row, save their signed revisions alongside the request and require an exact comparison of the remaining signed bases. It keeps writes that need a live command reference or may be affected by an earlier queued backlink. A later backlink can require a receipt when a subsequent edit references that cell. Older servers and drafts without reciprocal property metadata retain the whole-draft check. Dependent edits use the server receipt for written cells. A dependent edit that needs a skipped cell’s revision requests an exact comparison and waits for review if the server lacks that check. The local view shows skipped and written cells together until refresh. A conflict on any remaining cell holds the entire draft for review. Changes to a new offline row follow the chain back to its pending creation. The outbox reuses the saved wire command after an uncertain reply. Server-generated unique IDs, exact server write timestamps, locked individual rows and server-only side effects settle with the command receipt. A database lock restricts schema and view configuration, while its writable rows can still be filled in.

A revision read alone cannot protect a relation from a browser change before delivery. On servers without `exactCellBases`, the device can still use an exact command dependency if a receipt in this session proves the same row, field and revision. Otherwise it holds a potentially reciprocal signed edit for review, including the whole of a mixed draft. This also applies to the first attempt after an app upgrade. Older drafts lack property metadata, so string arrays and ambiguous clears may require review. Known nonreciprocal columns and ordinary scalar edits can still sync. Review reads the latest values again. A replacement that still needs an exact check can be sent after the server upgrades.

If discovery loses support for a frozen `exactBases` request, the iPad holds it in Changes not sent. Dependent edits wait while independent edits continue. Retry refreshes discovery. Once support returns in the original session, sync replays the saved request and ID. A lost reply recovers the original receipt. An undelivered edit still has to pass the exact revision check before it can apply.

After sign-in, a matching relation still needs checking if an earlier pending edit can change the backlink. The device requests an exact comparison for reissued two-way relation bases. It holds an uncertain legacy request with a signed, potentially reciprocal cell on a server without this check. On a supporting server it retries the original bytes so an applied command can return its original receipt.

A reviewed replacement removes only the superseded cells from older held drafts. New drafts remember which row each creation supplied, including rows queued separately and rows created inline. After proof expiry the device can still retire unused prerequisites and preserve shared links. An older draft may lack the mapping for a separately queued creation. If neither the original command nor its proof remains, the device keeps any dependency it cannot identify. Created rows stay in place.

## Storage and reconciliation

Migration **500** owns the database tables. It follows Downloads, Timer, personal commands, sharing, and Push in the replica order. The SQLite replica already isolates accounts and removes their files at deletion or sign-out. Recovery scrubs the database projections along with other derived data. SQLite persists a complete snapshot or delta and its final cursor in the same transaction. Batch pages are kept separate from readable data while they arrive. A registration fence and cursor check reject overlapping older responses. An unusable cursor restarts with a snapshot and keeps queued edits. A database grant reset names no affected IDs, so it clears all database projections and cached row receipts for the account before fetching again. Queued and sent commands retain their edit bases until a scoped refresh shows the row is gone. A denied whole-database selector clears that copy and preserves separately shared rows.

The model follows up to 16 selections per account and caps frame data at 16 MiB per selection and 64 MiB total. The server currently caps source and related row counts at 5,000 each and serialized changes at 8 MiB. The larger local limit allows the 10,000-row synthetic benchmark and room for a future server contract.

A catalog pull cannot acknowledge a database row. The next database refresh takes a fresh projection if it sees a settled row receipt. Only a snapshot started after those receipts were seen can cover them. Each loaded selector must cover the receipt before the outbox drops its applied value. This also handles a browser edit that supersedes the applied value before the device refreshes.

When a periodic pull covers a property edit or confirms a lost reply, it saves the affected property IDs that still need signed revisions in the same transaction. The model requests those revisions after publication so the next offline form edit has a base. If interrupted, the next eligible pass spends one retry on the missing revisions alone. Another failure leaves the form waiting for a regular refresh. An unpinned database receives no further requests from that receipt.

Migration **501** adds persisted viewing order. `retainForViewing` lets an uncached page borrow a slot until its first successful projection refresh. If the page closes before it loads, it releases its empty slot and leaves the cache intact. After a successful refresh, the model trims least recently viewed projections to 16. Active views and drafts, row commands awaiting review or acknowledgement, and the downloads feature's page and space pins protect their projections. If all projections are protected, the excess can remain until a viewing lease is released. The byte limits are independent of this viewing policy.

Cell editors synchronously checkpoint typed drafts in their account's protected local directory. The checkpoint stores the editor input and a fingerprint of its original value. A successful journal write or explicit discard clears it. An iOS background task keeps the journal write running during suspension. If iOS ends the process before the journal write, the cell editor can reopen its checkpoint.

## Verification and budgets

The work-count gates require one evaluated row and one filter/sort update for a visible one-row edit, and 100 each for a 100-row non-structural delta. Windows materialize only the requested rows. A schema change or broken ordered chain requires a projection rebuild. Group, sub-item and summary changes can reassemble the affected view over its compact index.

Run the 10,000 × 40 Node benchmark with the same model and SQLite driver as the tests.

```sh
NIBLOFT_DATABASE_BENCHMARK=1 pnpm --filter @nibloft/mobile exec vitest run --no-file-parallelism test/database/benchmark.test.ts
```

The recorded Node 22.23.5 arm64 run measured 1,190.72 ms to apply, 1,321.40 ms to open the sorted and filtered view, 28.83 ms for an optimistic edit through the visible 100-row window and 78.70 ms to apply and display a 100-row delta. Heap use was 52.15 MiB before apply, 70.86 MiB after open and 76.74 MiB at the final sample. Final RSS was 197.20 MiB, including Vitest, SQLite and the synthetic server fixture. The 1-, 5- and 15-minute load averages at the start were 52.90, 45.06 and 56.75.

The existing Document-model Hermes benchmark uses embedded Release Hermes in an iPad simulator. The D02 benchmark still needs Release Hermes and a physical M1 iPad dense-grid run.

| Guard | Regression check |
| --- | --- |
| Cursor and rows commit together | Process kills after each primary snapshot and delta mutation, plus injected write failures |
| Staged pages stay private and watermarks advance | Interrupted paging and older delta replay |
| A cursor reset preserves local intent | Stale cursor restart with a pending edit |
| A dropped registration cannot be republished | Refollow while a refresh is in flight |
| Grant loss hides data before restart | Grant reset followed by an offline error, row and relation frame removal, account isolation and recovery scrub |
| Catalog pulls leave applied row values visible | Sync engine receipt regression and real-server lost-reply replay |
| Reconciliation cannot overwrite an unseen browser edit | Real-server browser and second-device edits, refusal and conflict |
| A delta cannot consume a queued write | An edit made while a delta is in flight |
| Missing inputs cannot silently decide view order | Cached unsupported formula and a pending server-generated unique ID both disable ordering |
| Evaluation and sorting stay local to affected rows | One-row and 100-row work counts, plus the 10,000-row benchmark |
| Locale, clock and view behavior stay aligned | Amsterdam midnight, fixed-seed edit parity, sub-items and cross-database rollups |

## Review regressions

| Guard | Regression check |
| --- | --- |
| Read and apply require the current account and a readable catalog | Recovery, catalog reset, generation and session fences on cached reads and in-flight snapshots |
| Session failure wipes cached projection data | Terminal failure at session lookup or page request, and transport switching sessions |
| An old pull cannot replace a newer registration | Delayed snapshot and delayed denial across two models, plus explicit cancellation |
| Incoming frames must fit the selector and page lineage | Wrong schema owner, out-of-scope row and view, mismatched labels and keys, absent schema and row, cursor generation, repeated cursor, duplicate frame, snapshot removal and inconsistent batch clock |
| Replica and staging stay bounded | Selection count, pagination cap, staged bytes, per-selection and account storage limits, and wire page size |
| Enqueue rechecks access inside its transaction | Unfollow, grant fence, changed properties, removed row and account closure during enqueue |
| Write scope and property rules agree with reads | Guest editor, guest viewer and member; row-only scope; locked, read-only, computed, invalid option, and restored replica cases |
| A grant reset preserves valid authored work | Both reconnect orders on a real server; a replacement strips old values only for missing rows |
| Signed edit bases and wire replay keep their guarantees | Wrong row birth, changed field clock, changed value, missing target, predecessor command and lost reply |
| Cached outputs carry their original limits | Evaluator revision, stale dependency, supported formula flagged partial, unseen relation labels, linked-only and old-session related inputs |
| Receipts stay scoped to projections | Applied receipt waits for both selectors, covered conflict is hidden, last unfollow removes applied values, and catalog lineage hides old overlays |
| D03 can update only its affected view | Unrelated writes and layout-independent edits, direct row lookup, scroll index, and evaluation timestamps |
