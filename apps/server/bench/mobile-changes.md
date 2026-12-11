# iPad catalog changes benchmark

Run from the repository root with Node 22 and the pinned pnpm version.

```sh
pnpm --filter @nibloft/server exec tsx bench/mobile-changes-review.ts 3
pnpm --filter @nibloft/server exec tsx bench/mobile-changes.ts 3
```

Both runners use the [S04 catalog benchmark](mobile-catalog.md) seed. Each sample starts from a full snapshot on a fresh on-disk database. Times include Fastify request parsing and auth, SQLite work, response encoding and local JSON decoding. The runners exclude database seeding, snapshot download, baseline hashing on the client, the mutation itself, network and TLS.

## Review workloads on catalog contract v2

The probe submits the applied watermark without fingerprints. The complete request includes the baseline. For a private event both forms return the same empty response, including the original watermark. A leaf without references has a fixed payload bound. Creating it or adding it as a parent's first child emits one upsert. Trashing it emits only a removal. The dedicated tests check those bounds at 1,000 and 10,000 pages.

Apple M3 Pro, macOS arm64, Node 22.23.5. Each time is the median of three measured runs after one warm-up. These are elapsed times on a shared machine with background load during both passes.

| Visible pages | Workload | Probe ms | Complete ms | Upserts |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | Rename one page | 52.0 | 45.0 | 1 |
| 1,000 | Add a first child | 39.0 | 89.1 | 1 |
| 1,000 | Trash a leaf | 43.3 | 38.2 | 0 |
| 1,000 | Other account's private page creation | 59.5 | 1.5 | 0 |
| 10,000 | Rename one page | 77.8 | 398.6 | 1 |
| 10,000 | Add a first child | 26.1 | 435.0 | 1 |
| 10,000 | Trash a leaf | 45.3 | 388.8 | 0 |
| 10,000 | Other account's private page creation | 79.2 | 10.4 | 0 |
| 50,000 | Rename one page | 5.6 | 611.2 | 1 |
| 50,000 | Add a first child | 5.5 | 624.5 | 1 |
| 50,000 | Trash a leaf | 4.5 | 718.9 | 0 |
| 50,000 | Other account's private page creation | 4.5 | 9.1 | 0 |

At 50,000 pages the two passes measured 4.6 and 4.5 ms for the private-event probe, followed by 99.9 and 9.1 ms with the redundant baseline. At 10,000 pages the corresponding values were 11.3 and 79.2 ms for the probe, then 3.8 and 10.4 ms with the baseline. The responses are byte-identical to the no-event probes and neither path compares the projection. A separate 21-sample warm-checkpoint test measured medians of 3.08 ms after 1,000 unrelated events and 2.51 ms after 150,000. Once the checkpoint is current, the probe skips those journal ranges.

A visible change still reconciles the authorized projection and carries 417 KiB of fingerprints at 10,000 pages or 2,083 KiB at 50,000. A frame-local fast path is deferred.

### Follow-up on orphaned pages and watermark publication

The same runner on the Apple M3 Pro with Node 22.23.5, after the test workers exited. Each entry is the elapsed-time median of three measured runs after one warm-up.

| Visible pages | Workload | Probe ms | Complete ms |
| ---: | --- | ---: | ---: |
| 1,000 | Rename one page | 4.0 | 22.4 |
| 1,000 | Other account's private page creation | 2.7 | 1.1 |
| 10,000 | Rename one page | 4.1 | 117.6 |
| 10,000 | Other account's private page creation | 3.0 | 2.4 |

The complete invisible-event request carries a redundant baseline after the probe has already advanced the private checkpoint. Both responses skip the comparison.

## Reorder and access-loss workloads from the preceding review

The reorder uses 1,000 siblings ranked after the other pages. The subtree workload moves one root and its 4,999 descendants from a group share to a private parent. At 10,000 pages the reader loses its entire group projection. At 50,000 pages the reader retains 40,000 workspace pages via a second group. Removed frame counts include replacements for changed frames. Response bytes sum the JSON bodies across reply pages.

| Visible pages | Workload | First reply ms | Complete ms | Replies | Upserts | Removed frames | Response bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | No changes | 3.25 | 3.27 | 1 | 0 | 0 | 349 |
| 10,000 | One rename | 123.23 | 123.43 | 1 | 1 | 1 | 2,370 |
| 10,000 | Reorder 1,000 siblings | 112.62 | 129.67 | 3 | 1,000 | 1,000 | 428,107 |
| 10,000 | Move 5,000 pages across a grant boundary | 68.62 | 68.71 | 1 | 0 | 5,000 | 2,042 |
| 10,000 | Drop a group, losing 10,000 pages | 17.23 | 17.33 | 1 | 0 | 10,001 | 2,036 |
| 50,000 | No changes | 4.63 | 4.65 | 1 | 0 | 0 | 349 |
| 50,000 | One rename | 597.00 | 597.67 | 1 | 1 | 1 | 9,037 |
| 50,000 | Reorder 1,000 siblings | 603.53 | 620.49 | 3 | 1,000 | 1,000 | 435,170 |
| 50,000 | Move 5,000 pages across a grant boundary | 541.99 | 542.61 | 1 | 0 | 5,000 | 8,711 |
| 50,000 | Drop a group, losing 10,000 pages | 610.10 | 610.92 | 1 | 0 | 10,000 | 8,711 |

The larger group loss now returns one removal mask. Surviving workspace frame keys stay stable, so the batch fits without a reset.


## Reader-local positions

Run `pnpm --filter @nibloft/server exec tsx bench/mobile-catalog-positions.ts` with Node 22. The on-disk fixture has 100,000 pages and 5,000 readable pages, spanning a member space and a shared subtree. Each of 100 timed polls follows 100 title edits and 10 moves on unreadable pages. Times include authentication, the SQLite transaction and response serialization through Fastify injection. They exclude writes and network transport. Both runs used a shared Apple M3 Pro with Node 22.23.5. The second ran during the server test suite.

| Run | Projection | Poll median | Poll p95 | First poll after an unchecked, pruned burst of 201,000 private events |
| --- | --- | ---: | ---: | ---: |
| 1 | Plain | 9.22 ms | 20.99 ms | 84.34 ms |
| 1 | Metadata, sidebar and extended revisions | 18.25 ms | 31.33 ms | 161.47 ms |
| 2 | Plain | 21.23 ms | 112.01 ms | 1,607.44 ms |
| 2 | Metadata, sidebar and extended revisions | 94.21 ms | 171.57 ms | 1,455.07 ms |

The steady-state polls each used an account/projection head lookup, a probe of the new journal span and up to one checkpoint update. They staged zero catalog projections and returned byte-identical bodies. Each pruned burst required one live projection to verify the gap and returned the same body. A possible readable change also verifies the live projection. Only a changed projection needs the client’s baseline. The server keeps at most 64 position records per account and projection, along with Library’s author checkpoint data where applicable.


## PR #353 review benchmarks

Node 22.23.5 on a shared Apple M3 Pro. Each cell reports median wall milliseconds as `main / original PR / fix`. Main is `8de982b9`. The original PR head is `79ff4208`. The reviewer’s first benchmark sampled 60 quiet polls, 60 polls after 110 private writes, eight after 10,000 private writes and eight visible rename handshakes per reader. The visible loop reuses its original watermark, so a first poll can already have an observed reader position to compare against. For 50,000 pages the fix’s slowest first poll in that sequence took 454.69 ms. The focused regression counts projection work through the probe and baseline request.

| Readable pages | Quiet | After 110 private writes | After 10,000 private writes | Visible first poll | With baseline |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1.59 / 1.68 / 3.18 | 2.94 / 3.20 / 3.48 | 10.09 / 15.84 / 19.54 | 2.41 / 29.26 / 1.81 | 27.99 / 19.77 / 34.42 |
| 1000 | 0.90 / 1.07 / 1.00 | 2.62 / 3.18 / 2.93 | 20.24 / 16.07 / 27.01 | 3.37 / 39.23 / 1.86 | 40.18 / 33.57 / 50.26 |
| 50000 | 0.89 / 0.97 / 0.90 | 2.83 / 2.94 / 2.72 | 20.39 / 20.50 / 15.65 | 8.24 / 796.66 / 7.51 | 631.18 / 1150.99 / 754.80 |

The second benchmark uses the same watermark across 20 rapid visit-and-poll requests per mode. The Trash sample is 40 continuation pages with 50 rows each from 20,000 trashed pages.

| Measurement | Main | Original PR | Fix |
| --- | ---: | ---: | ---: |
| 20 visit polls, no baseline, total | 117 ms | 12,663 ms | 618 ms |
| 20 visit polls, with baseline, total | 10,528 ms | 20,155 ms | 201 ms |
| Trash continuation, median | 1.2 ms | 21.0 ms | 0.9 ms |

Both earlier versions returned 10 successful comparisons and 10 `429` responses during the baseline burst. All 20 baseline polls in the fixed run landed inside the two-second window and returned the quiet response. The focused test advances past that window, requires the baseline and verifies that the subsequent response applies the visible change without a second projection. The original reviewer measured 95 ms versus 13.7 s for the no-baseline burst, and 7.3 s versus 23.0 s for the baseline burst. Shared-machine wall time varies with contention.
