# Mobile push contract

The protocol between the iPad app, its Nibloft server and the publisher relay. The [push relay threat model](../../docs/mobile/push-relay.md) describes the parties, what each learns and the retention limits. [Message fixtures](test/fixtures/messages.json), the [rejection corpus](test/fixtures/rejected.json) and the [cryptographic vectors](test/fixtures/ed25519.json) are portable JSON.

The package is TypeScript and Zod only. It uses no Node built-ins, DOM or `TextEncoder`, so the app runs it under Hermes. The sources import each other with `.js` suffixes; the app's Metro config must resolve them for this package before P03 imports it (today `apps/mobile/metro.config.cjs` strips the suffix only for `shared` and `surface`). Ed25519 verification and HMAC-SHA-256 come from the caller through [`PushCrypto`](src/signing.ts): Node `crypto` on the relay and the server, CryptoKit through a native module in the app. Each `decide…` and `accepts…` function in [authorization.ts](src/authorization.ts) takes the state the caller looked up and returns the decision. Storage, atomicity and random numbers stay with the caller.

## Wire rules

The relay has its own `GET /discovery` with the strict inclusive `minContractVersion` and `contractVersion` envelope. This release takes versions 1 to 2. Pick the highest shared version. An empty intersection disables relay push. The messages, paths and signatures are the same in both, so the paths stay under `/v1/`.

Version 2 adds two alert kinds, `assigned` and `watched`. That is how a server learns whether the relay takes them: a relay of version 1 would refuse such a send. [`pushKindsOf`](src/wire.ts) gives the kinds for a negotiated version, and the server sends no others. A server from before version 2 goes on with version 1 and the first three kinds.

Parse every relay and registration body with [`parsePushBody`](src/json.ts) before anything else reads it. It rejects bodies over 2,048 UTF-8 bytes, malformed JSON, and a member name repeated at any depth (also when escaped differently), then applies the strict schema. All objects are strict, including nested ones. Read push headers with `readSenderProof` or `readInstallationSignature`. They reject repeated headers in both forms Node produces: an array, or values joined with a comma. Times are positive safe integers in UTC Unix seconds, and a deadline is exclusive.

Use TLS on both legs with no redirects. The official build pins the publisher relay origin independently of mobile discovery. Apply `Cache-Control: no-store` to relay and registration responses. Do not log request or response bodies or the push headers.

Every relay rejection carries `relayTime`, the relay clock in Unix seconds, so a caller can see its own clock skew.

## Identifiers

All opaque values are canonical RFC 4648 base64url without padding, with an exact length. Validators check length and alphabet only. Nothing tries to judge whether bytes look random.

| Field              | Bytes | Minted by                                            | Reaches                                                            |
| ------------------ | ----- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| `instanceHandle`   | 32    | Server (Ed25519 public key)                          | Relay, app                                                         |
| `installationId`   | 32    | App (Ed25519 public key)                             | Server, relay, Apple, device                                       |
| `nonce`            | 32    | Relay (no state: window start and a relay-keyed MAC) | App or server; in an enrolment challenge also Apple and the device |
| `secret`           | 32    | Relay                                                | Apple and the device only                                          |
| `receipt`          | 32    | App (HMAC)                                           | Relay                                                              |
| `grant`            | 32    | Relay                                                | App, server                                                        |
| `capabilityId`     | 24    | Relay                                                | Server, app                                                        |
| `eventHandle`      | 24    | Relay                                                | Server, Apple, device                                              |
| `idempotencyKey`   | 16    | Server                                               | Relay only                                                         |
| `apns-collapse-id` | 32    | Relay (HMAC)                                         | Apple, device                                                      |
| `intentId`         | 24    | Server                                               | App                                                                |

A device token carries 1–256 APNs bytes. The topic is an ASCII bundle identifier up to 128 bytes. The relay permits exact publisher-configured `(topic, environment)` pairs with separate APNs credentials and endpoints for sandbox and production. An installation keeps its original pair. Token rotation within that pair needs a new challenge. There is no fallback between pairs.

Each server generates one Ed25519 key for its canonical issuer and instance ID, outside database backups. An independent clone generates a new key even when it restores the same database ID. There is no rotation path for this key short of fresh consent from every user, and losing it has the same effect. The app generates a separate Ed25519 key for each consent and device session. It pins the sender key with the exact issuer, [discovery instance ID](../../docs/mobile/discovery.md#instance-identity-backups-and-clones), account and session. A sender key change requires fresh consent and a new installation key.

## Key and signature rules

A public key is valid only if all four hold. [`isValidEd25519PublicKey`](src/ed25519.ts) applies them, and the `instanceHandle` and `installationId` schemas use it, so a key is checked wherever it enters.

1. The 255-bit `y` value is below p = 2²⁵⁵ − 19. A `y` encoded as `y + p` is rejected. (Byte check.)
2. The sign bit is clear when `x` is zero. This rejects the negative-zero encodings of `y = 1` and `y = p − 1`. (Byte check.)
3. The point decodes (RFC 8032 section 5.1.3) and is not one of the eight points of small order. The eight canonical encodings are in the [vectors](test/fixtures/ed25519.json).
4. The point lies in the prime-order subgroup: `[L]A` is the identity, where L is the group order. This rejects mixed-order points, an honest key plus a torsion point.

Steps 1, 2 and the list in step 3 are byte comparisons. Step 4 and the curve test need curve arithmetic, which the package does in plain TypeScript with `BigInt`. Results are cached per key, up to 1,024 keys per process. A new key costs about 1 ms in Node. Under Hermes on an M3 Pro Mac it took a median of 12 ms (Metro-transformed source) to 19 ms, with outliers up to about 60 ms. No iPad has been measured; expect similar on an M-series iPad and perhaps twice that on an A-series one. The app should therefore validate keys off the interaction path, for example when it loads its bindings at launch, so each key is checked once per launch before any push arrives. The vectors list 55 encodings: all eight small-order points, every non-canonical encoding of them, every `y + p` encoding, an off-curve value, three mixed-order keys and two valid points. Without this rule, Node and CryptoKit accept 53 of the 53 rejected encodings as keys.

A signature is valid only if all of the following hold. [`verifyPushSignature`](src/signing.ts) applies them, and it calls the platform verifier only after the first three pass.

1. It is exactly 64 bytes, `R ‖ S`.
2. `S`, read as a little-endian integer, is below L.
3. `R` passes the same four point rules as a key.
4. The RFC 8032 equation holds for PureEdDSA with no context or prehash.

With `A` and `R` both in the prime-order subgroup, the cofactored check `[8][S]B = [8]R + [8][k]A` and the cofactorless check `[S]B = R + [k]A` give the same answer. The choice of platform verifier cannot change a verdict. The [signature vectors](test/fixtures/ed25519.json) cover the cases where verifiers can differ. These are an identity key with an identity `R`, an order-8 key with an order-2 `R`, mixed-order keys, a mixed-order `R`, an identity `R` with an honest key, and `S + L`. Raw Node and raw CryptoKit both use the cofactorless equation. CryptoKit, Node 22, and Node 24 and 26 before 24.19 and 26.5 accept four of the edge cases that the rules reject. Newer Node versions refuse small-order keys and `R` values themselves and accept only one of the four, a mixed-order key. The rules reject all four before the platform verifier runs, so verdicts under the contract are the same on every version.

## Canonical encoding

Every signed or MAC'd message is encoded the same way. Start with the domain string `nibloft-push/1/<action>` (ASCII). Then add the fields in the order below. Each part is written as its length (two bytes, big-endian) followed by exactly that many bytes. The encoded parts are:

- base64url fields as their decoded bytes;
- `environment`, `topic`, `kind` and `instanceId` as their ASCII bytes;
- integers as 8-byte big-endian unsigned values;
- a null `replaces` as a zero-length part.

The field count is fixed for each domain, so different inputs never produce the same bytes. [`pushSigningBytes`](src/signing.ts) parses the body against the action's schema first. A value outside its grammar throws instead of producing bytes.

| Domain                | Key                        | Fields in order                                                                  |
| --------------------- | -------------------------- | -------------------------------------------------------------------------------- |
| `enrollment-start`    | Installation               | instanceHandle, installationId, nonce, environment, topic, deviceToken, replaces |
| `enrollment-proof`    | Installation               | instanceHandle, installationId, nonce, receipt                                   |
| `registration-commit` | Installation               | instanceHandle, installationId, instanceId, intentId, grant                      |
| `enrollment-redeem`   | Instance                   | instanceHandle, installationId, grant, expiresAt                                 |
| `app-revoke`          | Installation               | instanceHandle, installationId, nonce                                            |
| `sender-revoke`       | Instance                   | instanceHandle, installationId, nonce                                            |
| `send`                | Instance                   | instanceHandle, capabilityId, idempotencyKey, kind, expiresAt                    |
| `feedback`            | Instance                   | instanceHandle, capabilityId, validUntil                                         |
| `enrollment-receipt`  | HMAC key: challenge secret | installationId, deviceToken, topic, environment, instanceHandle, nonce           |
| `collapse-id`         | HMAC key: relay secret     | instanceHandle, installationId, idempotencyKey                                   |

Signatures are 64 raw bytes, encoded as 86 base64url characters. Send the signature as `Nibloft-Push-Signature`. Redeem, sender revoke, send and feedback also carry `Nibloft-Push-Instance`. Proxy logs must redact both.

`test/cryptokit/verify-vectors.swift` checks every vector with CryptoKit. It rebuilds each encoding from this table, not from the TypeScript code. It also checks the seeds, signatures, receipt, collapse ID and nonce, and the byte part of the key and signature rules. It does not do curve arithmetic: for the off-curve and mixed-order vectors it checks that the byte rules pass them and takes the "rejected" verdict from the fixture. Agreement between Node and the app therefore rests on both running this package's TypeScript rule (checked under Hermes in review) and on the platform verifier seeing only inputs that passed it. Run it from this directory with `swift test/cryptokit/verify-vectors.swift test/fixtures/ed25519.json`. The Node side is in the package tests.

[`test/build-fixtures.ts`](test/build-fixtures.ts) builds all three fixture files from fixed seeds, with its own curve arithmetic for the torsion and mixed-order points. `test/fixtures.test.ts` fails if a committed file differs from its output. After a deliberate change, rewrite them with `WRITE_FIXTURES=1 pnpm vitest run test/fixtures.test.ts`. [`test/point-rule.test.ts`](test/point-rule.test.ts) checks the key rule against points built by construction, with separate affine arithmetic.

## Enrolment

1. **App → server.** After explicit consent and iPadOS authorization, the app generates its installation key and calls `POST /api/mobile/v1/push/registration/prepare` with the public key and its S02 mobile bearer. The server requires client `nibloft-ipad` and a live mobile principal. It refuses a key already bound to another device session or account (`acceptsRegistrationPrepare`). It returns an intent valid for 10 minutes with both public keys, its `instanceId` and a one-time intent ID (`buildRegistrationIntent`). It stores the intent against the S02 session ID, the account ID and the installation key. The app checks the pinned instance and installation before using the intent.
2. **App → relay: nonce.** `GET /v1/nonce` returns `{ nonce, expiresAt, relayTime }`. Enrolment and revoke sign this nonce instead of a time, so the iPad clock never matters. The relay keeps no state for it ([`relayNonceFor`](src/signing.ts)): the nonce is the start of the current 30-second window as 8 big-endian bytes, followed by the first 24 bytes of HMAC-SHA-256 under a relay-only key over the `nonce` encoding of that window start. It is valid until 2 minutes after the window start, so between 90 and 120 seconds after it is fetched. Every caller in a window gets the same nonce, and one nonce serves every start, proof and revoke the app makes in its life. A cache or CDN may serve the response until the window ends; `relayTime` is then up to 30 seconds old. [`verifyRelayNonce`](src/signing.ts) checks it: the window start is on the 30-second grid, not in the future and at most 2 minutes old, and the MAC matches.

   Relay replicas must keep their clocks within a second of each other (NTP). A replica whose clock is behind refuses a nonce from a window that has not started on its clock, so for that many seconds after each window start it answers `nonce_invalid`. Fetching again inside the same window returns the same nonce. When the app gets `nonce_invalid` for the nonce it just fetched, it waits until the next window starts (30 seconds after the window start, which is `expiresAt` − 120 on the relay clock) and fetches again. It tries at most three windows in a row before deferring to the next foreground.

3. **App → relay: start.** The app records the pending start locally, signs `enrollment-start` and sends it to `POST /v1/enrollment/start`. The body has both keys, the nonce, the APNs target and `replaces`, which is the current capability ID, or `null` at first enrolment. `decideEnrollmentStart` checks the following, in this order, cheapest first:
   1. the attempt already stored under (installation key, nonce), if it has not passed its deadline; without one, the nonce, with `verifyRelayNonce` (`nonce_invalid`);
   2. the client address's `unverifiedPerAddress` budget (`rate_limited`). Every start that gets this far counts against it;
   3. the installation signature (`enrollment_rejected`). Only now does the relay spend a signature check;
   4. the stored attempt: an exact retry is `coalesced`; a changed body, or a retry after the proof consumed it, is `attempt_spent`;
   5. that the pair has no tombstone (`enrollment_rejected`), and the route allowlist (`route_unavailable`);
   6. `replaces`, against the installation key's **live** capability under any instance. A capability is live while it is active and its lease has not ended (`liveInstallation`).

   Each decision says whether the signature was verified (`verified`). The relay counts `installationControl` for the key only on verified decisions, and checks it before acting on one.

   The `replaces` rule:

   - No live capability (none ever, lease lapsed, revoked, token invalid, or the relay has purged the record): the start is a fresh enrolment and `replaces` is ignored, whatever it names.
   - A live capability under another instance or another route: `enrollment_rejected`.
   - A live capability under this instance and route: `replaces` must name it. Otherwise, including `null`, the answer is `capability_mismatch`.

   `replaces` never authorizes anything. What authorizes an enrolment is the installation signature, the receipt that proves the device received the challenge, and the server's commit and redeem. A start that ignores `replaces` can only come from the holder of the installation key, and while a capability is live nobody can replace or duplicate it without naming it. The relay therefore needs no rule for how long it remembers an expired capability.

   On `challenge` the response is `202` with the nonce and a 2-minute deadline.

4. **Relay → APNs → app.** If the target's challenge budget allows, the relay stores the attempt with a fresh 32-byte secret. The record holds the start, including the device token. It keeps the record until the attempt's deadline, also after a proof consumed it, and that deadline is never earlier than the nonce's, so a replayed start finds it. It then queues a silent push carrying `installationId`, `nonce` and `secret`. Challenges go through their own queue and APNs connection pool, separate from alerts, so a flood of challenges cannot delay alerts. The secret never appears in an HTTP response. The app takes the challenge only from the OS notification callback, and only for its own pending start with the same installation key and nonce (`enrollmentProofFor`). Several profiles can use the same nonce, so the installation key picks the attempt.
5. **App → relay: proof.** The app computes `receipt = HMAC-SHA-256(secret, enrollment-receipt encoding)`. The encoding covers its key, the token, topic, environment, the instance key and the nonce. The app signs `enrollment-proof`, which includes the receipt, and sends it to `POST /v1/enrollment/proof`. `decideEnrollmentProof` finds the attempt, recomputes the receipt from the stored secret and compares it in constant time, and only then checks the signature. Only a correct receipt and signature consume the attempt and return a one-use grant that lives 2 minutes. On consumption the relay erases the secret and records the receipt and the grant on the attempt. An exact proof retry after a lost response, while the grant lives, gets the same grant back, so a lost response does not cost another challenge. After the grant deadline, the app starts enrolment again from the beginning with a new challenge for the same installation key, since a proof retry after the attempt expires gets `enrollment_rejected`. The proof depends on the delivered secret itself. A signature alone, even one that verifies for every message, cannot pass.
6. **App → server → relay.** The app signs `registration-commit` and sends it to `POST /api/mobile/v1/push/registration/commit` with its bearer. `acceptsRegistrationCommit` checks the following:
   - the intent: unexpired and unused;
   - the session and the account, which must be the same as at prepare;
   - every field;
   - the installation signature.

   The server signs `enrollment-redeem` with the requested lease deadline and calls `POST /v1/enrollment/redeem`. `decideEnrollmentRedeem` verifies the sender before it reads the grant, and reads the grant only in that sender's scope. It then checks the following:
   - the lease, which must end between 6 days (`MIN_LEASE_SECONDS`) and 7 days from now (`time_out_of_window` otherwise);
   - the grant's installation and generation;
   - that the pair has no tombstone;
   - the cap of 8 active installations per APNs token, `installation_limit` (a rotation does not count).

   On success the relay issues the capability atomically. The receipt goes to the server and then to the app. The server stores it with the original device session, and the app stores it with the pinned profile.

**Silent challenge budget.** Apple asks for no more than two or three background pushes an hour, and an app holds only the newest background notification. The app therefore enrols one profile at a time: it waits for each challenge, or the start deadline, before starting the next. The relay sends at most 3 challenges an hour per token, topic and environment. Beyond that it answers `rate_limited` with `retryAfterSeconds` and sends nothing. The count is per target and does not depend on whether the token is valid, so the answer reveals nothing about the token. The app enrols only in the foreground, where iPadOS delivers silent pushes to the running app. It waits until the start deadline for a challenge. At first enrolment, right after the user turns push on, it may retry twice more in that hour if none arrives, at least 10 minutes apart. Renewals and recoveries follow the schedule below instead. After that it shows "Finishing notification setup later" in notification settings and tries again on the first foreground after `retryAfterSeconds`. iPadOS can still drop a silent push, for example in Low Power Mode, and then the attempt simply restarts later.

**Failures and what the app does.** Every enrolment answer has one app reaction:

| Status                | HTTP                                              | Meaning                                                                                                    | App reaction                                                                                                |
| --------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `nonce_invalid`       | 409                                               | The nonce is expired, forged, or from a window this replica has not reached.                               | Fetch a nonce; if it is the same one, wait for the next window (above).                                     |
| `rate_limited`        | 429                                               | An address, key or challenge budget is full.                                                               | Retry after `retryAfterSeconds`. Defer to a later foreground if that is long.                               |
| `attempt_spent`       | 409                                               | This key already used this nonce: a changed start, or a retry after the proof consumed the attempt.        | Start again with the next window's nonce.                                                                   |
| `capability_mismatch` | 409                                               | A live capability exists and `replaces` does not name it.                                                  | Recover the receipt (below).                                                                                |
| `route_unavailable`   | 409                                               | The relay does not serve this build's topic and environment.                                               | Stop. Show "Notifications are unavailable in this version" and try again only after an app update.          |
| `installation_limit`  | 409 (to the server; the commit answer carries it) | The token already has 8 live installations.                                                                | Show that notifications are on for too many profiles on this iPad. Retry only after the user turns one off. |
| `enrollment_rejected` | 409                                               | Anything else: a bad signature, a tombstoned pair, a key live under another instance, a bad or used grant. | Discard this key. Enrol later with a new key, subject to the recovery limit below.                          |
| `time_out_of_window`  | 400                                               | A server-signed time is outside its window, such as a lease shorter than 6 days.                           | Server error. Show a status for that server and retry on a later foreground.                                |

**Recovering a lost receipt.** A redeem can succeed while its receipt never reaches the app, and the next start then gets `capability_mismatch`. The app repeats its last commit, byte for byte, to `POST /api/mobile/v1/push/registration/commit`. The server answers it with [`decideCommitRetry`](src/authorization.ts): the stored receipt for the identical commit from the same session and account with a valid installation signature, at any time while the receipt is kept. There is no intent deadline on this path. The server keeps the commit and receipt until the lease ends, the registration is revoked, or a renewal replaces them. With the receipt the app starts again naming that capability. Only a definitive refusal leads to recovery: `404`, or a receipt for another installation or for the capability the relay just refused ([`classifyCommitRetry`](src/maintenance.ts)). A network error, a timeout, 401, 429 or any 5xx is retried later and never makes the app revoke a working enrolment. Recovery is an app revoke followed by enrolment with a new key, at most once per profile a day.

## Lease, renewal and lifecycle

A lease lasts between 6 and 7 days. The server asks for 7 days. It does not shorten the lease to the S02 session's deadlines; it sends a sender revoke when the session ends, and it checks session liveness on every enqueue and send. S02 refresh keeps the session ID unchanged, and any event that revokes the session disables its registration and queues a sender revoke.

- **Renewal.** On each foreground, the app renews when less than 4 days of the lease remain. Renewal runs only in the foreground, like enrolment, because the challenge is a silent push. Every challenge comes out of the token's 3 an hour, shared by every profile and server on the iPad, so the app chooses what runs with [`planPushMaintenance`](src/maintenance.ts) and runs at most one item at a time:
  - at most one renewal per installation every 6 hours, whatever the lease says;
  - at most one recovery per profile every 24 hours; after that the app stops and shows "Notifications for this server need attention" for that profile;
  - while a commit retry has no definitive answer, no recovery;
  - the profile whose lease ends soonest goes first, and a server instance that already had a challenge this hour waits while another instance's profile is ready. That can leave the third challenge of an hour unused, which is the price of not letting one server crowd out the others.

  A server cannot shorten this: the relay refuses a lease under 6 days, so a fresh lease is always 2 days above the renewal threshold. Renewal is the enrolment above with `replaces` set to the current capability and the same installation key. Rotation retires the old capability, and pending sends under it fail with `capability_revoked`. A processed grant or proof cannot issue a second capability.

- **Lease lapses.** This happens when the app is not opened for 7 days. The relay answers the server's sends with `capability_expired`. The server marks the registration as lapsed, stops sending, and keeps adding to the installation's pending list. Local reminders the app scheduled itself still fire. On the next foreground the app renews with the same key. The lapsed capability is no longer live, so the start is accepted whether `replaces` names it or is `null`, and whether or not the relay still remembers it. Until renewal succeeds, it shows "Notifications paused: open Nibloft at least once a week to keep them on" in notification settings. The pending list shows what arrived in the meantime.
- **Notifications turned off in iPadOS Settings.** APNs keeps accepting while the app cannot know. On every launch and foreground, and before every renewal, the app reads its notification settings. If alerts are no longer authorized, it revokes every installation (app revoke and server `DELETE`), disables the local bindings, and shows "Notifications are off in iPadOS Settings" with a link. Until then, the relay keeps sending and iPadOS discards the alerts. This is bounded by the next foreground or the lease. When authorization returns and the in-app setting is still on, the app enrols again with a new key.
- **One installation key under two accounts on one instance.** The server refuses the second prepare (`acceptsRegistrationPrepare`), and commit requires the same session and account as prepare. The app generates a key per profile and session, so this only happens with a modified app.
- **One installation key under two instances.** The relay refuses a start or redeem for a key whose live capability belongs to another instance. Once that capability lapses or is revoked, the key holder could enrol it under another instance. Only the app holding the private key can do this, it gains nothing, and the official app never does: it generates a key per profile and session.

## Revoke

The app revokes an installation when any of these happens:

- the user signs out of the profile, or removes it;
- a token refresh returns `session_revoked` or `session_expired`;
- the user turns push off for the profile in the app;
- iPadOS notification authorization is gone (see above).

If the server is unreachable, the direct relay revoke still removes the capability, so a revoked session does not keep pushes alive until the lease ends.

The app signs `app-revoke` over a current relay nonce and sends it to `POST /v1/installation/revoke/app`, independently of the server. While signed in it also sends `DELETE /api/mobile/v1/push/registration` with the prepare body. The server checks session ownership, fetches a nonce, signs `sender-revoke` and calls `POST /v1/installation/revoke/sender`. The `Nibloft-Push-Instance` header must equal the body's `instanceHandle`.

`decideInstallationRevoke` checks, cheapest first: the `Nibloft-Push-Instance` header against the body, the nonce, then, for a pair the relay holds nothing for (no capability, attempt, grant or tombstone), the `unverifiedPerAddress` budget, and only then the signer key (the installation key for the app, the pair's own instance key for the server). A revoke of a known pair is never limited by address. Any signed pair is answered `revoked`, including an unknown pair, so a revoke can overtake the first start. In one transaction the relay does the following:

- writes a tombstone for the pair that lasts 24 hours;
- retires the capability of the pair (this instance and installation), not a capability the same key holds under another instance;
- cancels queued alerts;
- drops pending attempts and grants for the pair.

Revoke is idempotent, so its nonce is not consumed. A retry after a lost response is answered `revoked` again while its nonce is valid, and with a new nonce after that. The relay keeps the later tombstone deadline. The tombstone outlives every nonce, challenge, grant, intent and delivery deadline. No message signed before the revoke can be accepted after it expires, and the installation key is never reused.

Before revoking, the app disables the local binding and removes pending and delivered notifications for it where iPadOS allows. If it is offline, it keeps a local retry for the direct revoke.

## Send, handles and feedback

The server keeps its own event records. For each alert it creates an event row with a fresh 16-byte `idempotencyKey`, the delivery deadline (at most 5 minutes ahead) and an empty handle. It then signs `send` and calls `POST /v1/send` with the capability, the idempotency key, the kind and that deadline. The request carries no event handle and no priority. A retry after a lost response or a network error must resend the first request unchanged, with the deadline stored on the row, so the relay can return the handle it minted.

`decidePushSend` checks the following, in this order:

1. The sender signature, before any lookup.
2. The capability in the sender's own scope.
3. The deadline, against the relay clock.
4. The idempotency key, scoped to (instance, installation) so that it survives capability rotation.

A request under a key the relay already holds returns `deduplicated` with the handle minted the first time, as long as its kind and deadline are the same. Anything else under that key is `idempotency_conflict`. The `sendExchanges` vectors in [messages.json](test/fixtures/messages.json) show a first request, its unchanged retry and a retry with a new deadline. A new request goes through `sendRetryAfter`.

A send whose deadline falls after the lease end is accepted. The relay keeps trying only until the earlier of the two (`queueUntil`), so a send in the last 5 minutes of a lease still goes out while the lease lasts. The server needs no clamp of its own. The relay then mints a random 24-byte event handle, stores the accepted send until its deadline and queues the alert, all in one transaction. The server stores the returned handle on its event row. A `rate_limited` answer records nothing, so the server can retry later with the same key and a new deadline.

| Outcome                                    | HTTP | Server action                                                                                                                                            |
| ------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted` (with `eventHandle`)            | 202  | Durably queued. No delivery receipt is implied.                                                                                                          |
| `deduplicated` (with `eventHandle`)        | 200  | Already accepted. Store the handle and stop.                                                                                                             |
| `rate_limited`                             | 429  | Keep the event queued. Retry after `retryAfterSeconds` (also `Retry-After`) with a fresh deadline. Nothing was recorded, so a new deadline is safe here. |
| `idempotency_conflict`                     | 409  | The key is in use with another kind or deadline. Resend the stored first request; a server that stored it never sees this.                               |
| `time_out_of_window`                       | 400  | A signed time is outside the window on the relay clock. Compare `relayTime` with your clock.                                                             |
| `capability_unknown`                       | 404  | Unknown, foreign or unauthorized. Disable this reference.                                                                                                |
| `capability_expired`, `capability_revoked` | 410  | Retire this reference. Renewal or new consent needs the app.                                                                                             |
| `token_invalid`                            | 410  | Delete the registration for this exact capability generation.                                                                                            |
| `payload_rejected`                         | 400  | Drop the request. Repeating it cannot help.                                                                                                              |

`POST /v1/feedback` is a signed lookup of one capability in the sender's scope, with a `validUntil` at most 60 seconds ahead on the relay clock. It returns `active` or the applicable failure above. Poll after queued delivery. It reports APNs invalid-token outcomes without a relay callback. Treat APNs `Unregistered` (410) as terminal for the affected generation only. Confirm the topic, environment and provider configuration before treating APNs token-format errors as invalid tokens. If feedback has aged out and returns unknown, delete the obsolete reference. Enrolment and revoke failures use `enrollment_rejected` (409), `capability_mismatch` (409), `nonce_invalid` (409), `time_out_of_window`, `payload_rejected` and `rate_limited`.

## Rate limits

All windows are rolling and are checked atomically across relay replicas. `rateRetryAfter` defines the arithmetic, and [limits.ts](src/limits.ts) holds the numbers. A send is admitted only if all four of its scopes have room:

| Scope                                  | Limit                                                      | Why                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Installation and alert kind            | 6/minute, 24/hour for each kind                            | Mentions and replies caused by other users cannot use up the account's reminder budget.                                        |
| APNs token and route                   | 30/minute, 180/hour across all installations and instances | Caps what one iPad receives in total. One installation's full allowance (72/hour) cannot fill it.                              |
| APNs token and route, per instance key | 20/minute, 120/hour                                        | One server cannot fill an iPad's token budget, even with several profiles on it, so other servers keep at least a third of it. |
| Instance key                           | 600/minute, 12,000/hour                                    | Shares relay capacity between instances.                                                                                       |

The designed largest audience for one event is 500 installations within a minute. A mention of a larger group gets `rate_limited` for the rest. The server keeps those pushes queued and sends them when the window allows. Nothing is dropped, and every recipient's pending list is complete immediately. The publisher can raise the instance window for named instances, such as its hosted one. The per-installation and per-token limits never change.

A server can give each user a different instance key. This gains it nothing beyond the instance window and the per-instance token budget: every alert still counts against its installation and the token's own cap. Capabilities and grants exist for an instance key only through enrolment, and each enrolment needs a real device to receive a challenge and return the receipt, with at most 8 active installations per token. Revokes are the exception: a revoke for an unknown pair, under any instance key, writes a 24-hour tombstone. Those are limited per address by `unverifiedPerAddress` and by the service-wide limits.

Server duties. Send `reminder_due` before other kinds from the queue. Send only the kinds of the version negotiated with the relay. Coalesce all other kinds: while a push of the same kind for an installation is queued or sent within the last minute, do not send another. The app fetches the whole pending list on every push anyway.

### Control traffic

| Scope                  | Limit                                                    | Counts                                                                                                                |
| ---------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `nonceIssuePerAddress` | 60/minute per client address (IPv4 address, or IPv6 /64) | `GET /v1/nonce`                                                                                                       |
| `unverifiedPerAddress` | 30/minute, 300/hour per client address                   | Starts with a usable nonce, and revokes of pairs the relay holds nothing for, counted before the signature is checked |
| `installationControl`  | 12/minute, 60/hour per installation key                  | Start, proof and app revoke, counted after the signature verifies                                                     |
| `senderControl`        | 600/minute per instance key                              | Redeem and sender revoke, counted after the signature verifies                                                        |
| `feedbackPerInstance`  | 120/minute per instance key                              | Feedback                                                                                                              |
| `challengePerTarget`   | 3/hour per token, topic and environment                  | Silent challenges sent                                                                                                |

Why these scopes. A signed request is budgeted by the key that signed it, so another client behind the same address cannot use up an iPad's allowance. Before a signature is checked, though, the relay does not know who is asking, so the work it would do for a stranger is budgeted by address: the nonce, and every start or unknown-pair revoke that would reach a signature check. The nonce is cheap to serve: the relay computes one HMAC per window and stores nothing, and the response is the same for every caller in the window.

Order of checks. Every route does the cheap checks first and the signature last: the body parser and schema, then the header against the body, then the nonce MAC and window, then lookups (the attempt for a proof, the receipt HMAC, whether a revoked pair is known), then `unverifiedPerAddress` where it applies, then the signature, then the per-key budget. `decideEnrollmentStart`, `decideEnrollmentProof` and `decideInstallationRevoke` follow this order and say in `verified` whether they reached a valid signature. Proofs need no address budget: a proof without a stored attempt and a matching 256-bit receipt never reaches the signature. Routes signed by an instance key verify first, as before, and are limited per instance key after that and by the service-wide limits.

What a full burst needs. One app instance holds at most 8 installations, one per profile, on one token. Enrolling each takes a start and a proof; revoking each takes one app revoke. All of them can use the same nonce while it is valid, so the app fetches one per 30-second window. Per installation key that is 3 requests, well inside 12 a minute even with a retry of each. The whole burst is about 4 nonce fetches (a challenge round trip spans a few windows), far below 60 a minute, so even shared egress with a dozen iPads enrolling at once fits. The server's side is one redeem and one sender revoke per installation, inside 600 a minute per instance key. The silent challenge budget, not these, sets the pace of enrolment: with a rolling window of 3 an hour, 8 installations on one token take 2 hours (challenges at 0, 0, 0, then 1 hour, then 2 hours), well inside the 4-day renewal window. `fits a full enrol-and-revoke burst…` in the tests checks these numbers.

Known limits.

- **Shared-address starvation of new starts.** A client that sends starts in a loop from the same address as other iPads can use up `unverifiedPerAddress`, and those iPads then get `rate_limited` on new starts for up to a minute (an hour at most, if it keeps going). Proofs, revokes of enrolled installations, and everything the server does are unaffected, so nobody loses a working enrolment or the ability to revoke one. Renewals have days of slack. An operator who sees this can raise the budget for the address.
- **Shared-address nonce starvation.** A client that loops on `GET /v1/nonce` can use up the address budget, and other iPads behind the same address (an office, a school, carrier NAT) then get `rate_limited` for the nonce for up to a minute. Their signed requests are unaffected, and a nonce they already hold stays valid. The app retries after `Retry-After`. An operator can remove this entirely by serving `GET /v1/nonce` from a cache or CDN until the window ends, or by raising the address budget; the relay still checks every nonce it receives.
- **Fresh keys and made-up tokens.** Each new installation key has its own `installationControl` budget, and each made-up token its own `challengePerTarget` budget, so neither bounds a client that invents both per request. What bounds it is `unverifiedPerAddress`, checked before any signature work, and the relay's service-wide limits. Such a client can still store an attempt and send one APNs request per start it gets through, and enough APNs errors could get the relay's APNs identity throttled for everyone. That is why challenges have their own queue, and why P02a sets a service-wide challenge rate and evaluates App Attest as a load control. An app revoke for an unknown pair writes a 24-hour tombstone, limited the same way.
- **Several instance keys.** A server that uses a separate instance key per user gets a separate per-instance token budget for each. It still cannot exceed the token's own cap or any installation's per-kind budget.

Also apply bounded queues and service-wide abuse limits.

## APNs

The only kinds are `reminder_due` from [the due-reminder job](../../apps/server/src/reminders.ts), `comment_reply` from [thread replies](../../apps/server/src/routes/comments.ts), `mention` from comment, [page and group mentions](../../apps/server/src/mentions.ts), and, from version 2, `assigned` and `watched` from [the notices about items](../../apps/server/src/notices.ts). A notice put off until later also comes back as `reminder_due`. [`buildApnsAlert`](src/apns.ts) builds every alert from relay-made values and the kind:

- `apns-push-type: alert`, and `apns-topic` set to the bundle ID.
- `apns-priority` 10 for `reminder_due` and 5 for the others. Apple sends 5 "based on power considerations". Such pushes "might get grouped and delivered in bursts", and may be "throttled, saved in storage, and in some cases, not delivered".
- `apns-expiration` at the relay's acceptance time plus 5 minutes. Apple stores and retries until then and "may deliver after" it. A push Apple cannot deliver by then is dropped.
- `apns-collapse-id` set to the 43-character relay-keyed HMAC of (instance, installation, idempotency key). Apple's limit is 64 bytes.
- `aps.alert` holding a single bundled `loc-key`, `aps.sound: "default"` (the system sound), and `aps.thread-id` set to the installation key, which groups a profile's banners. Users can silence the app in iPadOS Settings.
- The custom keys `installationId` and `eventHandle`. There are no localization arguments, URLs, badge, mutable-content or background flag. The payload is under 300 bytes, against Apple's 4 KB limit.

The publisher's localized strings choose the visible text, which is generic.

**A remote push is a hint, not a record.** The kinds at priority 5 can be delayed, grouped or not delivered. For a device that is offline, APNs stores only one notification per bundle ID, so a later mention can replace a stored reminder, and anything still undelivered after 5 minutes is gone. The app therefore also schedules reminders as local notifications, and the pending list on the server is the source of truth for what happened. On every push and every foreground the app reads that list.

The enrolment challenge uses `apns-push-type: background`, priority 5 and `apns-expiration: 0` (one attempt, not stored), as Apple requires. Its `aps` dictionary holds only `content-available: 1`.

Sources: Apple's [Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), [Generating a remote notification](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification) and [Pushing background updates to your App](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app), checked 2026-12-09.

## App handling

Three things are separate:

1. **Delivery deadline.** `apns-expiration` controls only how long Apple tries. The app never compares it with anything.
2. **Receipt while running** (`acceptsPushOnReceipt`). The installation must be a live local binding. Its instance, account and session must match a profile that is signed in now, which need not be the one on screen. The only time limit is the lease plus one delivery window, because a send accepted just before the lease ended can arrive after it.
3. **Tap** (`pushTapTarget`). This is not limited by time. If the installation and account still match, the app opens that profile, switching to it if needed, and asks its server. Switching profile on a tap must pass the same local unlock as launching into that profile (P03). The server decides whether the event still exists and is readable.

On any push, received or tapped, the app asks its server for the installation's pending notifications on the pinned origin with that profile's bearer. The handle only picks which entry to open and dedupes against local reminders (`pickPendingNotification`). The push can arrive before the server has stored the handle the relay returned. That entry then has no handle yet, and the app shows the pending list instead of a single item. The app never depends on the handle resolving, never navigates from the handle alone, and never sends a bearer to an origin a notification names.

S13 defines the pending-notifications route. It must return each entry's `eventHandle` (or `null` until stored) and kind, and check current account, session, installation, event audience and resource access.
