# iPad sync

The replica holds the applied catalog, its signed watermark and cursor, and the account’s command journal. A sync pass validates the device session, finishes pending file removals, pulls the catalog, and checks access before sending commands. All account requests use the same authorization through access-token rotation. One replica handle has one engine and one active sync pass.

## Use from a feature

- Open the engine with `openAccountSync(identity)` and use the exact account returned by sign-in.
- Use `engine.revisions(pageId)` to read signed field bases and their generation and session. Keep the matching value and revision together. An editor can use this observation offline until the catalog changes session or generation.
- Call `engine.enqueue(draft, effect, observation)` to commit a local effect and a command together. The engine returns the command ID. Use `{ commandId }` and a matching `dependsOn` entry for a field based on an earlier local write. Queue prerequisites first.
- Page creation, rename and move have built-in tree projections. Supply `effect.fields` for feature fields or `effect.create` for a custom temporary frame. Use `readLocalFields(target)` to layer pending and receipt values over a feature’s own projection.
- Subscribe with `engine.subscribe(listener)`. Read the current phase with `getSnapshot()` and the ordered catalog with `readPageTree()`. The app wakes sync when connectivity returns, on foreground, and after sign-in.
- Use `subscribeNotSent(listener)` and read `readNotSentCount()` or `readNotSent()` to observe held edits. Call `resubmitNotSent(id)` after the person confirms the intent. The returned record includes the intended, base, and last observed server values where available. Resubmission fetches a fresh revision. A matching server value clears the record without another write. A changed or unknown base requires `resubmitNotSent(id, { overwrite: true })` after showing the current value. The engine replaces the record with a fresh command in one write. Call `discardNotSent(id)` to remove one held record. Action features refresh their own definitions before resubmission. A user-facing review screen belongs to a later item.
- Store downloaded blob owners using the page ID and use the `page` holder kind for page-scoped holds. Register staging with `linkPageStaging` before writing bytes. Page eviction removes the page’s Document projection, search entries, cursors, and file ownership. Local Document updates move into recovery. Shared blobs keep their other owners and holds. File jobs survive an interrupted unlink.

The server supplies the baseline order for a removal mask through the client’s original fingerprint order. The engine keeps that order fixed across all pages of the batch. It commits the complete delta and cursor in one replica transaction. A replacement under the same key keeps derived page data. Actual removals and changed roles trigger a fresh authorization snapshot. Retained pages remain readable and editable while it is pending. Replay waits for the snapshot. A generation reset evicts stale server projections and keeps local Document updates for retained pages.

Commands are ordered by the durable journal sequence. The engine writes the dispatch state before using the network. A lost reply retries the same UUID and payload within the same device session and generation. A definitive session or version rejection restores the pre-dispatch state. The server applies at most 50 commands and accepts up to 256 KiB per request. The engine keeps individual edits and their dependency bases in order. A clock-skew refusal appears in the held-work list while the command remains queued. When a backward clock correction would put the refused ID beyond the server window, the engine builds fresh wire IDs for that command and its blocked dependents. A permanently failed prerequisite parks its dependents and independent commands continue. The engine isolates explicitly rejected content with single-command submissions. Applied and conflict receipts reconcile the local view until the next catalog commit. That commit removes applied payloads and keeps only compact dependency proofs for the server replay window.

The server binds revisions and receipts to a device session and restore generation. After either changes, the engine can rebind ordinary page and row creations because the target ID stays fixed. If the server adopts an existing page or row, the engine rebuilds dependent requests with the issued revisions and fresh command IDs. An uncertain update becomes a delivery-unconfirmed record. It parks edits with stale signed bases for review. Turning a parked edit into a new command requires a fresh observation and explicit user intent. The catalog changes contract exposes frame removals and role changes. It has no grant-set revision for identifying an access expansion independently of its new frames, so the engine applies those frames through the normal delta path.

## Built-in gallery pages

Follow the [device creation contract](../../../server/src/mobile/commands/README.md#create-a-built-in-starter-on-ipad). The gallery uses `queueGallery` with the signed selection and the same catalog snapshot that supplied the destination. An offline catalog alone permits browsing. A signed member or administrator with matching discovery can queue a new built-in in a shared space they own or edit.

One intent per account stays in the journal until reviewed. Do not substitute spaces, transfer the intent between accounts, rebind the session or generation, or silently remint either ID. Even a clock correction must preserve the original envelope. Keep the saved locale, device-local day and blueprint on replay. A downgrade, access loss, expiry, reset or collision requires review and a catalog refresh before starting again. The generic retry and discard controls cannot replace this request.

A background connection probe keeps the signed role and selection while authorization and the writable destinations stay valid. A cold offline launch can show a queued request from the local catalog. Starting a new one still requires a signed profile.

A gallery POST that returns HTTP 500 with the application code `internal` and no `Retry-After` can indicate a transaction rollback. Its delivery remains uncertain. Defer that command for the rest of the pass and require a successful authenticated catalog pull before dispatching independent work. Leave dependents waiting for proof. The normal deferred retry uses the same command and root IDs.

After correcting the iPad clock, sync the original request again. If the server returns a matching `clock_skew` refusal while the UUID is still beyond the corrected clock’s future tolerance, stop automatic replay and offer **Discard retry and start over**. This action refreshes the catalog and dismisses the refusal. Creating another page requires a fresh selection and confirmation. A prior refusal alone cannot prove a later attempt failed. Keep the intent through a timeout or lost reply and retry unchanged to recover the server receipt.

Pending creation adds no temporary page or children. Retain the matching applied receipt across catalog refreshes. Offer Open only for its root in the authorized destination. Never infer success from the catalog alone or automatically open, download or pin the result.

## Sign-out and recovery

The native presenter restores a pending choice or discard confirmation after a relaunch. Decide later closes the sheet and retains access to the recovery choice while the account replica stays locked. Before credentials are invalidated, the app fences the queue and saves a protected recovery marker. If the recovery write fails, connection retires the credential and records recovery for the next launch.

Session expiry locks the replica and keeps the queue on the iPad. The lock screen identifies the account and offers **Sign in again** and **Sign out of this account**. Sign-in with the same issuer, instance and user takes a fresh snapshot and revalidates the queue. The engine reuses unchanged base values or revision bodies and recognizes edits already present on the server. A different sign-in opens a separate account and leaves the expired account and its queue locked. The lock screen still shows which account can resume the queue.

Explicit sign-out or session revocation removes server-derived data before presenting a recovery choice. If the replica contains unsent work, the user can share a text file containing a summary and JSON with authored commands and Document updates. A cancelled share retains the replica. If additional feature work or pending files require recovery, the replica stays available to the recovery flow. Discard requires a separate confirmation. Namespace removal continues through the storage tombstone if the app stops during deletion.

An ink cache upgrade keeps the existing queue when the page grant and original file or surface are still present. Losing access or replacing the target removes the downloaded projection and separates its journal rows from replay. Account review counts those rows as not sent. A session lock or replica close clears the open canvases while SQLite finishes accepted gestures in order.

The version 1 export includes optional `surfaceInkOps` and `fileInkCommands` arrays. Both contain queued and failed journal rows ordered by their own sequence, with the original SQLite column names. The JSON text in `mutations`, `frozen` and `value` stays verbatim. Confirmed drawings, annotations, manifests, file identities and cursors are excluded. The export lists damaged or incomplete journals in `unreadable`. Sharing a copy never clears ink or a quarantine. Removing that work still requires explicit confirmation.

A later preferences migration can map `preferences.set` into `enqueue` with its observed lineage, incarnation and field revisions, and supply preference fields as the local effect. New preference commands can send through R02 after that migration. Preserve original IDs, payloads, and dispatch information when importing the existing preference queue. Reconcile any previously sent entry or park it for review if its delivery cannot be determined. Stop the old producer before moving entries to the shared journal.

## Verify

`pnpm --filter @nibloft/mobile test` runs the injected fault tests and the local HTTPS integration suite. The real-server fixture runs the repository’s Fastify app and SQLite code. It includes a seeded convergence run. Run `pnpm --filter @nibloft/mobile typecheck`, `pnpm lint`, and `pnpm i18n:check`.

For simulator testing, run the local fixture from the repository root with Node 22:

```sh
node --import ./apps/server/node_modules/tsx/dist/loader.mjs apps/mobile/test/sync/ios-server.mjs
```

Build embedded Debug with `test/sync/ios-entry.tsx` as `ENTRY_FILE`. Use a separate bundle ID and register the `nibloft-r02-check` scheme. Install the fixture’s local CA on the assigned simulator. Open the app with `--nibloft-connection-check={"issuer":"<fixture issuer>"}` once for automated sign-in to the local fixture. Open `nibloft-r02-check://debug/connection` and prepare a rename. The fixture accepts `offline`, `online`, `state`, `revoke` and `quit` on standard input. Its offline mode closes the app’s network connections to the mobile API. Use the assigned device command for relaunches, text entry, interaction and screenshots.
