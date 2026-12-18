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
  - *Only existing accounts and invited people* (the default). Existing accounts can link by verified e-mail
    address. People can also use an invitation link and choose **Sign in with Microsoft**.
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
Nibloft and the provider verify the same address. Later sign-ins recognise the account by the provider's ID.

- **In Nibloft**, accepting an invitation using the link sent to the mailbox verifies the address. Copyable
  invitation links can create accounts with unverified addresses. In **My account**, users can confirm their
  existing address or request a change with their current password. If e-mail sending is set up, a change takes
  effect after they confirm the new address. Without e-mail sending, a self-service change saves an unverified
  address. Administrators can check and assign a verified address to another account in **Administration**.
- **At the provider**, Nibloft requires a verified address for first-time SSO sign-in, including sign-up and
  invitation matching. If your provider omits the verification claim, as some Entra ID configurations do,
  **Trust addresses from this provider without a verification claim** is available and defaults to off. Enable it
  only if you have checked that the issuer verifies every address it supplies or assigns it from a directory you
  control. Review the claims for guest and external accounts before enabling it. An explicit
  `email_verified: false` still blocks first-time sign-in.

On upgrade, Nibloft treats existing account addresses as verified so address matching continues to work.
This includes addresses that were changed before confirmation was required.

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
- Use the tenant ID in the issuer, not `common` or `organizations`: only accounts of your organization can then
  sign in.
- Accounts are recognised by the provider's id after the first sign-in: someone whose address changes keeps their
  account.
- Accounts made through SSO have no password. "Forgot password" sends nothing to them while passwords are off.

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
