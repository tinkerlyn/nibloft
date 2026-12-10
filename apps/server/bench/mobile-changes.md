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
