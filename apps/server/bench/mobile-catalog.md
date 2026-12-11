# iPad catalog benchmark

Run from the repository root with Node 22 and the pinned pnpm version.

```sh
pnpm --filter @nibloft/server exec tsx bench/mobile-catalog.ts 5
```

Each size uses a temporary on-disk SQLite database. About 80% of the visible pages are in a space the reader belongs to through a group. The rest are under a group share outside that space. Page IDs use UUID length. The seed includes a private parent above the shared root. The runner asserts the exact visible page count, no repeated page IDs and no private parent. In the 100,000-row case it also asserts the import produces no catalog events, and only the favorited, recently visited and directly shared rows get frames.

The first page includes materialization, authentication and JSON serialization through Fastify `inject`. Continuations use 500-entry batches. Each measured download also issues one extra continuation after an unrelated move and one after a move that changes the snapshot's hierarchy. The total includes these requests and JSON decoding. The runner excludes one warmup, database seeding, network, TLS and compression.

Apple M3 Pro, macOS arm64, Node 22.23.5, five measured runs per size. Times are milliseconds. Live temp storage excludes SQLite's reusable free pages. The 50,000-page case allocated 33.19 MiB for one snapshot and staging.

| Visible page frames | Rows in database | First page median | Continuation median / p95 | After unrelated move median | After relevant move median | Download median | Live temp |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 0 | 13.59 | 1.15 / 1.89 | 2.32 | 8.36 | 28.72 | 0.59 MiB |
| 10,000 | 0 | 116.20 | 1.90 / 2.87 | 2.55 | 74.82 | 242.54 | 5.68 MiB |
| 50,000 | 0 | 650.86 | 2.57 / 3.54 | 3.10 | 410.83 | 1,379.59 | 28.41 MiB |
| 1,004 | 100,000 | 93.65 | 0.88 / 3.86 | 1.76 | 72.46 | 172.27 | 0.59 MiB |

SQLite reports a primary-key range search on `(snapshot_id, ordinal)` for continuation reads. A move affecting a snapshot can require a second bulk authorization walk before the next page. Materialization and that walk run synchronously on the server's SQLite connection.

## Journal write cost

The review workload used Fastify injection and on-disk SQLite, with a pre-S04 checkout as the baseline. Three runs per branch on the same machine. Each value is the median of the runs' per-operation medians. The deletion's count includes cascading personal references and varies with the fixture's recorded visits.

| Operation | Baseline ms | S04 ms | Change | Catalog events per operation |
| --- | ---: | ---: | ---: | ---: |
| Create a page | 1.20 | 1.57 | +0.37 ms in the separate-process workload | 1 |
| Rename a page | 0.74 | 0.78 | +5.4% | 1 |
| Open a page and record a visit | 0.57 | 0.61 | +7.0% | about 1.6 |
| Reorder among 1,000 siblings | 37.50 | 18.93 | −49.5% | 1 |
| Move a 20,001-page subtree across spaces | 373.62 | 417.50 | +11.7% | 20,002 |
| Import 20,000 non-row pages | 1,291.64 | 1,427.23 | +10.5% | 20,000 |
| Trash and permanently delete a 20,001-page subtree | 557.15 | 590.16 | +5.9% | about 20,125 |
| Delete a space with 20,000 pages | 296.39 | 339.05 | +14.4% | 20,002 |

A separate page-create check alternated 400 requests per mode in one process with two equally seeded on-disk databases. Disabling only the catalog triggers and their indexes gave a 1.112 ms median. Enabling them gave 1.173 ms (+5.4%). The p95s were 1.733 and 1.775 ms.

Compacting a reorder uses one event per parent. Non-row imports, subtree moves and deletions still scale with affected pages. An import or a sequence of imports that exceeds the retained 200,000-event window can force a fresh snapshot. The prune probe retained 200,000 events after deleting a 1,000-event batch.

On a populated pre-S04 database with 150,000 pages, 60,000 direct shares and 100,000 visits, opening with the migration took 27.5 ms. Opening it again took 3.8 ms. Existing table digests and schema objects matched, the catalog journal started empty, and SQLite integrity and foreign-key checks passed.

## S05a sidebar data

Run `bench/mobile-catalog-sidebar.ts 3` on the baseline and `bench/mobile-catalog-sidebar.ts 3 sidebar` with the sidebar projection. Both use the existing catalog fixture, an on-disk database and Fastify injection with one warmup. The first-page time includes the synchronous snapshot build. CPU time is user plus system time in the benchmark process from the first request through the completed response. All response sizes are uncompressed. The rename figures are for one existing page, including its removal bit and replacement entry.

Node 22.23.5 on an Apple M3 Pro with 12 logical CPUs. The shared machine's one-minute load was 363.29 at the baseline start and 374.09 at the enhanced run's start. Wall times reflect contention.

| Pages | Snapshot bytes before → after | First page CPU ms before → after | First page wall ms before → after | Rename delta bytes before → after | Rename delta wall ms before → after |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 | 1,987,912 → 2,142,912 | 68.67 → 68.85 | 453.66 → 222.50 | 1,537 → 2,088 | 897.32 → 268.00 |
| 50,000 | 19,973,418 → 21,523,418 | 634.34 → 614.14 | 2,666.04 → 2,130.05 | 9,041 → 9,592 | 5,684.60 → 2,565.38 |

An in-transaction pass that signed three revisions for each authorized page took 369.97 ms and 1,900.21 ms wall time, respectively. Putting only those three proof strings and their keys inline would add 2,600,000 and 26,000,000 bytes. The bulk route takes up to 500 IDs per request. Median bulk wall times were 62.13 and 168.69 ms. The full bulk responses used 3,798,020 and 38,034,419 bytes, including values repeated so the device can pair each base with its observation. Bulk delivery spreads signing across requests. The synchronous build still has the existing single-connection cost. [Issue #146](https://github.com/tinkerlyn/nibloft/issues/146)

`bench/mobile-catalog-trash.ts` adds a separate accessible workspace with as many deleted pages as the fixture has visible pages. The one-minute load at start was 222.65. The snapshot keeps the 50 newest authorized rows in the sidebar. Older items come from the online endpoint.

| Trashed pages | Snapshot bytes added | Online first page bytes | All Trash metadata bytes |
| ---: | ---: | ---: | ---: |
| 5,000 | 9,439 | 9,665 | 953,914 |
| 50,000 | 9,439 | 9,666 | 9,588,914 |

### Review follow-up

The follow-up alternated the old and new implementations against the same seeded databases. One-minute load was 51–61. CPU measures user and system time in the process. Wall time includes contention. The bulk benchmark signs all eligible fields for 500 pages. The badge benchmark includes page access and the count. The Trash benchmark reads the first 50 entries.

| Fixture | Median CPU ms before → after | Median wall ms before → after |
| --- | ---: | ---: |
| Bulk, 5,000 pages | 22.76 → 20.35 | 60.61 → 74.98 |
| Bulk, 50,000 pages | 50.61 → 20.47 | 270.92 → 64.26 |
| Badge, 200 due | 62.94 → 1.28 | 101.24 → 1.72 |
| Badge, 2,000 due | 427.43 → 12.56 | 984.55 → 31.20 |
| Trash, owner with 10,000 deleted pages | 0.12 → 0.09 | 0.12 → 0.09 |
| Trash, viewer with a full share outside those pages | 16.94 → 0.23 | 28.62 → 0.23 |
| Trash, viewer with a full share matching Trash entries | 8.17 → 0.92 | 11.67 → 1.00 |

The bulk query plan uses primary-key page lookups from the requested IDs and their ancestors. Bulk signing costs about 20 ms of CPU for 500 eligible pages at both database sizes. An unchanged personal poll makes zero badge queries. Version 0 catalog polls run zero comparisons for lock, unlock and field-clock-only edits.
