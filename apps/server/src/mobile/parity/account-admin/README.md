# iPad account and administration

[Space administration and first run](../space-admin/README.md) covers onboarding, bootstrap and the setup assistant.

The HTTP methods below are explicit. The [server-wide route inventory](routes.md) covers the other API methods, including browser HEAD responses and aliases. Account routes act on the signed-in account. Instance administrators have the same role as on the web. Space owners gain no instance permissions. The step-up column describes the iPad contract. A dash means the route is outside that contract.

Exact email lookup is documented in the [sharing contract](../sharing/README.md).

| Method and route | Device | Required role or credential | Step-up | Online-only | Notes |
| --- | --- | --- | --- | --- | --- |
| `GET /api/auth/me` | Yes | Account | No | Yes | |
| `PATCH /api/auth/me` | Yes | Account | No | Mixed | Name, locale and date order. Locale and date order can be queued. Email and password changes are browser-only. |
| `PUT /api/auth/me/sidebar` | Yes | Account | No | No | |
| `POST /api/auth/me/avatar` | Yes | Account | No | Yes | |
| `DELETE /api/auth/me/avatar` | Yes | Account | No | Yes | |
| `DELETE /api/auth/me` | No | Account and password | — | — | Browser deletion. The device uses its own endpoint with the same safeguards. |
| `POST /api/auth/confirm-email` | No | Account and confirmation link | — | — | Browser flow. |
| `POST /api/auth/login` | No | Password | — | — | Browser flow. |
| `POST /api/auth/login/2fa` | No | Browser challenge and code | — | — | Browser flow. |
| `POST /api/auth/login/passkey/options` | No | Public | — | — | Browser flow. |
| `POST /api/auth/login/passkey` | No | Browser challenge and passkey | — | — | Browser flow. |
| `POST /api/auth/logout` | No | Browser cookie if present | — | — | A device revokes its own session. |
| `POST /api/auth/logout-everywhere` | Yes | Account | `account-security` | Yes | Ends this device too. |
| `POST /api/auth/forgot` | No | Public | — | — | Browser flow. |
| `GET /api/auth/reset/:token` | No | Reset link | — | — | Browser flow. |
| `POST /api/auth/reset` | No | Reset link | — | — | Browser flow. |
| `GET /api/auth/sso/start` | No | Public | — | — | Browser flow. |
| `GET /api/auth/sso/callback` | No | SSO browser challenge and IdP | — | — | A linking or address confirmation callback also requires the same browser session that started it. |
| `GET /api/auth/sso/link` | No | Browser cookie | — | — | Reads the signed-in account's own link status and any review for this session. |
| `HEAD /api/auth/sso/link` | No | Browser cookie | — | — | Uses the same admission as GET and returns no body. |
| `POST /api/auth/sso/link/start` | No | Local browser cookie and password | — | — | Requires the account's second factor if enabled. Starts fresh provider authentication. |
| `POST /api/auth/sso/link/confirm` | No | Local browser cookie and link review | — | — | Requires the originating session's unexpired review. |
| `GET /api/auth/sso/mailbox` | No | Browser cookie | — | — | Whether the signed-in account, which has an SSO identity, still has to prove its mailbox. A device opens `/account/profile?confirmMailbox=1` in the browser instead. |
| `POST /api/auth/sso/mailbox/start` | No | Browser cookie of an account with an SSO identity | — | — | Starts fresh provider authentication, after which a confirmation link goes to the account's current address. |
| `GET /api/auth/passkeys` | Yes | Account | No | Yes | |
| `POST /api/auth/passkeys/options` | Yes | Account | `account-security` | Yes | The device sends no password. |
| `POST /api/auth/passkeys` | Yes | Account | `account-security` | Yes | |
| `PATCH /api/auth/passkeys/:id` | Yes | Account | `account-security` | Yes | Only an owned passkey. |
| `DELETE /api/auth/passkeys/:id` | Yes | Account | `account-security` | Yes | Only an owned passkey. |
| `GET /api/auth/2fa` | Yes | Account | No | Yes | Status only. |
| `POST /api/auth/2fa/setup` | Yes | Account | `account-security` | Yes | The device sends no password. |
| `POST /api/auth/2fa/enable` | Yes | Account | `account-security` | Yes | |
| `POST /api/auth/2fa/disable` | Yes | Account | `account-security` | Yes | The device sends no password. |
| `POST /api/auth/2fa/recovery-codes` | Yes | Account | `account-security` | Yes | The device sends no password. |
| `GET /api/account/email` | Yes | Account | No | Yes | |
| `PUT /api/account/email` | Yes | Account | No | No | Notification preferences. |
| `GET /api/tokens` | Yes | Member or administrator | No | Yes | Lists owned API tokens and OAuth connections. |
| `GET /api/tokens/activity` | Yes | Member or administrator | No | Yes | |
| `POST /api/tokens` | Yes | Member or administrator | `account-security` | Yes | |
| `DELETE /api/tokens/:id` | Yes | Member or administrator | `account-security` | Yes | Revokes an owned API token or OAuth connection. |
| `GET /api/oauth/clients/:id` | No | Account | — | — | Browser consent. |
| `POST /api/oauth/authorize` | Yes | Member or administrator | `account-security` | Yes | Approves a registered agent connection for this account. The agent exchanges its own code. |
| `OPTIONS /api/oauth/*` | No | Public | — | — | OAuth preflight. |
| `POST /api/oauth/register` | No | Public client | — | — | OAuth protocol. |
| `POST /api/oauth/token` | No | OAuth grant | — | — | OAuth protocol. |
| `POST /api/oauth/revoke` | No | OAuth token | — | — | OAuth protocol. |
| `OPTIONS /mcp` | No | Public | — | — | MCP transport. |
| `GET /mcp` | No | None | — | — | MCP transport. |
| `POST /mcp` | No | Agent token | — | — | MCP transport. |
| `DELETE /mcp` | No | None | — | — | MCP transport. |
| `GET /api/mobile/v1/sessions` | Yes | Account | No | Yes | The device sees only iPad sessions. Existing admission. Browser sessions are listed by `GET /api/mobile/v1/account/browser-sessions`. |
| `GET /api/mobile/v1/sessions/current` | Yes | Device | No | Yes | Existing admission. |
| `DELETE /api/mobile/v1/sessions/:id` | Yes | Account | `account-security` | Yes | Only owned sessions. Revoking the current device needs no step-up. |
| `POST /api/mobile/v1/sessions/authorize` | No | Browser cookie | — | — | Browser sign-in approval. |
| `POST /api/mobile/v1/sessions/password` | No | Password | — | — | The app's own sign-in form. Issues a device session or a two-factor challenge. |
| `POST /api/mobile/v1/sessions/password/two-factor` | No | Password challenge and code | — | — | Second step of the app's own sign-in form. |
| `DELETE /api/mobile/v1/account` | Yes | Device | `account-deletion` | Yes | Uses the same deletion service as the browser. Success includes `purgeLocalData: true`. A `sole_owner` refusal includes the blocking `spaces` as `{ id, name }` entries. The list is empty when the person is a team's only owner. The app then shows the message, which names the teams and says to ask an administrator. |
| `GET /api/mobile/v1/account/preferences` | Yes | Device | No | Yes | Returns revision bases for the caller. |
| `GET /api/mobile/v1/account/capture-target` | Yes | Device | No | Yes | Reads the capture destination and database presets. |
| `PUT /api/mobile/v1/account/capture-target` | Yes | Device | No | Yes | Saves the capture destination. |
| `POST /api/mobile/v1/account/step-up/start` | Yes | Device | No | Yes | Starts the browser ceremony. |
| `POST /api/mobile/v1/account/step-up/exchange` | Yes | Device | No | Yes | Exchanges the bound code. |
| `GET /api/mobile/v1/account/browser-sessions` | Yes | Device | No | Yes | The account's browser sessions with the times the web shows and a stable `id`. See [Sessions](#sessions). |
| `DELETE /api/mobile/v1/account/browser-sessions/:id` | Yes | Device | `account-security` | Yes | Ends one of the account's own browser sessions. |
| `POST /api/mobile/v1/account/end-other-sessions` | Yes | Device | `account-security` | Yes | Ends every browser session and every other device session of the account. The calling device stays signed in. |
| `POST /api/mobile/v1/account/step-up/browser` | No | Browser flow and fresh cookie for approval | — | — | Browser ceremony only. |
| `GET /api/invitations/:token` | No | Invitation link | — | — | Browser enrollment. |
| `POST /api/invitations/:token/accept` | No | Invitation link | — | — | Browser enrollment. |
| `GET /api/users` | No | Account | — | — | Directory. |
| `GET /api/users/:id/avatar` | Yes | Account | No | Yes | The device can read its own profile picture. |
| `GET /api/me/reader-settings` | No | Account | — | — | The iPad reads reader settings as preference fields from `GET /api/mobile/v1/account/preferences`. |
| `PUT /api/me/reader-settings` | No | Account | — | — | The iPad changes reader settings with the queued `preferences.set` command. A browser change advances the clock of each setting it changes. |
| `POST /api/workspaces/order` | No | Account | — | — | Space ordering belongs to the catalog. |
| `GET /api/capture/target` | No | Member or administrator | — | — | Browser capture settings. |
| `PUT /api/capture/target` | No | Member or administrator | — | — | Browser capture settings. |
| `GET /api/inbox/target` | No | Member or administrator | — | — | Legacy browser capture settings alias. |
| `PUT /api/inbox/target` | No | Member or administrator | — | — | Legacy browser capture settings alias. |
| `GET /api/whats-new` | No | Account | — | — | Web release notes. |
| `POST /api/whats-new/seen` | No | Account | — | — | Web release notes. |
| `GET /api/branding` | Yes | Public | No | Yes | Existing public handler. |
| `GET /api/branding/logo` | Yes | Public | No | Yes | Existing public handler. |
| `POST /api/admin/branding/logo` | Yes | Administrator | `administration-settings` | Yes | |
| `DELETE /api/admin/branding/logo` | Yes | Administrator | `administration-settings` | Yes | |
| `GET /api/admin/users` | Yes | Administrator | No | Yes | Public account summaries. |
| `GET /api/admin/guests` | Yes | Administrator | No | Yes | Guest summaries and page grants. |
| `PATCH /api/admin/users/:id` | Yes | Administrator | `administration-users` | Yes | Can promote another account to administrator or disable an account. Email changes are browser-only. |
| `GET /api/admin/users/:id/deletion` | No | Administrator | — | — | Browser confirmation: what goes with the account and which teams need a decision. |
| `DELETE /api/admin/users/:id` | No | Administrator | — | — | Browser deletion of someone else's account. Uses the same deletion service. |
| `DELETE /api/admin/users/:id/2fa` | Yes | Administrator | `operator-request` | Yes | Names the other account and clears both its authenticator and recovery codes. Use account security for your own two-factor. Replay refused. Check the account's status with its owner. |
| `GET /api/admin/invitations` | Yes | Administrator | No | Yes | |
| `POST /api/admin/invitations` | Yes | Administrator | `administration-users` | Yes | Can issue a member or administrator invitation. The link is valid for seven days and returned once. |
| `DELETE /api/admin/invitations/:id` | Yes | Administrator | `administration-users` | Yes | |
| `GET /api/admin/cover-search` | Yes | Administrator | `operator-request` | Yes | Returns redacted provider settings. Replay refused. Request a fresh approval to read again. |
| `PUT /api/admin/cover-search` | Yes | Administrator | `operator-request` | Yes | Names the provider and whether its key is being replaced or removed. Replay refused. Re-read the redacted cover settings. |
| `GET /api/admin/settings` | Yes | Administrator | No | Yes | |
| `PUT /api/admin/settings` | Yes | Administrator | `administration-settings` | Yes | Accepts every instance setting the web form does. Can turn off guests, which signs out guest browsers and revokes guest iPad sessions. Can allow button webhooks to reach private networks and shorten audit retention. Can also change the instance name, the external video origins that pages may embed, and whether setup is still pending. |
| `POST /api/admin/settings/revoke-device-sessions` | Yes | Administrator | `operator-request` | Yes | Ends all iPad sessions, including the caller, and cancels outstanding sign-in approvals. Replay refused. Sign in again to check session state. |
| `GET /api/admin/backup` | Yes | Administrator | `operator-request` | Yes | Streams a sensitive ZIP to the device and audits its session. Replay refused. A new download needs fresh approval. |
| `GET /api/admin/backups/schedule` | Yes | Administrator | No | Yes | Redacted schedule. |
| `PUT /api/admin/backups/schedule` | Yes | Administrator | `operator-request` | Yes | Names the destination, schedule and retention. A WebDAV destination with another URL or username than the saved one, or without a saved password, needs the password in `body`: without it, the step-up start answers `400 password_required`. Replay refused. Re-read the schedule. |
| `DELETE /api/admin/backups/schedule` | Yes | Administrator | `administration-settings` | Yes | Stops scheduled backups. |
| `POST /api/admin/backups/run` | Yes | Administrator | `operator-request` | Yes | Names and binds the saved destination. Replay refused. Re-read the schedule for the last run before trying again. |
| `GET /api/admin/mail` | Yes | Administrator | No | Yes | Redacted SMTP settings. |
| `PUT /api/admin/mail` | Yes | Administrator | `operator-request` | Yes | Names the relay or service and sender address. Changing the SMTP host, port, security or user needs the password in `body`: without it, the step-up start answers `400 invalid_input`. Replay refused. Re-read the redacted mail settings. |
| `DELETE /api/admin/mail` | Yes | Administrator | `administration-settings` | Yes | Turns off mail. |
| `POST /api/admin/mail/test` | Yes | Administrator | `administration-settings` | Yes | Sends the existing test message to the administrator, or to an address given in `to`, as on the web. Limited to 10 a minute. |
| `GET /api/admin/sso` | Yes | Administrator | No | Yes | Redacted SSO settings. |
| `PUT /api/admin/sso` | Yes | Administrator | `operator-request` | Yes | Names the issuer and describes account eligibility. Replay refused. Re-read the redacted SSO settings. |
| `DELETE /api/admin/sso` | Yes | Administrator | `operator-request` | Yes | Names the provider being disconnected. Replay refused. Re-read the redacted SSO settings. |
| `POST /api/admin/sso/scim-token` | Yes | Administrator | `operator-request` | Yes | Replaces the provisioning token. The response field `token` is show-once. Replay refused. Re-read provisioning status, then approve a new rotation if the token was lost. |
| `DELETE /api/admin/sso/scim-token` | Yes | Administrator | `operator-request` | Yes | Revokes the provisioning token. Replay refused. Re-read provisioning status. |
| `GET /api/scim/v2/ServiceProviderConfig` | No | SCIM token | — | — | Provisioning protocol. |
| `GET /api/scim/v2/Users` | No | SCIM token | — | — | Provisioning protocol. |
| `POST /api/scim/v2/Users` | No | SCIM token | — | — | Provisioning protocol. |
| `GET /api/scim/v2/Users/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `PUT /api/scim/v2/Users/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `PATCH /api/scim/v2/Users/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `DELETE /api/scim/v2/Users/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `GET /api/scim/v2/Groups` | No | SCIM token | — | — | Provisioning protocol. |
| `POST /api/scim/v2/Groups` | No | SCIM token | — | — | Provisioning protocol. |
| `GET /api/scim/v2/Groups/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `PUT /api/scim/v2/Groups/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `PATCH /api/scim/v2/Groups/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `DELETE /api/scim/v2/Groups/:id` | No | SCIM token | — | — | Provisioning protocol. |
| `GET /api/admin/audit` | Yes | Administrator | No | Yes | |
| `GET /api/admin/audit/actors` | Yes | Administrator | No | Yes | |
| `GET /api/admin/audit/export` | Yes | Administrator | No | Yes | |
| `GET /api/admin/plugins` | Yes | Administrator | No | Yes | Plugin passwords are masked. |
| `PATCH /api/admin/plugins/:id` | Yes | Administrator | `administration-settings` | Yes | A toggle alone uses the class grant. A request containing `values` uses `operator-request`. The confirmation names the plugin and settings. Replay of a settings write is refused. Re-read the masked plugin summary. |
| `GET /api/plugins` | No | Public | — | — | Browser plugins. |
| `GET /api/plugins/accounts` | Yes | Account | No | Yes | Owned external plugin connections. |
| `DELETE /api/plugins/accounts/:id` | Yes | Account | `account-security` | Yes | Disconnects only the caller's connection. |
| `GET /api/plugins/:id/client.js` | No | Public | — | — | Browser plugins. |
| `GET /api/plugins/:id/assets/*` | No | Public | — | — | Browser plugins. |
| `ALL /api/plugins/:id/*` | No | Plugin policy | — | — | Browser plugin handlers. |
| `GET /api/admin/update` | Yes | Administrator | No | Yes | |
| `POST /api/admin/update/check` | Yes | Administrator | `administration-settings` | Yes | |
| `POST /api/admin/update/dismiss` | Yes | Administrator | `administration-settings` | Yes | |
| `GET /api/admin/groups` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |
| `POST /api/admin/groups` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |
| `PATCH /api/admin/groups/:id` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |
| `DELETE /api/admin/groups/:id` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |
| `PUT /api/admin/groups/:id/members` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |
| `DELETE /api/admin/groups/:id/members/:userId` | No | Administrator | — | — | Group administration remains in the browser. See the scope decision below. |

## Operator controls outside device scope

| Family | Device policy |
| --- | --- |
| Mail | The new relay can redirect account recovery and email changes. The browser names the relay, sender and account and states what happens to the password or API key. |
| Single sign-on | Changing providers can change how linked accounts sign in. The browser names the issuer, application, sign-in policy and session limits or the provider being disconnected. |
| SCIM provisioning | An administrator can create or revoke the long-lived instance-wide credential with a one-request grant. The API returns a new token once, with `Cache-Control: no-store` and `Nibloft-Show-Once: token`. The app displays it once and keeps it out of persisted state, telemetry and receipts. Provisioning endpoints require the provisioning client's credential. OAuth protocol endpoints keep their existing client policies. |
| SCIM token handling | The token is long-lived and equivalent to administrator access for account and group provisioning. Show the token once and never store it in the app. |
| Backups | Schedule changes and a manual run name the folder or WebDAV destination. A change to the saved destination or credentials requires a new approval for a run. Archives omit pending one-request approvals so a restore cannot reintroduce a spent grant. Device download uses the web's streaming ZIP attachment with `Cache-Control: no-store` and records the device session in the export audit entry before sending the archive. The app streams it to a file chosen by the administrator. Restoring requires replacing files in the server's data directory while the server is stopped. There is no restore API. |
| Another account's two-factor | The browser names the affected account and shows its email and user ID. A device uses the existing account-security routes for its own two-factor. |
| Ending device sessions | The existing instance-wide action ends every device session, including the calling iPad. Its browser confirmation names that scope. |
| Plugins | Saving settings requires approval for the named installed plugin. The browser shows non-secret values and describes credentials as replaced, kept or removed. Existing toggle-only requests retain their class grant. Settings responses mask password fields. Plugin web handlers stay browser-only because plugin code defines their routes, side effects and authorization. |
| Cover library | The browser confirms the read or names the provider key operations on update. Reads and writes return only redacted settings. |
| Setup assistant | S16 admits setup status and completion. See the [space administration and setup contract](../space-admin/README.md). |
| Group administration | Current group membership and deletion workflows can change access across all spaces and pages shared with the group. The browser remains the management surface until device group administration can show the affected grants. Devices can list groups for existing sharing workflows. |

All one-request operations are online-only. The SCIM creation response is the only show-once value in these operations. The device never retries an approved request automatically after a lost response.

## Step-up

A sensitive request without a grant for its class gets HTTP 403 with `error: "step_up_required"` and the required `actionClass`. Use that class when starting the flow. Grants for other classes produce the same response.

1. Choose a redirect from discovery. Send `actionClass`, `redirectUri`, a fresh `state`, `codeChallengeMethod: "S256"` and the S256 `codeChallenge` to the start endpoint. Keep a fresh verifier in the app.
2. Open the returned `authorizationUrl` in the system browser. The browser shows the device name recorded at sign-in and the action class. Approve asks the user to sign in again using a password and configured second factor, a passkey, or the configured identity provider. SSO requests immediate authentication and verifies the returned `auth_time` claim with the same 60-second clock tolerance as the ID token. The tolerance is measured from the moment the browser starts the SSO sign-in, so an authentication at the identity provider up to 60 seconds before that moment counts as fresh. A browser cookie that existed before the flow cannot approve it. Cancel ends the flow and returns `error: "step_up_declined"` to the app.
3. Check both `iss` and `state` on the callback. Send `code`, `codeVerifier` and the identical `redirectUri` to the exchange endpoint using the device bearer. Keep the returned `expiresAt` and retry the original action.
4. The grant belongs to the account, device session, and action class that started the flow. It has no separate bearer token. A successful exchange consumes the code. Ending the device session deletes its flows and grants, including on refresh token reuse.

The flow and grant share a five-minute deadline from the start request. This gives the user time to complete a second factor and keeps the window for sensitive changes short. Starting a new flow replaces the unfinished flow for that device. A normal access-token rotation keeps the existing grant until its deadline.

`operator-request` is a one-request grant for administrators. Start the same ceremony with `actionClass: "operator-request"` and a `request` object containing `route` (the exact method and route template from the table), `targetId` for routes containing `:id`, and `body` when the action will send JSON. The server validates the proposal, computes its effect, and returns it with the authorization URL. The system browser first displays the device name and effect, then keeps that effect visible on the existing sign-in page. Updates to mail, single sign-on, backup schedules and plugin settings bind existing configuration as well as the submitted values. A saved credential change requires a new approval. A class grant cannot authorize these requests.

Retry the same method, route, target and JSON value after exchanging the callback. Follow the same convention for absent bodies, empty objects and null. Object key order and JSON whitespace are immaterial. The grant stores a server-keyed digest and binds the active account and device session. Requests with another method, route, target, query, or body cannot consume it. A match consumes the grant before execution, even if the existing handler then fails. Only one exchanged one-request grant can be outstanding per device. Losing the administrator role, disabling the account or ending the device session invalidates approval. Relay and service secrets stay out of the effect, receipt and audit record. Device proposals for an issuer or WebDAV destination require HTTP(S) URLs without embedded credentials, query strings or fragments.

Discovery at `GET /api/mobile/discovery` advertises `operatorAdmission.requestStepUp: 1` and the flags under `operatorAdmission.families`. A missing extension, version or family flag means the device should offer management in the browser. Older apps keep using their supported routes and step-up classes. Backup restore is explicitly false.

The browser needs an exact callback from the same allowlist as iPad sign-in. Only HTTPS callbacks are accepted by default. Set `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true` to enable configured custom schemes. Keep the browser URL, callback code, and verifier out of logs. API tokens, TOTP secrets, recovery codes, and invitation links are returned only in the online response. The app should show them once. Command receipts and logs omit those values.

The device receives a reduced account summary from the user and guest administration routes. It omits per-account authentication and preference settings. The device's audit log, actor list, and CSV omit authentication and account credential events. Membership changes retain their existing audit entries and safeguards. Changing a member's enabled state can end their sessions as part of the existing offboarding action.

## Sessions

Discovery advertises `operations.accountAdmin.otherSessions: true` for the three routes below. Without the flag, the app sends people to the web's security page for browser sessions.

- `GET /api/mobile/v1/account/browser-sessions` returns `{ browserSessions: [{ id, createdAt, expiresAt }] }`, oldest first. It lists the same live sessions as the web's account page, with the same sign-in and end times. Browser sessions record nothing else: no name, address or last use. The `id` is a keyed digest of the stored session digest, stable for the life of the session. It cannot be used to find or present the session anywhere else. Cookies and stored digests never appear.
- `DELETE /api/mobile/v1/account/browser-sessions/:id` ends that browser session and closes its live editing connections. This one goes beyond the web: the web's account page lists browser sessions but can only sign out everywhere. The route guard matches the ID against the caller's own live sessions only, before step-up. An unknown, expired, already ended or another account's ID gets the same `404`. Success is `204`.
- `POST /api/mobile/v1/account/end-other-sessions` takes an empty JSON object or no body. It does what the web's sign-out everywhere does, except for the calling device session: every browser session ends, every other device session is revoked with the reason `signed_out_everywhere`, and pending two-factor sign-ins and unexchanged device approvals are discarded. Personal API tokens and agent connections stay, as on the web, where they are revoked one by one. The response is `{ ok: true, ended: { browserSessions, deviceSessions } }`. `browserSessions` counts the live sessions only, the ones the list showed; expired rows not yet purged are removed too but not counted. Repeating it is harmless.

The two writes need an `account-security` grant for the calling device session, are online-only and write one `auth.logout` audit entry each. Browser cookies, personal API tokens and agent tokens get `401 unauthorized` on all three. Guests can use them, as they can use the web's sign-out everywhere. The existing `POST /api/auth/logout-everywhere` still ends the calling device too.

## Queued preferences

Read the preference revisions from `GET /api/mobile/v1/account/preferences`. Its target ID is `preferences`. Send `preferences.set` to the existing command endpoint with one signed base for each field supplied.

| Payload member | Field revision |
| --- | --- |
| `locale` | `locale` |
| `dateOrder` | `dateOrder` |
| `sidebarHidden` | `sidebarHidden` |
| Each kind of e-mail under `email` | `email.assigned`, `email.mentions`, `email.replies`, `email.watched`, or `email.reminders` |
| Each reason to watch by oneself under `watch` | `watch.created`, `watch.assigned`, `watch.commented`, or `watch.mentioned` |
| `reader.defaultZoom`, `reader.quoteTarget`, `reader.dimPagesInDarkMode`, `reader.showOthersAnnotations`, `reader.defaultColor` | The same name |
| Each color label under `reader.colorLabels` | `reader.colorLabels.<color>`, one field per color |

Reader settings are advertised by `operations.accountAdmin.readerPreferences: true`. Their field values are what the account stored, or `null` when it never chose one; the reader then uses its default, with color labels in the reader's language. Only the known settings can be sent. Settings that newer browser clients store stay as they are. The theme stays on each device.

`preferences.set` takes an optional `exactBases: true`. With it, an out-of-date base is a conflict instead of being settled by the edit's time. The iPad sets it only when it carries over reader settings it kept on its own, so a carried value fills only a setting the account never chose, even if someone chose one moments before the carried edit was made. Ordinary edits keep the time rule.

The command uses the same signed bases, replay receipts, and field comparison as page and row commands. Concurrent writes to different preferences merge. A browser write to the same preference advances that field's clock. Account and credential actions have no command type.
