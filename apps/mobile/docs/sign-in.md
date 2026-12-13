# Sign in on iPad

The first screen offers **Sign in with nibloft.com** and **Connect custom server**. Both connect to the server first. The connection layer probes it and chooses a compatible mobile contract. If the server advertises `operations.sessions.password`, the app shows its own sign-in form, in the style of the web sign-in card: the server's host, **Email**, **Password**, **Sign in**, **Other sign-in options** and **Back**. Otherwise the app goes straight to the browser. There is no confirmation step.

| | Taps from the first screen into the app |
| --- | --- |
| Before (TestFlight build 2) | 5 and typing: **Continue with Nibloft**, **Continue** on the confirmation, **Continue** in the iOS "wants to use … to sign in" alert, **Sign in** on the web form, **Allow** |
| Now, password | 2 and typing: **Sign in with nibloft.com**, **Sign in**. AutoFill can fill both fields. Two-factor adds the code and one tap. |
| Now, browser (SSO, passkeys, older servers) | 4 and the web form: **Sign in with nibloft.com**, **Other sign-in options**, **Sign in** on the web form, **Allow**. No iOS alert. A server without password sign-in opens the browser from its own button, one tap fewer. |

## The app's own form

The email field uses `textContentType="username"` and `autoComplete="username"`. The password field uses `textContentType="password"`, `autoComplete="current-password"` and `secureTextEntry`. The code field uses `oneTimeCode`. The fields are uncontrolled: the app reads what is typed and never writes text back into them, so iOS AutoFill and credential providers such as Dashlane can fill them. The app keeps the password only while the form shows it.

**Sign in** sends one request to `POST /api/mobile/v1/sessions/password` over HTTPS, also in development builds. The server answers with the same device session the browser exchange produces, or with a two-factor challenge. The app then shows the code step and sends the code to `POST /api/mobile/v1/sessions/password/two-factor`. A wrong code keeps the step. An expired challenge, or five wrong codes, return to the password with a message. **Sign in with another account** also returns to the password. See [password sign-in](../../../docs/mobile/sessions.md#password-sign-in).

The token response goes through the same identity check, Keychain write and catalog commit as the browser exchange. Reauthentication passes the expected account. If the form signs in to a different account, the app revokes the new session, keeps its credentials out of storage and shows the usual mismatch choices.

The server's refusals keep the form, with the web sign-in's own messages: wrong email or password (the same answer for an unknown address), disabled account, single sign-on required, guests turned off, and too many attempts.

The iPad has no remembered-device token, so it always shares the account's attempt budget with everyone else. Someone who knows the address can keep password sign-in refused on the iPad, in the form and in the private browser session, while they keep failing. Passkeys and single sign-on under **Other sign-in options** still work. A password change or reset ends a pending code step, and ten wrong codes for an account in 15 minutes pause the code step in the browser and on the iPad. See [password sign-in](../../../docs/mobile/sessions.md#password-sign-in).

### AutoFill

Password AutoFill offers saved credentials for the app's associated domains. Release builds claim `webcredentials:nibloft.com`, plus each host listed in `NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS` (comma-separated, none by default). The TestFlight profile lists `app.nibloft.com`, so credentials saved in Safari or a password manager for app.nibloft.com match. A self-hosted build lists only domains whose `apple-app-site-association` names it. The hosted server publishes `/.well-known/apple-app-site-association` for it when `APPLE_WEBCREDENTIALS_APP_IDS` is set (see [Deployment](../../../docs/DEPLOYMENT.md#environment-variables)). That file lists only `webcredentials`, so app.nibloft.com addresses keep opening in the browser. A self-hosted server's domain cannot be associated with the published app. On those servers iOS still offers the password list and third-party providers, without a domain match.

Simulator builds are unsigned for associated domains, so the domain match itself needs a signed device. Dashlane can only be checked on the owner's iPad.

### Passkeys

Native passkey sign-in is not offered. `ASAuthorizationPlatformPublicKeyCredentialProvider` requires the relying party ID's domain in the app's `webcredentials` entitlement. Nibloft uses the server's own host as the relying party, so only app.nibloft.com could ever qualify, and every self-hosted server would need its own entitlement in the published app. Passkeys stay available through **Other sign-in options**.

## Other sign-in options

**Other sign-in options** opens `ASWebAuthenticationSession` with the server's own sign-in and consent pages, for single sign-on, passkeys, and servers without password sign-in. The app checks that the authorization URL stays within the issuer and its path prefix and carries exactly the selected redirect. C01 owns PKCE, state, issuer checks, code exchange and session storage.

The browser session is always private (`prefersEphemeralWebBrowserSession`). iOS then shows no "wants to use … to sign in" alert, and a sign-in left over in Safari can never approve the iPad. Each browser sign-in starts signed out, including at the identity provider.

After the web sign-in, the approval page names the app, account and device and always asks for **Allow**. See [sessions](../../../docs/mobile/sessions.md#sign-in).

If a known address reports a different installation, the app shows that address and asks whether to use the replacement. **Cancel** returns to the form. **Use this server** probes for the same replacement identity again, then continues the sign-in. The old profile is retired. Its accounts, credentials and offline data stay on the iPad, and a sign-in to the new installation uses a separate account partition.

The app compares both the canonical issuer and the server instance ID across the account list. Reauthentication pins the same identity and passes it to C01. If the browser or the form returns a different account, C01 requests revocation of the newly issued session and keeps its credentials out of storage even if the server is unreachable. The user can retry or start a fresh, separate sign-in. Declining consent and closing the browser both return to the form silently.

The expired-account lock screen offers **Sign in again**, which opens the same form for the account's saved server. A different user is stored as a separate account. The lock screen still identifies the account that needs to sign in again. Sync unlocks that replica only after the issuer, instance and user match and the new session supplies an authorized snapshot.

Only one window can sign in at a time. Other windows can show the initiating window or cancel its sign-in. Cancel is available while connecting, while the password is checked and in the browser. The app holds the reservation during the connection layer's atomic exchange and store. The native session uses the initiating window as its presentation anchor. If that scene disconnects during browser sign-in, or its JavaScript context reloads, the module releases the session and lets a later sign-in start.

The shared link dispatcher sends a callback to the connection layer only when its state and redirect identify the live authorization. An unsolicited callback is dropped while the app is running. On a cold start triggered by an unmatched callback, the app shows that sign-in was interrupted. The app keeps callback URLs and their parameters out of logs.

## Choose a signing mode

| Build | Configuration | Redirect |
| --- | --- | --- |
| Development build | Leave `NIBLOFT_IOS_ASSOCIATED_DOMAINS` unset to use the app link. | `nibloft://oauth/callback` when the server allows it. |
| Free Apple team build | Leave `NIBLOFT_IOS_ASSOCIATED_DOMAINS` unset. Set your signing team and bundle ID before iOS prebuild, then use the personal install command below. | `nibloft://oauth/callback` when the server allows it. |
| Release build signed with Associated Domains | Set `NIBLOFT_IOS_ASSOCIATED_DOMAINS=nibloft.com`, `NIBLOFT_APPLE_TEAM_ID` and `NIBLOFT_IOS_BUNDLE_ID` before iOS prebuild. Use a provisioning profile with Associated Domains. | `https://nibloft.com/ipad/callback` when advertised. |

Release builds use the claimed HTTPS callback. Release and source archive builds print the effective value of `EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME` and fail if it is `true`, including when Expo reads it from a local env file. For TestFlight and the App Store, use the [Corresponding Source workflow](../legal/README.md). Its build settings record `EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false`.

For a personal install signed by a free Apple team, connect your iPad and run this from the workspace root after prebuild:

```sh
NIBLOFT_IOS_FREE_TEAM_BUILD=true EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=true \
  pnpm --filter @nibloft/mobile exec expo run:ios --configuration Release --device
```

Set both values on the command. The personal install option applies to a direct device build.

For builds that use the app link, set `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true` on the server. If the server does not allow the link, the app shows a message before opening the browser. Another app can register the same link scheme. The consent screen shows the exact link and warns about its unverified ownership.

Rerun `pnpm --filter @nibloft/mobile ios:prebuild` after switching modes. Both modes use the server's public `nibloft-ipad` client and its advertised exact-match redirect URIs. Self-hosted servers use the same installed callback configuration, regardless of their sign-in origin.

The HTTPS matcher uses the `webcredentials` service. Apple's reference specifies an associated domain and leaves the service type unspecified for this API. Auth0's implementation notes and reports of the system diagnostic in the Apple Developer Forums are the basis for `webcredentials:nibloft.com`. Confirm this on a signed device at the first owner install. The app also uses `applinks:nibloft.com` for direct universal-link delivery outside the browser session. [Apple's HTTPS matcher](https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession/callback/https%28host%3Apath%3A%29) · [Auth0 implementation notes](https://support.auth0.com/center/s/article/auth0-https-scheme-does-not-work-for-ios-universal-link) · [Apple Developer Forums report](https://developer.apple.com/forums/thread/805416)

The owner supplies the signing identifiers, provisions the capability, publishes the association JSON and fallback HTML, and verifies the result on a signed iPad. See the [callback-site hosting instructions](../callback-site/README.md).

## Connection integration

The sign-in route uses the live C01 client and reads its account catalog in the app's shared JavaScript runtime. If startup reports a storage or catalog error, the route offers Retry. The account list supplies same-server browser privacy and entries that need sign-in. Use the existing central link dispatcher to call `handleIncomingAuthCallback` before routing general application URLs. C01 keeps pending browser handles in memory, so a process restart requires a fresh authorization. [Connection contract](connection.md)

Use `SignInScreen` for other account-management entry points. Pass the current accounts when presenting the form and the pinned profile and identity for reauthentication. The account manager owns account selection, sign-out and access to local account data.

## Simulator checks

Use your assigned iPadOS simulator. Prebuild with associated domains unset and build the embedded Release app.

```sh
pnpm --filter @nibloft/mobile ios:prebuild
pnpm --filter @nibloft/mobile ios:embedded:release
NIBLOFT_SIMULATOR_UDID=<assigned-simulator-udid> pnpm --filter @nibloft/mobile ios:auth-check
```

The check reloads JavaScript while a system browser session is active, then verifies that native cleanup frees the reservation and another session can start. It checks that concurrent flows and duplicate browser starts are refused. It posts a scene-disconnect notification for the initiating scene while the browser is active, verifies that the session is cancelled and the reservation released, then starts and explicitly cancels one more session. The scene itself stays open during the check. The runner also checks 33 cases for native redirect matching, initialization and URL serialization. In T3 Code, set `NIBLOFT_AGENT_DEVICE` to the simulator's bound command path to run the check through the Device panel.

On 2026-12-09, the embedded Release check passed all 33 cases and both lifecycle checks on an iPad Air 13-inch (M4) running iPadOS 26.5. A signed-device run is still required for claimed HTTPS delivery, the associated-domain handshake and Stage Manager with two windows.

On 2026-12-09 and 2026-12-10, the same simulator ran an ad hoc-signed Release build against two temporary Nibloft installations run in succession at the same HTTPS address. The interactive run signed in to the first installation, cancelled the replacement prompt, reopened it and chose **Use this server**, confirmed the address, approved browser consent and completed custom-scheme sign-in. After relaunch, the original account showed that its server had changed and the replacement account was signed in. The fixture supplied an authenticated consent page, so this run skipped password entry and the web login return.

The native matcher accepts an empty query and duplicate query fields on an incoming callback. The sign-in flow still requires one valid state. With the registered HTTPS redirect, spelling the host in upper case, percent-encoding the host or path, adding a trailing slash, or spelling out port 443 fails the exact address match. Foundation represents the empty host in `nibloft:///callback` as an empty string, so the initializer accepts that configuration. The app supplies the registered callback URIs.

For interactive sign-in, use an embedded Debug simulator build with ad hoc signing and a separate bundle identifier. This gives the simulator the application identifier needed by Keychain without using a real account or reusing the normal app's test data. Point the web UI at a real local Nibloft server with a temporary data directory and enable the app link on the server. The default development web script proxies `/api` to port 3000.

The server must run a version that includes the web login return fix in [PR #133](https://github.com/tinkerlyn/nibloft/pull/133).

```sh
MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true APP_URL=http://localhost:5173 HOST=127.0.0.1 DATA_DIR="$(mktemp -d)" pnpm --filter @nibloft/server dev
pnpm --filter @nibloft/web exec node --input-type=module -e '
import { createServer } from "vite";
const web = await createServer({ server: { proxy: { "/.well-known": "http://localhost:3000" } } });
await web.listen();
'
```

The same origin must serve `/.well-known/oauth-authorization-server`. If using Vite, proxy that path to the API as well. A Release build requires a trusted HTTPS origin.

1. Create a test account on that instance. Open the app and tap **Sign in**, then **Connect custom server**.
2. Enter the local issuer and tap **Continue**. A server with password sign-in shows the app's own form. Tap **Other sign-in options** to use the browser.
3. Enter the test password (and approve the device in the browser, for a custom-scheme build). Confirm that the app reports success for the local server and that the account survives relaunch.
4. For a cold-start link check, quit the app and open `nibloft://oauth/callback?code=example&state=unused`. The app should show **Sign-in was interrupted. Try again.** Deliver the same link while the app is open to check that the current screen is preserved.

The iPad Air 13-inch (M4) check on iPadOS 26.5 exercised real discovery, browser consent, custom-scheme delivery, PKCE exchange and Keychain storage against the local server. The server recorded one active iPad session. The Debug **Connections** screen restored the account and credentials after relaunch. The unit tests run the same connection client with a fake browser, fake HTTP transport and in-memory vault.
