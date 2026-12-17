# Personal replica

Use `openAccountSync(account)` and its `personal` store. It uses the account database, authenticated transport, session and restore generation of the catalog.

- `readFrames(kind, pageId?)` returns the typed frames for a task, reminder, notification, thread, comment or event. The optional page ID filters the result. `readLimits()` reports the categories the server trimmed at the last applied cutoff. Both return empty during account recovery.
- `subscribe(listener)` observes committed personal replica changes. Re-read inside the listener. Frames and their completed cursor become visible together.
- A mounted Comments pane calls `subscribeDiscussion(listener, id)` to retain local threads and observe policy changes. `readDiscussion(id, true)` includes the current grant and pin in the local snapshot. Only an authorized pin registers `watchPage(id, check)`. Load and Refresh use `refreshDiscussion(id, check)` for one attempt. A gesture never registers a watch. Pending work and post-acknowledgement reads proceed independently.
- Background sweeps follow this account’s page pins and the catalog pages in pinned spaces. They check the current grant and account server availability before requests and publication. A saved document snapshot, offline asset hold, cached body or `setPageRetained(id, true)` protects existing comments from pruning without scheduling a read. The foreground sync timer continues a sweep with up to two head batches and twenty page reads per pass. It waits fifteen minutes after a sweep finishes before starting another. A backfill HTTP 429 pauses the sweep for the requested interval while commands and catalog pulls keep their usual cadence.
- `engine.readDiscussion(id)` reads page availability, thread fragments, known names and the scoped journal in one SQLite snapshot. `engine.subscribeDiscussion(listener)` also observes catalog, journal and recovery changes.

The personal stream stages a batch in memory. An interruption keeps the last complete cutoff in SQLite. Stable SQLite ordering by kind and ID determines the concatenated fingerprint baseline and positions in the removal mask. One transaction applies a finished delta and its cursor. Catalog revocation evicts the affected page and invalidates the baseline if it removed any personal frames. Session or restore changes clear the old server projections. Account recovery removes all four personal projections before showing the export or discard choice and preserves queued work.

A changed comment head restarts the page from its first fragment. The page cache changes only after the full read succeeds. An unavailable page loses its threads, receipts and sequence. A current pin can fetch a fresh page after access returns.

The engine replays discussion work before reading full threads. A lost write reply reuses its command ID and payload. The receipt gives the server's comment ID. The next authoritative page read or matching head retires the receipt with the page cache update. The catalog leaves these receipts available through its own commits. The shared queued-command classifier maps the journal to the personal route and command schema.

## Tasks

The iPad can check or reopen a repeating task and schedule its next occurrence, just like the web Tasks list. The recurring task rolls over only while a browser editor has its page open. The browser unchecks it and advances its due date when the next occurrence is due.

A check uses an exact base for the task item, its full line and its rendered text. A browser formatting, mention or date edit can hold a queued check for review even when the visible text stayed the same. A linked page's rename, access loss or move to Trash can change the text and also hold the check for review. A queued check with a base from before the line-identity upgrade can go to Changes not sent on its first refresh. Review the refreshed task before retrying. When a check reaches the device endpoint with a valid base and mismatched text, the reply is a command refusal with reason `validation`. The app shows it as a changed task, with refreshed values when available. The equivalent browser check returns HTTP 409 with `task_changed`.

The server advertises the assignee directory separately as `operations.personal.taskAssigneeDirectory`. The Tasks picker can retain the page's directory for offline use and revalidate it on reconnect. Keep the explicit assignment IDs from the task frame, including IDs absent from the directory. Adding another assignee can preserve those IDs without showing their names.

Optional task frames carry an `order` key with the page's `updatedAt` in epoch milliseconds and the task's `position` in that page. A personal stream can also include `tasksTruncated` when the server caps the open list. With older frames the iPad keeps each page's last known task order until the next snapshot, and assumes the list has reached the cap at 2,000 open tasks.
