# iPad account and administration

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
| `GET /api/auth/sso/callback` | No | SSO browser challenge and IdP | — | — | Browser flow. |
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
| `GET /api/mobile/v1/sessions` | Yes | Account | No | Yes | The device sees only iPad sessions. Existing admission. |
| `GET /api/mobile/v1/sessions/current` | Yes | Device | No | Yes | Existing admission. |
| `DELETE /api/mobile/v1/sessions/:id` | Yes | Account | `account-security` | Yes | Only owned sessions. Revoking the current device needs no step-up. |
| `POST /api/mobile/v1/sessions/authorize` | No | Browser cookie | — | — | Browser sign-in approval. |
| `DELETE /api/mobile/v1/account` | Yes | Device | `account-deletion` | Yes | Uses the same deletion service as the browser. Success includes `purgeLocalData: true`. A `sole_owner` refusal includes the blocking `spaces` as `{ id, name }` entries. |
| `GET /api/mobile/v1/account/preferences` | Yes | Device | No | Yes | Returns revision bases for the caller. |
| `POST /api/mobile/v1/account/step-up/start` | Yes | Device | No | Yes | Starts the browser ceremony. |
| `POST /api/mobile/v1/account/step-up/exchange` | Yes | Device | No | Yes | Exchanges the bound code. |
| `POST /api/mobile/v1/account/step-up/browser` | No | Browser flow and fresh cookie for approval | — | — | Browser ceremony only. |
| `GET /api/setup` | No | Public | — | — | Instance bootstrap. |
| `POST /api/setup` | No | Uninitialized instance | — | — | Instance bootstrap. |
| `GET /api/onboarding` | No | Account | — | — | Web onboarding. |
| `POST /api/onboarding/tour/done` | No | Account | — | — | Web onboarding. |
| `GET /api/invitations/:token` | No | Invitation link | — | — | Browser enrollment. |
| `POST /api/invitations/:token/accept` | No | Invitation link | — | — | Browser enrollment. |
| `GET /api/users` | No | Account | — | — | Directory. |
| `GET /api/users/:id/avatar` | Yes | Account | No | Yes | The device can read its own profile picture. |
| `GET /api/me/reader-settings` | No | Account | — | — | Reader settings belong to annotations. |
| `PUT /api/me/reader-settings` | No | Account | — | — | Reader settings belong to annotations. |
| `POST /api/workspaces/order` | No | Account | — | — | Space ordering belongs to the catalog. |
| `GET /api/inbox/target` | No | Member or administrator | — | — | Capture settings belong to personal actions. |
| `PUT /api/inbox/target` | No | Member or administrator | — | — | Capture settings belong to personal actions. |
| `GET /api/whats-new` | No | Account | — | — | Web release notes. |
| `POST /api/whats-new/seen` | No | Account | — | — | Web release notes. |
| `GET /api/branding` | Yes | Public | No | Yes | Existing public handler. |
| `GET /api/branding/logo` | Yes | Public | No | Yes | Existing public handler. |
| `POST /api/admin/branding/logo` | Yes | Administrator | `administration-settings` | Yes | |
| `DELETE /api/admin/branding/logo` | Yes | Administrator | `administration-settings` | Yes | |
| `GET /api/admin/users` | Yes | Administrator | No | Yes | Public account summaries. |
| `GET /api/admin/guests` | Yes | Administrator | No | Yes | Guest summaries and page grants. |
| `PATCH /api/admin/users/:id` | Yes | Administrator | `administration-users` | Yes | Can promote another account to administrator or disable an account. Email changes are browser-only. |
| `DELETE /api/admin/users/:id/2fa` | No | Administrator | — | — | Changes another account's credentials. |
| `GET /api/admin/invitations` | Yes | Administrator | No | Yes | |
| `POST /api/admin/invitations` | Yes | Administrator | `administration-users` | Yes | Can issue a member or administrator invitation. The link is valid for seven days and returned once. |
| `DELETE /api/admin/invitations/:id` | Yes | Administrator | `administration-users` | Yes | |
| `GET /api/admin/cover-search` | No | Administrator | — | — | Browser cover library settings. |
| `PUT /api/admin/cover-search` | No | Administrator | — | — | Changes the browser cover library credentials. |
| `GET /api/admin/settings` | Yes | Administrator | No | Yes | |
| `PUT /api/admin/settings` | Yes | Administrator | `administration-settings` | Yes | Accepts every instance setting the web form does. Can turn off guests, which signs out guest browsers and revokes guest iPad sessions. Can allow button webhooks to reach private networks and shorten audit retention. Can also change the instance name, the external video origins that pages may embed, and whether setup is still pending. |
| `POST /api/admin/settings/revoke-device-sessions` | No | Administrator | — | — | Ends other accounts' credentials. |
| `GET /api/admin/backup` | No | Administrator | — | — | Contains credentials and private files. Restore uses server files. |
| `GET /api/admin/backups/schedule` | Yes | Administrator | No | Yes | Redacted schedule. |
| `PUT /api/admin/backups/schedule` | No | Administrator | — | — | Can redirect credential-bearing backups. |
| `DELETE /api/admin/backups/schedule` | Yes | Administrator | `administration-settings` | Yes | Stops scheduled backups. |
| `POST /api/admin/backups/run` | No | Administrator | — | — | Transfers a credential-bearing backup. |
| `GET /api/admin/mail` | Yes | Administrator | No | Yes | Redacted SMTP settings. |
| `PUT /api/admin/mail` | No | Administrator | — | — | Can redirect account recovery mail. |
| `DELETE /api/admin/mail` | Yes | Administrator | `administration-settings` | Yes | Turns off mail. |
| `POST /api/admin/mail/test` | Yes | Administrator | `administration-settings` | Yes | Sends the existing test message to the administrator, or to an address given in `to`, as on the web. Limited to 10 a minute. |
| `GET /api/admin/sso` | Yes | Administrator | No | Yes | Redacted SSO settings. |
| `PUT /api/admin/sso` | No | Administrator | — | — | Can replace the source of other accounts' credentials. |
| `DELETE /api/admin/sso` | No | Administrator | — | — | Changes how other accounts authenticate. |
| `POST /api/admin/sso/scim-token` | No | Administrator | — | — | Persistent instance-wide provisioning credential. See the table below. |
| `DELETE /api/admin/sso/scim-token` | No | Administrator | — | — | Persistent instance-wide provisioning credential. See the table below. |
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
| `PATCH /api/admin/plugins/:id` | Yes | Administrator | `administration-settings` | Yes | Toggles installed plugins. Can only edit plugin settings on the web. |
| `GET /api/plugins` | No | Public | — | — | Browser plugins. |
| `GET /api/plugins/accounts` | Yes | Account | No | Yes | Owned external plugin connections. |
| `DELETE /api/plugins/accounts/:id` | Yes | Account | `account-security` | Yes | Disconnects only the caller's connection. |
| `GET /api/plugins/:id/client.js` | No | Public | — | — | Browser plugins. |
| `GET /api/plugins/:id/assets/*` | No | Public | — | — | Browser plugins. |
| `ALL /api/plugins/:id/*` | No | Plugin policy | — | — | Browser plugin handlers. |
| `GET /api/admin/update` | Yes | Administrator | No | Yes | |
| `POST /api/admin/update/check` | Yes | Administrator | `administration-settings` | Yes | |
| `POST /api/admin/update/dismiss` | Yes | Administrator | `administration-settings` | Yes | |
| `GET /api/admin/setup` | No | Administrator | — | — | Web setup assistant. |
| `POST /api/admin/setup/done` | No | Administrator | — | — | Web setup assistant. |
| `GET /api/admin/groups` | No | Administrator | — | — | Group grants belong to sharing. |
| `POST /api/admin/groups` | No | Administrator | — | — | Group grants belong to sharing. |
| `PATCH /api/admin/groups/:id` | No | Administrator | — | — | Group grants belong to sharing. |
| `DELETE /api/admin/groups/:id` | No | Administrator | — | — | Group grants belong to sharing. |
| `PUT /api/admin/groups/:id/members` | No | Administrator | — | — | Group grants belong to sharing. |
| `DELETE /api/admin/groups/:id/members/:userId` | No | Administrator | — | — | Group grants belong to sharing. |

## Operator controls outside device scope

| Family | Reason |
| --- | --- |
| SMTP configuration | Replacing the relay can redirect account recovery and email changes. Devices can read the redacted settings, send a test, and turn off mail. |
| SSO configuration | Replacing or disconnecting the provider changes the sign-in authority for linked accounts. Devices can read the redacted settings. |
| SCIM provisioning | The token gives a long-lived provisioning client direct control of user and group records across the instance. Its replacement or removal can also interrupt directory sync. Administrator invitations are seven-day, single-redemption links for enrolling one account. |
| Backup and restore | Changing destinations or running, downloading, or restoring an archive moves credential-bearing data outside the device's account. Devices can see the redacted schedule and stop automatic backups. Restore is a server filesystem operation. |
| Plugin settings and web handlers | Settings can include instance service credentials, and plugin-specific web handlers have their own permissions. The device can read the masked operator summary and toggle an installed plugin. |

## Step-up

A sensitive request without a grant for its class gets HTTP 403 with `error: "step_up_required"` and the required `actionClass`. Use that class when starting the flow. Grants for other classes produce the same response.

1. Choose a redirect from discovery. Send `actionClass`, `redirectUri`, a fresh `state`, `codeChallengeMethod: "S256"` and the S256 `codeChallenge` to the start endpoint. Keep a fresh verifier in the app.
2. Open the returned `authorizationUrl` in the system browser. The browser shows the device name recorded at sign-in and the action class. Approve asks the user to sign in again using a password and configured second factor, a passkey, or the configured identity provider. SSO requests immediate authentication and verifies the returned `auth_time` claim with the same 60-second clock tolerance as the ID token. The tolerance is measured from the moment the browser starts the SSO sign-in, so an authentication at the identity provider up to 60 seconds before that moment counts as fresh. A browser cookie that existed before the flow cannot approve it. Cancel ends the flow and returns `error: "step_up_declined"` to the app.
3. Check both `iss` and `state` on the callback. Send `code`, `codeVerifier` and the identical `redirectUri` to the exchange endpoint using the device bearer. Keep the returned `expiresAt` and retry the original action.
4. The grant belongs to the account, device session, and action class that started the flow. It has no separate bearer token. A successful exchange consumes the code. Ending the device session deletes its flows and grants, including on refresh token reuse.

The flow and grant share a five-minute deadline from the start request. This gives the user time to complete a second factor and keeps the window for sensitive changes short. Starting a new flow replaces the unfinished flow for that device. A normal access-token rotation keeps the existing grant until its deadline.

The browser needs an exact callback from the same allowlist as iPad sign-in. Only HTTPS callbacks are accepted by default. Set `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true` to enable configured custom schemes. Keep the browser URL, callback code, and verifier out of logs. API tokens, TOTP secrets, recovery codes, and invitation links are returned only in the online response. The app should show them once. Command receipts and logs omit those values.

The device receives a reduced account summary from the user and guest administration routes. It omits per-account authentication and preference settings. The device's audit log, actor list, and CSV omit authentication and account credential events. Membership changes retain their existing audit entries and safeguards. Changing a member's enabled state can end their sessions as part of the existing offboarding action.

## Queued preferences

Read the preference revisions from `GET /api/mobile/v1/account/preferences`. Its target ID is `preferences`. Send `preferences.set` to the existing command endpoint with one signed base for each field supplied.

| Payload member | Field revision |
| --- | --- |
| `locale` | `locale` |
| `dateOrder` | `dateOrder` |
| `sidebarHidden` | `sidebarHidden` |
| Each enabled/disabled notification under `email` | `email.reminders`, `email.mentions`, or `email.replies` |

The command uses the same signed bases, replay receipts, and field comparison as page and row commands. Concurrent writes to different preferences merge. A browser write to the same preference advances that field's clock. Account and credential actions have no command type.
