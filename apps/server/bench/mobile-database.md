# iPad database stream benchmark

Run `pnpm --filter @nibloft/server exec tsx bench/mobile-database.ts 3` on Node 22. The script reuses the database stream cost fixture with 5,000 source rows and 5,000 related rows. Each source row has four relation values, a rollup, and local and related formulas. Exactly 1,000 source rows read one common target row. The two sides of the fixture meet the stream's 5,000-row limits.

The benchmark measures elapsed time inside the synchronous store calls on one in-memory SQLite connection. Each sample drains every reply page. It excludes seeding, writes, HTTP, and response transport. The twenty-device result sums twenty store reads after the same edit, including the first device measured separately. The script checks that the single edit emits one frame per device and the rollup edit emits 1,001 frames.

## Results

Three alternating baseline and changed runs, using the same benchmark harness on `a7132e46` and this branch. Apple M3 Pro with 12 CPU cores and Node 22.23.5. Times are min–max in milliseconds.

| Workload | Baseline | Row-scoped delta |
| --- | ---: | ---: |
| One device after one source cell edit | 1,332–1,957 | 22–178 |
| One device after a target edit read by 1,000 rollups | 1,173–1,638 | 219–532 |
| Twenty devices after the same source cell edit | 21,969–25,485 | 188–719 |
| First snapshot, including its final index write | 1,675–1,751 | 1,172–3,630 |

The shared machine was running other work throughout. The 1-, 5-, and 15-minute load averages sampled at the beginning and end of runs ranged from 46.6–72.7, 45.0–58.6, and 50.8–55.3 for baseline, and 56.3–70.1, 49.5–60.3, and 52.1–56.1 for the changed runs. Snapshot timing was noisy. The first snapshot still projects all 10,000 rows and now writes the extra index metadata used by subsequent deltas.

The slowest changed twenty-device run took about 1/30 of the fastest baseline run. That workload uses the row-scoped path independently on every device, so this change leaves out a shared projection cache.

## Empty deltas after invisible edits

Run `pnpm --filter @nibloft/server exec tsx bench/mobile-database.ts 3 --invisible`. This scenario uses the same 10,000 rows. It changes a raw target field that the source never reads, polls at each cumulative edit count, then makes one more invisible edit and polls again. Every poll returns zero frames. Timings are three alternating runs on the initial PR head (`73bf9ca9`) and the review fix.

| Invisible edits | Poll before (ms) | Poll after (ms) | One more edit before (ms) | One more edit after (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 8.6–63.7 | 7.8–15.1 | 12.1–25.7 | 5.0–8.4 |
| 100 | 10.6–180.7 | 13.9–87.2 | 24.7–84.9 | 3.0–22.8 |
| 1,000 | 130–383 | 221–330 | 188–499 | 3.1–26.1 |
| 2,000 | 1,094–1,335 | 140–333 | 1,160–1,230 | 2.8–18.0 |
| 5,000 | 837–1,565 | 770–938 | 932–1,598 | 11.0–31.4 |

On the 12-core Apple M3 Pro with Node 22.23.5, the observed 1-, 5-, and 15-minute loads were respectively 43.1–51.0, 65.0–67.2 and 119.6–124.1 before, and 44.9–49.9, 64.0–65.8 and 118.7–122.2 after. Large unpolled batches can still hit the work budget and use the full projection once. The empty reply advances the anchor, so the next request can use the journal again.

## One edited cell with people

A tracker of 3,000 items as `apps/server/test/tracker.ts` makes it, with an assignee and five links per item. Twelve edits of each kind, each followed by one pull of a device, timed from request to answer inside the process. Until 2026-12, a database with a person column always had its whole copy compared. Median of twelve, with minimum and maximum, in milliseconds; the answers have the same size before and after, but for a digit in a time. Apple M3 Pro with Node 26.15.0, a load average of 8–9.

| Edited cell | Whole copy compared | Row-scoped delta | Answer (bytes) |
| --- | ---: | ---: | ---: |
| Estimate | 124 (109–166) | 8 (7–11) | 2,136 |
| Assignee | 125 (114–139) | 8 (7–8) | 2,132 |
| Title | 122 (104–147) | 7 (6–11) | 2,163 |
| Estimate, with a rollup of the project's lead | 115 (105–125) | 7 (6–14) | 2,212 |

The first copy is 5,570 kB in 5,741 frames before and after, and takes 240 (223–378) ms before and 246 (209–252) ms after: the same within the noise of a shared machine.
