# Deploying Nibloft

Nibloft runs in **a single container** (API + web interface), with no database server or Redis next to it.
All data lives in the folder mounted on `/data`:

| Path in `/data` | Content |
|---|---|
| `nibloft.db` (+ `-wal`, `-shm` while the app runs) | The SQLite database: accounts, pages, databases, shares |
| `uploads/` | Files attached to pages, database rows and comments (images, PDFs…). One file per attachment, named by its id. Empty when they are kept in a bucket (see [Attached files in S3-compatible storage](#attached-files-in-s3-compatible-storage)). |
| `avatars/` | Profile pictures |
| `icons/` | Page icons uploaded by people |
| `vapid.json` | The keys that sign notifications sent to phones and computers (made at the first start) |
| `plugins/` | Plugins installed by hand (see [PLUGINS.md](PLUGINS.md)) |
| `plugin-data/` | Files kept by plugins |

**Backing up Nibloft = backing up this folder**, with any backup tool, or with periodic snapshots if it sits on
ZFS or Btrfs. Markdown exports (pages) and CSV/JSON exports (databases) can be
downloaded from the interface; they give you your data in a readable format, they don't replace backups.
The admin can also download a full backup from **Administration › Backup** (a .zip to unzip into `/data`, with the container stopped, to restore).

A backup includes the page ID reservations recorded when it was made. Restoring an older snapshot
rolls those reservations back to that point in time along with the rest of the database.

After restoring a database backup, device sessions revoked after the snapshot and the credentials
that were current at backup time come back with it. Keep the service private after restarting, then
use **Administration → Security → Revoke all iPad sessions** before reopening it to users. The action
also clears restored device approvals and writes an audit entry. See [device session restore](mobile/sessions.md#restore-from-backup).

**Automatic backups** (Administration › Automatic backups) make that same .zip every day or every week, at a set
time, and keep the last copies (`nibloft-backup-YYYY-MM-DD-HHMM.zip`; other files in the folder are left alone).
They go to:

- a folder of the server: mount one in the container, for example a NAS share, with
  `-v /volume1/backups/nibloft:/backups`, and type `/backups`;
- a WebDAV folder, such as a Nextcloud one: its WebDAV address (Files › Settings › WebDAV in Nextcloud, followed by
  the folder, e.g. `https://cloud.example.com/remote.php/dav/files/boris/Backups/Nibloft`), a user name and an app
  password (stored encrypted with `APP_SECRET`). The saved password is only used with the address and user name it was
  saved for: type it again when changing one of them. Until then, backups go on to the old destination.

"Back up now" tries the destination at once; the page shows the next run and how the last one went.

### Verified instance backup and restore drills

The server provides [opt-in instance backup helpers](../apps/server/src/instance-backup.ts) for an operator integration.
The existing download and scheduled ZIPs continue to use their current format and destinations.

- Call `captureInstanceBackup(app, scratchRoot)` from the process that owns the instance. Use a private scratch
  directory outside `DATA_DIR`, with room for SQLite and all original file bytes. The helper requires a file-backed
  WAL database. It flushes pending collaborative stores, pins a SQLite read view and defers attachment orphan removal
  until the originals have been copied. Reads and edits can continue. If a local file changes before it can be copied
  or a required attachment is missing or fails a check, the capture fails and cleans its staging directory.
- Publish the returned directory only after capture succeeds. It contains `nibloft.db`, `local/`, `bucket/` and
  `manifest.json`. The attachment set comes from the copied SQLite database, including attachments of trashed
  pages. File-backed originals go under `local/uploads/`. Bucket originals go under `bucket/` and are checked
  against the recorded size and any SQLite SHA-256. Bucket reads use the observed version ID and ETag when supplied.
  A legacy attachment without a recorded hash needs a usable provider version or ETag. Keep attachment IDs immutable
  in the source bucket and allow versioned reads when the provider supplies a version ID.
- Keep the returned `verification` in the operator's trusted job record. It contains the database SHA-256 and size,
  and separate local-file and bucket manifest SHA-256 values and counts. Each manifest digest hashes the UTF-8 JSON
  array of sorted entries, with fields `[relativePath, bytes, sha256]` for local files and
  `[attachmentId, bytes, sha256, sourceVersionId]` for bucket objects. An empty component hashes `[]`.
  Call `verifyInstanceBackup(directory, verification)` after retrieving a published copy. Store each archive
  privately with restricted access. The archive carries instance data and can contain secrets. The machine API
  reports a coarse verification outcome. Call the capture handle's `dispose()` when staging is finished.
- Call `withIsolatedInstanceRestore(directory, verification, options, drill)` using private scratch space. For an S3
  backup, supply `openBucket(prefix)` to lease a disposable bucket namespace with the exact generated prefix. The
  lease must be separate from live data, support create-only PUT and subsequent reads, and remove only its own
  namespace on disposal. The helper verifies the copied SQLite database and local files and reads back each uploaded
  object before calling the drill. It creates a new data directory for every run and disposes it and the lease after
  the callback, including on failure.
- In the callback, start a compatible instance privately with the staged data directory and bucket settings. Use
  the original `APP_SECRET` from separate secure storage when you need to open saved encrypted settings. Block
  external traffic and side effects such as outbound mail, push, automations and scheduled backup deliveries.
  Sign in as an administrator, run the [existing device session reset](mobile/sessions.md#restore-from-backup),
  check the new `surfaceSync.incarnation` and reopen representative documents and their attachments. Close the
  instance and its database before the callback returns. Record a successful drill only after these checks and
  teardown succeed. Restored browser sessions and personal API or MCP credentials also require review before any
  separate recovery is opened to users.

Local capture includes avatars, icons, branding, installed plugins, plugin data and VAPID keys. It skips partial
writes, caches and temporary staging. Use a single Nibloft process and pause out-of-process writers to these
directories and bucket objects during capture. A plugin that changes several files as one logical operation
requires its own quiescence. The archive expects regular files and directories. Use a separate deployment backup
for environment configuration and secrets.

#### Opt-in machine backup jobs

Account and team backups can go to destinations [listed in a file](#backup-destinations-for-accounts-and-teams). That
is all a self-hosted server needs. The rest of this section is about what those destinations must guarantee, and about
integrations that build the server themselves: they can pass `machineBackups: backupDestinationBindings(bindings)` to
`buildApp`, also for full backups. Without either, the server has no destinations.

The [binding](../apps/server/src/machine/backup-destination-binding.ts) uses verified instance
capture and the instance restore adapter for full backups, and the
[scoped capture adapter](SCOPED-BACKUPS.md#worker-integration) for account and team backups. Each binding has a
`kind`, an exact account or team `id` where applicable, a `name`, a `generation`
UUID, `scratchRoot`, private storage settings and a synchronous `canAccess(db, access)` function. Use the supplied
transaction to check the current grant and consent for the exact target, `keyId`, `issuedBy` and operation.
Only a returned `true` admits work. See the [machine backup contract](API.md#machine-backups) for the routes.
Direct the work through one worker process on the live instance.

Every target needs private scratch outside the live data directory with room for the original capture,
transfer archive and unpacked readback. The binding requires an owner-only scratch root on POSIX.
The driver streams one ZIP per capture. The default ceiling is 5,000,000,000 bytes including ZIP overhead,
with a limit of 100,000 entries. Set `maxArtifactBytes` to lower the byte limit.

**S3.** Use the `s3` settings for instance, account or team targets.

- Configure a trusted HTTPS S3-compatible endpoint, region, bucket, path style, dedicated prefix ending in `/`,
  and credentials resolved from deployment secret storage. Each target needs its own credential pair and a
  disjoint prefix. The live attachment bucket and its credentials are ineligible. Restrict the credential to GET
  and conditional PUT under the target's generation. Allow DELETE only under its staging namespace. The bucket
  must be private. Keep endpoint, bucket, prefix, credential and scratch details out of machine requests and logs.
- Before setting `verifiedCreateOnly: true`, confirm that the provider and bucket policy enforce atomic
  `If-None-Match: *` PUTs, enforce and acknowledge the SHA-256 upload checksum, and support read-after-write.
  The driver checks the checksum acknowledgement and reads back the bytes.
- The driver privately stages under `<prefix><generation>/staging/<captureId>/`. The adapter verifies the
  readback before the worker authorizes publication. The driver creates
  `<prefix><generation>/captures/<captureId>.zip` with a conditional PUT of those exact bytes and verifies the
  final readback before recording success. Cleanup only deletes this worker's staging object and local scratch.
  Use a separate lifecycle rule for abandoned staging.

**WebDAV.** Use the `webdav` settings only for a target bound to one exact team. Configure `endpoint` as a
canonical HTTPS URL with a DNS name and a dedicated collection path ending in `/`. Use ASCII letters, digits,
hyphens and underscores in each collection path segment. Set `address` to a trusted RFC 1918 IPv4 address and
`certificateSha256` to the lowercase hexadecimal SHA-256 fingerprint of the peer certificate. The connection
dials that address directly, checks the certificate chain and hostname as well as the fingerprint, and follows
no redirects. Set the dedicated Basic authentication `username` and `password` from deployment secret storage.
Use printable ASCII without spaces, and omit colons from the username. Keep the WebDAV endpoint, address,
collection, fingerprint and credentials inside the operator configuration.

- Precreate the private `<generation>/staging/` and `<generation>/captures/` collections. Use distinct
  credentials and disjoint collection trees for each binding, including aliases. Keep WebDAV separate from
  the live attachment service and S3 backup endpoints. Prevent anonymous access, listing, unrelated writes,
  cross-target access and deletion or replacement of captures through any path. Limit this credential to
  GET and create-only PUT in its generation, plus conditional DELETE of temporary staging objects.
- Before setting `verifiedProvider: true`, test the actual provider, proxies and permissions with disposable
  data. Verify that every PUT enforces `If-None-Match: *`, including concurrent attempts. A complete valid
  upload must appear atomically and an occupied name must return 412 with its original bytes intact. Verify
  that the provider enforces the SHA-256 `Content-Digest` request header and rejects invalid or interrupted
  uploads without creating a partial object. A successful create must return 201 with a strong ETag and, if
  supplied, a Location matching the request. Verify fresh byte-for-byte read-after-write with 200, a fixed
  Content-Length, the same strong ETag and no content coding or range. The provider must honor
  `If-Match` on GET and DELETE, preserve an object with a different tag, and acknowledge deletion with 204.
  Confirm that the storage policy and all routes enforce these conditions. A generic WebDAV endpoint or a
  successful login alone does not establish these guarantees.
- The worker stages to a random name under `staging/`, reads it back and verifies the scoped contents
  privately. It rechecks source and authority before conditionally creating `captures/<captureId>.zip` from
  the verified bytes, then checks the published readback. It only deletes its acknowledged temporary stage
  using the stage's ETag. Reserve staging names for this worker and manage abandoned staging with a separate
  lifecycle rule. A drill reopens the exact published copy and checks its scoped contents against trusted
  verification evidence from the original capture.

Keep trusted verification evidence in the job database. Change the generation when credentials or pins rotate,
or the target mapping, grants configuration or verification setup changes. Restart with the updated configuration
(a changed [destinations file](#changing-the-file-while-the-server-runs) needs no restart),
revoke the old storage credentials externally and distribute the new name and generation only to authorized callers.
Previous copies remain under their original generation. For ongoing recovery, retain their mapping and the
verification record separately with the appropriate private recovery access.

A full-instance drill needs a private callback and, with bucket-backed originals, a separate disposable bucket
lease provider. The instance adapter reopens the exact published copy and stages the restore before calling the
drill. Team and account targets offer `verify_restore` when their [isolated drill callback](SCOPED-BACKUPS.md#scoped-restore-drill-binding)
is configured. Keep destination integration disabled inside every drill instance.

The operator manages schedules and retention. Keep the job records to preserve idempotency and evidence.
Queued work survives a normal restart. After an interrupted worker's lease expires or a publication acknowledgement
is uncertain, the job is held and the worker leaves any published copy in place. Inspect the target under the opaque
capture job ID and clean up only confirmed disposable scratch before submitting a new reference. On database
rollback, rotate the sync incarnation before reopening the server so jobs from the old copy cannot dispatch and
old captures cannot start a drill.

Before enabling an integration for users, verify key administration and backup status on web, phone PWA and
direct desktop. Verify device sign-in, generation reset and reconciliation of pending edits on iPad and any
future native phone clients separately. Run a periodic restore drill against each configured destination.

### Backup destinations for accounts and teams

[Scoped backups](SCOPED-BACKUPS.md) of one account or one team can be sent to S3-compatible storage, and those of a team
to WebDAV as well. This is off until `BACKUP_DESTINATIONS_FILE` names a JSON file that lists the destinations. The file
holds credentials: keep it out of the data folder and out of version control, readable by the server's user only.

```json
{
  "scratchDir": "/backup-scratch",
  "destinations": [
    {
      "name": "nightly",
      "generation": "5f0c2f5e-7c1c-4f0a-9a55-0d3f0b6f1a11",
      "scope": { "kind": "account", "id": "<account ID>" },
      "s3": {
        "endpoint": "https://s3.example.com",
        "region": "eu-central-1",
        "bucket": "nibloft-backups",
        "prefix": "accounts/first/",
        "accessKeyId": "<access key ID>",
        "secretAccessKey": "<secret access key>",
        "verifiedCreateOnly": true
      }
    },
    {
      "name": "nas",
      "generation": "0b7b0c39-2a42-4b3e-8f0e-6f4f4b0a9d52",
      "scope": { "kind": "team", "id": "<team ID>" },
      "webdav": {
        "endpoint": "https://nas.example.com/nibloft/team/",
        "address": "192.168.1.20",
        "certificateSha256": "<64 lowercase hexadecimal digits>",
        "username": "<user name>",
        "password": "<password>",
        "verifiedProvider": true
      }
    }
  ]
}
```

| Setting | Description |
|---|---|
| `scratchDir` | Absolute path of a working folder outside `DATA_DIR`, for all destinations. It must belong to the user running Nibloft with mode `700`, and is created that way when missing. Leave room for a few times the largest backup. |
| `publicAddressesOnly` | Optional, `true` or `false` (default). See [Storage that other people choose](#storage-that-other-people-choose). |
| `destinations` | Up to 1,000 destinations. The list may be empty while there are none yet. |
| `name` | 1–64 letters, digits, `_` or `-`. Different for each destination of the same account or team. |
| `generation` | A UUID of your own (`uuidgen`, in lowercase). Make a new one whenever the storage, its credentials or its certificate change: copies made under the old one stay where they are. |
| `scope` | `{ "kind": "account" or "team", "id": "…" }`, one account or team for each destination: the same ID as the machine key that will use it. |
| `s3` | `endpoint` (HTTPS, no path), `region`, `bucket`, `prefix` (ends in `/`), `accessKeyId` and `secretAccessKey`. `pathStyle` is `true` by default; set it to `false` for AWS. `verifiedCreateOnly` must be `true`. |
| `webdav` | For a team only: `endpoint`, `address`, `certificateSha256`, `username` and `password`, as described [above](#opt-in-machine-backup-jobs). `verifiedProvider` must be `true`. |
| `maxArtifactBytes` | Optional, in `s3` or `webdav`: the largest backup accepted, in bytes (default and maximum 5,000,000,000). |

`verifiedCreateOnly` and `verifiedProvider` say that you checked the storage's guarantees listed
[above](#opt-in-machine-backup-jobs): Nibloft can't find them out by itself. Every destination needs its own credentials
and its own prefix or collection, separate from the other destinations and from the attached files' bucket.

With Docker Compose, in a `docker-compose.override.yml` next to `docker-compose.yml`:

```yaml
services:
  nibloft:
    environment:
      BACKUP_DESTINATIONS_FILE: /run/nibloft/backup-destinations.json
    volumes:
      - ./backup-destinations:/run/nibloft:ro
      - /srv/nibloft-scratch:/backup-scratch
```

```bash
sudo install -d -m 700 -o 1000 -g 1000 /srv/nibloft-scratch
sudo install -d -m 700 -o 1000 -g 1000 backup-destinations
sudo install -m 400 -o 1000 -g 1000 backup-destinations.json backup-destinations/
```

Mount the folder, as here, rather than the file alone: Docker keeps showing the container the old file when a mounted
file is replaced by another one.

If the storage's certificate comes from an authority of your own, mount that authority's certificate too and name it in
`NODE_EXTRA_CA_CERTS`.

At startup, a mistake in the file stops the server with a message naming the setting, never its value. The storage
itself isn't contacted then, so try each destination once: make a machine key for that exact account or team with the
actions `backup:run` and `backup:read`, ask for a `capture`, then for a `verify_restore` of it (see [Machine
backups](API.md#machine-backups)). Any such key may use all the destinations of its account or team: revoke the key or
remove the destination to end that. One instance key with `scoped-backups:run` can do the same for every account and
team listed. Nibloft makes these backups when asked and has no schedule for them: run the request from cron or a
similar tool. It never deletes a copy either.

`verify_restore` reads the copy back and imports it into a disposable server, with the `MAX_UPLOAD_MB` and
`IMPORT_MAX_MB` of this one. It fails for a file larger than today's limits, as importing that copy here would.

#### Changing the file while the server runs

The server reads the file again when it changes, without a restart. That goes for every release after 0.2.0, the first
with this file; only development builds from before this was added read it at startup alone, and refuse an empty list
and `publicAddressesOnly`. Write the new version next to it and rename it over the old one, so that the server never
sees half a file.

- The whole new file counts from the next request on, `scratchDir` and `publicAddressesOnly` included.
- A destination that is gone, or has a new `generation`, refuses new jobs. Queued jobs for it end as `blocked` with
  `destination_changed`, and so does a running one if it hasn't begun to publish its copy. Copies already made stay in
  the storage.
- Always change the `generation` together with the storage or its credentials: a job that is already running otherwise
  finishes with the old ones.
- A file with a mistake, or that can't be read or is missing, changes nothing: the last good list stays in use, and the
  log says why in one line starting with `BACKUP_DESTINATIONS_FILE: the last good list stays in use`. To end all backups,
  write an empty list instead of deleting the file. A restart needs a file without mistakes.
- The log also has a line each time a new list counts, with the number of destinations.

A program can tell that a server does this by the action `scoped-backups:run`, which came with it: if the server lets an
administrator select it, or a key has it in `key.actions` of `GET /api/machine/v1/instance`, the file is read again. A
job accepted for a destination that was just added shows that the new list counts.

#### Storage that other people choose

If the owners of the accounts and teams give you the address of their storage, set `"publicAddressesOnly": true` next to
`scratchDir`. The server then connects to a destination only at a public address, never at one of its own network, itself
or a cloud's metadata service. This is checked for every connection, on the address it really uses, so a name that changes
its address doesn't help, and redirections aren't followed. A job for such a destination ends as `failed` with
`execution_failed`. A `webdav` destination is a mistake in the file then, because its address is always private.

Jobs run one at a time for the whole server: storage that answers slowly delays the backups behind it.

### Enabling page types

In **Administration › Page types**, turn on **File**, **Notebook** or **Whiteboard** independently. All three are
off by default. These switches control creation, including copies and imports that would create a disabled type.
Existing pages still follow their usual access, lock, sharing and trash rules. Documents remain available.
Administrators using the HTTP API can update the `pageTypes` settings described in [Page types](PAGE_TYPES.md#discovery-and-instance-switches).

### Restoring sync generations

Stop Nibloft before restoring. Replace the database and its sidecars as a unit. For a backup ZIP, remove the
previous database's `nibloft.db-wal` and `nibloft.db-shm` before starting on the extracted database. Nibloft
rotates the sync generation on the first startup from a ZIP it created with sync support.

After any data-folder or filesystem rollback (including ZFS), raw SQLite restore, or restore from a backup without a
rotation marker, keep client traffic paused and start Nibloft once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`.
Set it in the container environment through Compose or the equivalent in your supervisor. The startup rotates the
generation and replaces any restored `nibloft.db.mobile-generation` sidecar, including when restoring a copy from
before the first checkpoint. Verify that the authenticated `GET /api/capabilities` response has a new
`surfaceSync.incarnation`. Remove the variable from the service configuration and resume client access after
startup succeeds. Leaving it set rotates the incarnation on every boot.

At the same start, whatever was still waiting to be sent out of Nibloft when the backup was made (such as web requests that follow a
change) is given up instead of sent, because it may have gone out since. That happens only with the rotation, so an older
database put back without the variable may send it again. What was given up is listed in **Administration › Activity log**, where
each can be tried again or dismissed. Nothing uses this yet.

The rotation also gives every team a new `ETag` in the machine API and ends open approvals of new members. What became of
earlier approvals is only known if they were used before the backup. Without the rotation, a restored copy can report an
approval as unused that was used after the backup was made. See [Approval of new members](API.md#approval-of-new-members).

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `APP_URL` | yes | Public HTTP(S) origin without a path, query, fragment or trailing `/` (e.g. `http://<yourLocalIp>:3000` or `https://mynibloft.example.com`). Used for links, CSRF protection and the OAuth issuer. Open Nibloft at this address. |
| `APP_SECRET` | yes | Random string of at least 16 characters (`openssl rand -hex 32`). Generate it once and never change it: it encrypts the secrets kept in the database (plugin settings and accounts, the SSO client secret, the e-mail and backup passwords, the tokens for GitHub) and signs cookies. Changing it means typing those secrets again. With [`docker-compose.yml`](../docker-compose.yml), it is read from a `.env` file next to it (see [`.env.example`](../.env.example), which also gives the PowerShell command for Windows); Docker refuses to start without it, and the server refuses the examples of older versions of the file. |
| `TZ` | no | Time zone (e.g. `Europe/Paris`). |
| `PORT` | no | Port the server listens on inside the container (default `3000`). To change the port on the host, change `ports:` instead. |
| `MIGRATIONS_DIR` | no | Override the packaged migrations directory. Include the Drizzle journal and SQL files and the complete `mobile/` directory. When `mobile/` is absent, the server warns and uses its bundled mobile migrations if available. |
| `MAX_UPLOAD_MB` | no | Maximum size of an attached file, in MB (default `50`). |
| `IMPORT_MAX_MB` | no | Maximum size of an import from files (all the files sent at once, archives included), in MB (default `500`). Once uncompressed, archives may hold up to four times as much. |
| `DEMO_PAGE` | no | `false` to stop giving new users a demo page on their first visit (default: given). |
| `UPDATE_CHECK` | no | `true` to look for new Nibloft releases: the server then asks GitHub twice a day (sending nothing about your server) and tells administrators. Off by default. |
| `UPDATE_CHECK_URL` | no | Where the latest release is read from when `UPDATE_CHECK=true` (default: the GitHub API's latest release of `tinkerlyn/nibloft`). |
| `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME` | no | Off by default. Set to `true` to allow the iPad client to use non-HTTPS callbacks, such as `nibloft://oauth/callback` for development or free Apple team builds. With the setting off, the server logs at startup how many callbacks from `MOBILE_OAUTH_REDIRECT_URIS` it dropped. In Compose, add the setting under the service’s `environment`. |
| `MOBILE_OAUTH_REDIRECT_URIS` | no | Comma-separated replacement callback list for operators distributing a signed iPad build. The built-in list contains `https://nibloft.com/ipad/callback` and `nibloft://oauth/callback`. The server allows only HTTPS callbacks from either list unless `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true`. Use exact HTTPS or reverse-domain private-use URIs without credentials, queries or fragments. See [iPad device sessions](mobile/sessions.md). |
| `MOBILE_PASSWORD_SIGN_IN` | no | Set to `false` to turn off password sign-in in the iPad app's own form. The app then signs in through the browser only. On by default. See [password sign-in](mobile/sessions.md#password-sign-in). |
| `APPLE_WEBCREDENTIALS_APP_IDS` | no | Comma-separated iOS app IDs (`TEAMID.bundle.id`) allowed to offer this site's saved passwords in their own sign-in form. When set, the server publishes `/.well-known/apple-app-site-association` with only `webcredentials`. The app build must also claim `webcredentials:<this host>` through `NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS`. The published app does so only for the hosted app.nibloft.com: `9S24SW2P8H.com.nibloft.app`. Leave unset on self-hosted servers unless you sign your own build. |
| `MOBILE_BOOTSTRAP` | no | Set to `false` to disable first-run setup from a device. Enabled by default where device sign-in is available. Browser setup and regular device sign-in remain available. In Compose, add the setting under the service’s `environment`. |
| `MOBILE_PUSH_RELAY_ORIGIN` | no | HTTPS origin published by the iPad build’s push relay operator. Off by default. See [native push setup](../apps/server/src/mobile/push/README.md#self-hosted-setup). |
| `BROWSER_OFFLINE_AUTHORIZATION` | no | Set to `true` to require a confirmed session deadline for cached private content on the web, phone PWA and direct desktop. Defaults to `false`. See [client policy discovery](CLIENT-POLICY.md#offline-authorization-deadline). |
| `DEVICE_OFFLINE_AUTHORIZATION` | no | Set to `true` to lock stored content and unsent work in the iPad app once its device session would have expired without a connection: 30 days after it was last online, 90 days after sign-in, or earlier with SSO. Defaults to `false`: no limit. The server refuses to start with any other value. See [client policy discovery](CLIENT-POLICY.md#offline-authorization-deadline). |
| `SESSION_HINT_COOKIE_DOMAIN` | no | A domain (e.g. `nibloft.com`, for an app at `app.nibloft.com`): while someone is signed in, a cookie `nibloft_signed_in=1` is set on that domain (Path=/, Secure, SameSite=Lax, readable by scripts, as long as the session), so that a landing page on the same domain can offer "Open workspace" instead of "Log in". It holds nothing but `1`. Cleared on sign-out, account deletion, and whenever a request comes with a session that no longer exists. Must be the host of `APP_URL` or a parent domain of it. Off by default. |
| `SOURCE_CODE_URL` | no | The "Source code" link shown on the sign-in page, in My account and in Administration (default `https://github.com/tinkerlyn/nibloft`). Nibloft is under the AGPL: if you run a modified version, point this at its source code. |
| `OCR_LANGS` | no | Languages read in images and scanned PDFs, joined by `+` (default `fra+eng`). The image ships French and English; other languages need their `tesseract-ocr-<lang>` package. |
| `TRUST_PROXY` | no | Which reverse proxies are believed about the visitor's address (`X-Forwarded-For`, `X-Forwarded-Proto`). Default: anything on the server itself or its private network (10.x, 172.16–31.x, 192.168.x, fc00::/7). `true` trusts any, `false` none, or give a list of addresses and ranges (`203.0.113.4, 198.51.100.0/24`). Behind a proxy, the safest value is the proxy's exact address, with the app reachable only through the proxy: see [Securing your instance](#securing-your-instance). |
| `CONTENT_SECURITY_POLICY` | no | Unsafe. Set to `off` only for temporary debugging. The server logs a warning at startup. |
| `NIBLOFT_ROTATE_SYNC_INCARNATION` | no | Set to `1` for the first startup after restoring a raw database or filesystem snapshot. |
| `API_RATE_LIMIT` | no | Requests a personal API token can make per minute (default `300`). See [API.md](API.md). |
| `BACKUP_DESTINATIONS_FILE` | no | Path of a JSON file listing where backups of an account or a team may go. Off by default. See [Backup destinations for accounts and teams](#backup-destinations-for-accounts-and-teams). |
| `AI_PROVIDER_ORIGIN` … | no | One AI provider for the whole server. Off by default. See [AI provider of the server](#ai-provider-of-the-server). |
| `FILES_S3_BUCKET` … | no | Keeps attached files in an S3-compatible bucket instead of `/data/uploads`. See [Attached files in S3-compatible storage](#attached-files-in-s3-compatible-storage). |

Turning off `MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME` keeps existing iPad sessions signed in and able to refresh. To sign out
every iPad, use **Administration → Security → Revoke all iPad sessions**.

If Nibloft sits behind an HTTPS reverse proxy, put the `https://…` URL in `APP_URL`: the session cookie then becomes `Secure`
(examples for Caddy and Nginx in [Securing your instance](#securing-your-instance)).
To connect Claude's connectors to Nibloft, that address must be reachable from the internet (see [MCP.md](MCP.md)).
The proxy must let **WebSockets** through on `/collab` (real-time collaborative editing): in Nginx Proxy Manager, tick *Websockets Support*.
`/api/events` is a long-lived stream (server-sent events) that shows at once what others change: pages in the sidebar, open databases, comments. Nibloft asks Nginx not to buffer it; other proxies may need buffering turned off for it. Where the stream doesn't get through, open databases ask for changes every 5 seconds instead of once a minute.
Also check its upload size limit (`client_max_body_size` in Nginx) for attached files.

## Installing with Docker

The image is published on GitHub's registry for linux/amd64: `ghcr.io/tinkerlyn/nibloft`. It is only built once the
tests pass. Tags: `latest`, `0.1.0` and `0.1` (last 0.1.x) for stable versions; `beta` and `0.2.0-beta.1` for
betas, to try what comes next (not for data you care about); `main` (the latest commit on `main`) and
`sha-<short commit>` (a given commit on `main`) for development. The image is public: pulling it needs no
GitHub account or token.

### With Docker Compose (recommended)

```bash
mkdir nibloft && cd nibloft
curl -O https://raw.githubusercontent.com/tinkerlyn/nibloft/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/tinkerlyn/nibloft/main/.env.example
# Set APP_SECRET (openssl rand -hex 32) and APP_URL in .env, then:
docker compose up -d
```

Open `APP_URL` in the browser: the page that creates the administrator account shows up, with a choice of language.
Once the account exists, the setup assistant goes through the main settings one step at a time: e-mail, sign-in and
security (passkeys, single sign-on), backups, the AI assistant, plugins and the team. Every step can be skipped and
everything stays in Administration; "Finish later" leaves a card there to resume it, and `/admin/setup` opens it
again at any time. Settings that come from variables (`APP_URL`, `FILES_S3_*`, `AI_PROVIDER_*`) are shown, not
changed, by the assistant. Each new account then gets a short guided tour of the features, which My account opens again.

[`docker-compose.yml`](../docker-compose.yml) keeps the data in a named Docker volume, `nibloft-data`.
To keep it in a folder of the host instead (easier to back up), replace the volume with
`- /path/to/nibloft-data:/data`. The container runs as UID 1000: give it the folder (`chown -R 1000:1000 /path/to/nibloft-data`),
or run it as the folder's owner with `user: "UID:GID"`. Otherwise it stops at startup with a message explaining why.

### With docker run

```bash
docker run -d --name nibloft --restart unless-stopped \
  -p 3000:3000 \
  -e APP_URL=http://localhost:3000 \
  -e APP_SECRET=$(openssl rand -hex 32) \
  -e TZ=Europe/Paris \
  -v nibloft-data:/data \
  ghcr.io/tinkerlyn/nibloft:latest
```

Keep the generated `APP_SECRET` (`docker inspect nibloft` shows it): the same one must be given again when the
container is recreated.

### Updating

```bash
docker compose pull && docker compose up -d
```

Database migrations are applied automatically at startup. Back up the data folder before a major update, and
read the [CHANGELOG](../CHANGELOG.md). To stay on a version, use its tag (`ghcr.io/tinkerlyn/nibloft:0.1.0`)
instead of `latest`.

The version running shows at the bottom of the sidebar and of the Administration page (an image built from `main`
shows the version followed by `-dev`). With `UPDATE_CHECK=true`, when a newer release is out, administrators see a ⚠
next to "Administration" and a notice at the top of that page, which they can hide until the next release.

### Building the image from the source code

```bash
git clone https://github.com/tinkerlyn/nibloft.git nibloft && cd nibloft
```

Then build and start it with the `docker-compose.build.yml` overlay (a plain `docker compose up --build` keeps
using the published image):

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

To update: `git pull`, then the same command.

The build generates `THIRD-PARTY-NOTICES.txt` from the packaged dependencies. The image carries it alongside
`LICENSE` and `NOTICE.md` in `/app`. The app serves the notices at `/THIRD-PARTY-NOTICES.txt` and links to them
alongside the AGPL licence and source code on the sign-in page, in My account and in Administration.

## Securing your instance

Nibloft is made to be reached from the internet, but a few choices are yours.

**Use HTTPS.** Put Nibloft behind a reverse proxy that holds the certificate, and set `APP_URL` to the `https://…`
address: the session cookie then becomes `Secure` and browsers are told to stay on HTTPS (HSTS). With Caddy, the
whole configuration is:

```
notes.example.com {
    @files path /assets/*
    encode @files zstd gzip
    reverse_proxy nibloft:3000
}
```

Caddy passes live events (`/api/events`) on at once by itself.

With Nginx (Nginx Proxy Manager does the same with *Websockets Support* ticked):

```nginx
server {
    listen 443 ssl;
    server_name notes.example.com;
    # ssl_certificate and ssl_certificate_key here
    client_max_body_size 500m;                 # IMPORT_MAX_MB (attached files: MAX_UPLOAD_MB)
    gzip on;
    gzip_proxied any;
    gzip_types text/css text/javascript application/javascript application/manifest+json image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;   # /collab (live editing)
        proxy_set_header Connection "upgrade";
        proxy_buffering off;                      # /api/events
    }
}
```

The `encode` and `gzip` lines are optional. Versions after 0.3.1 send their files and larger answers compressed already, and
a proxy passes those on unchanged. The lines help older versions, and what the proxy serves itself. They leave out
the API (`application/json`) on purpose: some of its answers hold tokens and secret links, which compression can help an
attacker guess. Nibloft itself compresses the large answers that hold none.

**The visitor's address.** Several limits count by the visitor's address: password sign-in (10 requests a minute from an address across all
accounts, and 20 wrong passwords in 15 minutes for one address and account), the second factor, the connections of
devices, and requests to public pages. They only protect you if Nibloft knows the visitor's real address.

Behind a proxy, the address comes from the `X-Forwarded-For` header. By default, Nibloft believes that header from
anything on the server's own machine or private network (loopback, link-local and private ranges), which suits a
proxy next to the app. The consequence: **anything that can reach Nibloft directly from such a network can state
whatever address it likes**, and the limits then see a new visitor every time. So:

- **The app must be reachable only through the proxy**, never directly from a private network you do not fully
  trust (other containers, other machines on the home or office network, a shared hosting network).
- **Set `TRUST_PROXY` to the proxy's exact address**, or to the smallest range that holds only the proxy. Then only
  the proxy is believed, whatever else can reach the app. Several addresses and ranges go in one list:
  `TRUST_PROXY=172.30.0.2` or `TRUST_PROXY=198.51.100.4, 198.51.100.0/29`. Both IPv4 and IPv6 forms work, and an
  IPv4 address seen as `::ffff:172.30.0.2` still matches `172.30.0.2`.
- If the proxy has a public address (another server, a CDN), it has to be in `TRUST_PROXY` anyway.
  If Nibloft is reached directly, with no proxy, set `TRUST_PROXY=false`.
- Have the proxy *replace* `X-Forwarded-For` with the address it saw (as in the Nginx example above) rather than
  pass on what the visitor sent. Nibloft keeps the first address, counting from the right, that is not a trusted
  proxy, so an appended header also works, but a replaced one leaves nothing to doubt. Caddy replaces what visitors
  send unless the request comes from an address listed in its `trusted_proxies` (the global `servers > trusted_proxies`
  option); give it that list only when Caddy itself sits behind a CDN or load balancer.

**With Docker Compose**, [`docker-compose.yml`](../docker-compose.yml) publishes the app's port (`3000:3000`, on every
interface of the host) so that a first start works without a proxy. Behind a proxy, take that line out
of your copy, or bind it to the host's own address (`"127.0.0.1:3000:3000"`) if the proxy runs on the host, not in a container.
In that layout the app does **not** see the proxy as `127.0.0.1`: a connection from the host through a published port
reaches the container from the Docker network's gateway, the `.1` address of its subnet (`172.30.0.1` with the
subnet declared below; `172.17.0.1` on the default bridge; Docker Desktop on macOS and Windows may differ, so check).
Give `TRUST_PROXY` the address the app really sees. To find it, set `TRUST_PROXY=false`, sign in once through the proxy,
and read the address on that entry in **Administration › Activity log** (with the default setting the log would show
the visitor's address instead). `false` is only for finding the address: while it is set, all visitors share one
address for the limits, so put the address you found in its place straight away. Declaring the subnet, as in the example below,
keeps that gateway address the same after a restart.
Put the app and the proxy on a network of their own, and give the proxy a fixed address so that `TRUST_PROXY` keeps
matching after a restart (Docker otherwise hands out addresses in any order). Every container on that network is
believed by the default setting, so keep it to the proxy and the app. In `docker-compose.yml`, next to `nibloft`:

```yaml
services:
  nibloft:
    networks: [web]
    environment:
      TRUST_PROXY: "172.30.0.2"
  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    networks:
      web:
        ipv4_address: 172.30.0.2
networks:
  web:
    ipam:
      config:
        - subnet: 172.30.0.0/24
```

(`172.30.0.0/24` is only an example: pick a range that your host does not use elsewhere.) If the proxy runs in its own
container on that network, the app's port does not need to be published at all.

**With a proxy on another machine**, let only that machine reach the app's port, for instance with the firewall
of the server: allow `198.51.100.4` (the proxy) to port 3000, deny the rest, and set `TRUST_PROXY=198.51.100.4`.

**Notice when it stops matching.** If `TRUST_PROXY` no longer matches the proxy (the proxy moved, or its address changed),
Nibloft sees every visitor at the proxy's address: they all share one sign-in limit, so people start being refused
after a few sign-ins in a minute, and **Administration › Activity log** shows the proxy's address on every entry
instead of the visitors'. `X-Forwarded-Proto` is then ignored as well. After setting it up, and after any change
to the proxy, sign in once and check that the log shows your own address.

**Remembered sign-in devices.** After a successful password sign-in, including a second factor when it is
required, Nibloft remembers that browser for 90 days. An account accepts up to 20 wrong passwords from
unfamiliar devices in a 15-minute window. A remembered browser has its own budget of 10 wrong passwords
in 15 minutes and still needs the password and any required second factor. On a new browser, use a passkey
or single sign-on if available, or wait for the account's password limit to clear.

Password-protected public pages and forms limit unlock attempts to 10 a minute per link across all addresses.
Visitors who already unlocked the link can keep using it while new unlock attempts are limited.

**What is off by default**, and administrators can turn on:

| Setting | Where | Turn it on when |
|---|---|---|
| Webhooks to the local network | Administration › Security | Buttons must call a service at home or in the company (Home Assistant, n8n…). Anyone who can edit a page can then make the server call local addresses. |
| Previews of local network links | Administration › Plugins › Embeds | People paste links to local services and want their preview. |

And what is on by default and may be turned off: **Link existing accounts by their e-mail address** in the SSO
settings (see [SSO.md](SSO.md#linking-existing-accounts)).

**PeerTube players.** Use **Administration › Security › Trusted PeerTube origins** to choose which instances
may supply players, including on shared and public pages. Enter one HTTPS origin per line, with the port if
needed. The default is `https://framatube.org`. Clear the list to disable PeerTube players. Existing videos
from other PeerTube instances are shown as links in read-only pages. Reload open pages to pick up changes.

**Who can do what.** Keep these in mind when you invite people:

- An **administrator** can read every backup, install plugins and change every setting: it is full control of the data.
- A **plugin** installed in `/data/plugins` runs with the server's rights (see [PLUGINS.md](PLUGINS.md#trust)).
- A **member** sees the pages of their spaces and those shared with them, and, in the people lists, only those they
  work with. They can create shared spaces, API tokens for their own spaces, and public links to pages they can edit.
- A **guest** only sees the pages shared with them (and their subpages), with no space of their own, no people
  directory beyond those pages and no API tokens; they can't share nor publish. Administrators can turn guests off in
  Administration › Guests.
- A **public link** shows a page (and its subpages if chosen) read-only to anyone who has the address; a **public
  form** lets them add rows. Both are revoked from where they were made, and can ask for a password or stop on a date.
- The step of a **button** runs with the rights of the person who clicks it, not of who wrote it: look at what a
  button does before clicking one in a page someone else edits.

**Delete an account.** People delete their own account under **My account**. For someone else, for example when they ask
for it and can't sign in, use **Administration › Users › Delete account** (guests are under **Administration ›
Guests**). It can't be undone. The window says what goes with the account, and you confirm with the person's e-mail
address.

- **What goes**: the account, its sign-ins, tokens and comments, and the spaces nobody else is in, with their pages and
  files. Backups made before still have them.
- **What stays**: pages in spaces shared with others and in team spaces, without the author's name, and the activity log.
- **Teams**: if the person is a team's only owner, choose who comes next among its active members. The team's spaces that
  only the person owned go to the same member. If nobody else is in the team, you can delete it along with the account.
- **Refused**: your own account, the last active administrator, and someone who is the only owner of a shared space
  outside teams. They have to make someone else an owner of that space first.

Disable the account instead if the person may come back.

The interface's Content-Security-Policy allows scripts served by Nibloft. Browser fetches and WebSockets can
reach Nibloft, the weather widget's two Open-Meteo hosts, and the origins declared by enabled browser plugins.
HTTPS images and embeds can come from any site. External HTTP images and embeds are allowed when `APP_URL` uses
HTTP, supporting existing image URLs, map tiles and embeds on local installations. On HTTPS installations, use
HTTPS URLs for these resources. [Plugin connection settings](PLUGINS.md#manifestjson)

The policy also prevents other sites from framing the interface, except for public pages and forms. Attachments
that a browser could run (HTML, SVG) are served as downloads. Setting `CONTENT_SECURITY_POLICY=off` disables the
interface's resource restrictions and leaves its framing restrictions in place. Use it only for temporary
debugging and remove the setting afterward.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Activity log

**Administration › Activity log** lists who did what on the server, latest first:

- **Sign-ins**: successful ones (password, password and code, passkey, SSO), failed ones with the reason (wrong
  password, unknown address, disabled account, wrong code…) and sign-outs.
- **Accounts**: accounts created (first administrator, invitation, SSO, company directory), passwords changed or reset,
  e-mail addresses changed, two-step sign-in turned on or off, passkeys added or removed, API tokens created or
  revoked, accounts deleted (by the person or by an administrator, with the teams' next owners and the teams deleted).
- **People and roles**: invitations created or cancelled, roles changed, accounts disabled or enabled (also by SCIM),
  two-step sign-in reset by an administrator, groups made, renamed or deleted, people added to a group or taken out.
- **Sharing and public links**: pages shared or unshared (with whom or with which group, with which access),
  guests invited, public links and public form links created, changed (password, end date) or removed, members and
  groups added to a space, their role changed, or removed.
- **Deletions and spaces**: pages moved to the trash, restored or deleted for good, spaces created, emptied or deleted.
- **Exports and backups**: pages and spaces exported, the full backup downloaded, a backup started by hand.
- **Settings**: changes in Security, E-mail, SSO, automatic backups and plugins (the names of the settings changed,
  never the passwords or keys), [features of a space](PLUGINS.md#features-for-spaces) switched on or off there, SCIM tokens made
  or removed.

Each line has the person (their name is kept after their account is deleted), what the action was about (a page's
title, a person, a space), a few facts (the role given, the settings changed) and the visitor's address (see
[The visitor's address](#securing-your-instance) behind a proxy). Page content is never written in the log.

Filters narrow it by family of actions, person, words (a name, an address, a page title) and days; **Export as CSV**
downloads the lines the filters show (separated by semicolons when the browser is in French, so spreadsheets set to
French open it as columns). **Keep the log** chooses how long lines stay: 30 days, 3 or 6 months, 1 year (the
default), 2 years or forever; older lines are deleted every hour. The log is only added to: nobody, administrators
included, can change or delete a line from the interface.

The API offers the same for scripts run by an administrator: `GET /api/admin/audit` (parameters `category`,
`action`, `actorId`, `q`, `from`, `to`, `limit`, and `before` with the `next` value of the previous answer) and
`GET /api/admin/audit/export` for the CSV.

## AI provider of the server

By default the built-in Assistant uses the service and key an administrator types in Administration › Plugins. A server
can use one AI provider of its own instead. It is off by default, and is set in the environment only:

| Variable | Description |
|---|---|
| `AI_PROVIDER_ORIGIN` | The provider's HTTPS address, without a path. |
| `AI_PROVIDER_CREDENTIAL` | The secret Nibloft sends to the provider. Keep it in `.env`, never in a file you share. |
| `AI_PROVIDER_ASSISTANT` | `true` to send the Assistant through the provider. Default: `false`. |

The Assistant needs all three. With only the first two, the provider answers the
[text inference](API.md#text-inference) requests and the Assistant keeps its own settings. If one of the first two is
missing, or `AI_PROVIDER_ASSISTANT` is `true` without them, the server doesn't start and says why. Run
`docker compose up -d` after a change.

Nibloft's server, not the browser, then sends to that address and no other, when a person asks: the selected text with
what they typed about it, or, for each question in the chat, the page's title and text with the conversation. Each
request also carries the ID of the server and of the page, and a short-lived proof with which the provider can ask
Nibloft who is asking and which account or team owns the page. The provider has to support [Nibloft's requests](API.md#provider-http-integration): the address of OpenAI
or Anthropic doesn't work here.

What changes for people, and which settings still count: [AI_ASSISTANT.md](AI_ASSISTANT.md#through-the-servers-ai-provider).

## Attached files in S3-compatible storage

By default attached files (images, PDFs, videos…) are kept in `/data/uploads`. A larger instance can keep them in a
bucket instead: AWS S3, MinIO, Garage, Backblaze B2, Cloudflare R2, Scaleway, OVHcloud, Wasabi… anything that speaks
the S3 protocol. Nothing changes for people: files are still uploaded to and read through Nibloft, which checks who
may see them. The settings are given in the environment only, never stored in the database.

| Variable | Description |
|---|---|
| `FILES_S3_BUCKET` | The bucket's name. Setting it turns the bucket on. Make the bucket first, private (no public access). |
| `FILES_S3_ACCESS_KEY_ID`, `FILES_S3_SECRET_ACCESS_KEY` | A key allowed to read, write, delete and list objects in this bucket only (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` are read too). |
| `FILES_S3_ENDPOINT` | The service's address, for anything but AWS: `http://minio:9000`, `https://<account>.r2.cloudflarestorage.com`, `https://s3.eu-central-003.backblazeb2.com`… Default: `https://s3.<region>.amazonaws.com`. |
| `FILES_S3_REGION` | The region (default `us-east-1`; `auto` for Cloudflare R2). |
| `FILES_S3_PREFIX` | Put before every file's name, for instance `nibloft/`, so that several instances (or other things) can share a bucket. Files outside the prefix are never touched. |
| `FILES_S3_PATH_STYLE` | `true` for addresses like `http://host/bucket/file`, `false` for `http://bucket.host/file`. Default: `true` with `FILES_S3_ENDPOINT` (MinIO, Garage and most self-hosted servers want it), `false` for AWS. |
| `FILES_S3_REDIRECT` | `true` to send browsers straight to the bucket for downloads, with a link signed for 5 minutes, once Nibloft has checked access. It saves the server's bandwidth; the bucket must then be reachable by the browsers. Files behind a public link with a password or an end date still go through Nibloft. Default: files go through Nibloft. |

For example, next to a MinIO container in `docker-compose.yml`:

```yaml
    environment:
      FILES_S3_BUCKET: nibloft-files
      FILES_S3_ENDPOINT: http://minio:9000
      FILES_S3_ACCESS_KEY_ID: nibloft
      FILES_S3_SECRET_ACCESS_KEY: ${MINIO_NIBLOFT_SECRET}
```

At start-up Nibloft checks that the bucket can be reached with these keys, and stops with the reason in its log if
not (`Attached files: Bucket "nibloft-files": AccessDenied…`). Once it runs, the log says
`Attached files are kept in s3://nibloft-files/…`.

What changes with a bucket:

- **Backups** (the download and the automatic ones) hold the database, profile pictures, icons and plugins, but not
  the attached files: an `ATTACHED-FILES.txt` note in the .zip says which bucket holds them, and Administration ›
  Backup says so too. Back up the bucket on its side (versioning, replication, or a copy with `rclone`). To restore,
  unzip the backup into `/data` and start Nibloft with the same `FILES_S3_*` settings.
- Text extraction and OCR for search read each new file from the bucket once (into a temporary file).
- Single files are sent in one request: up to 5 GB, far above `MAX_UPLOAD_MB`.

### Moving existing files

A command copies the files of `/data/uploads` to the bucket, or back. Files already in the destination with the same
size are skipped, so it can be stopped and run again. The `FILES_S3_*` settings must be set for it in both
directions (to know the bucket).

To move an instance to a bucket without a moment where files are missing:

1. Copy the existing files while Nibloft keeps running on the folder (the settings are given to the command only):
   ```sh
   docker compose exec -e FILES_S3_BUCKET=nibloft-files -e FILES_S3_ENDPOINT=http://minio:9000 \
     -e FILES_S3_ACCESS_KEY_ID=nibloft -e FILES_S3_SECRET_ACCESS_KEY=… nibloft node dist/files-move.js to-bucket
   ```
2. Add the `FILES_S3_*` settings to the container and restart it: files are now read from and written to the bucket.
3. Run the command once more, for the files added since step 1, removing each file from `/data/uploads` once its copy
   is checked:
   ```sh
   docker compose exec nibloft node dist/files-move.js to-bucket --remove-source
   ```

To bring files back to the data folder: run
`docker compose exec nibloft node dist/files-move.js to-folder` (with `--remove-source` to empty the bucket's
prefix), then remove the `FILES_S3_*` settings and restart. Files added between the two are in the bucket: run the
command once more before removing the settings, or do it with the container stopped
(`docker compose run --rm nibloft node dist/files-move.js to-folder`).

## Single sign-on (SSO)

People can sign in with their company account (Microsoft Entra ID, Google Workspace, Okta, Keycloak… any OpenID
Connect provider), set in **Administration > Single sign-on (SSO)**, and SCIM lets the provider disable those who
leave. The server must reach the provider over HTTPS. See [SSO.md](SSO.md) for the steps in Entra ID.

## Passkeys

Everyone can add passkeys in **My account > Passkeys** (fingerprint, face, the phone's screen lock, a password
manager or a security key) and then use **Sign in with a passkey** on the sign-in page, with no e-mail, password or
code to type. A passkey counts as both steps of two-factor authentication; the password keeps working beside it.

Browsers only hand out passkeys over **HTTPS** (or on `localhost`), and only to the address they were made on: the
host name of `APP_URL` (`mynibloft.example.com` for `https://mynibloft.example.com`). So set `APP_URL` to the exact
`https://…` address people type. Over plain HTTP the sign-in page shows no passkey button and My account says why;
opened at another address than `APP_URL`, My account says which one to use. Changing the host name later makes the
passkeys already added stop working (people add them again; their password still works). Where SSO is required for
everyone, a passkey signs in only those who may still use a password (administrators).

## Sending e-mail

Nibloft sends nothing by e-mail until an administrator sets it up in **Administration > E-mail**:

- **SMTP**: any mail server or service (your host's, Gmail with an app password, Brevo, Mailgun, Amazon SES…).
  Usually port 587 with STARTTLS, or 465 with SSL/TLS. The saved password is only used with the server, port, security
  and username it was saved for: type it again when changing one of them.
- **Resend**: an API key with the right to send, and the sender's domain verified in Resend.

"Send a test e-mail" checks the settings. The password or key is stored encrypted with `APP_SECRET`. Once set up,
notifications are also e-mailed, invitations with an address are sent to it, and the sign-in page offers "Forgot your
password?". Each user chooses in **My account > Notifications** which notifications come by e-mail: items assigned to them,
mentions, replies and reminders are on, comments and changes of what they watch are off until they turn them on. If the mail
server doesn't answer, an e-mail about an assigned or watched item is tried again for about a day; then it is listed in
**Administration** among what couldn't be delivered.

To change an address in **My account**, enter the current password and confirm the link sent to the new address
while signed in to the account that requested the change.
The old address stays active until confirmation. Without e-mail sending, the change takes effect immediately and
the new address is unverified. For exact e-mail lookup or first-time SSO linking, users need a verified address.
An administrator can check and assign an address to another user in **Administration**.

## Installing the app on a phone or computer

Nibloft is a web app that can be installed (PWA): it then opens in its own window, with its icon on the home screen.
Browsers only offer this over **HTTPS** (or on `localhost`), so put Nibloft behind an HTTPS reverse proxy first
(Nginx Proxy Manager, Caddy, Traefik, or a Tailscale / Cloudflare tunnel) and set `APP_URL` to the `https://…` address.

- **Android (Chrome, Edge, Samsung Internet)**: open Nibloft, then menu › *Install app* (or *Add to home screen*).
- **iPhone / iPad (Safari)**: Share button › *Add to Home Screen*.
- **Computer (Chrome, Edge)**: the install icon at the right of the address bar.

On a phone the sidebar opens from the ☰ button, a toolbar above the keyboard gives the "/" menu, formatting,
lists, indentation and moving blocks, and database tables show as cards (tap one to edit the row).
A new version of Nibloft reaches installed apps the next time they open.

### Offline

Pages and databases already opened on a device stay available without network, in the installed app or in the browser
(the service worker needs HTTPS here too, except on `localhost`):

- **Page content** is kept on the device and can be edited offline. When the connection comes back it is merged with
  the changes others made meanwhile, with no conflict (the editor is built on Yjs).
- **Database cells, page titles and icons** changed offline wait in a queue and are sent in order when the connection
  comes back. If someone changed the same cell meanwhile, the last change sent wins.
- Creating or deleting pages and rows, and changing columns, views or sharing need the connection.
- A badge shows when the app is offline, how many changes are waiting, and the changes the server refused
  (for example a row deleted meanwhile).
- When the server reports that the session has ended, the app clears cached server responses, including files.
  The editor's local page copies, which may contain unsynced edits, and queued database and page-settings changes
  stay in this browser's storage. The app keeps them inaccessible while signed out. The same account can resume
  syncing them after signing back in. Signing in to a different account clears the retained copies and changes.
- Explicitly signing out clears the offline copy, including queued changes, after a warning about unsynced work. If the
  server is unreachable, keep the app open or reopen it when connected so it can also end the server session.

### Notifications

Reminders set on dates in pages ("@remind tomorrow 9am") show as notifications. While Nibloft is open, the app shows
them itself. To receive them with the app closed, open **Reminders** in the sidebar on each device and choose *Get
notifications on this device*. This uses Web Push, which also needs **HTTPS**; on iPhone and iPad, Nibloft must first
be added to the home screen (iOS 16.4 or later). The server makes its push keys on first use and keeps them in
`/data/vapid.json` (part of the backup): if that file is lost, each device has to turn notifications on again.
The server must be able to reach the browsers' push services (Google, Mozilla, Apple) over HTTPS.

## Importing from files

Markdown, HTML, Word (.docx), text and CSV files, or a .zip holding them (a folder of notes, or an export from
another tool), can be imported as pages. Open the import from:

- *My account › Import*, choosing the space;
- the import button next to a space's name in the sidebar;
- a page's menu in the sidebar (**…** › *Import files*): what is imported goes under that page.

Drop the files or the .zip, or choose them, then *Import*. The import runs on the server with its progress: you can
leave the page, it carries on.

How files become pages:

- Each file is a page, each folder a page with its subpages. A `Page.md` beside a `Page/` folder, or
  `Folder/Folder.md`, is the page of that folder.
- A CSV becomes a database (comma, semicolon or tab separated); pages found beside it become the content of its
  rows.
- Images and attached files are copied into the pages that use them. Relative links and `[[wiki links]]` between the
  files become links between the pages.
- Markdown keeps its front matter (title, icon, tags), callouts (`> [!note]`), toggles, underlines, highlights
  (`==text==`) and the language of code blocks; `%%comments%%` are left out. A space or page exported from Nibloft as
  Markdown reads back as it was.
- HTML and Word keep headings, lists, tables, images, links, bold and italic; formatting the editor doesn't
  have is left out.

The report at the end counts the pages, databases, rows, files and links made, and lists what was **imported
differently** (embedded content kept as a link, forms or navigation menus left out, files too large…): open a line
to see the files concerned. **Undo the import** moves everything it made to the trash, from where it can still be
restored.

Limits: `IMPORT_MAX_MB` (500 MB by default) for the files sent at once; once uncompressed, archives may hold up to
four times as much and contain up to 20,000 entries per import, including the contents of Word documents.
A Word document can expand to at most 100 MiB, with up to 5 MiB for each XML part and the embedded style map.
Each Word entry is also subject to `MAX_UPLOAD_MB`. Paths leaving the archive are refused. Views, comments and
history of other tools are not imported. Behind a reverse proxy, raise its body size limit to `IMPORT_MAX_MB`
(see the Nginx example above).

## Importing from other tools through their API

*My account › Import* can also copy a whole workspace of another tool into a Nibloft space you can edit, through that tool's API. The import runs on the server, so the server needs internet
access to the tool's API and to its file storage.

1. In the other tool, open its settings for connections or integrations and create an **internal** integration.
   In its capabilities, allow reading content and reading user information **with email addresses**.
2. On each top-level page to import, add the integration from the page's connections menu: its subpages and
   databases follow.
3. Copy the integration's secret, paste it on the import screen and start the import. It runs on the server:
   the screen can be closed meanwhile.

What is imported:

- the page tree, emoji icons and page content: text formatting, headings, lists, to-dos, quotes, callouts, code,
  tables, dividers, images and files (copied to Nibloft), bookmarks, mentions and links between pages;
- databases (inline or full page) with their columns, select and status options, number formats, rows and the content
  of rows, people (matched to Nibloft accounts by email), two-way relations, rollups and formulas, translated to
  Nibloft's formula language (lists, `let`, `map`, `filter`… and `current.prop()` included);
- image icons (uploaded, from the tool's gallery, custom emojis), copied as custom icons.

What is not, or differently:

- The API doesn't give the views: each database gets a table view.
- The server copies assets from recognized Notion file hosts. External files and covers stay links, and external image
  icons outside those hosts are skipped.
- Formulas using `link()` or `email()`, which Nibloft's formulas don't have, keep their values in a text column.
- Comments and page history are left out. Toggles, columns, callouts and covers are kept.
- The API doesn't say whether a page was private or shared with a team: everything goes into the space chosen for
  the import. Pages that were private can then be moved to a space only you are in (drag them onto it in the sidebar, or
  *Move to…*); importing again keeps updating them there.

The report at the end lists these cases. **Importing again** uses the saved secret: pages and rows changed in the
other tool since the last import are updated (their content is replaced, edits made in Nibloft included), the others
are left as they are, and nothing is duplicated. An option imports the unchanged pages again too, so that pages
imported by an older version get what the import does better now. *Forget the secret* removes it from the server;
what was imported stays.

The API allows about three requests per second, so a large workspace takes a few minutes.
