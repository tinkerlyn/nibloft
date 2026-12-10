# iPad connections

## Browser sign-in

Import `beginAuthorization`, `completeAuthorization`, `ConnectionError` and the types below from `src/connection/index.ts`.

```ts
beginAuthorization(profile: ServerProfile, options?: AuthorizationOptions): Promise<{
  authorizeUrl: string;
  handle: PendingAuthorization;
}>;
completeAuthorization(handle: PendingAuthorization, callbackUrl: string | null): Promise<AccountIdentity>;
```

Call `connectServer` first to discover a profile. Pass a redirect URI that the installed app supports and the server advertises in `options.redirectUri`. The connection helper’s fallback is `nibloft://oauth/callback`, which requires the server to allow the app link. The sign-in screen passes the callback explicitly based on the [build and server settings](sign-in.md#choose-a-signing-mode). The `deviceName` defaults to the model label “iPad”. `appVersion` is optional. The app removes control and bidi formatting characters and limits these labels to 80 and 40 UTF-16 code units at a Unicode character boundary. Open `authorizeUrl` in the system authentication session and hand its callback to `completeAuthorization`. Pass `null` when the browser cancels. Declining consent consumes the handle and returns `cancelled` with `details.reason === "access_denied"`. Each handle is opaque and single-use.

When reconnecting an account that needs sign-in, pass its `AccountIdentity` as `options.expectedAccount`. The issued session must identify the same issuer, instance and user. A mismatch returns `identity_mismatch` with optional display-only name and email in `details.account`. Both fields have controls removed and are limited to 120 and 254 UTF-16 code units, respectively. The app attempts to revoke the new session at its issuing server and leaves the expected account and its data untouched. If the revoke fails, the app discards the access token and keeps only the refresh token and metadata needed to retry in the Keychain revocation queue. Omit `expectedAccount` for ordinary sign-in or to add an account.

Keep Cancel disabled while `completeAuthorization` is exchanging the code and committing the session. A failed exchange requires a fresh browser authorization. If the app is interrupted, launch recovery keeps the previous account state or restores the completed sign-in, depending on whether the Keychain write committed.

## Identity and storage

A profile key is the pair of the canonical issuer and the discovery instance ID. An account key adds the authenticated user ID. Use `canonicalAccountTuple(identity)` for the ordered `[issuer, instanceId, userId]` identity and `await partitionId(identity)` for paths or filenames. It produces lowercase SHA-256 hex of the JSON tuple, in the same order used by the replica store. `accountKey(identity)` serves as the Keychain lookup key. Issuer strings are bounded and canonical, instance IDs are lowercase hexadecimal, and user IDs are at most 128 visible ASCII characters. Profile and account metadata can be used offline.

A canonical issuer that differs from the entered address requires confirmation and a new probe. Aliases that declare the same issuer converge on one profile. The built-in hosted profile is pinned to `https://app.nibloft.com`. Issuers reporting the same instance ID remain distinct and get a visible shared-ID notice. Neither issuer can claim the other’s account. `forgetServer(profile)` removes a profile only when it has no account entries. A change at an existing issuer blocks the old account and keeps its metadata and local partition. Signing in to an explicitly accepted replacement creates a separate partition, including when both servers report the same user ID.

Connection state reports whether an account is signed out, connecting, online, offline, needs sign-in, needs an app upgrade, or points to a changed server identity. Only the authenticated account identity returned by sign-in can select a replica. Sign-out, session loss and instance replacement leave the replica and outbox to their owners. Discovery identity is one prerequisite for replay. Sync must also enforce its server replay generation and operation-specific authorization.

The local Swift module controls the credential pair, refresh journal and install marker in one place. It keeps both credentials and any pending refresh request in one atomic Keychain item per account. Its access class is `AfterFirstUnlockThisDeviceOnly` and synchronizing the item is disabled. A sandbox install marker gates the entire credential namespace on first use. Keychain operations run before that marker is published on a new install. The connection catalog stores public profile and account metadata. A sign-in intent in the catalog becomes active only when the matching Keychain write commits. On launch the app reconciles any remaining intent before publishing accounts. The versioned catalog validates stored identities and discovery metadata, and reads older unversioned catalogs as version 1. If storage is unavailable or the primary file is corrupt, the snapshot reports a typed `startupError` and foregrounding or Retry can reattempt loading. The debug screen offers explicit recovery from the last saved copy and preserves the damaged file. The backup may be older than the primary catalog.

## Requests

The Swift transport uses an ephemeral URL session with redirects, cookies and credential storage disabled. The client checks canonical authority and path boundaries before any authenticated request. Discovery and metadata requests carry no authentication. A validated descriptor is reusable for 60 seconds. Starting at 45 seconds the client can check in the background with the original ETag, and route-level authorization or contract failures also trigger checks. A host that reports a changed identity or unsupported contract loses its cached descriptor. On launch or after expiry the client checks the selected issuer before using credentials. Mobile API versioning uses `/api/mobile/v<version>/…`, which is how the server selects the contract. The S02 server can sign in before S03 is available. `operations.access.scopedRequests` gates later content calls.

Access lifetime is relative to monotonic time in the running process. On relaunch the client can use the persisted access credential and responds to the server's 401. The native module locks refresh by account across JavaScript runtimes in one app process. The predecessor and request ID are journaled before dispatch so a process interruption cannot result in a new ID for a token the server may have consumed. A definitively unsent request can reuse its ID with a fresh start time. A timeout, lost response or interruption with uncertain delivery retains the original 30-second window. The client publishes the successor after the atomic Keychain write. A 30-second cooldown prevents immediate rotations of a fresh token. Three consecutive rejections of fresh credentials move the account to needs sign-in.

The transport streams UTF-8 text with a 256 KiB cap for discovery and token replies and an 8 MiB default for JSON. It checks declared size and counts received bytes. `maxResponseBytes` overrides the JSON limit up to 32 MiB. `timeoutMs` overrides the 8-second total deadline. `response_too_large` ends the request without retry. File and large-body streaming transfers belong to the asset work. `ConnectionError.details.serverCode` carries a safe, bounded server error identifier when present.

Sign-out commits the signed-out catalog status before queuing the revoke. Three consecutive rejections of fresh credentials use the same order when they move an account to needs sign-in. Startup finishes any interrupted cleanup by queuing the revoke from the disabled credential before deleting it. Queued records stay in a separate Keychain item for up to 24 hours, and the client rechecks issuer identity before retrying. Startup, foregrounding and connectivity changes can retry the queue. Failed sign-ins and replaced sessions get a best-effort revoke and queue a retry if needed. A process kill before the app receives the token or records the old session, inaccessible Keychain, an unreachable issuer after the retry window, or an uncertain local commit can leave a session to expire on the server.

The catalog, sign-out and invalidation assume one JavaScript runtime. The native module coordinates refresh, sign-in for the same account and the revocation queue across runtimes. Draining the queue holds its lock while discovery and revocation requests run. New revocation records may wait for an in-progress drain.

The client models and checks path-prefixed issuers. The current server release rejects path-bearing `APP_URL` for mobile discovery. Integration with that release uses root issuers.

Links longer than 8,192 characters are rejected. Universal links select the most specific known canonical issuer and only accounts on that exact profile. A private content link is `nibloft://open?url=<percent-encoded HTTPS page URL>`. OAuth callbacks go to the browser sign-in flow. Unknown HTTPS pages are returned to the caller as candidates for adding a server. More than one eligible account requires a choice.

## Local checks

`pnpm --filter @nibloft/mobile test` includes a real-server test that starts two Nibloft databases behind separate loopback HTTPS listeners. It drives S02's consent endpoint, drops the first rotation response, recovers the successor, and checks revocation and isolation.

`pnpm --filter @nibloft/mobile ios:connection-check` builds an embedded Release check for an iPadOS 26 simulator. It uses a dedicated app identifier, an ad hoc Keychain group and a temporary loopback CA. Set `NIBLOFT_SIMULATOR_UDID` to the assigned simulator. The check authenticates to both fixtures and verifies wrong-account revocation, streaming limits, refresh coordination across two clients, and contract handling. It also recovers a damaged catalog on relaunch, signs out one account, and simulates a fresh install with a stale Keychain item. Results are in `.ios-build/connection-result.json`.
