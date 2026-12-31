# Push relay

The publisher operates one relay for the official iPad app, because only the publisher holds the APNs keys for its signed build. Hosted and self-hosted instances use the same protocol after the user opts in. The app gets APNs tokens from iPadOS and sends them only to the publisher relay. The selected Nibloft server owns consent records, device sessions, event audiences and access to event details.

The planned mobile discovery flag is `operations.push.registration: true`. The app checks it after negotiating the mobile contract. The flag and registration routes arrive with S13. The [push contract](../../packages/mobile-push-contract/README.md) defines the relay version, wire messages, key and signature rules, lifetimes, rate limits and app handling.

## What each party learns

- **Server.** It learns public keys, grants, capability IDs, the relay-minted event handles, and the status of its own capabilities. It never receives the APNs token.
- **Relay.** For each installation it learns the APNs token, topic and environment, the instance and installation public keys, and the request IP and timing of enrolment and revoke. For each send it learns the capability, the server's idempotency key, the kind and the deadline. It receives no issuer, origin, account, session, title, text, name or resource ID, and it has no credential for resolving an event on the instance.
- **Apple and the device.** Apple receives the token, the topic, the installation key (as `thread-id` and in the payload), the relay-minted event handle, the relay-keyed collapse ID, the kind's fixed localization key, priority and sound, and the timing. The device additionally shows the generic localized text for the kind. Neither receives the instance key.

### What a server can still convey

A server chooses some values in each send. Before this design it chose about 322 bits per send. 312 of them were in the event handle and dedupe key, and they reached Apple and the device. Now:

| Server choice                                                  | Bits per send                               | Seen by                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `idempotencyKey`                                               | 128                                         | The relay only. It is kept until the send's deadline, at most 5 minutes, and is never forwarded.             |
| `expiresAt`                                                    | about 8.2 (one of 300 seconds)              | The relay only. `apns-expiration` is counted from the relay's acceptance time.                               |
| `kind`                                                         | about 2.3 (one of five)                     | Relay, Apple and the device, as a fixed text, priority and sound. This is the alert itself.                  |
| Which installation (`capabilityId`)                            | log₂ of the instance's installations        | The relay. Apple and the device see which device receives the alert.                                         |
| Reusing an idempotency key after its deadline                  | log₂ of the earlier banners still displayed | Apple and the device see a collapse ID again, and the newer banner replaces the older one the server picked. |
| `R` in each send, redeem, sender revoke and feedback signature | about 252                                   | The relay only. The signer picks the per-signature `r`, so a valid signature is not unique.                  |
| JSON whitespace and member order                               | up to the 2,048-byte body                   | The relay only.                                                                                              |
| Timing                                                         | Unbounded                                   | Everyone downstream.                                                                                         |
| Using a different instance key per user                        | log₂ of the keys                            | The relay only.                                                                                              |

So no server-chosen bytes reach Apple or the device. What reaches them is the kind, the choice of device, which banner a reused collapse ID replaces, and timing. The relay can see at least 138 chosen bits per send in the validated fields, about 252 more in each signature's `R`, and whatever the JSON formatting carries, plus timing and the choice of installation and instance key. These are covert channels between a server and the relay. A cooperating server does not use them, and the relay stores none of them beyond the deadline.

### Linking one iPad across servers

Every installation on one iPad carries the same APNs token for the app. The relay can therefore tell that installations under different instances belong to one device, and it sees the device's IP when the app enrols or revokes, or fetches a nonce from the relay rather than a cache. Apple can link them the same way.

Nothing in version 1 prevents this. The token is needed to deliver, and per-instance tokens do not exist on iPadOS. Some things reduce it:

- The relay keeps raw tokens only while a capability or enrolment needs them.
- Per-target counters use a relay-secret HMAC of the token.
- The alert payload carries no instance key, so Apple cannot group installations by server from the payload.
- The token changes when the app is reinstalled or restored to a new device.

## Threats and limits

- **Weak or crafted keys.** Small-order and non-canonical Ed25519 keys let one signature verify for every message. Mixed-order keys and `R` values make cofactored and cofactorless verifiers disagree. The contract rejects every such key wherever it enters and every such signature before the platform verifier runs, so every party reaches the same verdict. The [vectors](../../packages/mobile-push-contract/test/fixtures/ed25519.json) enumerate the cases.
- **Stolen APNs token.** Someone with a leaked token can start an enrolment with a key of their own, but cannot finish it. The proof is an HMAC keyed by the secret that APNs delivers to the device. It covers the installation key, token, topic, environment, instance key and nonce. The app answers only its own pending start. Without the secret no signature helps. An attacker who knows a token can still cause up to 3 silent challenges an hour to that device. That uses up the device's own challenge budget, and with 3 starts an hour, each under a key of their own, the attacker can deny that device enrolment and renewal for as long as they keep it up. Existing leases keep working until they end. This needs a leaked token. The relay reveals nothing about whether the token is valid.
- **Foreign sender or stolen grant.** A capability ID or grant alone gives no rights. The relay verifies the sender key before any lookup and only looks up state under that key. Foreign and unknown references get the same response. There is no list endpoint and no usage feedback about other instances. A stolen sender private key can impersonate that instance until its leases end or its users revoke.
- **Replay and clocks.** Enrolment and revoke sign a relay nonce, so a device clock that is minutes or days off does not matter. The nonce is shared by every caller in a 30-second window and lives 2 minutes. It is not consumed: the relay stores each attempt under (installation key, nonce) until after the nonce expires, so a replayed start is coalesced or answered `attempt_spent`, a replayed proof gets back only the grant already issued for it, and a replayed revoke only repeats what the key holder asked for. Server-signed times (the send deadline, the feedback window and the lease) are checked on the relay clock, and every rejection returns `relayTime`. Intents, attempts and grants are consumed once. Revoke writes a 24-hour tombstone that outlives every message that could be in flight.
- **Malicious or careless server.** The chosen server can misstate its account state or send generic alerts to installations that consented to it. It can send at most each installation's per-kind budget, within its own share of the token's cap (20 a minute and 120 an hour of the token's 30 and 180), so another server's alerts to the same iPad keep at least a third of the token budget. It cannot put text, names or resource IDs into anything Apple or the device sees. It cannot make the app spend the iPad's shared challenge budget faster than the app's own schedule allows: the relay refuses a lease shorter than 6 days, the app renews an installation at most once every 6 hours and recovers a profile at most once a day, and a server that already had a challenge this hour waits while another server's profile is due. Direct app revocation removes its permission without its cooperation. iPadOS can still show a generic alert it received before revocation, sign-out or a profile switch. No per-alert authentication claim is made for OS banners.
- **Abuse through other users.** Another user on the same server can cause mentions, replies, assignments and changes to watched items, but each kind has its own budget per installation, so reminders keep their own. The server coalesces every kind but reminders, and the app reads the full pending list on each push.
- **Relay breach.** It exposes active tokens and installation keys and lets an attacker correlate traffic. If APNs provider keys are also compromised, it lets the attacker send generic pushes. It exposes no event content and no means of resolving handles.

## Retention

- Keep raw tokens only through an outstanding challenge or grant, or for the lifetime of an active capability (at most seven days per lease). On retirement, delete them from live state unless another live binding still needs that token.
- Keep each enrolment attempt until its deadline (at most 2.5 minutes), also after a proof consumed it, so a replay finds it. The record holds the start, including the device token. A consumed record holds the accepted receipt and the grant instead of the secret. Purge attempts and grants at their deadlines. Nonces need no storage.
- Erase accepted sends, idempotency keys and queued alerts at their delivery deadline.
- Keep scoped tombstones and retired-capability markers for 24 hours, with no token or event data.
- Keep relay request logs for at most 24 hours, with timing, trusted IP and coarse outcomes only.
- Keep tokens, secrets, receipts, grants, idempotency keys, event handles and installation keys out of logs, traces and backups.
- Key per-target counters with a relay-secret HMAC of the exact route and token, and expire them with the rate window.

## Follow-on work

- **P02 (relay)** must prove the following:
  - queue fencing and expiry during retries and outages;
  - atomic handle minting with idempotency;
  - scoped APNs credentials;
  - safe invalid-token classification;
  - the rate scopes across replicas.

  It must also measure pilot fan-out and cap queue size.

- **P02a (relay enrolment)** must prove atomic attempt storage and consumption under (installation key, nonce), secret erasure, the challenge budget, the per-key and per-address control budgets, the order of checks (address budget before any signature check), the separate challenge queue, and replica clocks within a second. It must set a service-wide challenge rate and service-wide limits for starts and revokes under fresh keys, and benchmark abuse of the public enrolment routes. If needed, it evaluates App Attest as an additional load control.
- **S13 (server)** must implement the following:
  - live S02 session checks;
  - the one-key-one-session rule;
  - consent and outbox transactions;
  - the event-to-handle mapping;
  - reminder-first queueing and coalescing;
  - polling;
  - the pending-notifications route, including guest permission loss and restore;
  - commit retries with `decideCommitRetry`, keeping each commit and receipt until the lease ends, the registration is revoked or a renewal replaces it;
  - 7-day lease requests, with a sender revoke when the device session ends.
- **P03 (app)** must prove the following:
  - silent challenges on real iPads;
  - the renewal schedule;
  - the iPadOS authorization check;
  - routing to the matching signed-in profile;
  - running the package under Hermes on device, with key validation off the interaction path;
  - Metro resolution of the package's `.js` imports (`apps/mobile/metro.config.cjs`);
  - enrolling profiles one at a time, renewal in the foreground only, and the revoke triggers;
  - renewal and recovery through `planPushMaintenance`, commit retries read with `classifyCommitRetry`, and the reaction to each enrolment status;
  - the local unlock when a tap switches profile;
  - local and remote reminder overlap.

  It must also bundle the fixed keys in each supported locale and test the generic alert that remains after an offline sign-out.
