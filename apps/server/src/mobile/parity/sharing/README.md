# iPad sharing and publishing

Discovery advertises `operations.sharing.grants`, `publicLinks` and `forms` in contract 2. Use the existing browser API paths below with the device bearer. The browser handlers check the target and its current grants. An instance administrator needs a page grant to manage that page.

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
| GET, HEAD | `/api/users/lookup` | No | Member or administrator | — | Account directory. |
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
- `GET /api/pages/:id/shares` returns `{ shares, groupShares, pendingGuests, guestsAllowed }`. Direct person and group grants include their role and any ancestor they came from. A guest receives an empty group list and an empty pending invitation list. The effective role is the highest of the applicable grants.
- `PUT /api/pages/:id/shares` takes `{ userId, role }`. The group equivalent takes `{ groupId, role }`. Each returns `{ ok: true }`. Delete a direct share using its recipient ID in the path. Deleting a grant leaves grants from other sources in effect.
- `POST /api/pages/:id/guests` takes `{ email, role }`. A verified account receives the grant immediately and the response is `{ shared: true }`. A new guest receives `{ shared: false, invitation, url, emailed }`. The `url` is shown once and the invitation expires after seven days. The separate email link can verify the invited address. Password and SSO enrollment check that the inviter still has full page access. An attempt to redeem an invitation after the inviter loses that access withdraws the invitation. SSO then applies the instance sign-up policy and uses its default role for eligible accounts. Delete an unused invitation using its ID and original page. Remove an accepted guest's access through the direct share route.
- The page public-link routes return `{ link }` for GET and PUT. `link` carries `token`, `url`, `includeSubpages`, `hasPassword`, `expiresAt` and `expired`. GET returns `{ link: null }` when there is no link. PUT takes optional `includeSubpages`, `password` and `expiresAt`. Leave a field out to keep its value. Use `null` to clear the password or expiry. Use an ISO 8601 timestamp to set the expiry. DELETE returns `{ ok: true }`.
- For `/api/buttons/public-link`, supply `pageId` and `blockId` as GET query fields or in the PUT or DELETE JSON body. GET and PUT return `{ link }` with the token, URL, protection state, `stale` and `canRepublish`. PUT accepts the same optional protection fields as the page link. Supply `publish` with the reviewed button configuration when first publishing or republishing. DELETE returns `{ ok: true }`.
- Instance invitations and the guest summaries listed in the inventory use the [account administration contract](../account-admin/README.md). Sending and withdrawing an instance invitation require the `administration-users` step-up. Guest summaries omit account settings and security fields.

Password values and hashes are kept out of management responses and audit events. The server checks device credentials and the current grant inside the write transaction after any password hashing. Guest email is sent after the invitation commits. Use a fresh GET to confirm the state after a failed or interrupted write.

## Refusals and limits

A revoked device receives `401 session_revoked` on protected sharing routes. The browser's guest and grant checks apply to both clients. An unavailable page or insufficient page role returns `404 not_found`. A members-only operation returns `403 guest_forbidden` for a guest. Requests outside the device inventory return `403 mobile_route_not_allowed`. Sharing and publication writes submitted to the offline commands endpoint receive `400 invalid_input`, as with other online-only account operations. No command is applied or receipted for that batch.

The page and form public protocols use their own link tokens, unlock cookies, expiry, published scope and limits. They ignore device bearers, including stale ones. A public link gives access to its public projection and leaves the account's private grants unchanged. Browser invitation enrollment keeps its own credentials.

The legacy routes use the 5 MiB JSON body limit and their existing field validation. The device request budget is 300 requests per minute per session by default and uses the server's `API_RATE_LIMIT` setting. Guest invitation requests also use the existing 20-per-minute IP limit. Mobile throttling returns `429 too_many_requests` with `Retry-After`. The public unlock and submission limits continue to apply independently.

The catalog emits the affected accounts' new visibility and roles. When access ends, reconcile the returned removal mask and clear cached content for the removed pages. Sharing details and public-link settings are live reads. They are outside the catalog projection.
