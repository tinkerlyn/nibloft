# Relay configuration

Set `PUSH_RELAY_CONFIG` to an absolute path to the JSON configuration. Use Node 22.16 or later. Each relay process loads its settings at startup.

| Option | Value |
| --- | --- |
| `databasePath` | Path to SQLite on a relay-owned local disk. The directory must be writable and private to the relay account. |
| `host`, `port` | Public protocol upstream bind address and port. The address defaults to `127.0.0.1`. The unencrypted upstream belongs on a private network behind TLS. |
| `collapseKeyPath`, `budgetKeyPath`, `nonceKeyPath` | Files containing distinct 32-byte canonical base64url values, one per file. The legacy inline `collapseKey`, `budgetKey`, and `nonceKey` options are also accepted. Use separate files in production. Without a nonce file or inline value, the relay derives a nonce key from the budget key. |
| `routes` | Up to 16 exact topic and environment pairs. Each has `topic`, `environment` (`sandbox` or `production`), `teamId`, `keyId`, `keyPath`, and optional `confirmTokenErrors`. The worker loads P-256 PKCS#8 keys. Admission replicas need the route IDs and key paths but never read APNs key files. Use an empty array for a liveness-only deployment rehearsal. |
| `ingress.trustedProxy` | An `addresses` array of exact IPv4 or IPv6 addresses and one `header` name. Every listed peer must replace that header with a single bare client IP. A listed peer's missing, duplicate or invalid header causes enrolment ingress to reject the request. Unlisted peers' forwarding claims are ignored. IPv4 is scoped per address and IPv6 per /64. |
| `ingress.maxConnectionsPerAddress` | Eight connections per socket peer by default. When trusted proxies are configured, the default is 128 shared upstream connections per peer, subject to the 128-connection listener cap. Limit actual client connections at the TLS edge. |
| `ingress.headersTimeoutMs`, `ingress.requestTimeoutMs` | Defaults of 1,500 and 4,000 ms. The TLS edge also needs independent connection, header, body and request limits. |
| `admin.port`, `admin.tokenPath` | Separate operator port, bound to IPv4 loopback, and a file containing an independent random 32-byte base64url bearer token. Omit the block to disable the listener. |
| `revocationsPath` | JSON array of revoked Ed25519 public instance keys, required in every role. Start with `[]` for a new relay. Every process sharing a database reads the same file. Use mode `0640` with the operator process as owner and a shared read group for replicas under different users. Give the operator write access to the parent directory for atomic updates. Replacements preserve mode, owner and group. |
| `limits`, `share` | Delivery queue, budget, stream and per-key limits. See the [relay README](../README.md#delivery-and-retention). |
| `challengeRenewalReserve` | Number of challenge records reserved for verified renewals that keep the same device token and route. Defaults to one fifth of the configured challenge record cap, with a minimum reserve of one. The total cap must leave one or more records for first enrolments. |
| `stopTimeoutMs` | Worker shutdown drain deadline in milliseconds. By default the worker allows eight seconds. |

`PUSH_RELAY_ROLE=combined` starts public ingress and the APNs worker in the same process. `admission` starts only public ingress. `worker` starts APNs and the configured operator listener. Use one worker and one or more admission processes on the same host if separating roles. Point them to the same SQLite file with identical limits, keys and route lists. The processes must see wall time within one second. Keep them on a local disk with SQLite locking. Run only one delivery worker for that file.

The operator authenticates with `Authorization: Bearer <operator-token>`. The public listener exposes only liveness at `GET /health`. The operator listener supports these routes.

| Route | Purpose |
| --- | --- |
| `GET /health`, `GET /metrics` | Per-route circuit, blocking and delivery counts and per-handler HTTP counts. Counters are process-local. In a split deployment collect admission counts from each admission process's JSON logs. |
| `GET /servers?after=<digest>` | List up to 100 server groups, grouped queue use and counts. Use the returned `next` cursor to continue. |
| `PUT /servers` | Register a known instance public key with `{"instanceHandle":"…"}` and return its keyed group ID. Redeem also registers a group on first successful enrolment. An empty default group registered by the operator has five minutes for setup before cleanup. Groups with operator settings, including a non-default instance assignment, are retained. |
| `PUT /servers/<digest>/instances` | Use `{"instanceHandle":"…"}` to assign a key to an existing active group. The operator verifies common ownership out of band. Queue counts follow the assignment. |
| `PUT /servers/<digest>/quota` | Set both `pendingAlert` and `acceptedAlert` to positive integers, or `null` to restore defaults. The overrides apply to each key and the whole enrolled group within the shared relay caps. Per-installation and per-device rolling limits still apply. |
| `POST /servers/<digest>/suspend`, `/resume`, `/revoke` | Suspend, resume, or permanently revoke the group. Suspension drops queued work and keeps unexpired leases. Revocation writes the group's public keys to the configured policy file, retires leases and tombstones the affected pairs. |
| `POST /rotation/restart` | Validate staged credentials and request a graceful restart under the process supervisor. |
| `POST /routes/retry` | Clear the stored route block for an exact configured pair supplied as `{"topic":"…","environment":"…"}`. Use after fixing the configuration or provider error. |

The ingress logs use fixed handler names and status codes. APNs logs use configured topic, environment, traffic lane, coarse outcome and numeric status. Server group IDs are keyed digests. Send requests, responses, raw tokens, capability IDs, proof headers, and key material stay out of operator output and logs.
