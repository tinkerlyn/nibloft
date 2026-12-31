# Push relay runbook

## First deployment

1. Provision a small Linux host with synchronized time, persistent local storage, and a supervisor. Start with one combined relay process. Reserve a private upstream for the reverse proxy and keep the operator port bound to loopback.
2. Copy the [example configuration](../relay-config.example.json) into the operator configuration directory. Put independently generated 32-byte base64url secrets into the configured secret files. Use the operator's secret store for the relay secrets and APNs private keys. Give the worker read access and restrict file and directory permissions. Create the JSON list at `revocationsPath` with `[]` on first deployment, or restore it from the operator configuration backup. Use mode `0640` when replicas run under different users. The operator process owns the file and can write its parent directory. Admission replicas need read access through the shared group. All roles require the same policy path, and the operator's atomic replacement preserves ownership and mode. Add a scoped APNs credential for each allowed topic and environment. Leave `confirmTokenErrors` disabled until the owner verifies that each real route uses the intended topic, environment and provider credential.
3. Build the [relay image](../Dockerfile) from the repository root with `docker build -f apps/push-relay/Dockerfile .`. The [Compose example](../compose.example.yml) pairs the image with [nginx](../nginx.example.conf). Point the configuration mount at the deployment copy and mount the TLS certificate and key. Use a private bridge that is available on the host. If its proxy address changes, update the exact IP allowlist in the relay config. Publish only the TLS listener. The proxy must replace the configured client-address header and enforce actual client request and connection limits. The relay defaults to 128 upstream connections per peer with trusted-proxy configuration. Avoid TLS redirects on the pinned relay origin.
4. Configure the log sink before starting. The example uses journald. Set the relay host's journal retention to at most 24 hours, or send relay logs to a dedicated sink with a 24-hour TTL. Keep proxy access logs off or use an equally redacted format. Disable request and response capture in any tracing or monitoring collector. Make the edge return generic backpressure for transport-level rejections.
5. Check public `GET /health` and `GET /discovery` over TLS. From inside the relay host or container, check the authenticated operator `GET /health` and `GET /metrics`. Verify those operator paths are unavailable at the TLS proxy. Perform the real credential and iPad activation at the owner checkpoint. Before that checkpoint, use the relay suite and its fake APNs.

The in-container check uses Node, which ships in the relay image. Run it from the relay directory.

```sh
docker compose -f compose.example.yml exec -T relay node -e '
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.env.PUSH_RELAY_CONFIG, "utf8"));
const token = fs.readFileSync(config.admin.tokenPath, "utf8").trim();
fetch("http://127.0.0.1:" + config.admin.port + "/health", {
  headers: { authorization: "Bearer " + token }
}).then(async response => {
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
}).catch(() => { process.exitCode = 1; });
'
```

The example nginx limits connections and requests per IP address. For an IPv6 listener that should also group edge traffic by /64, use this map and substitute `$relay_limit_key` for `$binary_remote_addr` on both zone declarations. The expression matches a 16-byte address and takes its first eight bytes. Four-byte IPv4 addresses use the default. [nginx binary address documentation](https://nginx.org/en/docs/http/ngx_http_core_module.html#var_binary_remote_addr)

```nginx
map $binary_remote_addr $relay_limit_key {
    "~(?s)^(.{8}).{8}$" $1;
    default $binary_remote_addr;
}
```

Only `GET /v1/nonce` is cached at the edge. The relay supplies the end of the current 30-second issuance window as an absolute cache deadline. Client responses still carry `Cache-Control: no-store`. Keep edge and relay clocks synchronized and clear the edge nonce cache when replacing the nonce key. [nginx cache header documentation](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache_valid)

[Configuration and operator endpoints](configuration.md)

## Install a new version

A new version keeps serving servers and apps from before it, so the relay can go first. The configuration, the secrets and the database stay as they are.

1. Note what public `GET /discovery` answers now, and keep the current image under its own tag to go back to.
2. Build the new [relay image](../Dockerfile) from the repository root and replace the container, for example with `docker compose up -d relay`. The relay drains outstanding work before it exits. Alerts that arrive meanwhile are sent again by the servers within their five minutes.
3. Check public `GET /health` and `GET /discovery` over TLS. A relay that takes pushes about assignments and watched items answers `{"minContractVersion":1,"contractVersion":2}`. Check the authenticated operator `GET /health` too.
4. Servers read `/discovery` before they send and find the new kinds by themselves, within a minute or so. Nothing is switched on at the servers.

To go back, start the old image with the same database. Servers find version 1 again and send the first three kinds only.

## APNs key rotation and blocked routes

1. Create a replacement scoped key in the Apple developer account and stage it in the operator secret store. Keep the existing key available until the replacement is verified. Stage the new `keyId` and `keyPath` for the one route. Use an atomic config update and a supervisor that restarts on a clean exit.
2. Request authenticated `POST /rotation/restart` locally. The relay checks the staged configuration and P-256 key, drains outstanding work within the shutdown deadline and exits. The supervisor reloads credentials from the configured paths. If the mounted config is a single file, recreate the container or mount its parent directory so the worker can see an atomically replaced file. Reload split admission processes through their supervisor if the route allowlist changes.
3. Inspect the route in operator health. The relay scopes cached provider tokens to the credential fingerprint, so the new worker mints a fresh token for a changed credential. If the old credential left the route blocked, use authenticated `POST /routes/retry` with that exact topic and environment after the replacement starts. Observe an affected-route challenge and alert through the owner activation path. When APNs accepts with the new key, retire the old key through Apple. If the new configuration fails, restore the previous credential while it is still authorized, restart, and repeat the route check.

For a blocked route, note the coarse reason, topic, environment and recent status counters. Check that the host time is synchronized, APNs egress and DNS resolve, and the scoped credential's team, key ID, topic and Apple environment are correct. Leave automatic backoff active during an upstream outage. Use the operator retry endpoint after a fix and observe the next probe. An Apple-accepted push has already left the relay. There is no way to retract it through the relay.

## Restore service after database loss

Back up an allowlisted configuration manifest containing the ingress and limit settings, route metadata, trusted proxy addresses, references to secret files, and the JSON list at `revocationsPath`. Public instance keys in that list are operator policy and may be backed up under the retention rules. Use the operator secret store for the values themselves. Exclude the live relay database, journal, APNs tokens, device bindings, and all delivery and retry data from host snapshots and backups. Keep quota, grouping and suspension decisions in operator records for fresh-database recovery. Cleanup removes only idle active groups with default settings.

1. Stop all relay processes and isolate the old database and journal for controlled disposal under the retention policy. Restore the allowlisted configuration and the revocation list from the same point in time as the database or later. An older copy of the list lifts every revocation added after that copy on restart, even if a newer database is present. Previously retired capabilities remain retired. Restore the APNs credentials from the secret store. Point every process at a fresh local SQLite file. The relay creates its schema on startup.
2. Keep the budget and collapse keys stable across ordinary restarts. On a fresh database they may be regenerated. A new budget key changes operator digests and accounting scope IDs, so previous redacted IDs no longer match. The counters and queue are empty either way. A new collapse key changes the APNs collapse IDs even for identical retried events. Keep the key when possible to preserve the identifiers on retried work. Generate a fresh nonce key on database loss to invalidate signed requests from the lost attempt and tombstone history. If retaining the nonce key, keep ingress closed for at least 120 seconds after the last nonce issuance and confirm wall time has advanced. Clients still holding old nonces must fetch a current one. Rotate an unavailable operator bearer and adjust operator tooling. Lost APNs keys require replacement scoped credentials and successful route activation before delivery resumes.
3. Start the worker with the restored revocation list in place and check health before reopening ingress. The list applies from the first request. Reapply grouping and quota settings where needed. Restore no device or queue records.
4. Servers receive `capability_unknown` on their next send or feedback and mark those registrations stale. The device starts enrolment on the next foreground once its server reports the stale registration. The same still-consented installation key and session can enrol again, even if the request supplies the old capability as `replaces`. A device that reaches its normal renewal point also obtains a fresh lease. The Nibloft server's pending list and any local reminders cover missed alert hints.

## Revoke a server

Find the verified server group's keyed ID through the operator records and `GET /servers`. Use `POST /servers/<digest>/suspend` for a reversible pause or `POST /servers/<digest>/revoke` to remove permission. Check the operator listing and record the reason and time in the operator's incident record. Use only a redacted ID in incident logs. Revocation cancels queued work for every enrolled key in the group in one database transaction and updates the durable public-key list. Back up the updated list after a successful revoke. If the operation reports an error, inspect the policy file locally before retrying. The relay enforces entries already written there even if the SQLite transaction rolled back. A server with a newly generated independent signing key must enrol with fresh user consent. Assign known related keys to the group before revocation. Register and revoke any later-discovered related keys separately.

## Lift a revocation

Stop all relay processes before making a policy change. Open the policy file from `revocationsPath` locally and remove every public instance key for the group you intend to unblock. Replace the file atomically while preserving owner, group, and mode. Keep unrelated entries, then save an updated configuration backup. Restart the relay. The startup reconciliation makes that group active again. Its retired capabilities and installation tombstones still apply, so devices need a fresh enrolment. The operator's resume endpoint applies to suspensions.

If a relay reports `revocation_policy_unavailable`, check the configured path and logged cause on each worker or replica. Restore a readable JSON array of valid public instance keys from the latest policy or fix permissions. The relay logs each distinct failure once per incident and resumes after a successful read. Keep policy contents out of incident logs.

## Pilot capacity

Start with the estimate from the delivery benchmark, 10,000 installations and 100,000 alerts a day on one worker, under the stated arrival assumptions. The two benchmark cases measured 500 and 520 admissions a second, 339 and 292 fake APNs submissions a second during drain, and 200 and 187 alerts a second end to end. These were Apple M3 Pro loopback measurements with a 15 ms fake provider response and 500- and 400-alert bursts. APNs network latency, provider quotas and Linux storage performance require a separate measurement.

Track APNs accepted and expired counts, route blocks, per-server pending and retained counts, and HTTP 429s by handler. A concentrated fan-out can hit a queue share before CPU or transport saturates. During outages, the 2,000 pending alert slots can fill before their deadlines. The challenge lane has its own slots, connections and per-source caps. With the default split, 400 records accept new starts and 100 are reserved for verified renewals. At pilot scale, 10,000 weekly renewals average about one a minute, so 100 slots leave room for foreground bursts. Measure renewal demand, SQLite contention, and challenge failures before changing the split or enrolment caps. The source key is one verified IPv4 address or one IPv6 /64. One source can submit 30 pre-signature starts or unknown-pair revokes a minute and 300 an hour and hold up to 50 general challenge records. A /56 contains 256 separate source keys. Many sources can fill the general queue while their attempts are live, and all sources share the delivery ledger's 6,000 recent challenges and the three-an-hour budget for each exact APNs target. Same-target renewals have their own queue reserve even when the general queue is full. Completing enrolment still costs a successful APNs challenge and its device receipt. An arbitrary new signing key can start an attempt, while only a caller with the receipt and matching keys can finish it.

[Benchmark methodology](../README.md#pilot-estimate-and-verification)

### SQLite space and budget cleanup

The worker removes up to 500 expired budget rows in a separate write transaction per scheduler pass, leaving admission turns between batches. Budget decisions ignore expired rows awaiting removal. New databases use incremental auto-vacuum with up to 16 pages reclaimed per pass. The rollback journal stays in DELETE mode. Lock durations still depend on the host's storage and sync latency.

Older database files with auto-vacuum disabled reuse freed pages but keep their previous file size. If disk space needs reclaiming, schedule a maintenance window, stop all relay processes that share the file, and run `PRAGMA auto_vacuum = INCREMENTAL; VACUUM;` on the local database once. Allow temporary disk space for the rebuild, restart the worker and replicas, and check worker health. [SQLite auto-vacuum documentation](https://www.sqlite.org/pragma.html#pragma_auto_vacuum)
