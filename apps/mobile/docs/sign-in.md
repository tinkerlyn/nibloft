# Sign in on iPad

Choose Nibloft's hosted service or enter a self-hosted server address. The connection layer probes that server and chooses a compatible mobile contract. The confirmation screen shows the resolved canonical issuer before the app opens `ASWebAuthenticationSession` with the server's own sign-in and consent screens. The selected server handles passwords, TOTP, passkeys and SSO. The app checks that the authorization URL stays within that issuer and its path prefix and carries exactly the selected redirect. C01 owns PKCE, state, issuer checks, code exchange and session storage.

If a known address reports a different installation, the app shows that address and asks whether to use the replacement. **Cancel** returns to the form. **Use this server** probes for the same replacement identity again, then shows the usual sign-in confirmation. The old profile is retired. Its accounts, credentials and offline data stay on the iPad, and a sign-in to the new installation uses a separate account partition.

First sign-in and ordinary reauthentication use the shared browser session. Adding another account on a server that already has an account requests a private session. The app compares both the canonical issuer and the server instance ID across the account list. Reauthentication pins the same identity and passes it to C01. If the browser returns a different account, C01 requests revocation of the newly issued session and keeps its credentials out of storage even if the server is unreachable. The user can retry in a private session or start a fresh, separate sign-in. Declining consent and closing the browser both return to the form silently.

The expired-account lock screen opens a private sign-in on the account’s saved server. A different user is stored as a separate account. The lock screen still identifies the account that needs to sign in again. Sync unlocks that replica only after the issuer, instance and user match and the new session supplies an authorized snapshot.

Only one window can start sign-in at a time. Other windows can show the initiating window or cancel its sign-in. Cancel is available during discovery, confirmation and the browser. The app holds the reservation during the connection layer's atomic exchange and store. The native session uses the initiating window as its presentation anchor. If that scene disconnects during browser sign-in, or its JavaScript context reloads, the module releases the session and lets a later sign-in start.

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

1. Create a test account on that instance. Open the app and tap **Sign in**, then **Another server**.
2. Enter the local issuer and tap **Continue**. Check the resolved server on the confirmation screen and tap **Continue** to open the browser.
3. Enter the test password and approve the device. Confirm that the app reports success for the local server and that the account survives relaunch.
4. For a cold-start link check, quit the app and open `nibloft://oauth/callback?code=example&state=unused`. The app should show **Sign-in was interrupted. Try again.** Deliver the same link while the app is open to check that the current screen is preserved.

The iPad Air 13-inch (M4) check on iPadOS 26.5 exercised real discovery, browser consent, custom-scheme delivery, PKCE exchange and Keychain storage against the local server. The server recorded one active iPad session. The Debug **Connections** screen restored the account and credentials after relaunch. The unit tests run the same connection client with a fake browser, fake HTTP transport and in-memory vault.
