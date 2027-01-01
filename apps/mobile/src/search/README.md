# Replica search

The web's search is the standard: for the same account and query, the iPad's offline search returns the same pages in the same order, as far as the device holds their content. `test/search/parity.ts` decides it. It holds one corpus, queries with their expected ordered results recorded from the real server, and the named exceptions below. `test/search/parity-real-server.test.mjs` runs it against the server's `/api/search` and the iPad's search on the same account. `test/search/parity.corpus.ts` runs it on the platform's SQLite: Node in `test/runtime/runtime.test.ts`, the simulator's Expo SQLite in `pnpm ios:runtime-tests`. Record new expectations with `NIBLOFT_PARITY_RECORD=1`.

## The web's rule

`apps/server/src/routes/search.ts`, with its pure parts in `packages/shared/src/search.ts`:

1. **Words.** The first 200 characters of the input (`SEARCH_INPUT_MAX`), in NFC, split at anything that is not a letter or digit (`\p{L}\p{N}`). At most 12 words (`SEARCH_WORDS_MAX`). Every word is required. The last word matches as a prefix; earlier words must match a whole word (`ftsQuery`). Input without words finds nothing, unless filters are set: then the most recently updated pages come first.
2. **Index.** One row per page: its title, its body (the Document's text from `prosemirrorToText`; a page is found by the titles of the pages it links to as well, for whoever can open those) and its cells (a database row's values). The tokenizer is `unicode61 remove_diacritics 2` (`SEARCH_TOKENIZER`), with prefix indexes for 2 and 3 characters. So:
   - case and Latin accents don't matter: `ECOLE` finds École and `istanbul` finds İstanbul;
   - `ß` is not `ss`: `strasse` doesn't find Straße. Greek accents stay: `ελληνικα` doesn't find Ελληνικά;
   - words match from their start only. `dampf` doesn't find Wasserdampf, and `art` finds art and artists but not started;
   - a run of CJK or kana without spaces is one word: `東京` finds 東京国立博物館 by its start, `博物` doesn't find it;
   - hyphens and punctuation separate words: `re-use` finds re-use, `reuse` doesn't;
   - emoji are not letters: `🎉` finds nothing and `🎉party` is `party`.
3. **Order.** Up to 300 matches are ordered by how well each one matches, from what is in it alone (`apps/server/src/search-relevance.ts`): the occurrences of each word, with column weights title 8, body 1, cells 2 (`SEARCH_WEIGHTS`), against the length of the text. It is the formula of BM25 with fixed numbers in place of what it takes from the whole index (how rare a word is, how long texts are on average). Of equal ones the page changed last comes first. With more than 300 matches the words say little: first a page whose title is what was typed, the last word maybe unfinished, then those with all the words in their title, then the others, the newest first in each. Favourites and visits never count.
4. **Extracts.** `snippet()` of 14 tokens (`SEARCH_SNIPPET_TOKENS`), matched words between `\u0001` and `\u0002`. `searchExtract` decides the extract and whether the match was in the content, the cells or only the title. The web opens a Document at the first matched word of the extract (`findHash` in `apps/web/src/editor/blockAttrs.ts`).
5. **Count.** 20 results unless asked; at most 50.

## What the iPad does

The same pieces, from `packages/shared` through `src/reuse/search.ts`: `ftsQuery`, the tokenizer, the weights, the snippet length and `searchExtract`. `relevance.ts` is a port of the server's scoring and `bestMatches` in `query.ts` of its order; the parity test keeps them in step. The index `replica_search` has one row per page, in `search_pages`: the catalog title, and the downloaded Document's body as `prosemirrorToText` projects it. When a page was changed comes from its catalog frame (`library.updatedAt`). Pages changed at the same moment are ordered by their creation time (`search_pages.created`, then the row in the space), read once when the page is added, as the server hands out a page's index row when the page is created. The block a result opens is the first indexed passage holding the matched word (`replica_search_entries`, source `document`), compared without case or accents as the web's `findText` compares a block. Each passage keeps that folded text (the column `text`, as the trigram index did), so this is one lookup per result. A body match counts only while the page's Document download is current, the same check as when the body is written; otherwise only the title can match. Expo's SQLite (3.53.3) and Node's (3.54.1) both bundle FTS5 with the `unicode61` tokenizer and `bm25`, `snippet` and `highlight`; the runtime corpus records the version and options on the device.

## Keys of items

A query with the form of a key (`WEB-12`, any case; `parseItemKey`) is also looked up in `database_row_keys` (`findItemsByKey`), the index of the keys of every row in a followed database (`../database/model/rowKeys.ts`). Such rows come first: the key itself, then a former one, then keys that begin with what was typed, in the order of their numbers. Other queries cost nothing more. At 20,000 rows a key takes about 1.3 ms (Node, Apple silicon). Rows that are on the device as related rows only are found by the pickers, not here.

A link to an item, `/item/WEB-12`, goes through `itemLinks.ts` and `useItemLinks.tsx`: from a Document, as `nibloft://item/WEB-12`, or as `nibloft://open?url=` with the address. The server answers what the browser would be told (`GET /api/items/by-key/:key`). Without an answer within 1.5 seconds the device's copy decides, and if that has nothing the app waits for the server. After half a second a notice says what the app is looking for, with Cancel. An answer that comes after the person has opened another page, tab, pane or address is dropped. One match opens, several are offered, and none is "Page not found", the same for an item that is hidden, in the trash or never existed. If only the copy was asked, the message says so.

## Named exceptions

Each is a difference the device can't avoid with what it holds. Those marked † are in the fixture (`parityExceptions`), with the results of both sides.

- **Database row values.** † The device has no cells text. The web finds a row by a value in its cells; the device finds it only by its title.
- **Bodies not downloaded.** † Only the title of a page whose Document isn't on the device can match. The search sheet says so in one line: always when offline, and online when it finds no page for the words.
- **Attached files and annotations.** † The web also searches the names of attached files, the text read from them and their annotations (`attachments_fts`, `annotations_fts`). The device holds none of these: a file's download keeps its bytes, not its name or text. A File page's title is in the catalog, and both sides find it like any title (`paritySeparateCases`). So:
  - an ordinary search doesn't find a page by the name or text of a file attached to it;
  - a Files search (the `file` kind) with words finds nothing on the device. The response says so (`filesNotOnDevice`) and the search sheet explains it instead of showing a bare empty result. Before the page index, a Files search found nothing either: nothing on the device writes annotation entries yet.
- **Synced blocks.** The web finds the text of a synced block and leads to the page holding it. The device indexes a Document without the content of synced blocks.
- **Titles of linked pages.** † The web keeps them out of the text: it counts a page linked to once for each word in its title, and not the length of the title. The device's index has the title in the text at each link, so every link counts, and the text is a little longer. The same pages are found, and a page with links can be a place higher or lower. One more difference in what is found: the web doesn't follow a word along links when it is in the titles of more than 300 pages; the device does.
- **300 matches.** Each side counts what it can find. When the web has more than 300 matches and the device, without some of the texts, 300 or fewer, the web lists the newest first and the device the best.
- **A part of a database.** For somebody who has only a part of a database, the web always uses the order for many matches. The device doesn't know this about its account and orders few matches by how well they match.
- **Other page types.** The server indexes the text of surface pages (notebooks, whiteboards); the device indexes only Document bodies.
- **Changed when.** The device knows when a page was changed as of its last sync. An edit that wasn't sent doesn't make its page newer. Pages changed in the same millisecond come in creation order, which for pages from before the server's migration 0060 is their table order.
- **Unsent edits.** The device finds what was typed on it before the server has it (see [Unsent edits](#unsent-edits)); the web finds it once it is sent. Not found: a page created on the iPad that the server doesn't have yet, which has no catalog title and so no row in the index.

## Unsent edits

The index of a Document holds what its reader shows: the downloaded body with the page's unsent editor rows on it. `readSearchedRows` in `../document/edit/shown.ts` picks the rows, by the rule `readShownDocument` follows, with one addition: once the last row is acknowledged a reader goes back to the body, and search keeps the acknowledged rows on it until the body that carries them arrives, so a word never vanishes in between. A passage names its block as before, so a hit leads to the same block before and after the edit is sent. The page's links in the library still follow the body alone.

`indexStoredDocument` reads the rows, projects the page and writes the index in one transaction. It runs:

- **in the write that stores a newer body** (`downloads/queue.ts`) and in the rebuild;
- **when typing pauses** for 1.5 seconds (`TYPING_PAUSE`), **when the page closes**, and **before a search** reads the index (`UnsentSearch` in `unsent.ts`, held by `SyncEngine`). Never on a key;
- **at launch and after each sync**, for every page whose index is behind its rows.

Nothing is stored for a page that waits to be indexed: the rows are the durable record. The index says which rows it holds, as one `search_links` entry (`searched`: the body's version and a digest of the rows' IDs) written with the passages. A page without that entry holds the body alone. So a pass over all pages costs a few small queries for each page with unsent edits, a killed app catches up at its next launch, and the search sheet never says it is updating because of typing: only `search_backfill` jobs do that.

**Locked and discarded words must not be found.** `retireDocumentSearch` (`../storage/base/search.ts`) takes a page's passages and indexed body out of search and queues its rebuild from the body. It runs in the write that locks a page's edits (`holdDocumentEdits`, which every lock goes through: reading only, a lost space, a refusal, the end of offline use) and in the write that discards them. The rebuild leaves locked rows out, and so does every later write of the index. Releasing the lock marks the page, and its words are found again. The removal worker then deletes the retired words from the files as below. A search after the end of offline use locks first (`checkPolicyDeadlines`). `test/search/unsent-edits.test.ts` checks each of these at every commit and with a kill at every write, and scans the search tables, the FTS segments and the write-ahead log.

Cost (Apple silicon Mac under Node, median of 12): 10 ms for a page of 50 paragraphs, 22 ms for 500 and 51 ms for 2,000 (472 KB); 0.4 to 0.6 ms when the index is already right. Measure with `NIBLOFT_UNSENT_BENCH=1 pnpm --filter @nibloft/mobile exec vitest run test/search/unsent-edits.test.ts -t "cost of" --silent=false`.

## Index, rebuild and removal

Catalog frames update a page's title row in the catalog transaction. Downloads project verified Yjs bytes and write the body and passages in the body transaction. The dependency table (`search_links`) records which Documents to project again after a linked page is granted, lost or renamed: a link is indexed with the title the catalog has for its page. Migration 403 has the Documents that hold links projected again, which were indexed with the titles saved in them. Use `indexEntries(tx, { pageId, kind }, entries)` to replace one source's passages and `removeEntries(tx, source)` to clear them, in the transaction of the underlying change; the caller owns authorization.

Migration 402 (`searchPagesMigration`) replaces the trigram index of migration 400. It is part of the shared `replicaMigrations` list. It drops the trigram table, its triggers and two entry indexes. It creates `search_pages`, the `replica_search` FTS5 table over it, `search_scrub` and their triggers, and copies titles while it runs. Then `search_backfill` projects Document bodies again in the background after the app has opened, 24 pages per write. The search sheet says it is updating while that runs. Each write of the migration and of the rebuild commits whole: an install interrupted at any write reopens, resumes the rebuild and ends with the same index (`test/search/consistency.test.ts`, "migrations 400 to 402"). It writes only search tables: never the outbox, unsent Document edits, captures or other queued work. `test/search/migration-scope.test.ts` runs it under SQLite's authorizer, which reports every table a statement or one of its triggers writes, and on any Node version checks that it adds exactly its own indexes and triggers, each writing only search tables. The rebuild writes search tables too, and a Document's `discovery_links` only when its readable link targets changed. `test/search/old-replica/` upgrades a replica written by the previous version and compares every other table row by row.

On a 176 MB replica written by the previous version (20,000 pages, 2,000 Documents of 40 paragraphs), opening with 402 took 1.8 to 12 seconds on a loaded Mac, almost all of it SQLite overwriting the old index's freed pages (`secure_delete`); its log reached 94.5 MB before the commit.

### Removed words and FTS5 secure-delete

FTS5's `secure-delete` option is meant to remove a deleted row's words from the index at once. In SQLite 3.53 (Expo) and 3.54 (Node), with it on, some sequences of edits and deletes of rows with many repeated words leave the index wrong. A deleted row still matches, and FTS5's own `integrity-check` fails. `test/search/fts5.test.ts` replays random histories of such edits: with secure-delete, 23 of 24 go wrong; without it, none do. The trigram index of migration 400, used before the page index, had secure-delete on, so it was exposed to this defect. The runtime corpus records whether the device's SQLite shows it.

The page index doesn't use secure-delete. Without it, FTS5 removes a row from the index by adding a delete marker, and a deleted row's words stay in older index segments until FTS5 merges them. So:

- **Removing a page and losing access** delete the page's row (or clear its body) in the transaction of the change, and mark the index (`search_scrub`). The removal worker then runs an FTS5 `optimize`, which rewrites the index without the removed words. Download eviction and a body becoming unavailable do the same. When a linked page is granted, lost or renamed, the Documents that link to it have their body cleared in the same transaction, so the title of a lost page is never left searchable, and are projected again by the rebuild. Locking or discarding a page's unsent edits does the same to that page. Otherwise a body is cleared only when the page's last passage goes, so a new version of a page that is still readable replaces its body without a scrub.
- **Signing out and account recovery** empty the index in their own transaction with FTS5 `delete-all` (`purgeReplicaDerivedData`). Nothing is left for a later scrub.
- **Older versions of pages the account can still read** stay: a renamed page's earlier title and a body's earlier text remain in old segments, unreachable by search, until FTS5 merges them. This is the accepted trade-off.

SQLite's own `secure_delete` pragma is on for the replica, so pages freed by a scrub are overwritten in the file. The `optimize` write owes a log scrub, and so does each write of the worker that deleted retired entries (a database row's body has entries but no `search_pages` row, so for it these deletions are the whole removal); the removal worker calls `scrubLog()` once, at its end: a truncating checkpoint that cuts the write-ahead log, which still holds the index's earlier segments and the deleted entries, to zero bytes. A reader holding a snapshot leaves it owed for the next scrub, opening or closing (see [the storage README](../storage/README.md)).

### Other removal rules

Large removals retire their passages in the removal transaction and delete them at most 64 per write. Search reads one replica snapshot and joins hits to the current catalog. Backup restore and account recovery close search, and a catalog reset shows the updating state. In-flight native reads are interrupted on cancellation; Node's synchronous driver checks between statements.

Benchmark at 1× (20,000 catalog titles, 2,000 Documents of eight passages; Apple M3 Pro under Node, 12 runs of 16 queries; every search table and index counted):

| | trigram index (before) | page index (after) |
| --- | --- | --- |
| index size | 34.5 MB | 27.8 MB |
| query p50 / p95 / worst | 4.5 / 8.4 / 11.4 ms | 4.9 / 14.9 / 19.4 ms |
| slowest queries | `zq` 11.4 ms | `c` 19.4 ms, `lesson` 13.1 ms (all 20,000 titles match) |
| large removal, longest write | 84 ms | 86 ms (the `optimize`) |
| 100-page revocation, all writes | 3,846 ms | 1,049 ms |

With the order by the matches alone (`bestMatches`), measured on the same Mac right before and after the change: p50 4.9 and 5.7 ms, p95 16 and 38 ms, worst 16 and 42 ms (`c`, which all 20,000 titles match: when each page was changed is read from its frame).

Run it from the workspace with `NIBLOFT_SEARCH_BENCH=1 pnpm --filter @nibloft/mobile exec vitest run test/search/benchmark.test.ts --no-file-parallelism`. Use `10` for the larger fixture, and set `NIBLOFT_SEARCH_RESULT` to an absolute path to save the JSON report.
