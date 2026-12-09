# Notebook surface sync benchmark

Run from the repository root with its usual Node and pnpm versions. The runner writes JSON with raw samples, storage measurements and asserted outcomes. It uses no ports and removes its temporary SQLite files when it exits.

```sh
pnpm install --frozen-lockfile
pnpm --filter @nibloft/server --silent bench:surface-sync 20 > /tmp/nibloft-surface-sync.json
NIBLOFT_BENCH_FULL=1 pnpm --filter @nibloft/server --silent bench:surface-sync 20 > /tmp/nibloft-surface-sync-full.json
```

Pass `1` for a smoke run. Multiple rounds exclude one full warmup, rotate the order of the three configurations and finish with one timed debounce burst. Use the median and nearest-rank p95. Each configuration has one fill, cold open, catch-up, replay and churn sample per round. Each round measures 60 warm writes for A and B/immediate and one isolated write for B/debounce. The same 60 writes measure the additional cost of B's staged validator on a copy of the same starting database.

## Measurement boundaries

- **Fixture.** Fifty sheets of 1,000 fixed-seed packed strokes, using correlated coordinate and pressure samples, 3–7 bytes per point, a 12-byte header and two long strokes per sheet. Both designs use the same IDs and bytes. A bootstrap request or B bootstrap update holds up to 50 gestures. Online uses a single finished gesture per write.
- **A.** Fastify `app.inject` runs the application routes, JSON parser and serializer. SQLite stores revisioned rows, latest per-item sequence, tombstones and hashed operation receipts. The page has a monotonically increasing sequence. Each sheet advances its own read cursor only after applying a complete response. Each request rolls back in full on conflict, including a split and the other operations in its envelope. The wire estimate counts the actual bodies, injected response headers and a fixed HTTP/1.1 request line and headers. It excludes network, TLS and compression.
- **B.** One warm or on-demand `Y.Doc` per sheet, a `Y.Map<strokeId, Uint8Array>` and a merged V2 snapshot written to SQLite on every update or after Hocuspocus's 1.5 s / 10 s debounce. Sync uses stock V1 `y-protocols` frames in-process. Clean readers request a one-way diff. A dirty writer gets the server's state vector and sends the missing structs and delete set. Count exact frames plus websocket framing and client masks. The modeled socket is already associated with a sheet and an incarnation. Upgrade, auth, room negotiation, TLS, compression and other peers' traffic are outside the measurement.
- **Acknowledgement.** B sends an applied status and a separate custom acknowledgement after the covering SQLite transaction. A ticket identifies the particular frame, including delete-only updates that do not advance a Yjs state vector. The benchmark counts both frames. Existing Hocuspocus `SyncStatus` reports application in memory. An iPad client would have to persist the pending intent/update until its durable response; the benchmark does not add that protocol to Hocuspocus. The burst sends 50 online strokes 215 ms apart to exercise both debounce thresholds.
- **SQLite and cold opens.** Use the server's WAL, foreign-key and busy-timeout pragmas. Report effective synchronous settings before and after reopening. `NIBLOFT_BENCH_FULL=1` sets FULL on every connection for a comparison with explicit synchronous commits. Process kills test application crashes. Device or power failure and filesystem guarantees are outside this run. Main size and `dbstat` are read after a truncate checkpoint. Peak WAL physical size is sampled after each commit. First open uses a fresh SQLite connection and B has no cached document. It can still hit OS caches. Both paths assert all and only the requested sheet's 1,000 stroke IDs and packed bytes.
- **Offline.** Start with sheet 7 cached. Device 2 adds 200 strokes and erases 20. Both designs catch up from the existing cursor/vector, then replay 200 further local strokes. The read includes decode/apply and the upload includes its durable response. The run excludes polling interval, socket reconnect and iPad times.
- **Churn.** On an empty sheet, repeat 1,000 adds then 500 deletes five times. A erases payload bytes when tombstoning and later deletes the tombstones and receipts while rotating its replay generation. B measures GC on and off, then rewrites through a GC-on document. An additional live-items-only rebase discards causality metadata and requires a new room generation and client reconciliation in production. `VACUUM` plus its checkpoint time is reported separately for each.
- **Permissions.** Both paths use the same in-process editor/viewer and page-lock stub. A validates the whole JSON request, then checks item identity, expected revision and stroke shape before commit. B's fast path bounds the frame and inspects decoded binary structs. The staged variant additionally applies to an isolated copy and checks roots, keys, values and unresolved dependencies before touching the live document. These checks serve the benchmark protocol. Per-item authorization and erase/split intent would require further rules in a production hook. `lib0` and `y-protocols` are direct benchmark dev dependencies using versions already present in the workspace.

## Asserted cases

| Case | What runs |
| --- | --- |
| Independent edits | Two offline clients add 100 distinct strokes each and reconnect in both orders. |
| Delete vs move | Both start from the same stroke and reconnect in both orders. The test checks the final payload, prior deletion and whether the client heard about a conflict. |
| Split vs delete | The split erases the original and writes two shortened children. Both orders run. In A the rejected split tries both inserts before the stale erase, and both must roll back. |
| Lost reply | Discard the original reply, close and reopen the database, and resend the same operation or binary update. A also rejects a changed payload with the same operation ID. |
| Process death | Child processes kill themselves with SIGKILL before the SQLite commit, inside B's debounce after applied status, and after the durable response. A parent inspects freshly reopened state. |
| Retention | Purge A's tombstones/receipts and advance its generation, then replay the old request. After B's GC and reload, compare an exact struct replay with a previously unseen struct assigning the same stroke key. |
| Restore | Use SQLite's backup API before subsequent writes. Restore the earlier database while clients hold newer state. Assert reset for A and a guarded B room. Exercise an unfenced B merge separately. |
| Validation | Reject viewer writes, writes while locked and malformed strokes. Check A's envelope rollback and B's staged rejection of unresolved dependencies. |
