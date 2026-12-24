# iPad device sessions

The iPad app is the public OAuth client `nibloft-ipad` on every installation. It has a fixed ID and no client secret or dynamic registration record. Start at [mobile discovery](discovery.md) to get the canonical issuer, OAuth endpoints and `oauthClient.redirectUris`. The built-in callbacks are:

- `https://nibloft.com/ipad/callback` for builds that claim the HTTPS link through associated domains.
- `nibloft://oauth/callback` for development and free Apple team builds. Set `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true` on the server to accept and advertise it. The consent screen shows the exact link and warns that its scheme has not been verified to belong to Nibloft.

The setting applies to every non-HTTPS callback of this client. Turning it off keeps existing iPad sessions signed in and able to refresh. To sign out every iPad, use **Administration → Security → Revoke all iPad sessions**.

Choose a callback the installed build handles and the server advertises. Match it byte for byte in the authorization request and the exchange. Case, suffixes, query parameters, fragments and URL normalization cannot substitute for an allowlisted value. Operators can replace the list with [`MOBILE_OAUTH_REDIRECT_URIS`](../DEPLOYMENT.md#environment-variables) for their own signed builds. Dynamic registration reserves the built-in and configured callback paths and their descendants on the same origin. For this reservation only, it compares normalized paths and hosts, ignoring userinfo, query and fragment, trailing host dots, default ports, case, doubled and trailing slashes, decoded dot segments, per-segment path parameters and percent-encoding variants. It also reserves display names containing `nibloftforipad` or `nibloftipad` after Unicode compatibility normalization, lowercasing and removal of non-ASCII letters and digits. The browser consent endpoints apply the same reservations to existing dynamic clients. The preconfigured client ID selects the official iPad approval. Every dynamic client that reaches consent has a localized **Third-party app** heading and shows the registered callback host. The heading and host are independent of the client-supplied name.

## Sign in

1. Probe the selected HTTPS origin as described in [discovery](discovery.md). Require the exact same issuer in discovery and OAuth metadata. Bind the pending flow to that issuer, the discovery instance ID, the selected redirect URI and a new random `state`. Generate a fresh RFC 7636 verifier (43–128 unreserved ASCII characters) and compute the unpadded base64url SHA-256 challenge.
2. Open the metadata's authorization endpoint in the platform's system authentication session. These are decoded example query parameters. URL-encode each value on the wire.

   ```text
   GET /oauth/authorize
   client_id=nibloft-ipad
   response_type=code
   redirect_uri=https://nibloft.com/ipad/callback
   code_challenge_method=S256
   code_challenge=<base64url SHA-256 challenge>
   state=<fresh random state>
   device_name=Study iPad
   platform=iPadOS
   app_version=1.0.0
   ```

   State is required (1–512 visible ASCII characters). The app should use a random 32-byte value encoded as unpadded base64url. The device name is required and limited to 80 characters after trimming. Platform and app version are optional, limited to 32 and 40 characters. All three are client-reported display fields. Control characters and bidi overrides are rejected.

3. Nibloft uses its normal browser sign-in, including TOTP, passkeys and configured SSO. A valid browser cookie leads to a page showing the app, account and reported device name. Approval is always explicit, including in an already signed-in browser or when a device has used the same name before. Device names and the public client ID cannot establish device identity. Consent covers the account's current effective permissions. These include member spaces, group grants and page shares. A page-only guest can approve without a workspace picker. The API routes in this release are listed below.
4. Approval returns to the exact callback with `code`, `state` and `iss`. Denial returns `error=access_denied`, `state` and `iss`. An invalid request stays on the instance with an error screen. Check the callback destination, require exactly one matching `state` and `iss` on success or denial, and consume the pending flow once. A missing, duplicate or mismatched value aborts the flow before any token exchange.
5. Send the code to the token endpoint from the pinned issuer's metadata. OAuth token and revocation requests accept form-encoded bodies. Do not follow redirects with credentials.

   ```http
   POST /api/oauth/token
   Content-Type: application/x-www-form-urlencoded

   grant_type=authorization_code&client_id=nibloft-ipad&code=<code>&redirect_uri=https%3A%2F%2Fnibloft.com%2Fipad%2Fcallback&code_verifier=<verifier>
   ```

   The response carries `access_token`, `token_type: "Bearer"`, `expires_in` (seconds) and `refresh_token`. The code is valid for five minutes and tied to the exact callback, PKCE verifier and still-live approving browser session at the time of exchange. Reusing an exchanged code with the correct callback and verifier revokes the family it issued. If the exchange response is lost, start a new browser authorization.

## Browser approval request

Step 3 above is a page of the instance. After the person chooses, it sends `POST /api/mobile/v1/sessions/authorize`.
The iPad app never sends this request: it only opens the authorization endpoint and receives the callback. An HTTP
client that plays the browser in a test can send it itself.

```http
POST /api/mobile/v1/sessions/authorize HTTP/1.1
Host: nibloft.example.test
Cookie: nibloft_session=…
Origin: https://nibloft.example.test
Content-Type: application/json

{"clientId":"nibloft-ipad","redirectUri":"https://nibloft.com/ipad/callback","responseType":"code",
 "codeChallengeMethod":"S256","codeChallenge":"<43 characters>","state":"<state>",
 "deviceName":"Study iPad","platform":"iPadOS","appVersion":"1.0.0","decision":"allow"}
```

| Field | Required | Value |
| --- | --- | --- |
| `clientId` | yes | `nibloft-ipad`, the `oauthClient.clientId` of discovery. |
| `redirectUri` | yes | One of discovery's `oauthClient.redirectUris`, character for character. |
| `responseType`, `codeChallengeMethod` | yes | `code` and `S256`. |
| `codeChallenge` | yes | Unpadded base64url SHA-256 of the verifier, 43 characters. |
| `state` | yes | 1 to 512 visible ASCII characters. |
| `deviceName` | yes | 1 to 80 characters after trimming. |
| `platform`, `appVersion` | no | Up to 32 and 40 characters. |
| `decision` | yes | `allow` or `deny`. |

These are the query parameters of step 2 in camel case, plus `decision`. The answer is `200` JSON, not an HTTP
redirect, with `Cache-Control: no-store`:

```json
{ "redirectUrl": "https://nibloft.com/ipad/callback?state=<state>&iss=https%3A%2F%2Fnibloft.example.test&code=<code>" }
```

With `deny`, `error=access_denied` takes the place of `code`. The browser opens `redirectUrl` and the system hands it
to the app. A test client reads the query and doesn't open the address. Parse it as a URL instead of relying on the
order of the parameters, check `state` and `iss`, then exchange the code as in step 5. The browser session has to stay
signed in until then.

| Error | Meaning |
| --- | --- |
| `400 invalid_input` | A field is missing or malformed, or `clientId` is another client's. |
| `401 unauthorized` | No live browser session, for `deny` too. |
| `403 bad_origin` | The `Origin` is another site's. Without the header the request is accepted, as [elsewhere](../API.md#cookies-origin-and-errors). |
| `403 token_not_allowed`, `403 mobile_route_not_allowed` | Sent with an API token or an iPad's bearer instead of the cookie. |
| `404 not_found` | The callback isn't in the list, or the instance's `APP_URL` can't be an issuer. There is no redirect. |
| `409 browser_sign_in_required` | For `allow`, when the browser's SSO sign-in is too old or from a provider that was replaced or removed. Sign in again in the browser. |
| `415 invalid_input` | Not `application/json`. |
| `429` | More than 30 requests a minute from the address. |

The desktop app's approval takes the same fields at its [own endpoint](../API.md#desktop-app-sign-in). The two clients
can't use each other's:

| | iPad | Desktop |
| --- | --- | --- |
| Approval | `/api/mobile/v1/sessions/authorize` | `/api/auth/desktop/authorize` |
| `clientId` | `nibloft-ipad` | `nibloft-desktop` |
| `redirectUri` | From discovery, set by the operator | `http://127.0.0.1:<port>/callback`, a listener on the same computer |
| Code | Five minutes, kept across a restart | Two minutes, lost at a restart, five per account at most (`503 busy` when the server's store is full) |
| Exchange | `POST /api/oauth/token`, form fields such as `code_verifier` | `POST /api/auth/desktop/token`, JSON fields such as `codeVerifier` |
| Result | Access and refresh tokens | The `nibloft_session` cookie |
| Ends | [Its own limits](#credentials-and-refresh-recovery), 90 days at most | When the approving browser session would have ended |

## Password sign-in

The app can also sign in with its own form, without a browser, where discovery advertises `operations.sessions.password: true`. It issues the same device session as the browser exchange: same client ID, lifetimes, refresh, revocation, terminal lookups, audit events and e-mail notice. Approval policy is the local one (30-day idle, 90-day absolute limit).

```http
POST /api/mobile/v1/sessions/password
Content-Type: application/json

{ "clientId": "nibloft-ipad", "email": "alice@example.com", "password": "…",
  "device": { "deviceName": "iPad", "platform": "iPadOS", "appVersion": "1.0.0" } }
```

Without two-factor, the response is the [token response](#sign-in) (`access_token`, `token_type`, `expires_in`, `refresh_token`). With two-factor, it is `{ "twoFactorRequired": true, "challenge": "<43 characters>", "expiresIn": 600 }`. Send the authenticator or recovery code with the same device details:

```http
POST /api/mobile/v1/sessions/password/two-factor
Content-Type: application/json

{ "clientId": "nibloft-ipad", "challenge": "<challenge>", "code": "123456", "device": { … } }
```

| Response | Meaning |
| --- | --- |
| `200` tokens | Signed in. |
| `200` `twoFactorRequired` | Ask for the code. Nothing is issued yet. |
| `401 bad_credentials` | Wrong email or password. An unknown address gets the same answer, after a throwaway password check. |
| `403 disabled`, `403 sso_only`, `403 guests_off` | Only after the right password, as in the browser. |
| `401 bad_code` | Wrong code. The challenge stays. |
| `401 challenge_expired` | The challenge is unknown, used, older than ten minutes, ended after five wrong codes, or ended by a password change, reset or sign-out everywhere. Ask for the password again. |
| `429 too_many_requests` | A limit below was reached, including too many wrong codes for the account. |
| `415`, `400` | Not JSON, another client ID, or malformed fields. |
| `403 bad_origin` | The request carried an `Origin` header. |
| `404` | The operator turned password sign-in off. |

Security decisions:

- **Same checks, same order.** The handler reuses the browser login's steps: the account lookup, the shared attempt budget, a throwaway Argon2 check for unknown addresses, the password check, then disabled, SSO-only and guest checks. Errors and messages are the browser's. A refusal after the right password is only shown to someone who knows the password.
- **One attempt budget.** The browser login and the iPad draw from one per-server password budget: 20 attempts per account and per address and IP in 15 minutes, and 20 per unknown address. Per IP, the browser login and the iPad's password endpoint share one limit of 10 requests a minute, and the two two-factor endpoints share another. A second endpoint never doubles the guesses allowed against an account or from an address.
- **Wrong codes per account.** Besides the five tries per challenge, the browser and the iPad share a budget of 10 wrong two-factor codes per account in 15 minutes. After that both refuse every code, even a right one, with `429 too_many_requests` until the window passes. Knowing the password gives new challenges, so without this budget the code could be guessed challenge after challenge.
- **Targeted lockout.** The browser's remembered-device cookie lets a known browser sign in while the account budget is spent. The iPad has no such token: it always draws on the account budget, and its private browser session never carries Safari's cookie. Anyone who knows an address can therefore keep password sign-in on the iPad refused, in the form and in the browser, for as long as they keep failing. Passkeys and single sign-on under **Other sign-in options** are not limited by it. Issuing the remembered-device token to the iPad would need a new Keychain item that outlives sign-out, so this release leaves it out.
- **No new authority.** Anyone with the password can already get a browser session from `POST /api/auth/login` and approve a device. The endpoint mints the device session directly from the same proof.
- **Native only.** Requests must be `application/json` and must not carry an `Origin` header. Browsers send `Origin` on every POST, and the server sends no CORS headers here. A device bearer is refused, and a browser cookie is ignored.
- **Separate two-factor challenges.** Challenges share the browser's table, attempt counter, ten-minute lifetime and five-attempt limit. A password change or reset, signing out everywhere, disabling and deleting the account end the account's pending challenges with its sessions, in the browser and on the iPad. The iPad's challenge is stored under the SHA-256 of an HMAC of its token, keyed from `APP_SECRET`, and the browser's under the SHA-256 of its cookie. Neither flow can complete the other's challenge. A code is used up as in the browser, so a seen code cannot be replayed.
- **Re-read before issuing.** The session is issued in one immediate transaction that re-reads the account. If the password changed or two-factor was turned on during the password check, the attempt fails with `bad_credentials`. A change after a challenge was issued has already deleted it, so the code step answers `challenge_expired`. A disabled, SSO-only or guest-blocked account is refused at that point too. The challenge is deleted in the same transaction, so it completes once.
- **Audit.** `auth.login_failed` (with `reason` and `client: "nibloft-ipad"`), `auth.login` (with `method: "password"` or `"password_2fa"` and the client) and `account.device_session_created` are written as for the browser flow.
- **Operator switch.** `MOBILE_PASSWORD_SIGN_IN=false` removes the routes and the discovery flag. The flag is also absent where SSO is configured with passwords turned off for members. Administrators keep their password on the endpoint, as in the browser.
- **No secrets at rest.** The password is never stored or logged by the server or the app. Responses carry `Cache-Control: no-store`.

## Credentials and refresh recovery

The 12-minute access lifetime limits the usefulness of a leaked access token while leaving room for routine requests between refreshes. An issued device session expires after 30 days without a successful rotation and at most 90 days after sign-in. Rotation slides the 30-day deadline up to the 90-day limit and replaces both tokens. Access expiry is capped at session expiry. Every authenticated request checks the live device session and current account status. The server stops accepting the previous access token as soon as the refresh commits.

For an approval made through OIDC, the device expiry is also capped by **iPad session length** in [SSO settings](../SSO.md). The limit runs from the browser's last provider sign-in and defaults to the configured browser session length. The device records the issuer that authenticated the approving browser. A longer setting applies only to new approvals. A shorter setting caps existing SSO devices immediately, on both REST access and refresh. Replacing or removing the provider or OIDC application expires its device sessions and requires a fresh browser sign-in. An older linked browser session of unknown provenance also has to sign in again before it can approve. Password and passkey approvals keep the 30-day idle and 90-day absolute limits.

After a device expires or is revoked, the server retains a terminal lookup for 180 days from the effective deadline or revocation time. A retained current access or refresh credential returns `session_expired` or `session_revoked`, as does a retained older refresh credential. After retention the lookup expires and maintenance purges it. Refresh then returns `unknown_refresh_token` and REST returns `bad_token` for the old access token.

The app must preserve unsent work on all of these errors, including unrecognized credentials after purge or server replacement. Ask the user to sign in again when the device credential can no longer be refreshed. Keep unsent work attached to its original origin, instance ID and account until the user chooses what to do. Resume sending it only after confirming the same account on the same instance.

Before a refresh, persist a fresh random 32-byte unpadded base64url `refresh_request_id` alongside the refresh credential in Keychain. Serialize refresh per device session and reuse both values for retries until the successor is durably stored.

```http
POST /api/oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&client_id=nibloft-ipad&refresh_token=<refresh-token>&refresh_request_id=<request-id>
```

A retry is recoverable if all the following hold:

- The token is the immediately preceding generation and the session is live.
- The server time is at or after the recorded rotation and strictly before its stored 30-second recovery deadline.
- The request ID exactly matches the one used for that rotation.

The server returns the same successor access and refresh tokens and their remaining access lifetime. The recovery deadline is written once at rotation and stays fixed on retries. An earlier server clock than the rotation time invalidates recovery. Recovery neither rotates again nor extends either expiry. Two concurrent requests with the same token and request ID get the same successor. A new request ID, a replay at or past 30 seconds, or any older ancestor revokes the entire device family. IP and user agent are recorded for account security but are unsuitable as fingerprint inputs because the device may change networks during a retry. The random request ID makes recovery depend on possession of the original request's second value. If the server's `APP_SECRET` changes after rotation, recovery cannot reproduce the original successor and revokes that family.

| Response | Client action |
| --- | --- |
| HTTP 401 `access_token_expired` or `bad_token` from an authenticated route | Use the latest locally stored access token if another serialized operation has already rotated it. Otherwise try refresh once. |
| HTTP 401 `session_revoked` or `session_expired` from an authenticated route | Clear the unusable credentials, preserve the local data, and ask the user to sign in again. |
| OAuth `invalid_grant` with `error_reason: invalid_code` or `code_reused` | Restart the browser flow. A replayed valid code revoked its issued session. |
| OAuth `invalid_grant` with `error_reason: unknown_refresh_token` or `session_expired` | Clear the unusable credentials, preserve the local data, and ask the user to sign in again. |
| OAuth `invalid_grant` with `error_reason: session_revoked` or `refresh_reused` | Clear the unusable credentials, preserve the local data, and show the revoked-session state with a sign-in action. |
| Transport failure, HTTP 5xx or HTTP 429 on refresh | Retry the same request within the recovery window. Honor `Retry-After`. If a response may have been lost and the window may have elapsed, start a new sign-in instead of replaying the old token. |
| OAuth `invalid_request`, `invalid_client` or `unsupported_grant_type` | Surface the configuration or client error. Repeating the same payload cannot fix it. |
| HTTP 403 `mobile_route_not_allowed` | Treat the resource or method as unavailable to this mobile session. |

The OAuth token endpoint is limited to 60 requests per minute per IP, as is mobile token revocation. An approval from the browser is limited to 30 requests per minute per IP. The mobile REST principal is subject to the existing per-credential request limiter, keyed by device session so token rotation does not reset its budget.

## Inspect and revoke

Send access credentials only as `Authorization: Bearer <access-token>` to the pinned origin. All session routes use the negotiated version prefix.

| Request | Result |
| --- | --- |
| `GET /api/mobile/v1/sessions/current` | Mobile bearer only. Returns `{ user, session }`. |
| `GET /api/mobile/v1/sessions` | Returns `{ sessions }` for the authenticated account. A browser cookie also gets `browserSessions`, with current-session marker, creation and expiration times. |
| `DELETE /api/mobile/v1/sessions/<id>` | Revokes an owned device session. A device revoking a different device must complete [step-up](../../apps/server/src/mobile/parity/account-admin/README.md#step-up). Returns `204` even if that session has already been revoked, while its revocation audit record is retained. Returns `404` for an expired session or an unknown or unowned ID. |
| `POST /api/oauth/revoke` | Send `token=<token>` in the body with no Authorization header. The latest access token or any known refresh token from a family revokes the whole device session. The response is `200` for known and unknown tokens. |

Each active device entry includes its `id`, `clientId`, `ssoIssuer` (when approved via SSO), `deviceName`, `platform`, `appVersion`, `createdAt`, `lastUsedAt`, `lastIp`, `lastUserAgent`, `expiresAt` and `absoluteExpiresAt`. Account Security lists web and iPad sessions, recent device sign-ins and revocations (including refresh reuse), and controls to revoke an iPad or sign out everywhere. Sign-out everywhere covers browser and iPad sessions. Where discovery advertises `operations.accountAdmin.otherSessions`, a device can also list the account's browser sessions, end one of them, or end every other session while staying signed in. The two endings need step-up. See [account sessions](../../apps/server/src/mobile/parity/account-admin/README.md#sessions). Revoke personal API tokens and MCP connections separately in the account's API section. An ordinary browser sign-out ends that browser session and invalidates its unused approvals. It leaves issued device sessions usable.

A password change or password reset, admin or SCIM disable, account deletion, sign-out everywhere, or disabling guests revokes affected device sessions and discards outstanding approvals. Re-enabling an account or guests leaves the revoked device sessions revoked. Unrelated devices and accounts keep their existing credentials except when a trigger intentionally covers the whole account or all guests.

When e-mail is configured, a new iPad sign-in and a session ended for sign-in code or refresh token reuse each trigger an account security notice. Delivery happens in the background after the event commits. Each account can receive up to three sign-in notices and three session-ended notices in a rolling hour. Events count toward their allowance even if delivery is skipped or fails. The server logs a rate-limit suppression or a delivery failure once and never retries delivery.

A throttled OAuth revoke (`429`) has taken no action. Honor `Retry-After` and retry with the same credential. If the device still holds a usable access token, it can revoke its own session with the authenticated `DELETE` endpoint, which has a per-session request budget.

The [mobile REST scope](access.md) uses the current account and resource grants, lifecycle states and locks. It lists the admitted methods and the one legacy endpoint available to a device bearer. S07a will need live session revalidation and closure on expiry, revocation or grant loss. S13 can bind a push installation to the stable device session ID and must check liveness independently of the most recent access token. C01 owns per-instance Keychain storage, serialized refresh and the retry state. C02 owns the system authentication session, callback association and state/issuer checks.

## Restore from backup

Restoring an older database revives device sessions revoked after that backup and restores the refresh tokens that were current at backup time. Existing browser sessions, personal API tokens and agent connections can also roll back to the snapshot. Keep the instance private on restart until an administrator uses **Administration → Security → Revoke all iPad sessions**, or calls the cookie-authenticated `POST /api/admin/settings/revoke-device-sessions` action. It invalidates all restored device families and pending device approvals and records the operation in the audit log. Users can revoke other recovered credentials in their account. See [deployment and restore](../DEPLOYMENT.md#deploying-nibloft).

## Storage and security

- Access tokens, refresh tokens and codes are opaque. SQLite stores SHA-256 digests, including old refresh generations and consumed-code bindings through the lifetime of the family. For recovery the server derives the original successor from the preceding credential, request ID and the instance's `APP_SECRET` with distinct HMAC labels for access and refresh. SQLite stores no recoverable token plaintext. The row also stores account and client IDs, reported device metadata, timestamps, last trusted-proxy IP and user agent, and revocation time and reason. Revocation and session maintenance remove ended device records, consumed-code bindings and refresh-recovery fields. The terminal table keeps only the last access digest, the known refresh digests, the terminal error and each lookup’s retention deadline. Session maintenance also purges unused expired codes and terminal lookups past retention. Sign-in, refresh reuse and revocation write account audit events with session IDs and reasons as applicable.
- PKCE S256 limits the value of an intercepted code. A different app can claim a private-use scheme. The transitional `nibloft:` scheme is a compatibility exception to the RFC 8252 reverse-domain recommendation. Claimed HTTPS is preferred for the official signed build, and operator private schemes use reverse-domain names. [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html) · [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636.html)
- A malicious instance can share a callback URL. The client must validate the exact `iss` and state against its pending flow before delivering the code or verifier to any token endpoint. Use TLS and keep credentials pinned to the validated profile. PKCE and rotation do not protect credentials if the device or the chosen server is controlled by an attacker. [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207.html) · [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)
- Approval and denial require a live browser cookie and a same-origin JSON POST. A still-valid browser cookie can approve a device without fresh authentication when its policy permits, so access to an unattended browser can translate into a device session. The fixed product name shown during approval is the first-party client identity, regardless of site branding. The existing Origin check and absence of cross-origin CORS on approval protect the cookie-backed operation, with frame denial on the OAuth page. The UI escapes and isolates the reported device name as text. Post-login SSO return paths stay inside the instance. The server validates the exact registered redirect again on decision and exchange before constructing the callback.
- Someone who obtains both the preceding refresh token and request ID can reproduce its successor during the recovery window. A competing rotation with a different request ID exposes reuse and revokes that family.
- Keep token payloads, response bodies, callback URLs containing codes, and refresh request IDs out of logs, including proxy and client instrumentation.
