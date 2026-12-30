# Discover a Nibloft instance

`GET /api/mobile/discovery` returns JSON before sign-in. It sits under the mobile API prefix so a legacy
Nibloft returns an API 404, even when its web app serves HTML for unknown browser paths. The OAuth
authorization-server metadata keeps its standard `/.well-known/` location.

```json
{
  "contractVersion": 4,
  "minContractVersion": 4,
  "issuer": "https://app.nibloft.com",
  "oauthMetadataUrl": "https://app.nibloft.com/.well-known/oauth-authorization-server",
  "oauthClient": { "clientId": "nibloft-ipad", "redirectUris": ["https://nibloft.com/ipad/callback"] },
  "instanceId": "f840e641efcc4ab29ed81aae65134802",
  "version": "0.1.0-dev",
  "sourceCodeUrl": "https://github.com/tinkerlyn/nibloft",
  "branding": { "name": "Nibloft", "logoUrl": null },
  "operations": {
    "sessions": { "signIn": true, "refresh": true, "revoke": true, "password": true },
    "assets": { "manifest": true, "resumableUpload": true, "fileCellUpload": true },
    "commands": { "rows": true }
  },
  "pageTypes": {
    "supported": ["document", "file", "notebook", "whiteboard"],
    "creatable": ["document"]
  }
}
```

| Field | Meaning |
| --- | --- |
| `contractVersion` | Highest supported mobile protocol version. |
| `minContractVersion` | Lowest supported mobile protocol version. Both limits are inclusive positive integers. |
| `issuer` | Configured canonical origin and exact OAuth issuer from `APP_URL`, with no trailing slash. |
| `oauthMetadataUrl` | Absolute URL of the authorization server's metadata on the issuer origin. |
| `oauthClient` | Optional `{ clientId, redirectUris }` with the public OAuth client and its [exact callbacks](sessions.md). |
| `instanceId` | Stable, opaque 32-character lowercase hexadecimal database identity. |
| `version` | Running server version, identical to `/api/health`. |
| `sourceCodeUrl` | Public link to the server's source code, identical to `/api/health`. |
| `branding` | The sign-in page's display `name` and origin-relative `logoUrl`, or `null` for the default logo. When set, `accentColor` is a lowercase six-digit sRGB hex colour (including `#`), and `signInMessage` is a single line of public plain text up to 240 UTF-16 code units after trimming. Both are optional. |
| `operations` | The [per-area operation flags](README.md#areas-and-migration-allocations). Only a known flag set to `true` enables an operation. |
| `pageTypes.supported` | Body type identifiers implemented by this instance. This says which formats the server understands. Mobile access to a format also requires its operation flags. |
| `pageTypes.creatable` | The subset enabled for creation at this instance. Destination permissions, locks, lifecycle and storage or sync restrictions still apply. The authenticated `GET /api/capabilities` carries the same instance-wide lists. |

Contract 2 introduced the current catalog wire shape. Contract 3 adds columns limited to one entry
(`single`, `meaning` and the command `property.setMeaning`), the `presentation` frame in every copy of a database, and
the command `presentation.update`. In contract 3 the frame of a row also leaves out empty cells, empty results of formulas
and rollups, and the computed value of relations, which was always the row's own
([what the app reads instead](../TRACKER_CONTRACTS.md)). Contract 4 adds the status categories `backlog` and `cancelled`
([what they mean](../TRACKER_CONTRACTS.md#meanings-of-columns)) and lets a client send back a category it doesn't know,
for an option that has it already. Servers using it advertise a minimum of 4, and clients that understand
only an earlier contract report an app upgrade during discovery. The authenticated route prefix is
always `/api/mobile/v1`, independent of the negotiated contract.

`operations.personal.timerSync` enables Timer replication, preference writes, and pause and resume.
Check it independently of `operations.personal.timer`, which also appears on servers that offer the
original Timer state, start, stop, and log routes.

`operations.personal.timerLogDestination: true` enables workspace-bound [Timer logs](../../apps/server/src/mobile/personal/README.md#timer)
on iPad and future native phone clients. It is optional. Capture `input.destination` when
authorizing the draft and preserve the original account, database and workspace on every retry. When the flag
is absent or false, keep existing bound drafts locked. An older server may accept the field without enforcing it.
The flag describes protocol support. Each log still requires live authorization for its original destination.

`operations.sessions.password` means the server takes [password sign-in](sessions.md#password-sign-in) in the
app's own form. Without it, which is the case on older servers, where an operator turned it off, and where SSO is
required for members, the app goes straight to the browser.

Quick capture uses `operations.commands.inboxCapture`. Show the offline capture queue only when this flag
is true. The flag is optional.

`operations.assets.fileCellUpload: true` enables [private Files cell preparation and publication](../../apps/server/src/mobile/assets/README.md#files-cells).
It is optional and is checked separately from `resumableUpload`. An absent or false flag
leaves existing Files cells readable with the manifest and download operations. Clients should disable adding
through the mobile API in that case and direct people to the web app. Never substitute a plain row attachment
upload for private preparation.

`operations.assets.coverReplay` means the cover preparation routes take an `operationId` and return the saved result
for an exact replay, as described in [assets](../../apps/server/src/mobile/assets/README.md#cover-images). Send the ID
only when the flag is set: an older server refuses unknown query fields. `operations.assets.coverUploadMaxBytes` is the
largest file in bytes the cover upload route takes on this instance (`MAX_UPLOAD_MB`). The app refuses a larger picture
before uploading, also offline. Without it, the app keeps its own limit and the server's `413` decides.

`operations.assets.customIcons` means the device can list the server's custom page icons and read their images,
as described in [assets](../../apps/server/src/mobile/assets/README.md#custom-icons). Without it, the app offers
only emoji and keeps showing custom icons that pages already use.

Native first-admin setup requires both `operations.spaceAdmin.bootstrap: true` and `needsSetup: true`
from `GET /api/setup`. The discovery flag becomes false after the initial setup, even if the last
account is later deleted. Clients use the browser setup flow for that empty instance.

Behind an HTTPS reverse proxy, set `APP_URL` to the canonical public HTTPS address clients use. Discovery
takes its issuer from that setting, just as OAuth does. It never uses `Host`, `Forwarded` or
`X-Forwarded-*` to select an issuer, so an alias or a spoofed header cannot change the credential target.
`TRUST_PROXY` still governs the request IP used for the rate limit. If the server does not trust the
proxy, its clients share one IP budget. See [Deployment](../DEPLOYMENT.md#environment-variables).

Nibloft's web app and API expect root paths. A path-bearing or otherwise invalid `APP_URL` makes mobile
discovery return an uncached `503` with `error: "mobile_unavailable"`. The server starts and logs a
warning for the administrator to configure a bare HTTP(S) origin. Existing OAuth metadata still uses the
configured issuer.

The response carries the same version and source link as health and the same name and logo as sign-in.
It adds public protocol metadata, a random database identity, and instance-wide feature switches so the app
can choose a sign-in flow and decide what it can offer. The instance-wide creation switches are newly
public here. They were previously available through authenticated `GET /api/capabilities`. Discovery
contains no account, workspace, grant, content, secret or synchronization cursor information. The identity
is public and grants no access. Requests are independent of cookies and bearer credentials.

`Cache-Control: private, no-cache` lets the client keep the JSON and its weak `ETag`. Revalidate with
`If-None-Match` before using it for a connection decision. A matching representation returns `304`.
Revalidation catches instance replacements, configuration changes, branding edits and resets, and upgrades.
Private caching prevents a shared intermediary from holding an installation's descriptor.

### Show branding before sign-in

Use the branding only after checking the selected origin and validating discovery. Clear the previous
instance's presentation while connecting to another instance. Revalidate on account or instance changes
and on reconnect, and use cached branding only for its validated origin and instance ID. A missing or
invalid optional accent or message falls back independently to the default. Keep the validated issuer visible,
keep the accent decorative, and show any message as literal text with the app's normal accessibility styles.

Resolve the versioned `/api/branding/logo?v=…` path against the validated issuer. Reject other paths, foreign
origins and foreign redirects. The existing logo endpoint accepts `format=png` alongside `v` for clients
that need a raster image of an SVG. Use the default logo if the path is missing or the image fails to load.

## Instance identity, backups and clones

Startup generates the ID once in `nibloft.db` when migration `0001_s01_instance_id` creates the
`mobile_instance` singleton. It survives restarts and upgrades. The server's full backup ZIP and raw
SQLite backups include the row. Restoring a backup made after S01 therefore restores that backup's ID.
A pre-S01 backup has no ID and gets a new one when upgraded. If the singleton row was deleted, startup
regenerates it, logs a warning and clients must reconnect.

Copying a database preserves its ID. A clone at another origin is a distinct client profile because the
canonical origin is also part of the key. To give an independent clone a fresh ID, stop the clone and
after restoring or upgrading its database, run the following SQL against the **clone** before accepting
mobile clients.

```sql
UPDATE mobile_instance SET instance_id = lower(hex(randomblob(16))) WHERE id = 1;
```

Start the clone again so discovery reads the replacement ID.

The instance ID identifies a database lineage. Restore freshness comes from a separate generation. The
existing authenticated `surfaceSync.incarnation` already rotates on supported restores for Notebook and
Whiteboard and still follows the [surface restore procedure](../DEPLOYMENT.md#restoring-sync-generations).
S05 owns a separate mobile replay generation. It must live outside reverted state or rotate during restore
before accepting replay. A matching instance ID alone never authorizes replay of queued edits.

## Client connection algorithm

1. Normalize the user's URL to an HTTPS origin. Reject URL credentials, a path beyond `/`, a query or a
   fragment. Probe `/api/mobile/discovery` without cookies or bearer credentials. Keep redirects on the
   selected origin. On a 304, use only the cached response for this exact probe URL. Transport failures
   and invalid JSON are connection errors. After a discovery 404, a valid legacy `/api/health` identifies
   an older Nibloft and the app asks the administrator to update.
2. Pass the raw JSON and the app's supported range to
   [`negotiateMobileContract`](../../packages/shared/src/mobile.ts). It reads the two version fields with
   `mobileContractRangeSchema` first and only parses the full descriptor when there is a compatible version.
   Handle the five states below before using descriptor fields.
3. Compare the normalized origin of the validated `issuer` to the selected
   origin. On a mismatch, stop and show the canonical address. Let the user explicitly select it and probe
   again. An ID change on a saved origin also requires reconnection and review before any queued writes.
   Require the first-party client metadata and the connection operations for the app's version. The
   connection requirements are `sessions.signIn`, `sessions.refresh` and `access.scopedRequests`.
4. Before OAuth, fetch metadata on the validated origin without credentials or foreign redirects. Require
   its `issuer` to match the descriptor's exact issuer and keep authorization and token endpoints on that
   origin. Choose an advertised `oauthClient.redirectUris` entry that the installed build handles. Validate callback state and
   issuer before exchanging the code.
5. Pin credentials, cache and outbox to the canonical origin and instance ID, and to the authenticated
   account for account data. Check page-type switches and operation flags before showing creation options.
   The signed-in route makes the authorization decision for the destination.

| State | Client action |
| --- | --- |
| `compatible` | Use the returned descriptor and highest common version. |
| `update_app` | Ask the user to update the app. The server requires a newer protocol. |
| `update_server` | Ask the administrator to update the server or fix its configuration. This also covers `503 mobile_unavailable`. |
| `not_mobile_endpoint` | The JSON has no mobile version envelope. On a 404, use the legacy health probe to distinguish an older Nibloft server. |
| `malformed` | Show a connection error. The envelope or compatible descriptor failed validation. |
