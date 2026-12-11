# iPad sharing and publishing

Discovery advertises `operations.sharing.grants`, `publicLinks` and `forms` in contract 2. The optional flags `writeReceipts`, `expectedRoles` and `emailLookup` under `operations.sharing` identify the additions in S15. Use the existing browser API paths below with the device bearer. The browser handlers check the target and its current grants. An instance administrator needs a page grant to manage that page.

The registry admits the exact method and checks the signed-in account and guest policy. For page and form sharing, the minimum in the declaration records the handler's required page role. The handler applies that role to the page and binds any recipient, invitation or form block to the request.

## Route inventory

| Methods | Registered path | Device | Browser role or credential | Online only | Reason |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/groups` | Yes | Member or administrator | Yes | Lists group targets for page grants. |
| HEAD | `/api/groups` | No | Member or administrator | — | Browser HEAD alias. |
| HEAD | `/api/groups/` | No | Member or administrator | — | Browser HEAD alias. |
| GET | `/api/users` | No | Account | — | Account directory. |
| HEAD | `/api/users` | No | Account | — | Browser HEAD alias. |
| HEAD | `/api/users/` | No | Account | — | Browser HEAD alias. |
| GET | `/api/users/lookup` | Yes | Member or administrator | Yes | Finds one active, verified account by exact email. |
| HEAD | `/api/users/lookup` | No | Member or administrator | — | Browser HEAD alias. |
| GET | `/api/pages/:id/shares` | Yes | Viewer | Yes | Lists direct and inherited grants. Guests see the same filtered response as on the web. |
| HEAD | `/api/pages/:id/shares` | No | Viewer | — | Browser HEAD alias. |
| PUT | `/api/pages/:id/shares` | Yes | Full, member or administrator | Yes | Grants or changes an account's access. |
| DELETE | `/api/pages/:id/shares/:userId` | Yes | Full, member or administrator | Yes | Removes a direct account grant, including a guest grant. |
| PUT | `/api/pages/:id/group-shares` | Yes | Full, member or administrator | Yes | Grants or changes a group's access. |
| DELETE | `/api/pages/:id/group-shares/:groupId` | Yes | Full, member or administrator | Yes | Removes a direct group grant. |
| POST | `/api/pages/:id/guests` | Yes | Full, member or administrator | Yes | Invites a guest or shares the page with an existing verified account. |
| DELETE | `/api/pages/:id/guests/:invitationId` | Yes | Full, member or administrator | Yes | Withdraws an unused invitation for this page. |
| GET | `/api/pages/:id/public-link` | Yes | Full | Yes | Reads the page link and protection state. |
| PUT, DELETE | `/api/pages/:id/public-link` | Yes | Full, member or administrator | Yes | Publishes, updates or removes the page link. |
| HEAD | `/api/pages/:id/public-link` | No | Full | — | Browser HEAD alias. |
| GET, PUT, DELETE | `/api/buttons/public-link` | Yes | Editor | Yes | Manages a form link. Only its author can republish the form. |
| HEAD | `/api/buttons/public-link` | No | Editor | — | Browser HEAD alias. |
| GET, HEAD | `/api/pages/shared` | No | Account | — | Devices use the catalog for shared content. |
| GET | `/api/admin/guests` | Yes | Administrator | Yes | Account administration lists guest summaries and their grants. |
| HEAD | `/api/admin/guests` | No | Administrator | — | Browser HEAD alias. |
| GET | `/api/admin/invitations` | Yes | Administrator | Yes | Account administration lists instance invitations. |
| POST | `/api/admin/invitations` | Yes | Administrator | Yes | Account administration issues an invitation with step-up. |
| DELETE | `/api/admin/invitations/:id` | Yes | Administrator | Yes | Account administration withdraws an invitation with step-up. |
| HEAD | `/api/admin/invitations` | No | Administrator | — | Browser HEAD alias. |
| GET, HEAD | `/api/invitations/:token` | No | Invitation link | — | Browser enrollment. |
| POST | `/api/invitations/:token/accept` | No | Invitation link | — | Browser enrollment sets a browser session. |
| GET, HEAD, POST | `/api/admin/groups` | No | Administrator | — | Instance group administration is outside page sharing. |
| HEAD | `/api/admin/groups/` | No | Administrator | — | Browser HEAD alias. |
| PATCH, DELETE | `/api/admin/groups/:id` | No | Administrator | — | Instance group administration is outside page sharing. |
| PUT | `/api/admin/groups/:id/members` | No | Administrator | — | Group membership is managed on the web. |
| DELETE | `/api/admin/groups/:id/members/:userId` | No | Administrator | — | Group membership is managed on the web. |
| GET, HEAD | `/api/workspaces/:id/members` | No | Space member | — | Workspace membership is separate from page sharing. |
| PUT | `/api/workspaces/:id/members` | No | Space owner | — | Workspace membership is separate from page sharing. |
| DELETE | `/api/workspaces/:id/members/:userId` | No | Space owner | — | Workspace membership is separate from page sharing. |
| PUT | `/api/workspaces/:id/groups` | No | Space owner | — | Workspace group grants are separate from page sharing. |
| DELETE | `/api/workspaces/:id/groups/:groupId` | No | Space owner | — | Workspace group grants are separate from page sharing. |
| GET, HEAD | `/api/public/:token` | No | Public link | — | Public page entry. |
| POST | `/api/public/:token/unlock` | No | Public link and password | — | Public page unlock. |
| GET, HEAD | `/api/public/:token/pages/:pageId` | No | Public link | — | Public page projection. |
| GET, HEAD | `/api/public/:token/pages/:pageId/file` | No | Public link | — | File from the published scope. |
| GET, HEAD | `/api/public/:token/pages/:pageId/surface` | No | Public link | — | Surface from the published scope. |
| GET, HEAD | `/api/public/:token/pages/:pageId/surface/scopes/:scopeId/items` | No | Public link | — | Surface items from the published scope. |
| GET, HEAD | `/api/public/:token/databases/:id` | No | Public link | — | Database from the published scope. |
| GET, HEAD | `/api/public/:token/attachments/:id` | No | Public link | — | Attachment from the published scope. |
| GET, HEAD | `/api/forms/:token` | No | Form link | — | Public form definition. |
| POST | `/api/forms/:token` | No | Form link | — | Public submission using the published form. |
| POST | `/api/forms/:token/unlock` | No | Form link and password | — | Public form unlock. |
| POST | `/api/buttons/run` | No | Account with source access | — | Signed-in submissions use the mobile Actions contract. |

## Requests and responses

- `GET /api/groups` returns `{ groups }`. Use a group's ID when granting access.
- `GET /api/users/lookup?email=…` returns `{ user: { id, name, email, avatarUrl } }`. It trims and lowercases one email of up to 254 characters. Unknown, unverified and disabled accounts all return `404 unknown_person`. Repeated or overlong email parameters return `400 invalid_input` for devices. Use the returned user ID with the direct grant route, including when guest invitations are disabled.
- `GET /api/pages/:id/shares` returns `{ shares, groupShares, pendingGuests, guestsAllowed }`. Direct person and group grants include their role and any ancestor they came from. A guest receives an empty group list and an empty pending invitation list. The effective role is the highest of the applicable grants.
- `PUT /api/pages/:id/shares` takes `{ userId, role, expectedRole? }`. The group equivalent takes `{ groupId, role, expectedRole? }`. Each returns `{ ok: true }`. Delete a direct share using its recipient ID in the path and an optional `{ expectedRole }` JSON body. Deleting a grant leaves grants from other sources in effect.
- `POST /api/pages/:id/guests` takes `{ email, role, expectedRole? }`. A verified account receives the direct grant immediately and the response is `{ shared: true }`. A new guest receives `{ shared: false, invitation, url, emailed }`. An address without an account has no direct role. A new key for the same unaccepted address and page replaces the invitation. A retry of the original request returns the original URL and delivery result. Invitation links expire after seven days. The separate email link can verify the invited address. Password and SSO enrollment check that the inviter still has full page access. An attempt to redeem an invitation after the inviter loses that access withdraws the invitation. SSO then applies the instance sign-up policy and uses its default role for eligible accounts.
- `DELETE /api/pages/:id/guests/:invitationId` returns `{ ok: true }` and withdraws an unused invitation bound to that page and ID. Remove an accepted guest's access through the direct share route.
- The page public-link routes return `{ link }` for GET and PUT. `link` carries `token`, `url`, `includeSubpages`, `hasPassword`, `expiresAt` and `expired`. GET returns `{ link: null }` when there is no link. PUT takes optional `includeSubpages`, `password` and `expiresAt`. Leave a field out to keep its value. Use `null` to clear the password or expiry. Use an ISO 8601 timestamp to set the expiry. DELETE returns `{ ok: true }`.
- For `/api/buttons/public-link`, supply `pageId` and `blockId` as GET query fields or in the PUT or DELETE JSON body. GET and PUT return `{ link }` with the token, URL, protection state, `stale` and `canRepublish`. PUT accepts the same optional protection fields as the page link. Supply `publish` with the reviewed button configuration when first publishing or republishing. DELETE returns `{ ok: true }`.
- Instance invitations and the guest summaries listed in the inventory use the [account administration contract](../account-admin/README.md). Sending and withdrawing an instance invitation require the `administration-users` step-up. Guest summaries omit account settings and security fields.

## Device writes and retries

For every page or form sharing write, send the catalog watermark's `incarnation` as `X-Nibloft-Generation` and a lowercase UUIDv7 as `Idempotency-Key`. A stale generation returns `409 mobile_generation_changed`. Refresh the catalog and reconcile before submitting a new change.

Retry a lost reply using the same key, generation, method, route, target and JSON. Object member order does not affect a retry. The server rechecks the device and live page permission before returning the original reply. Replays neither apply the write again nor create a second audit event or mail attempt. If someone changed the grant or link meanwhile, the original reply still describes what the original request did. Use GET for current state. Reusing the key with different input gives `409 idempotency_key_reused`.

The optional `expectedRole` guards direct person and group grants, including a direct grant to an account found through the guest route. Use `viewer`, `commenter`, `editor` or `full` for the direct role you saw, or `null` when you saw no direct grant. Grants inherited from another page, group or workspace are outside this comparison. A mismatch returns `409 sharing_role_conflict` with `currentRole` set to the observed direct role or `null`. That conflict is also receipted. To act on the changed state, use a fresh key with the new expectation. A client that omits the expectation can still write with the required headers.

Successful changes and audits commit atomically with the receipt. The server attempts guest mail after commit and saves whether delivery was confirmed. A concurrent retry on the server waits for that result. If the server stops before recording the mail result, replay returns the original invitation with `emailed: false`, meaning delivery was unconfirmed. A retry never attempts a second delivery.

Sharing reuses the S06 command receipt store and its 30-day window, five-minute future clock allowance and account, device session and generation scope. Slot `0026` adds a partial index for the sharing quota so other command rows stay outside the quota scan. Each device session can keep up to 1,024 outstanding sharing receipts, with up to 4,096 across an account. At capacity, existing receipts can still be replayed and new keys return `429` with `Retry-After` until space opens. Revoking a device frees its receipts. Account deletion removes all its receipts through the device session foreign key.

Fingerprints are keyed so a database copy cannot be used to guess an email address or password from the request hash. The receipt authenticates the fingerprint and encrypts the reply using `APP_SECRET`. A damaged receipt or a receipt made with a previous secret returns `409 expired` and prevents the same key from applying the write again. The invitation receipt omits the recipient and email contents. An invitation secret is kept only in the encrypted reply and as a hash on the invitation itself.

## Refusals and limits

A revoked device receives `401 session_revoked` on protected sharing routes. The browser's guest and grant checks apply to both clients. An unavailable page or insufficient page role returns `404 not_found`. A members-only operation returns `403 guest_forbidden` for a guest. Requests outside the device inventory return `403 mobile_route_not_allowed`. Sharing and publication writes submitted to the offline commands endpoint receive `400 invalid_input`, as with other online-only account operations. No command is applied or receipted for that batch.

The page and form public protocols use their own link tokens, unlock cookies, expiry, published scope and limits. They ignore device bearers, including stale ones. A public link gives access to its public projection and leaves the account's private grants unchanged. Browser invitation enrollment keeps its own credentials.

The sharing routes use the existing 5 MiB JSON body limit and field validation. The device request budget is 300 requests per minute per session by default and uses the server's `API_RATE_LIMIT` setting. Guest invitations and email lookups each use the corresponding browser route's 20-per-minute IP budget, shared by browser and device requests. Mobile throttling returns `429 too_many_requests` with `Retry-After`. Public unlock and submission have their own limits.

The catalog emits the affected accounts' new visibility and roles. When access ends, reconcile the returned removal mask and clear cached content for the removed pages. Sharing details and public-link settings are live reads. They are outside the catalog projection.
