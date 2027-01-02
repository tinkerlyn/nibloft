# Space administration and first run (S16)

Enable the routes under their `operations.spaceAdmin` discovery flags. Signed-in clients use their device access token. Shared HTTP handlers check the current workspace or instance role. Bootstrap uses the existing setup route and its unauthenticated first-account check.

| Method | Route | Credential | Discovery flag |
| --- | --- | --- | --- |
| POST | `/api/workspaces` | Device | `spaces` |
| POST | `/api/teams/:teamId/workspaces` | Device | Successful team discovery probe |
| PATCH | `/api/workspaces/:id` | Device | `spaces` |
| DELETE | `/api/workspaces/:id` | Device | `spaces` |
| GET | `/api/workspaces/:id/members` | Device | `membership` |
| GET | `/api/workspaces/:id/member-lookup` | Device | `memberLookup` |
| PUT | `/api/workspaces/:id/members` | Device | `membership` |
| DELETE | `/api/workspaces/:id/members/:userId` | Device | `membership` |
| GET | `/api/groups` | Device | `membership` or `sharing.grants` |
| PUT | `/api/workspaces/:id/groups` | Device | `membership` |
| DELETE | `/api/workspaces/:id/groups/:groupId` | Device | `membership` |
| GET | `/api/workspaces/:id/features` | Device | `features` |
| PATCH | `/api/workspaces/:id/features/:feature` | Device | `features` |
| GET | `/api/onboarding` | Device | `tour` |
| POST | `/api/onboarding/tour/done` | Device | `tour` |
| GET, HEAD | `/api/setup` | Public | `bootstrap` |
| POST | `/api/setup` | Setup attempt | `bootstrap` |
| GET | `/api/admin/setup` | Device | `setupAssistant` |
| POST | `/api/admin/setup/done` | Device | `setupAssistant` |

Space creation takes `{ name }` and returns `{ workspace }`. Send `{ name?, icon? }` to change a space's identity. Use null to clear the icon. Deleting a shared space cascades to its pages. The member list returns `{ members, groups }`, including direct membership roles and workspace group grants. The group picker uses the browser's group list.

A shared space owner with a device session can use `?email=…` on member lookup. It returns one `{ user: { id, name, email, avatarUrl } }` or `404 unknown_person`. Browser cookies and API tokens receive `401 unauthorized`. As in the browser picker, an active account qualifies if the picker directory shows it to the caller or if its exact address is verified. Guest accounts cannot become workspace members. The space lookup and `GET /api/users/lookup` share a limit of 20 exact-address lookups per minute per IP. The user lookup also counts requests from valid device sessions that are later refused by role checks.

Send `{ userId, role }` or `{ groupId, role }` to set the corresponding grant. Group roles are viewer, commenter and editor. Supply `expectedRole` on grant changes or in a JSON body on grant deletion. Omit it to write against the current state, or pass null to expect no direct grant. A mismatch returns `409 sharing_role_conflict` with `currentRole`. Leaving removes your direct membership. Any remaining group access stays in effect.

A space's owners read its features with `GET …/features` and switch one with `PATCH …/features/:feature`, `{ enabled?, values? }`; both answer `{ features }`, and anybody else gets the `404 not_found` of a space that doesn't exist. A switch says what it is to be, so sending it again changes nothing more: it takes no `Idempotency-Key` and leaves no receipt. Which features are on comes to every member with the personal stream ([`spaceFeatures`](../../personal/README.md)).

## Device writes

Send the current catalog incarnation as `X-Nibloft-Generation` and a lowercase UUIDv7 as `Idempotency-Key`. Retry with the same account, generation, key, method, route and payload. The server returns the original success or service refusal. Changes and audits commit together with the receipt. Replay works from any active device of the same account, including after a space is deleted or the account leaves it. A changed request under the same key returns `409 idempotency_key_reused`.

When a creation replay finds that the account has lost all access to the space, it returns `200` with `{ workspace: { id }, accessLost: true }`. Treat the creation as committed, clear the pending retry and refresh the space list. A replay while the account still has a direct or group role returns the original response.

[Team workspace creation](../../../../../../docs/API.md#team-workspaces) uses the same write headers and receipts.
It returns `404 not_found` on a successful creation replay if the workspace is no longer available to the caller.

The S15 encrypted reply and keyed fingerprint format protects receipts at rest. The S06 window retains receipts for 30 days and accepts a client clock up to five minutes ahead. The limits are 1,024 outstanding receipts per originating device and 4,096 per account. At the limit, a new key returns `429` with `Retry-After` and an existing receipt can still be replayed. Device revocation prevents further use of that device's credentials. Its receipts stay available to the account until expiration or account deletion.

The tour state includes `tour`, `setup` and `demoPageId`. The instance setup assistant is available only to administrators. The completion routes return `{ ok: true }`. Controls for archiving and inviting people to a specific space have no browser equivalent.

## First administrator

Device bootstrap is enabled by default where device sign-in is available. Set `MOBILE_BOOTSTRAP=false` to turn it off. Discovery then reports `spaceAdmin.bootstrap: false`, and device setup attempts receive `404 not_found`. Browser setup and regular device sign-in remain available.

Before signing in, check that discovery advertises `spaceAdmin.bootstrap: true` and that the browser's `GET /api/setup` response has `needsSetup: true`. To create the account and sign in the device in one transaction, post the browser's setup fields and `device: { deviceName, platform?, appVersion? }` as JSON to `/api/setup`. Send `X-Nibloft-Setup: device`, a lowercase UUIDv7 as `Idempotency-Key` and 32 cryptographically random bytes encoded as unpadded base64url in `X-Nibloft-Setup-Proof`. Keep that proof private and reuse the exact request after a lost reply. The credentials are the same kind that OAuth issues. The reply returns `user`, `access_token`, `token_type`, `expires_in` and `refresh_token` with `Cache-Control: no-store`. Use the usual device refresh flow afterward.

Browser and device attempts share the same 10-per-minute IP limit, origin check and transaction-time account check. A permanent latch limits native bootstrap to the initial setup. Discovery reports `bootstrap: false` after initial setup, including after the last account is deleted. The existing browser setup flow remains available on the empty instance. One encrypted bootstrap reply can be recovered for five minutes by its original proof and key, provided the restore generation and original administrator device session still match and the session has not rotated. The receipt excludes the password from its fingerprint. Replay checks it against the account’s existing password verifier and returns `409 idempotency_key_reused` if it differs. After five minutes, the server clears the encrypted reply and its fingerprints while preserving the latch. Sign in through the standard device flow after the window closes. Before the account is created, the tour, setup assistant and workspace routes still require authentication.
