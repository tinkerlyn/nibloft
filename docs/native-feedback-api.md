# Native feedback API

The Nibloft server owns `/api/feedback/v1`. On the app use a relative URL. On the landing site use the configured app origin and `fetch` with `credentials: 'include'` for session state and participation. Public GETs also work with `credentials: 'omit'`. All responses use `Cache-Control: private, no-store`. Send JSON using `Content-Type: application/json`. Browser writes must supply `X-Nibloft-Feedback: 1`. The browser generates the `Origin` header. The app session is the identity. The landing sign-in hint is cosmetic. Every account action in the table below, including private reads and file downloads, must send `X-Feedback-Session` with the opaque binding from `GET /session` on both origins. Use the same binding throughout an action, including every upload and the final submit. A missing or stale binding on a signed-in request returns `409 feedback_session_changed`. Clear the previous session's private data and drafts, refresh session state and require a new explicit submit.

## Routing and sign-in

- App pages: `/feedback`, `/feedback/:postId`, `/roadmap`, `/roadmap/:postId`, `/feedback/mine`, `/feedback/mine/:submissionId`, `/feedback/following`, `/feedback/notifications` and `/feedback/preferences`.
- Landing pages: `/resources/feedback`, `/resources/feedback/:postId`, `/resources/roadmap`, `/resources/roadmap/:postId`, optionally locale-prefixed.
- `GET /session` returns `{ enabled, signedIn, canParticipate, signInUrl, sessionBinding }`. Pass the current absolute page URL as `?returnTo=` to get a context-aware `signInUrl`, or omit for the app feedback list. `enabled: false` is feature detection for self-hosted instances. `canParticipate` requires a current, eligible Nibloft account with verified email. Eligible signed-in visitors do not sign in to a second service.
- The app can supply `X-Feedback-Account` to `GET /session` with the account ID currently rendered in the app. The server verifies that account against the same session cookie it uses to issue the binding, and returns `409 feedback_session_changed` on mismatch. The header is available to the app origin only. `sessionBinding` is `null` when there is no current session.
- The sign-in link targets the app's public `/feedback/return?returnTo=…` path. App UI must process this route through its usual auth guard, then navigate to `${apiBase}/return?returnTo=…`. That endpoint checks the session and redirects only to approved app or landing feedback page URLs. Do not send auth data in the query.

## Public reads

All paths below are relative to `/api/feedback/v1`. All date strings are UTC ISO 8601. Treat IDs as opaque and encode them as path segments. Render text with escaping. `body` is Markdown with links and remote image loading disabled unless the client sanitizes them. `authorName` may be null. The response omits author IDs, email addresses and audience-gated data.

```ts
type Label = { id: string; name: string; slug: string }
type Status = Label & { color: string | null }
type Post = {
  id: string; title: string; body: string; board: Label; status: Status | null;
  voteCount: number; commentCount: number; createdAt: string;
  updatedAt: string; eta: string | null; commentsLocked: boolean;
  tags: Label[]; authorName: string | null;
}
type Comment = {
  id: string; parentId: string | null; body: string; createdAt: string;
  authorName: string | null;
}
type State = { voted: boolean; following: boolean; voteCount: number }
type Submission = {
  id: string; kind: 'feature' | 'bug'; title: string; body: string;
  state: 'pending' | 'published' | 'closed'; postId: string | null;
  createdAt: string; attachments: Attachment[]; deliveryPending: boolean;
}
type Attachment = { id: string; name: string; contentType: string; size: number }
type Notification = {
  id: string; kind: 'comment' | 'status'; postId: string; title: string;
  href: string; read: boolean; createdAt: string;
}
type Preferences = { comments: boolean; status: boolean }
```

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /posts` | `q`, `board`, `status`, `tag`, `sort=top\|new`, `limit` (default 20, max 50), `cursor` | `{ items: Post[], nextCursor: string \| null, boards: Label[], statuses: Status[], tags: Label[] }` |
| `GET /roadmap` | None | `{ columns: { id: string, name: string, items: Post[] }[] }` |
| `GET /posts/:id` | None | `{ post: Post }` |
| `GET /posts/:id/comments` | `limit`, `cursor` | `{ items: Comment[], nextCursor: string \| null }`. Entries use flat `parentId` relationships. The limit covers roots and replies together. Start without a cursor and follow each server-supplied continuation. |

Search `GET /posts?q=…` before suggesting a duplicate. Filters use the `slug` values supplied in the response. A tag slug is its opaque ID. Keep cursor and query together, resetting pagination when a filter changes. The bridge keeps the initial order of up to 25,000 post IDs per traversal, with the post ID breaking ties. Votes, pins and new posts take effect in a new traversal. Each page rechecks public visibility and filters, so a page can shrink while its continuation remains valid. Cursors last up to five minutes in the process that issued them. If a cursor is expired, evicted or lost on a restart, start again with no cursor.

## Account actions

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /posts/:id/state` | None | `State` |
| `PUT /posts/:id/vote` | None | `State` |
| `DELETE /posts/:id/vote` | None | `State` |
| `PUT /posts/:id/follow` | None | `State` |
| `DELETE /posts/:id/follow` | None | `State` |
| `POST /posts/:id/comments` | `{ body: string, parentId?: string }` and `Idempotency-Key` | `202 { state: 'pending', id: string }` or `201 { state: 'published', comment: Comment }` |
| `POST /attachments` | Multipart field `file`, one PNG/JPEG/WebP, 5 MiB max | `201 { attachment: Attachment }`. Bug reports only. |
| `GET /attachments/:id` | Bound request as above | Authenticated owner-only download, `Content-Disposition: attachment`. Fetch the file with the binding and save the response as a download. |
| `POST /submissions` | `{ kind: 'feature' \| 'bug', title: string, body: string, attachmentIds?: string[] }` and `Idempotency-Key` | `201 { submission: Submission }` |
| `GET /submissions` | `limit`, `cursor` | `{ items: Submission[], nextCursor: string \| null }` |
| `POST /submissions/:id/retry` | None | `{ submission: Submission }`. Retries the original saved request with the original receipt. |
| `GET /submissions/:id` | None | `{ submission: Submission }` |
| `GET /following` | `limit`, `cursor` | `{ items: Post[], nextCursor: string \| null }` |
| `GET /notifications` | `limit`, `cursor` | `{ items: Notification[], nextCursor: string \| null, unreadCount: number }` |
| `PATCH /notifications/:id` | `{ read: boolean }` | `204` |
| `POST /notifications/read-all` | None | `204` |
| `GET /preferences` | None | `{ preferences: Preferences }` |
| `PATCH /preferences` | Partial `Preferences` | `{ preferences: Preferences }` |

Use a new UUID `Idempotency-Key` per logical comment or submission, retained for retries of that action. Titles use 3–120 characters, bodies use 1–10,000 characters for features, 1–3,900 for bugs and 1–4,000 for comments. Up to three attachments per bug report. Feature suggestions are intended for public display after upstream moderation. Bug reports and their attachments are excluded from public feedback responses. Use `postId` as a public link only when the submission says `published`.

Errors use `{ error: string, message: string }`. Handle `400 invalid_input`, `401 sign_in_required`, `403 email_verification_required`, `403 bad_origin`, `403 participation_unavailable`, `404 not_found`, `409 conflict`, `413 payload_too_large`, `415 unsupported_attachment`, `429 too_many_requests` and `503 feedback_unavailable`. Honor `Retry-After` when present. A missing, private, merged or moderated-away public item is `404`. Retry recoverable outages with the same idempotency key and keep drafts until confirmation. A saved submission awaiting delivery has `deliveryPending: true` and can be retried from its account-owned detail. The mutation acknowledgment is independent of later visibility and status queries. During a source outage, account holders can still read their saved submissions. Public links and publication status return when the source can verify them.

## Quackback v0.18.0 integration

The adapter targets Quackback tag `v0.18.0`, commit `6ca7a1f786ca683220675ad3f76aa606e572cad3`, in single-workspace mode. An upstream upgrade needs a compatibility check before rollout. The original source explains three integration constraints.

- `users/identify` requires `people.manage` and resolves by email. Its `externalId` is metadata. The adapter calls the narrow identity service with a stable server-derived synthetic address in Quackback’s reserved `anon.quackback.io` domain. Real user email, user IDs and session credentials stay in Nibloft. The upstream identity is always a portal user with an empty permission and segment set. The email guard blocks that reserved domain at the transport. [Identity route](https://github.com/QuackbackIO/quackback/blob/v0.18.0/apps/web/src/routes/api/v1/users/identify.ts) · [Reserved email domain](https://github.com/QuackbackIO/quackback/blob/v0.18.0/packages/email/src/anon.ts)
- `vote/proxy` requires `post.vote_on_behalf`. Its insert and delete paths use proxy privileges, and its delete can remove any kind of vote for the selected principal. The adapter uses the ordinary portal vote policy and a desired-state extension of the direct vote service. The visitor never chooses a principal ID. [Proxy vote route](https://github.com/QuackbackIO/quackback/blob/v0.18.0/apps/web/src/routes/api/v1/posts/%24postId.vote.proxy.ts)
- `authorPrincipalId` is admin-only on REST post and comment writes. The caller retains team permissions there even when the displayed author changes. The REST comment listing is team-authorized and omits the moderation state needed to make a public projection. The adapter uses Quackback’s native moderation and anonymous comment query. [Posts route](https://github.com/QuackbackIO/quackback/blob/v0.18.0/apps/web/src/routes/api/v1/posts/index.ts) · [Comments route](https://github.com/QuackbackIO/quackback/blob/v0.18.0/apps/web/src/routes/api/v1/posts/%24postId.comments.ts)

Public feedback uses anonymous board, roadmap and discussion predicates, with explicit exclusion of merged and test posts, plus a fresh workspace-visibility check before and after each read. There is no shared or stale cache of app feedback. The landing help center, changelog and existing sitemap reader retain their own content configuration and read-only key.

A new feature suggestion enters the configured public board as a signed-in portal user's pending post. If the board would publish it immediately, the bridge returns 503 and the app keeps the submission available for retry. Comments and replies follow each board's effective comment rule and the workspace image/link holds. Replies require a public parent. The bridge reads approval settings from PostgreSQL for each write.

A private bug is a requester-less customer ticket visible to Quackback staff. Its uploads pass through Quackback’s authenticated ticket attachment path. The app normalizes images to PNG, removes metadata, enforces input, decoded-size and account limits, and stores them with account ownership. An unclaimed image expires after 24 hours. An owning account can download a report’s attachments through the authenticated app API. Quackback keeps a separate copy on the restricted staff ticket.

Quackback ticket authorization and storage access are checked separately from the Nibloft owner download. In the combined local ARM64 test on pinned Quackback v0.18.0, the staff ticket GET returned `200` with authorized staff credentials, `401` without a key and `403` with the Chat Write-only key. Bare Silo storage access returned `403`. An issued signed PNG URL retrieved the image without a session or API key and had an expiry of about 30 days. Treat the signed URL as a bearer credential. Staff should use the restricted inbox, share ticket references with authorized staff and keep signed URLs and screenshots out of public posts, chat, email and logs.

Account email and name changes leave feedback identity stable. Session revocation and disabled accounts lose API access. Account deletion cascades through local submissions, uploads, preferences, follows, notifications and operation receipts. Pseudonymous upstream contributions and team-only support tickets follow the workspace’s content retention procedure. Before deleting an account whose voluntarily submitted text or screenshot needs erasure, staff can locate the ticket by its `Native bug report <submissionId>` reference in Quackback. Staff must remove upstream copies according to the workspace policy and verify that previously issued links no longer retrieve an attachment that requires erasure. Expiry of a signed link does not delete the stored attachment. Preserve `FEEDBACK_IDENTITY_SECRET` with the app database so existing votes stay mapped after recovery.

## Setup and rollout

1. Prepare a clean Quackback checkout at the pinned revision in the existing deployment source pipeline. Run `sh apps/server/integrations/quackback-v0.18.0/install.sh /path/to/quackback` to apply the adapter to that checkout, then regenerate Quackback’s route tree with its normal build. Apply `receipts.sql` using the single-workspace Quackback database migration role. It adds one feature-owned table. Keep this table across adapter deployments so retries keep the original receipt.
2. Set `NIBLOFT_FEEDBACK_BRIDGE_SECRET` and set `NIBLOFT_FEEDBACK_FEATURE_BOARD` to an anonymous-view board slug that accepts signed-in portal submissions. In the board's **Moderation** tab, set **Signed-in posts** to **On**, or use **Inherit** and enable **Signed-in posts** under workspace **Settings → Moderation**. Inherited comments and replies require both workspace post-approval toggles on. Set **Comments** explicitly where a board needs a different rule. Save through Quackback admin to invalidate the settings cache. Give the ticket workspace key Chat Write (`write:chat` and its implied `read:chat`) and a role with only `ticket.create`. This authorizes `/api/v1/files` and ticket creation. Keep attachment storage private and keep the landing's public-content key separate.
3. Check `GET /api/feedback/v1/readiness` after configuring the app. It verifies the pinned adapter, PostgreSQL receipt table and required feature-board approval. Configure the app with `FEEDBACK_ENABLED=true`, `FEEDBACK_QUACKBACK_ORIGIN`, `FEEDBACK_BRIDGE_SECRET` (matching upstream), `FEEDBACK_IDENTITY_SECRET` (independent, stable), `FEEDBACK_LANDING_ORIGIN` (one exact same-site HTTPS origin), and `FEEDBACK_TICKET_KEY`. The app applies SQLite migration `0069_native_feedback` at startup. The feature starts disabled unless enabled explicitly. Use matching app and landing schemes on the same site so the app-host-only `SameSite=Lax` session cookie can be sent by the browser to the app API.
4. Install a Quackback outbound webhook for `comment.created`, `post.status_changed` and `post.status_notice` at `${APP_URL}/api/feedback/v1/webhook`. Put its separate signing secret in `FEEDBACK_WEBHOOK_SECRET`. The app uses `post.status_changed` for immediate follower notifications and ignores provisional moves marked `followersToldSeparately`. The adapter emits the opt-in `post.status_notice` when a held move actually reaches the follower-notice path. Choosing **Don't notify** or undoing back to the original status cancels the notice. Successive moves within the hold announce the final status once. The receiver verifies the raw signature, checks current public visibility and deduplicates retries. Followers who enabled status updates get one status notification for a paired change and comment. Followers who enabled only comments receive the comment notification. Quackback’s external email transport filters reserved native addresses and continues to serve regular Quackback users.
5. In isolated staging, verify private/pending/merged/test content, comments and attachments are excluded, two account sessions stay isolated, and upstream transport failure returns 503. Check the first public roadmap and feature board, approval queues, standalone ticket creation, and signed event delivery. Verify ticket authorization and bare storage denial separately from session-free access through an issued signed link. For the app attachment endpoint, verify owner `200`, another account with its own current binding `404`, signed out `401` and stale binding `409 feedback_session_changed`. Use a synthetic image and record the signed link lifetime without recording the URL. If the observed lifetime is unacceptable, keep `FEEDBACK_ENABLED=false` in production until shorter-lived or session-gated delivery is verified in staging. Bypass shared CDN caching and automatic request retries for both feedback API namespaces.

To pause the integration, set `FEEDBACK_ENABLED=false` and disable the outbound webhook. Keep the migrations and receipt data. To revert the adapter, remove its route and reverse the patch on the pinned Quackback release. Existing posts, comments and tickets remain available through their normal Quackback admin workflows. The landing read-only integration continues using its original endpoints.

## Local verification

Run `pnpm --filter @nibloft/server test test/native-feedback.test.ts` for the app API integration suite. It uses real SQLite and Fastify requests with an isolated upstream stub. The adapter’s PostgreSQL tests are in `apps/server/integrations/quackback-v0.18.0/native-feedback.db.test.ts.template`. In the pinned Quackback checkout, copy that file to `apps/web/src/routes/api/nibloft-feedback/__tests__/native-feedback.db.test.ts`, migrate a disposable `quackback_test` PostgreSQL database with Quackback’s migrations and `receipts.sql`, and use its URL as `TEST_DATABASE_URL` with `bun run test run apps/web/src/routes/api/nibloft-feedback/__tests__/native-feedback.db.test.ts`. The tests roll back database fixtures and stub outbound feedback event dispatch.
