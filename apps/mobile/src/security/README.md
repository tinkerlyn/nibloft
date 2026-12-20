# Account security and connections on iPad

The account screen uses `operations.accountAdmin.security` from the signed-in server's discovery document. This flag covers sessions, passkeys, two-step codes, API tokens and agent connections. A server without the flag keeps the web security link. Guests see the same security controls as on the web. API tokens and agent connections require a member or administrator account. Token creation also needs the advertised catalog snapshot to offer the account's spaces.

| Action | Where it runs |
| --- | --- |
| List iPad devices and end one | Native. The current-device endpoint identifies this iPad, which comes first with a This iPad badge. An online request verifies the current session ID before revoking it. Signing out clears the local credentials even if the request fails. The standard sign-out queue retries remote revocation when the server is available. |
| List and end browser sessions | Native when the server advertises `operations.accountAdmin.otherSessions`. Each row shows when the browser signed in; the list carries an opaque ID and the two dates, nothing the web page does not show. Ending one needs step-up. The server answers 404 for any session it no longer lists, which the app takes as already ended and reloads the list. A server without the flag keeps the link to its web security page. |
| End all other sessions | Native with the same flag. Ends every browser session and every other iPad, keeps this iPad signed in, and needs step-up. VoiceOver then says how many sessions the server ended (`ended`: live browser sessions plus other device sessions), or plain words if the counts cannot be read. API tokens and agent connections stay, as with the web's sign-out everywhere; they are revoked one by one under AI agents and API. |
| List, rename and remove passkeys | Native. |
| Register a passkey | The server's web security page in the system browser. WebAuthn registration runs at the server's own origin. Close the browser to return to the iPad list, which reloads from the active account. |
| Read, enable and disable two-step codes and replace recovery codes | Native. Enter the setup key into an authenticator app as a time-based key, then enter its six-digit code on iPad. The setup key is replaced by recovery codes after confirmation. |
| List, create and revoke API tokens | Native. Choose spaces, read or write access, and an expiry. Copy the full token while its sheet is open. A row opens the token's details (prefix, access, spaces, dates) with Revoke at the end. |
| List and revoke agent connections | Native. These are OAuth connections with their own scopes. A row opens the connection's details with Disconnect at the end. |

The server decides which writes need recent authentication. The app starts the matching browser ceremony only after a typed challenge. It uses the callback configured for sign-in and checks its address, issuer, state and code before exchange. The server binds the proof to the device session and action class. The same grant can cover later requests until the server expires it. The app keeps the original request in the active panel and retries it at most once. Browser dismissal, expiry, an unmatched callback or loss of the active account cancels the pending work.

Reads and writes use the active account's issuer, instance and user. Writes bind to the local sign-in revision so they cannot move to a newer session during confirmation. Each section keeps its last successful view in memory while the panel stays mounted. Signing out of this iPad is available offline. It uses the existing revocation queue. Other writes require a connection and are never queued. A token, setup key or recovery codes stay in the open sheet through network changes. An explicit dismissal discards them. Copy puts the selected value on this device’s clipboard for two minutes.

Ending this iPad uses the same recovery flow as normal sign-out. The app removes the credential and offers to export, discard, or keep the unsent work for later. The pending work remains until that choice is resolved. An expired session locks the replica and presents sign-in again. Signing in to the same account unlocks it.

## Signed-in simulator check

Use the assigned iPad simulator, a T3 `agent-device` command bound to it, and the connection fixture. The fixture creates disposable accounts and installs a separate app build.

```sh
NIBLOFT_SIMULATOR_UDID=<assigned-simulator-udid> \
NIBLOFT_IOS_AGENT_DEVICE=<bound-agent-device-command> \
pnpm --filter @nibloft/mobile ios:connection-check --security
```

The check uses the real local server for the two device sessions, step-up and revocation. It disconnects the app transport at the fixture to exercise the online-only controls. It signs out with an unsent page edit in both appearances and checks the recovery choice and final purge. It also checks that expiry locks and retains the replica. The simulator uses a narrow window for large text and the full screen for mutations. The report is in `.ios-build/security-result.json`. Screenshots are in `.ios-build/security-r02/`. The fixture masks credential values.
