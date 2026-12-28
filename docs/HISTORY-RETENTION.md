# History retention review

When an account, team or instance has an effective `historyDays` limit, an owner can review older page snapshots on the instance that stores them. The instance policy caps the account or team policy. An unconfigured workspace keeps the existing page-history behavior. Setting a limit does not start grace, hide versions, or schedule deletion.

## Workspace settings

While a limit applies, open **History retention** in the shared workspace's settings and choose **Begin or resume review**. Settings performs no retention requests until the owner acts. The review shows the effective limit and the start and end of grace. A preview shows the cutoff, expiry, and each eligible version's creation time, page ID and version ID. It also indicates whether more versions matched that cutoff.

After grace ends, check the approval box for a valid, nonempty preview and choose **Remove approved versions**. A replacement preview always requires fresh approval. If the server requires a new review or rejects a stale preview, reopen the review and request a fresh preview. A locally expired preview can be replaced directly. After a successful removal, the settings page reports the count. If the result could not be verified, request a fresh preview to see what remains.

## Server configuration

Set `HISTORY_RETENTION_GRACE_DAYS` in the server process environment and restart the server to change the grace period. The default is 90 days. The value is a positive whole number of 24-hour days. For a container, pass it through to the container environment. Use the same setting for any server processes sharing a database.

During startup, the server invalidates stored reviews and pending previews whose grace duration differs from the configured duration. Returning to the former setting cannot restore those approvals. An owner must explicitly begin a new review, which starts a full grace period. Reviews with a matching duration, including existing 90-day reviews on the default setting, remain valid subject to the usual policy and expiry checks.

## HTTP API

Send these requests to the Nibloft instance with a valid `nibloft_session` cookie. The usual API origin checks apply. The caller must own the workspace and hold authority for its policy scope. For an account-owned workspace, that means the account holder. For a team-owned workspace, that means a team owner. If the workspace falls back to instance ownership, the caller must also be an instance administrator. The API requires a browser session. Scoped personal and OAuth tokens, machine keys, and native device credentials have no access.

All three endpoints are under `/api/workspaces/{id}/history-retention`. Times are Unix milliseconds. Review and preview accept an empty request body or `{}`.

| Method and path | Successful response |
| --- | --- |
| `POST /review` | `{"status":"unconfigured"}` or `{"status":"configured","historyDays":30,"startedAt":1797865000000,"eligibleAt":1805641000000}` |
| `POST /preview` | `{id, historyDays, cutoff, eligibleAt, expiresAt, versions, hasMore}`. Each version contains `{id, pageId, createdAt}`. |
| `POST /apply` | `{removed}`. Send the body `{"previewId":"<id from preview>","confirmed":true}`. |

1. Begin a review to start the workspace's configured grace period. Grace starts with the owner's explicit request so that time spent under an unattended policy change never counts as notice. Repeating the request under the same policy and grace duration keeps both timestamps. A change to the scope, its policy revision, the instance policy revision, or the grace duration requires a new owner-initiated review and grants a fresh grace period.
2. Request a preview during or after grace. Each preview belongs to the owner who requested it. It replaces the workspace's previous preview and expires after 24 hours. Review state and the pending preview survive a server restart. An expired preview stays unusable and is replaced on the next preview or when the policy changes and the owner starts a new review. Each batch contains up to 100 snapshots, oldest first. `hasMore` means there were additional candidates at that cutoff.
3. After grace, explicitly confirm that preview. The server checks the current owner, policy, expiry and exact batch again under a database write lock, using the preview's original cutoff. A successful confirmation consumes the preview, including for an empty batch. Snapshot removal, preview consumption and the activity log entry commit together. Request a new preview and confirmation for each further batch.

Only snapshots of live Document pages and rows in the workspace are candidates. A version must predate the cutoff and have a strictly newer version on the same page. This preserves the newest timestamp and any ties, plus at least the last 24 hours even if the configured limit is zero. Current pages, typed bodies, hidden block pages, snapshots in trash, and snapshots outside the workspace are excluded. Existing snapshot recording, thinning, listing and restore behavior still applies.

### Changes of database rows

The server also keeps a record of changes to database rows: who changed which cell, when, and what it held before. It isn't shown anywhere yet. The same limit, review and grace period hold for it, but nobody confirms batches: once the grace period of a review is over, the server deletes changes older than the limit every hour, for as long as that review stands. At least the last 24 hours stay. A change of the policy or the grace period stops this until an owner begins a new review. Without a limit, or before a review, nothing is deleted. A row that is deleted for good takes its record with it.

Successful responses use `Cache-Control: private, no-store`. The activity log records the actor, workspace, applicable limit, start/eligibility dates or cutoff and removed count. The retention API returns page and snapshot IDs only in authorized previews.

## Errors and client handling

| Status and code | Meaning |
| --- | --- |
| `401 unauthorized` | A browser session is required. |
| `401 bad_token` or `403 token_not_allowed` | The request used a bearer credential. |
| `404 not_found` | The workspace or owner authorization is unavailable. |
| `400 invalid_input` | The request body is invalid or explicit confirmation is missing. |
| `409 history_retention_review_required` | Begin or restart the review before previewing. The review endpoint also reports whether history retention is configured. |
| `409 history_retention_grace_period` | Grace is still running. The response includes `eligibleAt`. |
| `409 history_retention_preview_stale` | The policy, batch or preview changed, or the preview expired or was used. Start by requesting the current review and a fresh preview. |

Web, phone PWA and direct desktop use the same workspace settings and require an online browser session on the instance. The activity log's Content category includes the localized `workspace.history_retention_started` and `workspace.history_retention_applied` actions. A stale history list in another session may refer to a removed snapshot. When reopening page history, the client fetches the latest list from the server.

Native iPad and future native phone apps need a separate, explicitly authorized workflow for review and approval. Their ordinary history access follows existing server rules. A native device credential cannot start or confirm a review.
