# Single sign-on (SSO) and SCIM

Nibloft can let people sign in with their company account, through any OpenID Connect provider: Microsoft Entra
ID (formerly Azure AD), Google Workspace, Okta, Keycloak, Authentik… With SCIM, the provider can also create
accounts and disable people who leave, within minutes.

Everything is set in **Administration > Single sign-on (SSO)**. This guide walks through Microsoft Entra ID; other
providers ask for the same things under other names.

## 1. Register Nibloft in Entra ID

In the [Entra admin center](https://entra.microsoft.com), as an administrator who can register applications:

1. **Applications > App registrations > New registration.**
   - Name: `Nibloft`.
   - Supported account types: **Accounts in this organizational directory only** (single tenant).
   - Redirect URI: platform **Web**, and the address shown in Nibloft under "Redirect URI":
     `https://<your Nibloft>/api/auth/sso/callback`.
2. On the app's **Overview**, note the **Application (client) ID** and the **Directory (tenant) ID**.
3. **Certificates & secrets > New client secret.** Copy its **Value** (not its ID) right away. A secret lasts 24
   months at most: put a reminder in your calendar to make a new one before it runs out, and paste it in Nibloft.
4. **API permissions**: the default `User.Read` is enough; Nibloft asks for `openid`, `profile` and `email`, which
   need no admin consent.
5. Optional, to let only some people in: **Enterprise applications > Nibloft > Properties > Assignment required?
   Yes**, then **Users and groups > Add user/group**.

## 2. Set it in Nibloft

In Administration > Single sign-on (SSO):

| Field | Value |
| --- | --- |
| Button name | `Microsoft` (the button reads "Sign in with Microsoft") |
| Issuer URL | `https://login.microsoftonline.com/<tenant ID>/v2.0` |
| Client ID | the Application (client) ID |
| Client secret | the secret's Value |

Then:

- **New accounts**: who gets an account the first time they sign in.
  - *Only existing accounts and invited people* (the default). Existing accounts follow the instance's linking
    settings. Invited people can use their invitation link and choose **Sign in with Microsoft**.
  - *Anyone with an address in these domains*, e.g. `contoso.com`.
  - *Anyone who can sign in at the provider*: with "Assignment required" in Entra, that is the people and groups
    assigned to the app.
- **They arrive as** (for the last two): *Member*, the default, or *Guest*: they then see nothing until a page is
  shared with them, and an administrator can make them members later. People invited on a page as guests (see
  [EDITOR.md](EDITOR.md#guests)) can also sign in with the provider; they stay guests.
- **SSO session length**: 12 hours by default. After that, people go through Microsoft again: a click if they are
  still signed in there, the door closed if their account was disabled.
- **iPad session length**: leave it blank to inherit the SSO browser length, or set a limit of 1 to 2160 hours
  (90 days) from the last provider sign-in. A higher limit applies to new approvals. Reducing the limit
  takes effect immediately on existing SSO device sessions. With a longer limit, someone removed at the
  identity provider keeps iPad access until the device session expires unless SCIM or an administrator
  disables their Nibloft account first. See [iPad device sessions](mobile/sessions.md#credentials-and-refresh-recovery).
- **The desktop app** signs in through the system browser with an up-to-date server: "Sign in with Microsoft" in the
  app opens the browser, where the provider works as it does for the web app (Google, for one, refuses embedded
  browsers), and the app is signed in once the person confirms. Its session ends when the browser session that
  approved it would have ended (the SSO session length, counted from the sign-in at the provider), never later. Nothing needs to be registered at the provider for it. See [DESKTOP.md](DESKTOP.md#signing-in).
- **Allow passwords too**: turn it off to make SSO the only way in. Administrators can always still sign in with
  their password ("Administrator? Sign in with a password" on the sign-in page), so a broken setup or an expired
  secret doesn't lock everyone out.

- **Link existing accounts by their e-mail address**: see [below](#linking-existing-accounts).

Save, then click **Try signing in**.

### Linking existing accounts

When **Link existing accounts by their e-mail address** is on, a first SSO sign-in can link an account after both
Nibloft and the provider verify the same address. This applies to local accounts with no current or legacy SSO link.
Later sign-ins use the verified issuer and its exact, case-sensitive subject (`iss` and `sub`). With the
tenant-specific Microsoft Entra v2 issuer shown above, they use its tenant UUID and the directory object UUID
(`tid` and `oid`). The tenant in the token must match the issuer. A change to the user's e-mail address
does not affect a confirmed link. [OpenID Connect identifier stability](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability),
[Microsoft Entra ID token claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference).

- **In Nibloft**, accepting an invitation using the link sent to the mailbox verifies the address. Copyable
  invitation links can create accounts with unverified addresses. In **My account**, users can confirm their
  existing address or request a change with their current password. Someone who signs in through SSO can confirm the
  existing address with a new sign-in there instead. If e-mail sending is set up, a change takes
  effect after they confirm the new address. Without e-mail sending, a self-service change saves an unverified
  address. Administrators can check and assign a verified address to another account in **Administration**.
- **At the provider**, Nibloft requires a verified address for first-time SSO sign-in, including sign-up and
  invitation matching. If your provider omits the verification claim, as some Entra ID configurations do,
  **Trust addresses from this provider without a verification claim** is available and defaults to off. Enable it
  only if you have checked that the issuer verifies every address it supplies or assigns it from a directory you
  control. Review the claims for guest and external accounts before enabling it. An explicit
  `email_verified: false` still blocks first-time sign-in.

#### Require a confirmed identity for existing accounts

Set `SSO_STRICT_LINKING=true` in the server process environment to enforce this policy. For Docker Compose,
pass it through to the Nibloft service environment. It takes precedence over the administration setting
and defaults to `false`. With strict linking on, a matching address alone cannot link an existing account,
including an administrator or a SCIM-provisioned account. Confirmed bindings can still sign in. The existing
invitation and sign-up rules can still create new local accounts after local administrator setup.
Administrators retain local password recovery.

#### Link your local account

1. Sign in to the instance in a browser using your local Nibloft credentials. Open **My account > Sign-in and security >
   Single sign-on**.
2. Enter your current Nibloft password and, if enabled, an authenticator or recovery code. Continue to the
   provider shown on that page and sign in again.
3. Back in the same browser session, check the provider identity and choose **Confirm link**. You have five
   minutes from the password check to finish. You can then sign in with SSO, keeping the same Nibloft account.

The password and any second factor prove control of the local account. The provider has to support fresh
authentication with `max_age=0` and return a current `auth_time`. Keep the instance and provider clocks in
sync. Nibloft uses the identity returned in the signed token. The e-mail address shown during review is for
reference. A settings save, a sign-out, or a server restart can end an unfinished request. When using several
server processes, send the browser's link requests and provider callback to the same process.

An account with a confirmed identity keeps its binding. To plan a provider change, contact the instance
administrator before switching. If password sign-in is off, members without a local browser session need
password sign-in enabled during their migration window. Linking requires a known password. A passkey or an
SSO session alone cannot substitute for it. Keep a working local administrator password throughout the upgrade.

#### Upgrade existing links

Older releases stored only the subject on the local user. They did not record which issuer or client originally
established the link. Migration 0075 keeps those values and the original local accounts in place, with an empty
table for confirmed bindings. Sign-in cannot adopt a legacy subject or attach a new identity to that account
by matching its e-mail address. The same rule applies if the current settings still show the original provider.
Browser sign-in attempts started before the upgrade or a settings save need to be restarted.

Anyone with a working local password and any configured second factor can follow the browser linking steps.
For legacy SSO-only users, an operator with database access can restore an identity after independently
verifying, per account, that the historical provider identity belongs to that specific local account.
Use authoritative records that connect the original account to the exact issuer and subject issued to the
registered OIDC application. Ordinary OIDC subjects are case-sensitive and can be specific to the client.
Use the exact issuer advertised by discovery, including a trailing slash when present. For Entra, use the canonical tenant v2 issuer
(`https://login.microsoftonline.com/<lowercase tid>/v2.0`) and lowercase `oid` verified for that same historical
account. An active provider configuration, a matching address, a SCIM external ID, or a bare legacy subject
cannot establish that provenance. Leave unresolved links unbound.

1. Apply migration 0075 by starting the upgraded release, then stop Nibloft and make a SQLite backup.
2. In a private JSON file, list each independently verified mapping. `legacySubject` checks the current
   local row against the reviewed record. Supply `subject` separately from the verified provider identity.

```json
[
  {
    "userId": "example-local-user-id",
    "legacySubject": "subject-stored-by-the-old-server",
    "issuer": "https://id.example.test",
    "subject": "verified-provider-subject"
  }
]
```

3. On the stopped server's database, run the dry run. The paths inside a standard Docker deployment use
   `/data/nibloft.db`. Make the mapping file available to the one-off container, preferably read-only. For example,
   using the same Compose service and data volume as the stopped instance:

   ```sh
   docker compose run --rm --no-deps --entrypoint node \
     -v "$PWD/sso-mappings.json:/sso-mappings.json:ro" nibloft \
     dist/sso-migrate.js /data/nibloft.db /sso-mappings.json
   ```

   With a source checkout, use `pnpm --filter @nibloft/server exec tsx src/sso-migrate.ts /path/to/nibloft.db /path/to/sso-mappings.json`.
4. Review the mappings against the independent records, then repeat the command with `--apply <dry-run digest>`
   at the end. Use the same database and mappings. The command checks all rows again and inserts the batch in
   one transaction. Duplicate identities, accounts with an existing binding, disabled accounts, and mismatched
   legacy records reject the batch. The command connects only to SQLite.
5. Restart the upgraded server and test the restored sign-in with the configured provider. The local user ID,
   roles, content and legacy subject are kept. Use the upgraded release for OIDC because older servers still
   read the bare subjects.

### Other providers

The fields are the same everywhere; only the issuer URL and where to find the client change.

| Provider | Issuer URL | Where the client is made |
| --- | --- | --- |
| Google Workspace | `https://accounts.google.com` | Google Cloud console › APIs & Services › Credentials › OAuth client ID (Web application) |
| Okta | `https://<your org>.okta.com` | Applications › Create App Integration › OIDC, Web Application |
| Keycloak | `https://<host>/realms/<realm>` | Clients › Create client, with "Client authentication" on |
| Authentik | `https://<host>/application/o/<app slug>/` | Applications › Providers › OAuth2/OpenID Provider |

Give each the redirect URI shown in Nibloft, and allow the `openid`, `profile` and `email` scopes. With Google,
pick *Anyone with an address in these domains* with your Workspace domain rather than *Anyone who can sign in*,
which would be every Google account.

Notes:

- Nibloft asks the provider for its settings at `<issuer>/.well-known/openid-configuration`, then checks every
  sign-in with the provider's keys: the Nibloft server must be able to reach `login.microsoftonline.com` over
  HTTPS. People's browsers go there anyway.
- Use the Entra directory tenant ID in the issuer. Entra's shared authority endpoints are rejected.
- Accounts made through SSO have no password. "Forgot password" sends nothing to them while passwords are off.
- People who will be invited to teams should sign up through the [invitation link](API.md#accepting-an-account-invitation)
  mailed to them, also with SSO. That proves their mailbox, which team invitations need and the provider's word doesn't
  replace. Someone who already has an account and no password can prove it later under **My account > Profile**, with a
  new sign-in at the provider and a link mailed to their address. That needs [e-mail](API.md#e-mail-settings) to be set
  up, and a provider that returns `auth_time` when asked for a fresh sign-in.

### Integrating a separate identity provider

Register each instance as an OIDC web client with its own client ID, secret and exact
`https://<instance>/api/auth/sso/callback` redirect URI. Configure the instance through Administration or
the authenticated administrator endpoint `PUT /api/admin/sso`. The provider supplies discovery, authorization,
token and JWKS endpoints. Nibloft starts sign-in at `GET /api/auth/sso/start` and uses authorization code flow
with PKCE S256 and nonce. The token endpoint accepts the client credentials in the form body
(`client_secret_post`). The signed ID token needs the advertised issuer, the instance's client ID as its
audience, a stable nonempty subject, issue and expiry times, and the request nonce. New account creation needs
a verified address under the instance's policy. Fresh sign-in requests use `max_age=0` and need `auth_time`.

The provider must keep issuer and subject stable across e-mail changes. Nibloft owns the local account, role,
cookie and device approval. Web and phone PWA users can link in **My account > Sign-in and security**. If the PWA returns
from the provider in a different browser session, start and finish linking in the system browser. Direct desktop
shows the account settings address to copy into the system browser. On iPad, link in a browser first. Desktop
and iPad can then sign in using their existing browser approval flows. Native iPhone and Android would need
their own registered browser approval clients. Test provider sign-in and return on each supported client
before rollout. The instance uses one configured provider.

#### Create accounts that can sign in at once

If your integration also creates the accounts, it can give each new one its identity at your provider, over the
[machine API](API.md#create-an-account-with-a-confirmed-identity). The person's first sign-in then opens that account,
also with strict linking on, without setting a password and linking first. This needs a machine key for which an
administrator selected `accounts:identity-confirm`, and only works for accounts that the key creates. For existing
accounts, people [link](#link-your-local-account) themselves.

Nibloft relies on what you send. Use the subject that your provider puts in ID tokens for this instance's client, and
the issuer exactly as advertised. Say that an address is confirmed only if you checked it.

#### Configure it over HTTP

`GET`, `PUT` and `DELETE /api/admin/sso` need an administrator's browser session. The rules for cookies, `Origin` and
errors are in [API.md](API.md#cookies-origin-and-errors). The smallest first `PUT`, here with linking by address
turned off, is:

```http
PUT /api/admin/sso HTTP/1.1
Host: nibloft.example.test
Cookie: nibloft_session=…
Origin: https://nibloft.example.test
Content-Type: application/json

{"label":"Example ID","issuer":"https://id.example.test","clientId":"nibloft-client","clientSecret":"…","linkByEmail":false}
```

```json
{
  "settings": {
    "label": "Example ID",
    "issuer": "https://id.example.test",
    "clientId": "nibloft-client",
    "signup": "invited",
    "signupRole": "member",
    "domains": [],
    "linkByEmail": false,
    "trustProviderEmail": false,
    "passwordLogin": true,
    "sessionHours": 12,
    "deviceSessionHours": null,
    "hasSecret": true,
    "redirectUri": "https://nibloft.example.test/api/auth/sso/callback",
    "scim": { "url": "https://nibloft.example.test/api/scim/v2", "enabled": false }
  }
}
```

| Field | Required | Value |
| --- | --- | --- |
| `label` | yes | The button's name, 1 to 60 characters. |
| `issuer` | yes | The issuer URL, up to 300 characters. Trailing slashes are removed. |
| `clientId` | yes | 1 to 300 characters. |
| `clientSecret` | the first time, and when `issuer` or `clientId` changes | Up to 1000 characters. Otherwise, leave it out to keep the saved one. |
| `signup` | no | `invited` (default), `domains` or `anyone`. |
| `signupRole` | no | `member` (default) or `guest`, for people who arrive without an invitation. |
| `domains` | with `signup: "domains"` | Up to 50 domains, such as `["example.test"]`. |
| `linkByEmail` | no | Default `true`. See strict linking below. |
| `trustProviderEmail` | no | Default `false`. |
| `passwordLogin` | no | Default `true`. With `false`, only administrators can use a password or reset one. |
| `sessionHours` | no | 1 to 720, default 12. |
| `deviceSessionHours` | no | 1 to 2160, or `null` to follow `sessionHours`. Left out, the saved value is kept for the same issuer and client. |

Each `PUT` replaces the settings: apart from `clientSecret` and `deviceSessionHours`, a field left out goes back to
its default. Wrong or missing values get `400 invalid_input`. The secret is never returned, only `hasSecret`. Register
the returned `redirectUri` at the provider. `GET` returns `{ "settings": null }` before the first save. `DELETE` turns
SSO off and returns `{ "ok": true }`.

- **Saving doesn't contact the provider.** A wrong issuer only shows at the first sign-in.
- **Every save ends unfinished sign-ins and links**, even with the same values. Changing the issuer or the client also
  ends the iPad sessions approved through SSO.
- **Strict linking** is set on the server with `SSO_STRICT_LINKING=true`, never over HTTP. The answer then says
  `"linkByEmail": false` whatever was sent. The value sent is still saved and applies if strict linking is turned off
  later, so send `false` if a matching address must never link an account.
- **On an iPad**, an administrator's device session needs
  [step-up](../apps/server/src/mobile/parity/account-admin/README.md#step-up) for that exact request.

#### Sign-in requests and redirects

`GET /api/auth/sso/start` answers `302` to the provider's authorization endpoint and sets the signed cookie
`nibloft_sso`, which lasts ten minutes and is needed by the callback. Both query parameters are optional: `next`, a
path of the instance to open afterwards (anything else becomes `/`), and `invite`, the token of an
[invitation link](API.md#accepting-an-account-invitation). A new account's mailbox is proven only when that is the link
mailed for the invitation it uses, never by the provider's claims.
The `Location` carries:

| Parameter | Value |
| --- | --- |
| `response_type`, `scope` | `code`, `openid profile email` |
| `client_id`, `redirect_uri` | As configured |
| `state`, `nonce` | New for each request |
| `code_challenge`, `code_challenge_method` | PKCE, `S256`. The server keeps the verifier in the signed cookie, or in memory for a link, and sends it to the token endpoint. |
| `max_age=0` | Only when linking an account, or confirming a sensitive action from an iPad |

These replace any query in the advertised `authorization_endpoint`. When there is nowhere to redirect to, the answer
is JSON: `404 sso_off`, `502 sso_unreachable` (discovery failed, or it advertises another issuer), `409 sso_changed`
(settings saved meanwhile), or `429` over 30 requests a minute from one address.

The provider sends the browser back to `GET /api/auth/sso/callback` with `code` and `state`, or with `error`. Return
`state` unchanged: a value starting with `link.` belongs to [linking](#link-an-account-over-http), and one starting with
`mailbox.` to [confirming an address](API.md#confirming-without-a-password). For a sign-in, the
answer is a `302` to a path of the instance: `next`, with a `nibloft_session` cookie that lasts `sessionHours`, or
`/login?sso_error=<reason>` without a session:

| `sso_error` | Meaning |
| --- | --- |
| `denied` | The provider returned `error`. |
| `expired` | The `nibloft_sso` cookie is missing or too old, `state` differs, or there is no `code`. |
| `failed` | The code exchange or a check of the ID token failed, or the settings were saved meanwhile. The server's log has the reason of a failed exchange or check. |
| `not_linked` | A local account has this address, and the address alone may not link it. With strict linking, that is always so, even when both sides verified the address. |
| `no_account` | No account, and the sign-up rules don't allow a new one. |
| `no_email`, `unverified_email` | This identity isn't linked yet, and the provider gave no address, or didn't say it is verified. |
| `disabled` | The account is disabled, or guests are turned off. |

The callback also allows 30 requests a minute, then answers `429` in JSON. Each attempt uses up the cookie: start
again after any failure.

#### Link an account over HTTP

This is what **My account > Sign-in and security** does, with or without strict linking. It takes a local browser
session (opened with a password or passkey, not through SSO), the current password, and a new sign-in at the provider.
Send the same `nibloft_session` cookie with every request, including the callback, and no `Authorization` header. All
answers carry `Cache-Control: no-store`.

**1. Read the status.** `GET /api/auth/sso/link` returns `null` when SSO is off, and otherwise:

```json
{
  "provider": { "label": "Example ID", "issuer": "https://id.example.test", "revision": "…" },
  "linked": false,
  "localSession": true,
  "twoFactor": false,
  "review": null
}
```

`provider.revision` is opaque and changes with every save of the settings. `linked` says that the account has a
confirmed identity, not with which provider: an [identity check](API.md#verify-an-accounts-sign-in-identity) tells
that. `localSession` has to be `true` to go on. With `twoFactor: true`, step 2 needs a code.

**2. Prove control of the local account.** `POST /api/auth/sso/link/start` takes the revision just read. `code` is an
authenticator or recovery code, only for accounts with two-factor sign-in:

```json
{ "revision": "…", "password": "…", "code": "123456" }
```

`200 { "url" }` is the provider's address to open, with `max_age=0` and the
[parameters above](#sign-in-requests-and-redirects). The person has five minutes from this request to finish step 4.
Starting again replaces the session's earlier request.

**3. Come back from the provider.** The callback answers `302` to `/account/security?ssoLink=review`, or to
`/account/security?ssoLink=failed` for any problem: refused at the provider, another browser session, a `state` used
before, too late, or an ID token that doesn't pass. Nothing is linked yet, and no cookie is set. `auth_time` has to be
a whole number of seconds, no earlier than the second in which step 2 was answered and no later than the server's
clock. Unlike `exp`, which allows 60 seconds, it has **no tolerance** here, so a provider whose clock is off by a
second or two can fail.

**4. Review and confirm.** Read the status again. `review` now describes what the provider proved:

```json
{
  "confirmation": "…",
  "issuer": "https://id.example.test",
  "subject": "example-subject",
  "email": "alice@example.test",
  "expiresAt": 1767614700000
}
```

`issuer` and `subject` are the exact identity that will be linked. The issuer is the one the provider advertises, so
it can end with a slash that `provider.issuer` lacks. `email` can be `null` and is only there to be shown. `expiresAt`
is a Unix time in milliseconds. Show the identity to the person, then send their choice to
`POST /api/auth/sso/link/confirm`:

```json
{ "confirmation": "…", "accept": true }
```

`200 { "ok": true }` means linked, or dropped with `"accept": false`. The confirmation works once. The current session
stays as it is, and from then on `/api/auth/sso/start` signs in to this account.

| Error | Where | Meaning |
| --- | --- | --- |
| `400 invalid_input` | 2, 4 | A field is missing, malformed or unknown. |
| `400 bad_password`, `400 bad_code` | 2 | Wrong password, or a wrong or missing code. |
| `401 unauthorized` | 1, 2, 4 | No browser session. In steps 2 and 4, also a session opened through SSO. |
| `403 bad_origin` | 2, 4 | The `Origin` is another site's. |
| `409 sso_link_expired` | 2, 4 | An old revision or confirmation, more than five minutes, settings saved meanwhile, or the password, second factor or role changed. Read the status and start again. |
| `409 sso_changed`, `404 sso_off` | 2 | The settings were saved or removed during the request. |
| `409 sso_link_conflict` | 2, 4 | The account already has a confirmed identity. In step 4, also an identity linked to another account. |
| `429` | 2, 4 | Too many requests or attempts. Step 2 shares its limits with [password sign-in](API.md#signing-in-with-a-password). Step 4 allows 30 requests a minute from one address. |
| `502 sso_unreachable` | 2 | The provider's discovery failed. |

## 3. Disable people who leave, and keep groups: SCIM

With SCIM, Entra tells Nibloft when someone is added to the app, renamed, disabled or removed. Nibloft then creates
the account, keeps its name and address up to date, or disables it and signs it out everywhere. Accounts are never
deleted this way, only disabled, so what people wrote stays; an administrator can delete them in Administration.

1. In Nibloft, in the SCIM part of the SSO settings, click **Turn on and make a token**. Copy the token: it is shown
   only once.
2. In Entra: **Enterprise applications > Nibloft > Provisioning > Get started**, mode **Automatic**:
   - Tenant URL: the "Tenant URL" shown in Nibloft, `https://<your Nibloft>/api/scim/v2`.
   - Secret token: the token.
   - **Test connection**, then **Save**.
3. Under **Mappings**, the user mappings can stay as they are: Nibloft uses `userName` and `emails` (the address),
   `displayName` (the name), `active` and `externalId`. Leave **Provision Microsoft Entra ID Groups** on to bring the
   groups assigned to the app: they become Nibloft groups (see [EDITOR.md](EDITOR.md#groups-of-people)), with the
   same members, and owners can share spaces and pages with them. Nibloft uses `displayName`, `externalId` and
   `members`. Turn it off to make groups only in Nibloft.
4. Under **Settings**, scope: *Sync only assigned users and groups* (recommended).
5. **Start provisioning.** Entra then syncs every 40 minutes or so; "Provision on demand" pushes one person at once.

SCIM lists and matches accounts with verified e-mail addresses. An account with an unverified address can still be
managed by its existing SCIM resource ID. Addresses assigned by the configured SCIM provider are treated as verified.
If an unverified local address blocks provisioning, have an administrator review the account and check who owns
the address before assigning it.
Nibloft never lets SCIM disable its last administrator. A group removed in Entra is deleted in Nibloft: what it
opened closes, the accounts of its members stay. Guests are never put in a group.

### When Nibloft isn't reachable from the internet

Signing in works on a private network: it is the browser that goes to Microsoft and comes back. SCIM is different:
it is Entra, in Microsoft's cloud, that calls Nibloft. If Nibloft is only reachable inside the company network,
either:

- install Microsoft's **provisioning agent** on a Windows server of the network, which relays the SCIM calls
  inside it (Entra ID P1 or P2 needed): see Microsoft's guide "Microsoft Entra on-premises application provisioning
  to SCIM-enabled apps", and give it the same tenant URL and token; or
- go without SCIM, and keep the SSO session length short: someone disabled in Entra can't sign in again, and loses
  access at the latest when their session ends.
