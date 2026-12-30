# iPad database projection

A device can mirror one database, one linked placement, or one shared row. Discovery advertises `operations.database.projection` and `operations.database.deltas` at contract version 2, `operations.database.people` for the person picker's directory, and `operations.database.membership` for the rows and order of saved views a device cannot evaluate itself.

| Method | Route | Area | Scope | Online | Notes |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/mobile/v1/database/projection` | Database | Device | Yes | Uses the same database, page, or row read check as the browser. |
| `GET` | `/api/mobile/v1/database/changes` | Database | Device | Yes | Rechecks access before reading a batch. |
| `GET` | `/api/mobile/v1/database/people` | Database | Device | Yes | The person picker's directory, with the rights of the browser's `GET /api/users`. |
| `GET` | `/api/mobile/v1/database/membership` | Database | Device | Yes | Rows and order of up to eight saved views, with the database read check of the projection. |
| `GET` | `/api/mobile/v1/database/rows` | Database | Device | Yes | Rows of a database by title or key, to choose for a filter. The answer of the browser's row search. |
| `GET` | `/api/mobile/v1/database/groups` | Database | Device | Yes | The rows a view is grouped by, those without a card too. The answer of the browser's `GET /api/databases/:id/groups`. |
| `GET` | `/api/mobile/v1/database/section` | Database | Device | Yes | The view that a section on the page of a row shows, judged as the browser's `GET /api/databases/:id?page=…&section=…`. |

Both routes take `databaseId`. Add `rowId` for the one-row projection. It contains the column schema and the single row. Add the pair `pageId` and `blockId` for one linked placement, with no `rowId`. The placement uses its own views. A placement whose views have never been saved inherits the first source view. The inherited flag tells the client that this view has no placement-specific ID yet. Reading a placement requires read access to both pages and creates no views. Every copy also has one `presentation` frame, which says how the pages of the rows are arranged: `document` is null for the standard page, and `version` is null in a one-row copy for somebody who can't read the database, whose document leaves out what they can't read. A copy of the whole database or of a placement also carries the titles of the rows and the names of the people that its conditions name, as far as this account may know them; a one-row copy has their ids only. Where the titles would take a copy over the limit of 5,000 linked rows, it goes without them. Use each placement's own selector for offline mirroring.

## Person picker directory

`GET /api/mobile/v1/database/people?databaseId=<id>[&rowId=<id>]` returns `{ revision, users: [{ id, name }] }` with an `ETag` of the quoted revision, `Cache-Control: private, no-cache` and `Vary: Authorization`. Send the ETag as `If-None-Match` to receive `304` while nothing changed. The list is exactly what the browser's person picker shows the same account (`GET /api/users`, built by `pickablePeople` in `apps/server/src/users.ts`): active accounts of the account's directory (`knownUserIds`), ordered by name. Administrators see every active account. A member sees the people of the shared spaces they belong to (groups counted), of their groups and of the pages shared with them. A guest sees only the people the pages shared with them are shared with, and who shared them, never the members of the space. Disabled accounts are never listed. Names only: the payload has no address, avatar or role.

Only an account that can edit the database reads it, or, with `rowId`, the one row shared with it (a guest's single row); a viewer is offered no picker in the browser and receives `404`, as do a row of another database, a row template and a database the account cannot open. The route takes device sessions only: browser cookies and personal API tokens receive `401`, as does a revoked device. The revision is bound to the device session, account, role and selection, and changes when someone joins or leaves the directory, is renamed, disabled or enabled again.

A person newly added to a person cell must be an active account that the editor's picker offers (`pickablePeople`) or that can open the row's database itself (at least view access); people the cell already names are not judged, even when disabled. Rows created or edited through the row routes and device commands share the rule (`assertChoosablePeople` in `apps/server/src/person-cells.ts`), and with them the API, MCP, buttons and automations; CSV, Notion and file imports do not use it. A refusal is `400 person_unavailable`, the same for an unknown, disabled or outside account, in the browser and, for a device, a `validation` refusal whose `cell` names the row and the property.

## Rows to choose

`GET /api/mobile/v1/database/rows?databaseId=<id>&q=<text>` answers what the browser's `GET /api/databases/:id/rows/search` answers the same account (`findRows`): `{ rows: [{ id, title, icon, pageType, key? }], more }`, at most 20 rows, the best match first, and the first rows of the database for an empty text. A former key, typed in full, finds its row too, with the key it has now, for whoever may know it (`findByKey`). The iPad's filter menu asks it for rows of a related database that its copy doesn't hold. Rows this account can't read are left out; a database it can't open answers `404`, like an unknown one. Device sessions only, 120 requests a minute per session, `Cache-Control: private, no-store`. Discovery advertises it as `operations.database.rowSearch`. Nothing is written: a row chosen here reaches the device's copy as a `relatedRow` frame once a view names it. Every `relatedRow` carries the number of the related database's first ID column in `raw.values`, and `relatedSchema` that column, if this account gets it, so that the device finds these rows by their keys offline.

## Groups by relation

`GET /api/mobile/v1/database/groups?databaseId=<id>&property=<id>[&viewId=<id>][&page=<id>&section=<id>][&cursor=<n>]` answers what the browser's `GET /api/databases/:id/groups` answers the same account (`relationGroups`): `{ rows: [{ id, title, icon, pageType, key? }], nextCursor, later?, writable }`, 100 rows at a time in the order of the related database. A board grouped by a relation shows them as columns, also the sprint without a card. With `viewId` they are the rows that this view's setting asks for. Rows this account can't read are left out and never counted; a related database it can't open has none, and a database it can't open answers `404`, like an unknown one. Somebody who reads only part of the database gets no answer for a view. A view made for a section on the page of a row is given out for that place alone, named with `page` and `section`. Device sessions only, 120 requests a minute per session with a limit of its own, `Cache-Control: private, no-store`. Discovery advertises it as `operations.database.groups`. The iPad keeps the last answer for use without a connection.

## The view of a section

`GET /api/mobile/v1/database/section?databaseId=<id>&page=<id>&section=<id>` answers `{ view }`: the one view that this section on the page of a row shows, or null when it was deleted. It is what the browser's `GET /api/databases/:id?page=…&section=…` answers the same account, without the rows, which the device has in its copy of the database. The checks are the same functions: `requireDatabase` for the shown database, then `shownInSection` for the page, its arrangement as this account gets it and the section. When one of them isn't for this account, the answer is that of a section that doesn't exist. A device asks for views alone that its copy doesn't have: one made for a section belongs to the database whose pages have it. Device sessions only, 120 requests a minute per session with a limit of its own, `Cache-Control: private, no-store`. Discovery advertises it as `operations.database.sections`.

## Keys

A row frame has the row's keys in `keys`, by ID column, and those it had before in `formerKeys`, left out when there are none. `mayKnowFormerKey` decides about each of these as it does for the browser: whoever reads the whole database may know them all, others those of projects they may read. The stored format (`FORMAT` in `store.ts`) was raised for them, so devices loaded their copies once again.

Discovery advertises `operations.database.itemKeys`. With it, device sessions may use four routes of the browser, with its checks and answers: `GET /api/items/by-key/:key`, `GET /api/databases/:id/properties/:propId/numbering`, `PUT /api/databases/:id/properties/:propId/meaning` and `POST /api/databases/:id/import/keys`. They have the budgets of [content administration](../parity/content-admin/README.md); the write needs `X-Nibloft-Generation` and an `Idempotency-Key`.

## Kinds of links

Discovery advertises `operations.database.structure`. With it, device sessions may use `PUT /api/databases/:id/structure` of the browser, with its checks and answers, to switch sub-items, dependencies and the other kinds of links on and off and to make a kind of an existing relation column. It has the budgets of [content administration](../parity/content-admin/README.md) and needs `X-Nibloft-Generation` and an `Idempotency-Key`. It is no command of the queue: it reads and writes the links of all rows in one transaction, also of row templates and of rows in the trash, which no device has, so a device without a connection can't tell what comes of it.

The links themselves are cells of the rows, in the frames and in `row.create` and `row.setCells`. No answer to a device has the section "Links" of an item: the iPad works it out from its copy.

## Saved-view membership

`GET /api/mobile/v1/database/membership?databaseId=<id>[&pageId=<id>&blockId=<id>]&views=<id>,<id>…` tells, for up to
eight saved views of a database or a linked placement, which rows each shows this account and in which order. A device
asks only for the views it cannot filter and sort itself: those whose filters, sorts or grouping read a computed column
the projection marks partial (a plugin function, an input the projection does not carry such as a related row's
relation, a different result), or any computed column under another evaluator revision or a stale dependency. A
database whose views the device can evaluate costs no membership request and no extra projection work.

The rows are exactly those the browser's database read gives the same account: the live rows of a database it can read,
without row templates or trashed rows (`listRowPages`), filtered and sorted by the browser's own `applyView` on the
values the server computes for this account (`enrichRows` with `canReadAs`: plugin formulas, relations and rollups cut
down to the databases it can read), with "me" as this account and the projection's locale and time zone. The answer is
computed in the transaction that rechecks the device session (`recheckMobileAccess`), after the projection's own read
check (`selectionAccess`: database viewer, and the host page for a placement). A placement answers its own views, or the
first source view when it never saved any; any other id is `unknown`.

The read has the projection's bounds: at most 128 columns, 32 related databases, 20,000 relation and person values and
5,000 rows, and related databases are read only for the rows the relations name, at most 5,000 in all, as the
projection reads them (the rows nothing links to, which the browser also reads, cannot reach any value). Past any of
these every requested view is `too_large`, with no ids and no count. A database with more than 5,000 live rows is
`too_large` however few rows pass the filter: the projection refuses it too, so the device holds none of its rows. A
listed view therefore never holds more than 5,000 ids, and a list is never cut short.

The reply is `{ evaluatedAt, views: [{ id, revision, state: "listed", basis, rows } | { id, revision, state: "too_large",
basis } | { id, revision, state: "unknown" }] }` in request order. `basis` is the text of the filters and sorts the list
was computed from (`mobileViewMembershipBasis`): a device ignores a list whose basis differs from the view it shows. A
revision is bound to the device session, account, role, selection, view, basis, state and rows. The ETag is the
requested views' revisions joined by `.` in request order, so a device that kept all of them sends it as
`If-None-Match` and an unchanged answer is `304`.

A device sends at most one membership request per followed selection that needs lists, after a refresh that changed its
projection (at most one every four seconds for a database on screen), and otherwise once every ten minutes per view; these requests
share the device's 120 database requests a minute with projection and change reads. A 304 saves the bytes, not the
evaluation: the answer depends on the rows, related rows, grants, registered plugin functions and the clock (relative
dates, `now()`), and no single stored version covers all of them, so the server evaluates before it compares. Because
a device asks only after its projection changed or ten minutes passed, and the evaluation is bounded as above, a 304
costs at most what the projection's own read of the same database costs. On a database of 3,000 rows ordered by a
plugin formula, one view took 12 ms and 117 KB and eight views 17 ms and 829 KB on a development Mac (a full
projection snapshot of the same database: 77 ms and 2.1 MB). A 3-row database with a relation to a 60,000-row
database answered in 3 ms, about what its projection costs.

## Applying pages

Start with `projection` and no cursor. Each reply contains a fixed `watermark`, the evaluator revision, locale, time zone and `evaluatedAt` in epoch milliseconds. Stage all the `changes` until `more` is false. Use the same selector and copy `cursor.generation` and `cursor.position` to the query for each continuation. The cursor is signed for the account, device session, selector, and S05 restore generation. Data changes do not replace pages within a batch. Each staged item is an upsert with a stable key. Each row's `after` field names its predecessor in the browser's manual order. The first row and a row-only projection use null. Stage all pages before following the links. A page may contain a successor before its predecessor arrives, or a temporarily broken link after a removal. Once the batch is complete, use `mobileDatabaseRows` to walk the chain before local filtering and sorting. If the complete chain does not visit every row exactly once, discard the batch and take a fresh snapshot. A row trashed after the watermark stays in the remaining pages of that snapshot. The next delta removes it.

After applying every page, send the complete cursor to `changes`. Apply its removals and upserts in order, and stage all pages before replacing the local replica. A removal contains the same key used by its earlier upsert. An empty batch leaves the replica unchanged. An applied cursor uses its saved frame index, including after a server restart or cache eviction. A missing or unusable index can return `replace: true` on each page. Stage those upserts against an empty map. On the final page, replace the whole local copy and drop per-row caches for that selection. Do this even if some row IDs appear again, since access may have changed. A retry of a paged batch uses its original watermark, including when new writes are committed between requests. A read may return stale dependency database IDs relative to that watermark. Treat cached computed values in that staged replica as stale until applying a fresh delta. The watermark uses the S05 incarnation and the database change sequence.

The shared `mobileDatabaseInputs` adapter takes the fully applied frames. Pass its callbacks, the schema, raw row values and the response's evaluator environment to `evaluateDatabaseRows`. Related row values are one level deep. They include the fields that the server used for its rollups and lookups, including local formula dependencies in those related rows. The target database must be readable. Hidden and missing relation targets have the same empty representation as on the web. Nested relation IDs only travel if the same IDs are already visible in a direct relation of this projection. An omitted or unavailable dependency can require a refresh before offline edits that use it can be evaluated.

A row's `values` leave out empty cells, and its `computed` map contains the formula and rollup values from the same clock, without those that are empty and carry no mark. A cell or result that is missing is empty. A relation has no computed value: use the one in `values`. (In a `relatedRow`, a missing value means that it isn't available, so its empty values are sent.) Use the values in `computed` when the local evaluator revision differs or a cell is marked partial. A partial result can indicate an unavailable input, a plugin function, or a difference from the server result. A cell marked `clock: true` depends on the clock, directly or through another formula or rollup. Evaluate it with the local clock when the evaluator and inputs are available. A cached value reflects the `evaluatedAt` of the page that last upserted its row. The server compares clock-dependent values using the same clock as its saved index, so a change to an input sends the row and a clock tick alone leaves it unchanged. Rows and cells are edited through the existing mobile commands.

## Refusals and limits

A revoked device receives `401`. An inaccessible initial selector receives `404`. Invalid or misbound cursor input receives `400`. A `409 database_projection_reset` includes the current `generation` and a reason. Start a fresh projection after `generation_changed`, `projection_unavailable`, `grants_changed` or `cursor_ahead`. Discard a partial batch on reset. On `grants_changed`, drop the whole local copy of that database before starting again.

Each page accepts a `limit` of 1 to 500 and holds at most 500 KiB of frame data. Queries are limited to 1 KiB. Each staged projection holds at most 5,000 source rows, 5,000 related rows, 128 columns per database, 64 views, 32 direct dependency databases, 20,000 relation references, 20,000 person references and 8 MiB of serialized changes. Exceeding these bounds returns `413 database_projection_too_large` before the server publishes a batch. The server groups referenced IDs by database. It reads each target with one `IN` query of up to 20,000 IDs. The size check uses the same lookup. Access is checked once per target database.

An unfinished batch expires after one minute without a page request or ten minutes after it was built, whichever comes first. Both count from the end of the read, which can take a while with costly formulas. Its cursor then returns `projection_unavailable`. The process retains only the last page of a completed batch for retries. Polling its cursor extends that retry window to 15 minutes. A device can retain up to 16 batches and 16 MiB. An account can retain up to 24 batches and 24 MiB across devices. The process allows up to 192 batches and 192 MiB, eight times one account's share. It evicts completed batches before refusing new ones. A restart discards unfinished batches.

The final page of a whole-database selection carries `propertyRevisions` for a session that may change the database's columns: `{ order, properties: { [id]: { property, cells } } }`, the proofs that property commands take as their base. They describe the columns exactly as the frames of the same batch show them; if the database changed since the frames were read, they are left out and come with the next pull. A projection and a replacement carry all of them. A delta carries only the proofs that differ from those the device has at its cursor, by the short digests kept in the checkpoint, and `order` only when it changed; the device merges them into its own. With `propertyRevisions=1` in the query, which a device sends while it has none or not all, any final page carries all.

The stored frame index contains a short digest per frame and row membership for access checks. The final page applies changed and removed keys to the index in the same transaction as the checkpoint. An empty poll does not touch frame entries. The server caps the frame index at 1,000,000 frames per account and 32,000,000 in total. Disk usage at either cap also depends on the lengths of predecessor IDs and published relation inputs. When it needs room, it evicts whole selections starting with the least recently used. The account cap uses that account's selections. A selection polled within the last ten minutes is protected. The server also protects existing selections for ten minutes after a restart. If a new selection cannot be indexed, its snapshots still work and its change polls return replacements until there is room. Each session can retain up to 256 unindexed checkpoints. Permanent deletion of the source database or session removes its index. Checkpoints expire seven days after the last renewal. Polling an indexed cursor renews it at most once every 24 hours. If a checkpoint expires, take a fresh snapshot. Each device gets 120 database requests and up to 40 new builds per minute under the shared device admission budget. An unchanged poll checks revisions and current permissions without consuming a build. The iPad app polls each database on screen every four seconds, two hundred devices are some 3,000 polls a minute: about 2.5 ms of one processor and 400 bytes each, whatever the size of the database, and nothing written but the time a session was last used, once a minute. At the default page size, the 4,999-source-row and 5,000-related-row fixture uses 21 requests. Rate and cache capacity refusals return `429 too_many_requests` with `Retry-After`.

## Building deltas

Migration 0024 records affected row IDs and definition changes alongside the existing database revision clocks. It retains the latest 100,000 events. The clock exposed in the watermark, the cursor format, and the checkpoint format stay at their existing versions. Checkpoints created before the migration begin with one full reconciliation. An empty reconciliation also updates the indexed metadata and advances the internal journal position while keeping the device cursor.

A device asks every few seconds, so neither the time of an answer nor the budget of builds may tell somebody with a part of a database how often the rest changes. When all events since the checkpoint are rows that the reader can't see and that the device doesn't hold (`onlyUnseen` in `store.ts`), the answer is the one of an unchanged poll, without a build. Changed columns, views and layouts are always worked out, also when the reader's answer turns out empty. So is a row that is gone for good and that an option is still offered for: the owner of the space is told of that option from then on. Every other way to be sent more or fewer options is a change of access, of a column, or of a row the reader can see.

Migration 0024.01 counts distinct string array members from live pages independently of the materialized links. A reverse lookup checks the expected count even if it finds no links. A mismatch uses the full projection. The index includes multi-select members so retyping a property does not require reindexing all its rows. The reader only follows relation properties with the configured target database. A migration that rebuilds `pages` must recreate the database revision, journal, link and count triggers attached to it.

For an indexed head, a row edit reads that row and its direct relation readers. The evaluator handles formulas and rollups, including local formula chains, using the same access checks and projection code as a snapshot. A row insertion, deletion, or reorder also checks the old and new successors. The frame index stores predecessor links, the published relation inputs, and byte counts so the store can reconcile changed keys and enforce the projection-wide limits without visiting every frame. This metadata lives with the indexed selection and expires with it.

The store uses full reconciliation for definition or evaluator-environment changes, expired journal history, clocks, plugin functions, people columns, and nested relation labels. It also uses full reconciliation when a relation edit changes the published related rows or the fields those rows need from the complete selection, when ordering has ties, or when the journal or affected row set exceeds its work budget. Access changes still reset the stream. A read checks the destination of any moved indexed row before returning a delta or resuming a staged batch.

See [the database stream benchmark](../../../bench/mobile-database.md) for the measured cost of snapshots and deltas.
