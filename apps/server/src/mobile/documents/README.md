# iPad Document snapshots and updates

Use a device access token. Discovery advertises `documents.snapshot`, `documents.updates` and `documents.changes` on mobile contract 4, and `documents.strictUpdates` where the update route takes strict batches ([Strict updates](#strict-updates)). Every route uses the fixed `/api/mobile/v1/documents` prefix. Documents include ordinary pages and row bodies.

## Read and catch up

Call `GET /api/mobile/v1/documents/snapshot?id=<page-id>`. The reply contains these fields.

| Field | Meaning |
| --- | --- |
| `id` | Page or row ID. |
| `incarnation` | The current S05 restore generation. |
| `revision` | SHA-256 of the full Yjs v1 update, in lowercase hex. Compare it for equality within a Document and generation. A delete changes this value even when the state vector stays the same. |
| `sequence` | The latest committed body position on the Document clock, as a decimal string. Zero means the Document has no recorded head yet. |
| `stateVector` | The server's current Yjs state vector. |
| `update` | A Yjs v1 update that contains the full state. |

Send the local `stateVector` and its `incarnation` in the query to request the difference. Apply the result through Yjs, including its delete set. Binary fields use canonical unpadded base64url. Take the room state when a browser has the Document open. It includes typing that is still pending the regular web save. The sequence tracks committed changes, so it can advance when that same state is saved. If the server stops before saving browser typing, a device update that refers to missing items needs the earlier updates before it can apply.

To read many Documents, for example to keep a database's rows offline, send `POST /api/mobile/v1/documents/snapshots` with `{ incarnation, documents: [{ id, stateVector? }] }`: 1–32 different IDs, each with an optional state vector as above. The reply is `{ incarnation, documents, later }`. Each entry of `documents` is what the single route answers for that ID, without `incarnation`, or its refusal as `{ id, status, error, message }`. Every ID gets the checks of the single route, in a transaction of its own right before it is read. A page the reader may not open answers exactly like one that doesn't exist. The states of a reply come to 2 MiB together at most. IDs in `later` were not looked at, because the reply was full: ask for them again. A Document whose state alone is larger gets `413 document_batch_too_large`: read it with the single route. Discovery advertises the route as `operations.documents.snapshots`.

To check cached Documents, send `POST /api/mobile/v1/documents/changes` with `{ incarnation, documents: [{ id, sequence }] }`. The response is `{ incarnation, changed: [{ id, sequence }], unavailable: [id] }`. It compares the saved positions for up to 64 supplied IDs against the current heads. After reconnecting, probe the cached IDs in groups of up to 64 and fetch a snapshot for each changed ID. Advance its saved sequence only after applying that snapshot. Discard cached bodies for unavailable IDs and reconcile access. The route checks current access for each ID, even when its sequence matches. It works after any length of time offline within the same restore generation. Each Document has one head, which web and device saves update in place. Body saves leave the S05 catalog journal for structural changes.

## Submit updates

Send `POST /api/mobile/v1/documents/updates` with `{ id, incarnation, updates: [{ id, update }] }`. The outer ID names the page or row. Generate each inner ID as a lowercase UUIDv7 at queue time. Keep that ID and the original bytes until acknowledgment. Send prerequisite updates first. The server processes the batch in input order and commits it atomically. It returns `{ incarnation, outcomes: [{ id, outcome: "applied", revision }] }` in input order. Newly accepted updates carry the revision after the batch. A replay carries its original saved revision.

An immediate SQLite transaction rechecks the device, generation, edit grant, trash ancestry, page type and the target's lock. The server stages the updates in a private copy of the loaded room or stored snapshot. It checks encoding and missing dependencies per update and validates the resulting body projection once per changed batch. The database commits the merged Yjs state, derived data, delivery intent and S06 receipts together. After commit, the same turn applies the integrated delta to the loaded room and flushes it to browser peers. The Hocuspocus update origin skips the debounce for this publication. A queued browser save of those same bytes also skips the redundant store. If publication fails, the server removes the room and closes the WebSockets carrying it with code 4000. The browser reconnects, authenticates again, and merges any edits it still holds with the durable state. The server ignores queued saves from the discarded room.

The device account is recorded as `updatedBy` for the commit, including when that commit also saves pending browser typing. History versions credit the editors whose work accumulated since the last version, including device edits made while the room was closed.

Receipts reuse the S06 table, lineage, generation, retention cutoff and 30-day window, with the same five minutes of future clock tolerance. A Document key prefixes the UUID to keep it outside structured command dependencies. It binds the page ID and the exact binary update. A successful replay applies no additional body or effect writes. A new ID for bytes already present in the authoritative store records a receipt without saving the body again. If those bytes are only in the live room, the write stores them before acknowledging.

The authoritative data is Yjs. The server projects JSON for existing features and encodes the snapshot directly from Yjs, preserving unfamiliar XML nodes, marks and attributes as Yjs items. Deletions and conflicts use the regular Yjs rules. A browser history restore deletes the existing body items and inserts the restored version into the same room. When an offline device returns, inserts at surviving parent items can merge alongside restored content. Edits inside a deleted block can be hidden by that deletion. The browser and the device converge on the same resulting body.

## Strict updates

Yjs has no move and no conflict: an update always applies. Two outcomes are acknowledged as `applied` although the
device's intent is lost:

- **Content that arrives deleted.** The device typed into a paragraph or text node that another client has since
  deleted or moved (a move is a delete and a copy: the browser's Backspace join deletes the second paragraph, and
  y-tiptap deletes a paragraph's second text node when it merges it into the first). The characters integrate as
  deleted and show nowhere.
- **Content deleted unseen.** The device deletes a node (its join deletes the second paragraph and copies its text into
  the first) that another client has typed into since the device last read. The deletion takes the other client's
  characters with it.

A device that asks for strict updates has such a batch refused, with nothing committed, unless the batch's own delete
sets name that content. Naming content says the device has seen it: it read the server's state and copied the content
elsewhere (a repair) or decided to drop it. A refused device reads, repairs and sends again. A server without the
request field, or a device that does not send it, works as before.

Each rule below names the test that pins it. Tests are in `test/mobile-documents-strict.test.ts` unless another file
is named.

### Request and discovery

Discovery advertises `operations.documents.strictUpdates: true` (**test/mobile-discovery.test.ts**). Only then send
`"strict": true` in the update request, `{ id, incarnation, strict, updates }`; an older server refuses the unknown
field with `400 invalid_input`. A value other than `true` or `false` is `400 invalid_input`, and the batch limits are
unchanged (**validates the field and keeps the batch limits**); a batch at the size limits still fits the route's JSON
cap with the field (**fits a batch at the size limits, with the field, in the route's JSON cap**). Without the field,
or with `false`, the route is unchanged: the server attaches no check and decodes nothing more. A batch it takes gets
the same reply and the same stored state with the field absent, `false` or `true` (**gives the same reply and stored
body with the field absent, false or true for a batch it accepts**), and the existing tests in
`test/mobile-documents.test.ts` run unchanged.

### The rule

While staging, the server collects for each fresh update:

- **arrives deleted**: content units the update inserts that are deleted when its transaction ends;
- **deletes**: content units that existed before the update's transaction and that the transaction deletes, whether the
  update's delete set names them or they go with a node it deletes.

A **content unit** is a sequence item (not a map entry) holding text (`ContentString`), an embed (`ContentEmbed`) or a
node (`ContentType`): characters, inline embeds, paragraphs, text nodes, list items, hard breaks and other atoms.
Formatting marks (`ContentFormat`) and deleted placeholders are not content, and neither is an attribute (a map entry),
whatever its value. When the value is itself a Yjs type, which no editor writes, the characters, embeds and nodes in
that type's own sequence are content like any others (**an attribute whose value is a Yjs type (no editor writes
one)**, three tests: an empty type deleted with its node is taken, one holding text is refused as `deletes_unnamed`,
and one set on a node the server collected is taken empty and refused as `arrives_deleted` holding text).

The batch is refused when a collected unit is not in the union of the delete sets of the request's fresh updates. In
one sentence: a strict batch is taken only if it names everything it deletes and everything of its own that is deleted
on arrival.

- **Each unit by its own ID.** Naming a node does not name what is in it, and naming characters does not name their
  node or text node (**names nothing when the delete set names the node only: what is in it is content too**; the
  fixture cases `hardBreakJoinedAway` and `listItemDeletedList`, where naming only the characters or only the nodes is
  refused).
- **Per batch.** A unit may be named by any fresh update of the request, before or after the one that deletes or
  inserts it (**is found when the browser's join is in a …, and taken once the typing is named**; **counts a name in
  any fresh update of the batch, an earlier one too**). Naming part of a unit's characters is not enough (the same
  first test).
- **Only fresh updates count.** An update taken earlier under its ID adds nothing, and counting it too would change no
  answer, so no test can observe the difference: its delete set was applied when it was taken, so what it names was
  deleted before this batch began and no update of the batch can delete it again, and it cannot name content the
  batch brings in, which the server did not hold then.
- **Names refer to what the server holds.** A delete set naming an item the server lacks leaves the update pending, as
  without strict mode: `409 document_dependencies_missing`. An edit and the repair naming its content therefore travel
  in one request, the edit first (**refuses a name for content the server lacks as missing dependencies, so the edit
  comes before its names**).

### Refusal

| Response | Meaning or action |
| --- | --- |
| `409 document_update_hides_content` | The body is `{ error, message, id, reason }`: `id` is the first fresh update in input order with unnamed content, and `reason` is `arrives_deleted` (content it inserts arrives deleted) or `deletes_unnamed` (it deletes content the batch does not name); `deletes_unnamed` when one update does both. Read the difference from the state the updates were made on, repair, and send the same IDs and bytes again followed by the repair, in one request. |

The reply follows input order, not the reason (**names the first update in input order with unnamed content, and
deletes_unnamed when one update does both**). It lists no items and carries no server state: the device needs the
snapshot difference to repair anyway, and the rule is deterministic over the state it reads, so a device can check its
repair before sending it. The message is user-visible text in the user's language, in all five languages
(`error.documentUpdateHidesContent`).

**Order of refusals.** A strict request meets the route's checks in this order: the request limits, the envelope
(`400 invalid_input`), access and generation, the update IDs (`409 document_update_expired`,
`document_update_id_reused`, `document_clock_skew`), the write budget (`429 too_many_requests`) and the Document's size
(`413 document_too_large`); then, update by update, decoding and applying (`400 invalid_document_update`) and missing
dependencies (`409 document_dependencies_missing`); then the strict check (`409 document_update_hides_content`); and
last the projection of the resulting body (`400 invalid_document_update` when it cannot be projected,
`413 document_too_large` above 16 MiB). So a batch repaired after a strict refusal can still be refused by the
projection.

**A failure of the check itself** refuses the request with `400 invalid_document_update`, as an update Yjs cannot apply
is, with nothing committed; it never becomes a server error (**a failure of the check itself**: a throw injected into
each step, and a failure inside Yjs's transaction kept for the end). Strict mode never answers with a server error where
plain mode takes an update or refuses it: over 3,000 mutated updates on two server states, it gave plain mode's answer
or refused the update as `document_update_hides_content`, and the check itself never failed (**never answers with a
server error where plain mode takes the update or refuses it, over mutated updates**).

The check runs inside the immediate transaction after staging. Before it, only the receipt retention step has written:
it advances the retention cutoff, deletes receipts past it in the four receipt tables, and expires the bootstrap reply,
personal receipts and database creates past it. A refusal rolls all of that back with the transaction. Nothing is
committed: the stored Yjs state and revision, the JSON projection, search text, edit stamp, history versions and their
authors, receipts, changes journal and Document head, mentions, reminders, backlinks and other delivery intent, the live
room's content and what its browser peers receive all stay as they were (**leaves the body, projection, search, history
and its authors, receipts, journal, head, effects, room and peers as they were**, which compares each item by item
before and after a refused batch that would have added a mention, a page link and a date reminder, then checks that the
browser's next version is credited to the browser's user alone). The fixture cases also check the stored body after each
refusal.

A refused batch is charged like any batch with fresh IDs, since the server staged the Document (**charges a refused
batch like any batch with fresh IDs, against the session's write budget**).

### Examples

These pass through the real web binding: `apps/web/test/strictDocumentUpdateFixtures.test.ts` writes what y-tiptap
3.3.1's sync plugin over the web editor's schema and the iPad's document model (`MoveTracker` included) produce into
`packages/document-model/test/fixtures/strict-updates.json`, and fails when the file no longer matches
(`UPDATE_DOCUMENT_FIXTURES=1` rewrites it). **%s on a %s** sends each case to the route on a collected stored body, an
uncollected stored body and a live room with a connected browser, and checks the stored body and what the browser
shows.

The base is `Alpha line` and `Beta line` unless the case says otherwise.

| Case | The iPad | The browser | Strict outcome |
| --- | --- | --- | --- |
| `joinedAway` | types ` ipad` at the end of `Beta line` | Backspace joins `Beta line` into `Alpha line` | `arrives_deleted`; with the iPad's repair (a follow that copies ` ipad` and names the original) taken: `Alpha lineBeta line ipad` |
| `joinOverTyping` | joins `Beta line` into `Alpha line` | types ` browser` at the end of `Beta line` | `deletes_unnamed`; with the repair (a rescue that copies ` browser` and names it) taken: `Alpha lineBeta line browser` |
| `mergedTextNode` | types `Z` at the end of a paragraph's second text node (`web` and `ipad`) | types `W` at the end, and y-tiptap merges the second text node into the first | `arrives_deleted`; with the repair taken: `webipadZW` |
| `joinedInto` | types ` ipad` after `Alpha` | joins `Beta line` into `Alpha line` | taken: `Alpha ipad lineBeta line` |
| `enterMiddle` | types ` ipad` after `line` | Enter after `Alpha` | taken: `Alpha ipad`, ` line`, `Beta line` (typing left behind) |
| `enterStart` | types ` ipad` after `Alpha` | Enter at the start | taken: an empty paragraph, `Alpha ipad line`, `Beta line` |
| `wordRewritten` | types ` ipad` at the end of `the cat sat on the mat` | replaces `cat` with `dog` | taken: `the dog sat on the mat ipad` |
| `paragraphReplaced` | the same | replaces the whole text with `something else` | taken: `something else ipad` |
| `listEnter` | types ` ipad` at the end of the list item `one` | Enter after `o` | taken: `o ipad`, `ne`, `two` (typing left behind) |
| `concurrentTyping` | types ` ipad` after `Alpha` | types ` web` at the end | taken: `Alpha ipad line web` |
| `concurrentDeletes` | deletes `Alpha ` | deletes `ha li` | taken: `ne` |
| `attributes` | sets the alignment and edit stamps on both paragraphs | sets them on the first and deletes the second | taken: `Alpha line` |
| `blockType` | makes the first paragraph a level-2 heading | makes it a level-3 heading | taken: `Alpha line` twice (text shown twice) |
| `boldInJoined` | joins `Beta line` into `Alpha line` | bolds `Beta` | taken: `Alpha lineBeta line`, without the bold |
| `boldJoinedAway` | bolds `Beta` | joins `Beta line` into `Alpha line` | taken: `Alpha lineBeta line`, without the bold |
| `hardBreakJoinedAway` | inserts a hard break after `Beta` | joins `Beta line` into `Alpha line` | `arrives_deleted`, also with the repair; see below |
| `listItemDeletedList` | in `Intro` and a list of `one` and `two`: Enter at the end of `two`, then types `three` | deletes the list | `arrives_deleted`, also with the repair; see below |

Two cases the iPad has to name itself, because its repairs follow neither:

- **A hard break in a paragraph the browser joined away.** The iPad's hard break splits the text node: it inserts a
  hard-break node, a new text node and a copy of ` line`, and deletes the original ` line`, which its own delete set
  names. The browser's join deletes the paragraph, so all three arrive deleted. `MoveTracker` does not follow a hard
  break, so the edit with its repair is refused again. A batch that also names the hard-break node, the new text node
  and the copied characters is taken; naming only the characters, or only the nodes, is refused. The body reads
  `Alpha lineBeta line`, with the browser's copy of the text and without the hard break.
- **A list item made with Enter in a list the browser deleted.** The iPad's first update inserts a list item and its
  paragraph; its second, a text node and `three`. All of it arrives deleted under the deleted list, and the repair
  places nothing. Naming only the characters is refused at the first update, which names nothing of its own; naming
  only the nodes is refused at the second, whose characters stay unnamed. Naming both is taken, and the body reads
  `Intro`.

### Where the line is drawn

- **Attributes are not content.** Map entries lose last-writer-wins conflicts all the time: the web stamps `editedBy`,
  `editedByName` and `editedAt` on every edited block, and both sides write block attributes. Yjs deletes the losing
  value on arrival, and deletes a node's attributes with the node. Counting them would refuse ordinary concurrent
  editing. y-tiptap 3.3.1 and the document model write attributes with `setAttribute` and plain values (`ContentAny`);
  neither writes a Yjs type as an attribute value.
- **Formatting marks are not content.** Yjs's own cleanup deletes redundant marks after remote edits, and a concurrent
  mark on moved text stays on the deleted original on the web too. A mark lost with a joined paragraph loses
  formatting, not text.
- **Everything else in a body is text or a node**: the projection accepts only elements, text nodes and strings.

Pinned by **does not count attributes or marks it deletes with a node** and the fixture cases `attributes`,
`blockType`, `boldInJoined` and `boldJoinedAway`.

### What the check relies on in Yjs 13.6.33

- `cleanupTransactions` emits `beforeObserverCalls` after sorting and merging `transaction.deleteSet` and before its
  `finally` collects garbage (`tryGcDeleteSet`). At that point the delete set lists every item the transaction deleted:
  those the update's delete set names (`readAndApplyDeleteSet`, `Item.delete`), the live children and attributes of a
  deleted node (`ContentType.delete`), items integrated under a parent deleted in the same transaction and map values
  that lost (`Item.integrate`). Each still has its content, `parent` and `parentSub`, and `transaction.beforeState`
  tells which existed before (**lists deleted items, still whole, in the transaction's delete set before collecting
  them**).
- Staging always starts collected. The staging document is `gc: true` and collects deleted content as it loads its
  base, whether that is a stored body written collected or uncollected, or the room's state; Hocuspocus 4.9 rooms are
  `gc: true` themselves (**collects deleted content when it loads a state, so an uncollected stored body is staged
  collected**). Content a device typed into a node the server deleted before the batch therefore arrives under a
  collected neighbour or parent: `Item.getMissing` leaves it without a parent, `Item.integrate` writes a `GC` struct,
  and it enters no delete set. Only a node deleted in the update's own transaction leaves a deleted item
  (**integrates typing under a collected paragraph as a GC struct that enters no delete set; under one deleted in the
  same transaction, as a deleted item that does**). So "arrives deleted" is read from the update's own structs, decoded
  once while its encoding is checked, against the staging store after the transaction: a range counts when the store
  holds a deleted item or a `GC` there. Through the route: the fixture cases and **is found when the browser's join is
  in a …** on all three server states, and **is found when the update's own delete set takes the node it types into,
  in the same transaction**.
- An item's info byte names its content in its low five bits and sets bit 6 for a map entry (`Item.write`), but Yjs
  reads bit 6 only for an item without an origin: one with an origin takes its parent and key from its neighbour when it
  integrates, and the decoder drops the key. So an item counts as a map entry when the item stored for it has a key;
  where it landed as a `GC` struct, when it has no origin and bit 6 set, as Yjs reads it; an item with an origin that
  landed as a `GC` struct counts as content (**reads a map entry from the stored item, not from bit 6 of an item with an
  origin, which Yjs ignores**; **is not content when the device's attribute value loses to a concurrent one, a map entry
  it reads from the stored item**). `assertUpdateEncoding`'s decoder records the info bytes as it checks the encoding;
  there is no second decoder (**keeps the map-entry bit in an item's info byte when the update leaves the key out, and
  these content types**, which fails if a Yjs upgrade changes the info byte's meaning).
- Yjs integrates only the last group of structs an update lists for a client (`readClientsStructRefs`), while
  `decodeUpdate` returns them all. The check reads only that last group, and only the clocks the store holds after the
  update, so content Yjs never integrated is not judged (**judges an update that lists a client twice by the group Yjs
  integrates, as plain mode takes it**; **judges only the group Yjs integrates when a dropped group lists clocks the
  store holds**). Clocks the store held before the update are not counted as arriving either (**does not count what an
  update repeats from the server's state as arriving, even after its paragraph was joined away**).
- Only the update's own transaction counts (`Y.applyUpdate` marks it non-local). The formatting cleanup
  (`cleanupYTextAfterTransaction`) runs in later local transactions and deletes only marks (**runs its formatting
  cleanup in later local transactions that delete only marks**).

### Replays

A request whose updates were all taken earlier returns the saved receipts, strict or not, without staging. A request
that mixes taken and fresh updates stages and checks the fresh ones; when they are refused, nothing is committed and no
receipt is returned, the taken ones' included, and the next request still gets the taken ones' saved receipts
(**answers taken updates with their saved receipts, strict or not, and keeps them through a refused mix**). Receipts
bind the page and the bytes, not the mode: a batch refused in strict mode can be sent without it under the same IDs
and is then taken as before, with the loss strict mode would have prevented (**takes a refused batch without strict
mode, under the same IDs, as before: the text is lost**).

### Cost

The check reads only what the batch touches: the fresh updates' structs, and the staging store's items in the ranges
each transaction deletes, with one binary search per range against the batch's merged delete set. It does not walk the
Document. No migration and no new storage.

Route measurements, `test/mobile-documents-strict-cost.test.ts`: the same accepted batch sent plain and strict, each to
a fresh page holding the same stored body, in alternating order; medians of seven pairs on a development machine with
other work running. Times are from one run of the file alone; the ratios span four such runs.

| Stored body | Batch | Plain | Strict | Median paired ratio |
| --- | --- | --- | --- | --- |
| 421 KB, 3,000 paragraphs | 16 updates typing into 16 paragraphs | 22.2 ms | 21.7 ms | 0.96–1.00 |
| 421 KB, 3,000 paragraphs | one update deleting 500 paragraphs | 19.2 ms | 18.3 ms | 0.99–1.04 |
| 4.3 MB, 30,000 paragraphs | 16 updates typing into 16 paragraphs | 220.0 ms | 213.3 ms | 0.94–0.98 |
| 4.3 MB, 30,000 paragraphs | one update deleting 500 paragraphs | 216.2 ms | 207.0 ms | 0.95–1.00 |
| 4.3 MB, 30,000 paragraphs | one update deleting 7,500 scattered paragraphs | 559.8 ms | 555.7 ms | 0.99–1.08 |

The difference is within noise; the full-Document work of every write dominates. Run beside other test files, the
ratios stayed between 0.94 and 1.05 except once, 1.87 for the scattered delete, a batch whose plain time alone ranged
from 296 to 578 ms between runs; so the test fails only above 3.

### Budget and liveness

A refused round costs the device two requests, the send and the snapshot difference, and the send is charged against
the write budget like any batch with fresh IDs: one unit for each started 512 KiB of Document and batch, up to 32.
The worst case for a device refused every time, in one minute:

- **Documents under 512 KiB with their batch** cost one unit a batch: the session's 30 requests bind first, at 15
  refused rounds and 15 units of the session's 32 (**lets a device refused every round on a small Document make 15
  rounds of send and read a minute, then 429**).
- **Larger Documents** cost more units a batch, and the session's 32 units bind from three units (over 1 MiB): a 2 MiB
  Document costs five units, so six refused batches fit (**charges a refused batch like any batch with fresh IDs,
  against the session's write budget**). A Document near 16 MiB costs 32 units: one batch a minute, refused or not, as
  without strict mode.
- Units also count against the account's 64 a minute, which all its sessions share.

A resend is refused again only if another client adds content to what the batch deletes, or deletes what it types
into, between the device's read and the server staging the resend. Measured against a real room with a connected
browser (**liveness against a browser typing into the paragraph the device joins (real room)**; five runs each):

| Browser | Between the device's read and its send | Refused rounds | Requests, first read included | Until taken |
| --- | --- | --- | --- | --- |
| types one character after each of the device's first four reads | none | 4, then taken | 10 | — |
| types every 40 ms for 400 ms | none | 1 | 4 | 59–61 ms |
| types every 40 ms for 400 ms | 30 ms | 2–3 | 6–8 | 123–165 ms |
| types every 100 ms for 1 s | 60 ms | 1–2 | 4–6 | 172–289 ms |
| types every 4 ms for 120 ms (a burst no person types) | none | 10–12; in four runs the test device fell back after 12 | 22–26 | 93–124 ms |

The first row is exact and pinned. In the others, everything the device read and repaired is shown; the fallback runs
lost one character each, typing still on its way to the room when the plain send was taken. A device should stop after
a few refused rounds in a row and fall back before it reaches the session's 30 requests.

### What strict mode does not catch

- **Edits that do not pass through this route.** A browser that moves a paragraph before it has received the device's
  typing deletes that typing afterwards, in its own update through the room. Browser typing still on its way when a
  device's join is taken arrives deleted through the room (the fallback runs above). Strict mode protects what the
  server holds when it stages the batch.
- **Typing left behind.** When another client moves the text around the device's typing without deleting its node, the
  typing stays where that text was. The browser's Enter after `Alpha` in `Alpha line`, with the device typing ` ipad`
  after `line`, gives `Alpha ipad` and ` line` (fixture case `enterMiddle`).
- **Text shown twice.** Two clients that move the same text both write a copy; nothing unnamed is deleted (**takes a
  join the browser made too: both copies of the text show, since nothing unnamed is deleted**). A block type changed
  on both sides is such a move in y-tiptap and the document model alike (fixture case `blockType`).
- **Marks and attributes**, as above.
- **What a name means.** The server cannot verify that a device looked before naming: a device that names everything
  drops what it names (**counts a name in any fresh update of the batch, an earlier one too; the server cannot tell
  whether the device looked**).
- **Hand-made encodings.** Strict mode judges an update by what Yjs integrates from it, which an encoder other than
  Yjs's can make differ from what the bytes list. A client listed twice in one update keeps only its last group, and
  the dropped group is acknowledged as `applied` in both modes although nothing of it was applied. A Yjs type set as
  an attribute value over an earlier value, on a node the server has collected, has an origin and lands as a `GC`
  struct, so it counts as content arriving deleted and refuses the sender's own batch; no editor writes such a value.

### What a device must guarantee

- Send `strict` only where discovery advertises `strictUpdates`. On `400 invalid_input` for a strict send (an older
  server, or one downgraded after the device read discovery), refresh discovery and send again without the field, as
  the iPad does.
- After a refusal, read, then resend the refused updates unchanged (same IDs and bytes) followed by the repair, in one
  request.
- Name every content unit a repair accounts for: the characters it copies, and the nodes and text nodes too. The iPad's
  move repairs (`MoveTracker`) name the characters a rescue or follow copies, which passes for typing and joins. A hard
  break, or a list item the iPad made, inside a node another client deleted is neither followed nor named by them; the
  iPad names them in a naming row after the round (Examples).
- Name content no repair can place, for example once it is kept as recovery text; otherwise the batch is refused every
  time.
- Stop after a few refused rounds in a row and fall back before the session's 30 requests a minute: send without
  `strict` (the behaviour without strict mode) or keep the edit as recovery text. The iPad's rounds, its naming rule and
  its fallback are in `apps/mobile/src/document/edit/README.md`, "Strict updates".

## Refusals and limits

| Response | Meaning or action |
| --- | --- |
| `401 session_revoked` | End the device session and reconcile access at the next sign-in. |
| `404 not_found` | The Document is missing, in the trash or unavailable at the requested access level. |
| `423 locked` | The Document's own lock prevents writes. A database's lock leaves its row bodies editable. |
| `409 unsupported_page_type` | Use the contract for the target's page type. |
| `409 mobile_generation_changed` | Take a fresh catalog and Document snapshot. Reconcile pending edits against the new generation before retrying. |
| `400 invalid_input` | Correct the envelope or base64url encoding. Use a canonical Yjs vector with its generation. |
| `400 invalid_document_update` | The update is malformed or the resulting Document cannot be projected. |
| `409 document_dependencies_missing` | Send the missing predecessor updates before this batch. Refresh the snapshot if necessary. |
| `409 document_update_hides_content` | Only for a request with `"strict": true`: the batch would hide content its delete sets do not name, and nothing was committed. Read, repair, and send the same IDs and bytes again followed by the repair in one request, or send without `strict` ([Strict updates](#strict-updates)). |
| `409 document_update_id_reused` | A saved update ID belongs to different bytes or a different page. |
| `409 document_update_expired` | The update is outside the S06 replay window. Reconcile it against the current body. |
| `409 document_clock_skew` | Correct the device clock before retrying. |
| `413 payload_too_large` | Split the update batch or send a smaller request. A large state vector requires a full snapshot. |
| `413 document_too_large` | Try a difference from a recent state vector. If the reply is still too large, use the browser to work with the Document. |
| `429 too_many_requests` | Wait for the `Retry-After` delay. |
| `503 catalog_checkpoint_unavailable` | Retry after five seconds. Reuse the same IDs and bytes. |

A device that does not send `"strict": true` never gets `409 document_update_hides_content`.

Per device session and minute, the single snapshot route and the updates route share 30 requests, change probes have 30 of their own, and bulk reads 10. All of them, refused ones included, also count in the general admission budget of 300. The counts are apart so that keeping many pages offline never holds up typed text or an open page. A bulk read is the cheapest of them for the server: 10 requests read 20 MiB of stored states at most, where 30 single ones may read 30 states of up to 16 MiB. Send one to 16 updates, up to 128 KiB per decoded update and 256 KiB combined. The update route caps JSON at 351,574 bytes. Change probes cap JSON at 16 KiB. Snapshot requests accept state vectors up to 4 KiB decoded. Replies allow up to 4 MiB of decoded update and state-vector bytes combined. The server processes full Yjs states up to 16 MiB and accepts updates to Documents nested at most 256 levels in the projection. Validation and access refusals leave the body, history and receipts unchanged.

Writes also share 32 units per minute per session and 64 units per minute per account across all its sessions. A batch with fresh IDs costs one unit for each started 512 KiB of estimated Document and update bytes, up to 32 units. The server uses the larger of the stored size and the estimated live room size, then adds the update bytes before encoding. A batch of saved receipts uses only the general request budget. A room publication or checkpoint failure can follow a successful commit. Retry with the same IDs to recover the receipts.

## Shared save effects

| Effect | Coverage in `test/mobile-documents.test.ts` |
| --- | --- |
| Yjs state, JSON projection and FTS search text | **updates browser search, projection, history, backlinks, reminders, stamps and button revisions** checks the browser content and search routes. |
| Edit timestamp and author, reminder index and history | The same test checks the stamp and reminder record and reads the saved version through the browser. **uses the same history interval** compares 25 device batches with 25 browser saves and checks the accumulated authors. **keeps the first version** covers a stored body before its first edit. |
| Mentions and push notifications | The same test drains the durable S06 delivery intent through the normal worker. The worker calls the web's `onStored` hook. Mention records deduplicate delivery. The worker claims a delivery before calling the external hook, so an interruption after the claim can leave delivery incomplete, as with other S06 effects. |
| Backlinks | The same test reads backlinks through the browser. They query the stored JSON. |
| Button definition index | The same test resolves a button and then verifies its revision changes when the configuration changes. |
| Document heads and the `sync_changes` journal | **reports web and peer body changes** verifies catch-up, access checks and an unchanged S05 catalog clock. **converges with an open browser** checks the Document head after a delete-only write. The existing `sync_changes` trigger sees the same page write. |
| Automation and webhook behavior | **keeps automation and webhook triggers on the same row operations as the browser** verifies that body writes leave row-triggered runs and webhook dispatch untouched. Automations use row additions, property changes, dates and schedules. Buttons run through the action routes. |

Device responses publish the independent Document high-water mark as `documentSeq` in the S05 generation sidecar. Startup compares it with the Document clock and rotates the restore generation if an older database lost a published body change. **survives an abrupt process exit** starts a separate server process, discards the live room without flushing the browser debounce, verifies the body and receipt after restart, then checks the reset with the older SQLite file.

## Live reads and presence

When discovery advertises `operations.documents.liveRead` and `livePath`, open the advertised WebSocket URL on the server's origin, using `wss:` for HTTPS. The path is `/collab?device=1`. The first decoded `device` query value selects device mode when it is `1`. Extra query parameters have no effect. Open one socket per Document and use the page or row ID as the Hocuspocus room name. Set the authentication token to `<access-token>.<incarnation>.<nonce>`, where `incarnation` is the S05 generation from the snapshot and `nonce` is 16 fresh random bytes in lowercase hex. Send credentials only in the authentication frame. Omit cookies and the HTTP Authorization header.

A valid device session with viewer rights can open an ordinary Document or row body. The browser's page grants, group grants, workspace inheritance and guest setting also apply here. A lock permits reads. Trashed Documents, including Documents with a trashed ancestor, are unavailable.

Initialize the live replica from an S07 snapshot and keep it separate from the local editor and its unacknowledged edits. Send one Yjs SyncStep1 with a state vector of up to 4 KiB. If the vector is larger, send an empty vector. The room sends the missing state and deletions. The server silently drops further SyncStep1 messages and all inbound SyncStep2 and Update messages before room processing. Browser edits and committed S07 writes reach live clients through the same room.

The room starts from the saved body and can include browser typing still waiting to be saved. If the replica contains local-only state or came from a discarded room, recreate it from a full snapshot before joining again. Yjs sync merges differences and cannot erase arbitrary local-only items. Keep pending edits in the local queue and send them through the S07 receipt route.

Live sync messages carry Yjs state, while the S07 snapshot supplies the revision and the committed sequence. Advance the saved sequence only after applying a snapshot. After disconnection, probe the saved sequence with `documents/changes` and fetch a new snapshot when required. For a room reset, take a full snapshot and rejoin with a fresh live replica. Servers without the live flags support polling through these same routes.

If discovery also advertises `presence`, send standard Yjs awareness after the initial sync with `user: { name, color }` and an optional `cursor: { anchor, head }` using Yjs relative positions into the shared body. Send no private fields or unsent Document content. Set the awareness client ID to 2³² plus the first six bytes of SHA-256 of the UTF-8 string `<access-token>:<nonce>`, read as an unsigned big-endian integer. With HocuspocusProvider 4.9, assign this ID to the live replica's `Y.Doc.clientID` before constructing the provider. The server accepts one valid JSON entry for that ID, with at most 4,096 encoded bytes per update and 20 updates per second per connection. It drops malformed or excess updates and relays accepted presence without inspecting individual fields. Presence is ephemeral and disappears when the socket closes or its awareness times out.

The server allows four concurrent room connections per device session, 12 per account, and 256 admitted sockets across the server. Connections waiting for authentication use a separate pool of 64, with eight per IPv4 address or IPv6 /64. IPv4-mapped addresses count as IPv4. Successful authentication, refusal, and pre-authentication closure release the pending place immediately. If the peer leaves the close handshake unanswered, the server terminates the transport after 250 milliseconds.

Admission allows 120 upgrades per address or prefix, 24 authentication attempts per session, and 60 per account in one-minute windows. Each session can start 12 syncs per minute. The initial authentication frame is limited to 512 bytes and the Hocuspocus address to 160 characters. Before admission, the WebSocket receiver caps a message at 4 KiB. After admission, it caps a message at 4,608 bytes. The cap applies to the whole message, including fragments. Oversized messages close the socket with code 1009. A Hocuspocus authentication denial is followed by a transport close. Open a new socket to try again.

The device must authenticate within 10 seconds. After admission the server uses the browser's Hocuspocus idle rule. Every 60 seconds it checks whether more than 60 seconds have passed since admission, the last forwarded room frame, or the last WebSocket control Pong, whichever is later. The server forwards the initial SyncStep1 if the room is ready, valid awareness updates, and QueryAwareness frames within budget. A SyncStep1 received during room loading waits for the room and uses the admission time for the idle check. A client without presence can send an empty QueryAwareness for the same room address every 25 seconds, up to four frames per minute. The keep-alive requires no response. Dropped frames do not extend either deadline.

| WebSocket or Hocuspocus response | Client action |
| --- | --- |
| `4000 revalidate` | Recheck access and fetch a full snapshot before retrying. This can follow a page move or a room reset. |
| `4000 document_unavailable` or authentication denial `document_unavailable` | Stop live reads and reconcile access. Try again when the Document becomes available. |
| `4000 mobile_generation_changed` or authentication denial `mobile_generation_changed` | Refresh the catalog and take a new snapshot. Reconcile pending edits before retrying. |
| `4000 access_token_expired`, `4000 session_ended`, or authentication denial `access_token_expired` | Use a refreshed access token and a fresh nonce. |
| `4000 session_expired`, `4000 session_revoked`, or the corresponding authentication denial | End live reads and sign in again before trying to regain access. |
| `4401 mixed_credentials`, `4401 unauthorized` or `4401 bad_token` | Correct the origin, headers or authentication frame before retrying. An HTTP bearer credential can also receive HTTP 403 before upgrade. |
| `4403` following authentication denial | Read the reason in the denial frame. `bad_token` requires a valid access token. `room_limit` requires closing a room. `awareness_id_in_use` requires a fresh nonce. `retry_in_60` requires waiting 60 seconds. Use the generation, session, and access actions above for the matching reasons. The default `permission-denied` means the server could not set up the room. Retry with backoff and check the snapshot route if it persists. |
| `4429 retry_in_60` | Wait at least 60 seconds before retrying. |
| `4429 pending_limit` | The address or server has too many sockets waiting for authentication. Back off and open a fresh socket when a pending place is available. |
| `4429 server_busy` | The server has 256 admitted sockets. Use backoff until an admitted place is available. |
| `4408 Connection Timeout` | Open a fresh socket if the Document is still open. Authenticate within 10 seconds and resume heartbeats. |
| `1000 provider_initiated` | The client closed the room. Reopen when the user needs live updates again. |
| `1009` | Correct the oversized WebSocket message before reopening. |
| `4205` | Reset the live replica from a full snapshot and open a fresh socket. |

The server closes the whole socket when the access token or session expires, the session is rotated or revoked, the account loses access, the page stops being a readable Document, or the restore generation changes. Access tokens last up to 12 minutes, so an open Document can expect to reconnect with a fresh access token at least every 12 minutes. Session deadlines have a timer even on a quiet socket. In-app changes trigger revalidation. For out-of-band changes the server checks credentials and incarnation every five seconds and Document access every 30 seconds.
