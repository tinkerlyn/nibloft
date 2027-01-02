# Client policy discovery

| Browser session | Mobile device session | Policy applied |
|---|---|---|
| `GET /api/auth/me/policy` | `GET /api/mobile/v1/account/policy` | The signed-in account's policy and the instance ceiling |
| `GET /api/auth/workspaces/:workspaceId/policy` | `GET /api/mobile/v1/workspaces/:workspaceId/policy` | The workspace owner's policy and the instance ceiling |

Browser routes require a member or administrator's `nibloft_session` cookie. Missing or expired sessions return
`401 unauthorized`, and an admitted guest session receives `404 not_found`. Workspace policy requires a current
direct or group workspace role on both surfaces. A caller with only a page share may still access the shared
page. A missing workspace and one outside the caller's workspace access both return `404 not_found`.

Both surfaces return `200 OK` with JSON and `Cache-Control: private, no-store` on a successful read. Each
successful response includes the five fields below, with no ETag or pagination. A workspace response can
also include `pluginAllowlist` and `memberStorage` as described below.

```json
{
  "revision": 4,
  "instanceRevision": 2,
  "limits": { "storageBytes": 10485760, "historyDays": 30 },
  "features": { "publicLinks": false },
  "storage": { "usedBytes": 2048, "reservedBytes": 1024 }
}
```

- `limits` and `features` are objects using the [machine policy property names and types](API.md#policy).
  They contain effective values, so the lower configured limit applies and an applicable denial wins.
  An unset field is omitted. An explicit `0` or `false` is meaningful. Omitted fields defer to the server's
  baseline settings and feature setup. The instance-wide guest setting can also set `features.guests` to `false`.
  A feature still requires its usual permissions and configuration. A team's member limit is left out, because how
  many members a team has or may have is only for its administration. So is whether it approves new members.
- `revision` is the resource owner's stored policy revision. `instanceRevision` tracks the ceiling independently.
  Both are integers, and zero represents an unset policy. An explicitly assigned account or team owns a
  workspace's policy. Legacy workspaces use the creator if still a direct owner, else the oldest direct owner
  (by grant time then user ID). When no owner resolves, both revision fields represent the instance policy.
- `storage` includes the used and reserved bytes for the caller's own account or for a workspace's team when the
  caller also belongs to that team. It is `null` when the totals aren't available to the caller. The instance can
  independently exhaust its pooled capacity, so use the upload response to confirm whether a write can proceed.
- `memberStorage` is the caller's own part of a team's storage. See [Your part of a team's storage](#your-part-of-a-teams-storage).
- `pluginAllowlist` is an optional array of installed plugin IDs configured on the workspace's owning team.
  An empty array disables team plugin use and an absent field inherits instance availability. An applicable
  `features.plugins: false` takes precedence. Continue to require each plugin to be enabled on the instance.
  Account responses and workspaces without a configured team list omit the field. Read and replace it with the
  rest of the workspace snapshot. The list carries no offline authorization.
- A device workspace response may include `ownedByCurrentAccount: true`. It confirms that the signed-in account
  resolves as the workspace's owner and holds a direct owner grant at the time of the read. This includes a starter
  Personal space whose workspace kind is `shared`. Team ownership, including when a team owner holds the workspace
  owner role, cannot establish this fact. Absence means ownership is unconfirmed, including on older servers.

Web, phone PWA and direct desktop can use the workspace response to decide which team plugin controls to show.
Existing clients can still encounter server refusals from controls they already display. iPad and future native
phones can use the device workspace response for the integrated plugin surfaces they support. Timer's personal
state is independent of the team's list. Logging to a team database checks that team's current policy, including
on replay. The allowlist does not install plugins or add native plugin support.

Fetch on sign-in, on workspace selection and after reconnect, before replaying affected queued writes. Replace the
in-memory snapshot on every successful read. Usage, storage allocations, workspace ownership and the guest setting can
change without a change to the revision pair. The server checks each operation again. Keep each snapshot scoped to the current
instance, account, session and requested workspace. On an older server without the endpoint, use operation
responses for policy decisions and existing access checks to establish workspace access.

On iPad and future native phones, scope `ownedByCurrentAccount` to the instance, account, device session and
workspace that returned it. Replace it on every successful workspace read, even at identical policy revisions, and
invalidate it when access is refused or the session or catalogue is invalidated. An offline catalogue, an earlier
positive response and the offline deadline cannot establish continuous ownership. For recovery that depends on
current ownership, require a fresh authorized read. A new positive response cannot reclassify older team drafts
after a scope change. Existing clients can ignore the field. The web, phone PWA and direct desktop continue to use
the browser policy response and its existing access checks.

The iPad unlocks a pending Document edit only on proof from the server. Future native phones should follow the same
rules:

- A page the catalog lists needs its exact editor revision proof, in the workspace where the edit was locked.
- If the page moved, the edit must also have begun in one of the account's own workspaces, and both workspaces must
  be confirmed as the account's own now. Home's hidden workspace has no policy of its own, so the current account
  policy confirms it.
- If the page is gone, an edit that began in the account's own workspace becomes recovery text with only what was
  typed. This needs current confirmation of that workspace and `404 not_found` for the page. The edit stays locked
  while the page is in the trash.
- Text already recovered from a personal page is never sent. It unlocks once the account's policy is confirmed.
  Decide that it is personal in the write that replaces the original edits: all of them began in the account's own
  workspace, and that workspace is confirmed as its own now. A later confirmation never changes the answer, and text
  of unknown origin stays unknown when more is added to it.
- For a guest, `403 guest_forbidden` in the current session stands in for the account policy, and the exact page
  proof is still required. It ends a limit on offline use the account had as a member, so that someone who became a
  guest isn't locked out for good.

Edits of unknown or mixed origin, edits from an earlier sign-in and all team edits outside the first rule stay locked.

Signing out follows the same origin rule. Typing that began in one of the account's own workspaces, Home's hidden
workspace included, becomes recovery text the person can export, if the page is still there and that ownership is
confirmed in the current session when they sign out. All other pending edits stay locked.

## Whose answer it is

To a browser session, four reads name the account they were answered for in the header `Nibloft-Account`:

- `GET /api/pages/:id`
- `GET /api/attachments/:id/info`
- `GET /api/auth/me/policy`
- `GET /api/auth/workspaces/:workspaceId/policy`, also when it answers `403` or `404`

It is the caller's own `id`, as in `GET /api/auth/me`. Personal API tokens, devices, public links and requests without
a session never get it.

The web app must not show or keep an answer made for another account, for example after someone else signed in to the
same browser from another tab. With the header it compares the account and is done. Without it (an older server), or
where a proxy emptied or repeated it, it asks `GET /api/auth/me` after each of these answers. An answer that names
another account is dropped, and who is signed in is asked for before the tab's session ends.

The web app also uses a policy again for at most 30 seconds from when it asked for it: for the next page of the same
space, for the editor's connection, and once after a return to the tab. It stops counting before that when:

- an `access` event arrives (all policies are then asked for at once), or the event stream was not up all along;
- the tab comes back to the foreground, was suspended or goes offline;
- the session changes or ends;
- this tab or another one was refused a page, database, block, file or space;
- something changed what the space stores, or the server refused a write because of a policy.

The page itself doesn't follow this rule. It is used again for at most 10 seconds, and only while the event stream is
up. Each connection of its editor asks for it, and the answer carries the role and the lock. Limits and features
change without an event, so a changed one can be seen up to 30 seconds later when moving between pages. The server
applies it at once in any case.

## Workspace list

`GET /api/workspaces` with the browser session returns `200` and every workspace where the signed-in account holds a
role, directly or through a group. There is no pagination.

```json
{
  "workspaces": [
    { "id": "7d0c1c52-5a0e-4b7e-9d0a-2f1f3f0f8a11", "name": "Personal space", "kind": "shared", "role": "owner", "icon": null }
  ]
}
```

- `id` identifies the workspace on this instance and stays the same when it is renamed. Use it as `:workspaceId` in
  the policy route. Names can repeat and change, so never use one as a key.
- `role` is the caller's effective role: `owner`, `editor`, `commenter` or `viewer`. The highest applies when a direct
  role and group roles differ.
- `icon` is an emoji, `custom:<id>` for an uploaded image, or null.
- The order is the account's own sidebar order. Workspaces it has not placed follow, oldest first.

The list leaves out workspaces where the caller only has a page share, and the hidden workspace that holds Home. A
guest receives `200` with an empty list. A missing or expired session returns `401 unauthorized`. The list can also be
empty for a member, for instance after they delete their only workspace. A personal API token gets a narrower list,
described in [Spaces and pages](API.md#spaces-and-pages).

**No field marks a personal workspace.** Each member starts with one they own, named "Personal space" in their
language and placed first. After that it is an ordinary workspace, listed as `kind: "shared"` like all the others. Its
owner can rename, reorder, share or delete it. Its name, its position and `role: "owner"` therefore don't identify it:
a team workspace or one shared with other people can carry the same values.

Let the person choose a workspace, and remember the chosen `id` for that instance and account. Drop the choice when a
fresh list no longer contains it. To separate team workspaces, remove the `workspaceIds` returned by
[team discovery](API.md#team-workspaces). What remains is not owned by a team, but it can still belong to someone
else or be shared.

Web, phone PWA and direct desktop use this route. A device session is refused with `403 mobile_route_not_allowed`, so
iPad and future native phones use the [device catalog](API.md#ipad-catalog) for the visible workspaces. They can confirm
the account's own workspace with `ownedByCurrentAccount`, described above. The browser responses have no equivalent
field.

## Your part of a team's storage

A team can [set aside part of its storage for individual members](API.md#storage-allocations). While it has at least
one allocation, the workspace response for a current member of the owning team includes `memberStorage`:

```json
{
  "storage": { "usedBytes": 7340032, "reservedBytes": 0 },
  "memberStorage": { "allocationBytes": 5242880, "usedBytes": 2097152, "reservedBytes": 1048576, "availableBytes": 2097152 }
}
```

| Field | Meaning |
|---|---|
| `allocationBytes` | The storage set aside for the caller, which is also the most they can use. `null` when they have none and share what isn't set aside for others. `0` is an allocation of nothing. |
| `usedBytes` | Files and drawings the caller added in any workspace of this team since they last joined it. |
| `reservedBytes` | The caller's uploads in progress in those workspaces. |
| `availableBytes` | The largest upload the team's limits still let the caller add, never below `0`. `null` when neither an allocation nor a team limit bounds it. |

`usedBytes` can be higher than `allocationBytes` after an administrator lowers it. Nothing is deleted, and uploads are
refused until the caller is below it again. `availableBytes` can be less than the caller has left of their own
allocation when the team's limit was lowered. It doesn't include the instance's own use by others, so an upload that
seems to fit can still be refused.

The field is absent when the team has no allocations, when the caller isn't a member of the team that owns the workspace
(including people with access to only a workspace or page), in account responses, for workspaces that no team owns and
on older servers. Absent means unknown or not applicable, so show nothing about personal limits and keep using
`storage`. The response never names other members or their allocations. The space kept free for them only shows as a
lower `availableBytes`.

The figures cover the whole team, so they are the same in each of its workspaces. They change with every upload and
deletion by the caller, and `availableBytes` also with other members' use, all without a revision change or a live
event. Read the workspace policy again:

- on workspace selection, when the app returns to the foreground and after reconnect
- before showing a storage meter or a picker for large files
- after the caller's upload, import, move between teams or permanent deletion finishes
- after any `storage_limit` refusal, before offering a retry.

Use `availableBytes` to warn before an upload and never to decide on its own that a write is impossible. The server
checks each write. Don't keep the figures for offline use: queue the work and handle a refusal when it is sent.

### Why storage was refused

A `413 storage_limit` response can include `reason` next to `error` and `message`:

```json
{ "error": "storage_limit", "message": "…", "reason": "member_allocation" }
```

| `reason` | What was reached | What helps |
|---|---|---|
| `member_allocation` | The caller's own allocation. | Permanently delete files they added, or ask a team administrator for a larger allocation. |
| `reserved_for_members` | The team has free space, but this write would need some that is set aside for other members. | Ask a team administrator for an allocation or a larger team limit. |
| `pool_limit` | The storage limit of the workspace's owner, a team or an account. | Permanently delete files from the owner's workspaces, or raise the owner's limit. |
| `instance_limit` | The limit of the whole instance. | Contact the instance's administrator. |

If several limits refuse the same write, the widest one is named: the instance, then the owner, then the caller's
allocation, then the space kept for others.

`reason` is optional. It is left out when the caller can't see the owner's totals (`storage` is `null` for them), when a
move or an edit is refused because of another member's allocation, and by older servers. Treat a missing or unfamiliar
value as a plain `storage_limit` and show the server's `message`. The status, code and message are the same with and
without it.

The same value appears as `reason` on a rejected Notebook or Whiteboard operation, and as `errorReason` next to
`errorCode` on a failed file or Notion import, there only for the person who started it. Command outcomes on devices
keep their published shape and carry no reason: after a page move or a Files change is refused, read the workspace
policy to explain it.

## Team context and workspace policy

Use [team workspace discovery](API.md#team-workspaces) to populate the team switcher. Web, phone PWA and direct
desktop use the instance's browser session. iPad and future native phones use the registered device session.
Discovery returns the current account's team roles and the workspace IDs it can open in each team. Join those IDs
with the browser workspace list or native catalog for the visible workspace names and roles. Team roles and
workspace roles serve separate purposes. A team row alone carries no workspace or page access.

Keep the list scoped to the current instance, account and session. Refresh on sign-in, invitation acceptance,
workspace creation, access changes and reconnect. Clear it on account or instance switch. A team workspace uses
its own workspace policy endpoint even when the caller can also do personal work in the same sign-in. A workspace
with zero available storage can still accept permitted text edits. Account storage policy still governs resources
owned by that account.

An older server can return `404 not_found` to a browser discovery probe or `403 mobile_route_not_allowed` or
`404 not_found` to a device probe. Probe with a known live member credential. In those cases continue using the
ordinary workspace list or catalog and the resource's own access and policy checks. Workspaces outside the team
list can include legacy grants. Treat them as ordinary visible workspaces, with ownership resolved by the server.
Keep the explicit team creation action behind a successful discovery probe. Use the existing personal creation
action for a personal context.

Existing workspace lists and catalog snapshot shapes still carry authorized team workspaces as shared workspaces.
On removal from one team, refresh the list and continue using unauthorized-resource handling for its workspace
policy, pages, files and queued writes. A frozen device snapshot can return `grants_changed` after membership
removal. Fetch a new snapshot and apply the existing locked-draft recovery rules. Other authorized contexts
continue using their own policy and access state.

## Team share pickers and grant revocation

For a workspace or page the caller can share, read the optional `team` hint in the sharing response and
query the [team directory](API.md#team-directory-and-group-sharing) with the same instance and session.
Web, phone PWA and direct desktop use the cookie route. iPad and future native phones use the registered
device route. Keep picker data in the current team and session and fetch it again when the picker is opened.
A page-only sharer can use its sharing response without a workspace role. Respect the server's role and guest
checks on every share write.

When `team.grantsOnly` is true, use the team directory for people and groups. On a directory refusal, clear
its entries and recheck the active sharing context. Avoid using the instance directory as a fallback for a
known restricted workspace. On older servers where the sharing response omits this hint, use their existing
picker behavior. The directory grants no offline authorization and should not extend a content deadline.

Group removal, deletion and team departure can reduce workspace or page access while the account remains
signed in. On an access event or reconnect, refresh team discovery and the affected resource permissions
before replaying writes. If the device's frozen catalog returns `grants_changed`, start a fresh snapshot and
apply the locked-draft recovery rules to refused resources. If another grant still provides access, keep
using the effective role the server returns. Workspaces in other teams and independent workspaces refresh
under their own grants and policy.

## Account management link

Set `ACCOUNT_MANAGEMENT_URL` in the server process environment to offer a link in Settings → Profile. For a container
deployment, pass the variable into the server container. The destination must be a fixed absolute HTTPS URL on a
different hostname from the app, with no credentials, query string or fragment. Use a public entry point such as
`https://accounts.example.org/manage` that handles its own sign-in. An unset, empty or invalid value disables the link.

Only the cookie-authenticated account policy GET can include the optional `accountManagementUrl` field. Web and
phone PWA open it in a separate tab or browser context with no opener or referrer. Direct-distribution desktop
requires explicit bridge support and uses the existing cross-site link handler to open the system browser. The
destination is used as configured, without an account ID, return parameter or session token. Native device policy
responses, store desktop builds and older desktop shells do not offer the control.

The same response carries `"teams": true` when the server has at least one team, also for people who are in none yet.
Without it, web clients leave out the settings about teams.

Returning to the app through focus, visibility or page restoration uses the existing policy refresh for the signed-in
account and tracked workspaces. Reconnect also refreshes policy. A return carries no entitlement data. The instance
continues enforcing its own current policy on every operation.

## Offline authorization deadline

By default nothing limits how long stored content can be used offline. Instances that require offline access to end
with the session set one or both of these to `true`. Managed deployments must set them explicitly:

| Setting | Limits |
|---|---|
| `BROWSER_OFFLINE_AUTHORIZATION` | Web, phone PWA and direct desktop |
| `DEVICE_OFFLINE_AUTHORIZATION` | iPad and future native phone apps |

Both default to `false`, and neither affects the other kind of client. The server still checks permissions, features
and limits on every applicable operation in either mode.

Successful policy GETs send `Nibloft-Offline-Authorization: disabled` or `Nibloft-Offline-Authorization: enabled`,
according to the setting for that kind of client. A disabled response carries no timestamps.

### Browsers

The browser can continue
using its cached pages, local edits and previously cached PDF bytes after a restart once it has confirmed
`disabled` online for the active account and session. A browser upgrading from a version that never recorded
a mode needs one online check before using the retained caches with the new client. A verified older server
without the account policy route also supports the existing offline behavior.

Once a browser account has seen enforced offline authorization for this origin, that browser continues to
require bounded access to use its offline copies. A later disabled response or unsupported route cannot replace
an active deadline or unlock an expired one. Confirmed workspace and page refusals continue to fence the affected
cached data across restarts. A current workspace grant and a separate live page grant can each be checked online.
Cached private file subresources require permission from the tab using the cache. A direct attachment URL opened
offline without a verified app context is unavailable.

### iPad and future native phones

The server's latest answer for the account or a workspace replaces the one before:

| Answer | Offline use of that scope |
|---|---|
| `disabled` | No limit. |
| No mode, with or without timestamps | No limit. Older servers don't have the setting. The timestamps some of them send end with the access token, after 12 minutes at most. |
| `enabled` with valid timestamps | Until the deadline. |
| `enabled` or an unknown mode without valid timestamps | None until a later answer. |
| `404` or `403` on the account route, from a server without it | No limit, for the workspaces too. |
| `403 guest_forbidden` on the account route | No limit from the account. A guest has no policy to read, so their pages have none even with the setting on. |
| `404` on a workspace route | None until the server confirms the workspace again. |
| `session_revoked` or `session_expired`, or a sign-in that is needed again | None, for the whole account, until the server answers a new session. |

- **Switching the setting off lifts the limit** with the next answer, also one that had passed. This differs from the
  browser, which stays bounded. A device takes the answer only from the server, over its own session, and nothing but
  a reinstall could lift a limit that outlasted the setting. What locks after a confirmed loss of access stays locked
  in either mode.
- **Limits are stored**, with the time left and a clock reading. A relaunch doesn't lock anything within the limit, and
  a passed one locks at once. Refusals are stored the same way.
- **An answer that hasn't arrived locks nothing.** The account's answer and each workspace's come one after another, at
  a launch, after a sign-in and when access returns. Until a scope has its own, its stored limit counts, or none.
  Before a pending edit is sent, a limited scope does need an answer to the current token.
- **A limit hides stored content and deletes nothing.** Content goes once the server confirms that access to it ended.
- **Turning the clock back never adds time.** Until the device restarts, its continuous clock counts, which includes
  sleep, and the wall clock doesn't matter. After a restart, the wall clock since the last stored reading counts. A
  wall clock earlier than that reading locks the content until the device is online. Take a reading about once a
  minute while the app is in use. The time a device was off can't be told if its clock was set back to just after
  the last reading.
- A limit that is all that locked the content unlocks it with the server's next answer. Pending edits it had locked
  still need the proof described at [the top of this page](#client-policy-discovery) before they are sent.

### Deadline

Enabled responses can include the following timestamps as decimal integer **milliseconds since the Unix epoch
(UTC)**.

| Header | Meaning |
|---|---|
| `Nibloft-Server-Time` | The server clock at the end of the policy read. |
| `Nibloft-Offline-Authorized-Until` | The exclusive end of the authorization bound. At or after this time, the client must lock the affected offline content and pending edits. The deadline can already have elapsed when the response arrives. |

The cookie deadline is the stored expiry of the authenticated session, capped for SSO by the recorded sign-in
time plus the current matching provider's browser session allowance. A derived desktop session uses its stored
expiry and inherited sign-in time. If the SSO proof cannot be established, such as for an unknown legacy SSO
cookie or a replaced provider, the policy JSON is still available and both headers are absent. The native deadline
is the earlier of the device session's idle expiry and its absolute expiry. Those stored values already incorporate
the device's SSO caps. The access token's own expiry doesn't count: the device renews it as soon as it is online.
Renewing it also moves the idle expiry, so read the policy again with the new token. A policy GET never extends the
server-side session.

The deadline applies only to the same instance, account, session and scope as the policy response. The account
read covers the current account. A workspace read covers that workspace and depends on a current workspace
role. Check each affected resource and its required permissions online before unlocking or replaying writes.
Independent page shares still follow page authorization and cannot obtain a workspace deadline. The deadline
is an upper bound on offline trust. Access can end earlier, and the server checks each online request again.
The timestamps carry no permissions and cannot be sent back as credentials.

Use the difference between the two server timestamps as a remaining duration. Deduct elapsed request time
conservatively and measure elapsed time from receipt with a monotonic clock that accounts for suspend. If the
client cannot establish reliable elapsed time across sleep, clock changes or restart, keep the affected content
locked until an online check. Native apps follow the clock rules above after a restart. A wall clock change must never extend the remaining duration. Refresh at sign-in,
workspace selection, bearer refresh and reconnect before replay. Ignore responses superseded by a newer read,
credential or account switch, and apply a shorter or elapsed deadline immediately.

When an enabled or unrecognized response has missing, partial or malformed timestamps, use the policy JSON and
existing online access checks. Invalidate the affected offline deadline and keep any existing lock. In a browser,
older policy responses with a valid timestamp pair still establish a bounded deadline, and a response with an absent or
unrecognized mode and no valid timestamps cannot establish the default offline behavior. Native apps follow the table
above.
Timeouts, network errors, `429` and `5xx` responses leave the last confirmed deadline in force and never renew it.
An expired native bearer calls for the existing refresh flow. A revoked or expired device session, or a confirmed
loss of the relevant workspace grant, requires the access-loss flow. Keep the existing missing/inaccessible
workspace ambiguity. A workspace refusal gives no information about independent page shares.

### Locked edits

After the deadline or confirmed access loss, retain pending edits locked until the server confirms the necessary
rights are restored or the team owner authorizes recovery. While locked, prevent copying, exporting, replaying
and discarding the edits. A client may offer one exception: after the server has confirmed that the whole account was
permanently deleted, the person can erase that account's local data, locked edits included, in a separate and
explicit confirmation. Losing access, a sign-out, an ended session or an unconfirmed deletion never allows this, and
the edits stay locked until the person confirms. On iPad and future native phones, the confirmation is the response to
the account's own deletion request, or `reason: "account_deleted"` on a `session_revoked` answer to that account's own
access or refresh token. The second also covers an account deleted on the web or another device. No other reason or
status counts. Take that answer from the session endpoint or the token endpoint. From any other route it ends the
access at once, and the client then asks the session endpoint with the same token. If that check, or saving its
result, fails, the client may keep the credential in its secure store for this one question only.

Locked edits hide nothing but themselves. While the server still lets the person read a resource, for example after an
editor became a viewer, show what the server has, read-only, and keep it up to date, without the locked edits and without
taking new ones. Once the person may edit again, send them once. After the deadline, or once the resource can't be read
any more, show nothing of it.

One edit of many resources, such as a new status for 50 rows, is held as a whole, once the person may edit none of them. While they may
edit some, send it: the server judges each resource by itself. Name those that it refused, and for one that the person can't read any more
say only that there is one.

A confirmation of another device's deletion ends as soon as a new sign-in's session endpoint names the same account, for
example after the server was restored from a backup. Drop it, and any copy in the secure store, in the first write,
before the new credential is stored. A failed or cancelled sign-in, a rollback, a later sign-out or a restart must not
bring it back. If that write fails, record in the secure store that the confirmation no longer counts until the write
succeeds. Erasing then needs a new confirmation from the server and a new consent. Other accounts are not affected.

The same answer also ends the confirmation of a deletion requested on this device, so it no longer allows erasing locked
work, nor the discard that was reviewed for the deletion. This holds even if the new sign-in is refused because the
deletion's cleanup is still open. Keep that cleanup journaled, and store no credential that can sign a request. An erase
that storage had already committed finishes. Only an answer to a request sent after the deletion was confirmed counts:
refuse the sign-in if the confirmation arrived while its session check was under way, and keep the confirmation.

Refuse a new sign-in until that cleanup has removed the account, or has stopped at locked work with nothing left to
remove and no erase confirmed. That stopping point must be stored durably; if it can't be read, refuse the sign-in. After
it, a sign-in whose own session check names the same account, instance and issuer goes through, and the client stops
offering the erase. It restores normal use of the account and unlocks nothing: locked edits stay locked, also after a
restart, until the server confirms the necessary rights to each resource to the new session. Hold any other unsent edits
of the account the same way before the new session sends anything. If the account is deleted again, erasing needs a new
confirmation and a new consent.

The mode and timestamp headers carry no account, session, provider or workspace identifiers. The responses are private
and non-cacheable. Keep timing data in the client's existing scoped access state and out of shared caches, diagnostics
and analytics.

## Mobile device requests

Send `Authorization: Bearer <access-token>` to the issuing instance, using the existing
[device session](mobile/sessions.md). These versioned routes admit only GET and use the registered self-account and
workspace-viewer scopes. The existing sign-in approval covers the reads. The policy read rechecks the credential
and current workspace access in the same transaction that reads the policy and storage totals.

Matched route responses carry `Cache-Control: private, no-store`. Missing device credentials, browser cookies,
refresh tokens, personal API tokens and third-party OAuth tokens return `401 unauthorized` when used as credentials
for these routes. A device access bearer takes precedence over a browser cookie. Follow the
[mobile access error contract](mobile/access.md#error-contract) for expired or revoked devices and request throttling.
A live guest device returns `403 guest_forbidden` for either route, regardless of workspace membership.

These are optional additions to existing mobile discovery and sign-in contracts. A native client can probe the
account endpoint with a live member device session. A `403 mobile_route_not_allowed` or `404 not_found` on that
account probe means policy discovery is unavailable. Use the existing access checks and operation responses on such
servers. When the account probe succeeds, a workspace `404 not_found` means the requested workspace is unavailable
to the current account. Missing and inaccessible workspaces have the same body, so a workspace 404 cannot distinguish
deletion from loss of workspace access or establish what happened to any separate page shares. Use the session
recovery flow for a 401 and honor any retry delay before probing again. Cookie clients can similarly probe
`/api/auth/me/policy` with a known live member session before interpreting a workspace 404.

## Recovering from a refusal

Errors include `{ error, message }` with a code and display text. A response can also include top-level fields
such as `limit` or `retryAfterSeconds`. Use the code for recovery and the server message for display on authorized
policy refusals. Unavailable anonymous resources return the ordinary unavailable response.

| Refusal | Recovery |
|---|---|
| `policy_revision_conflict` | On a policy write, fetch the current revision for the target of that write and review the proposed change before retrying. |
| `storage_limit` (413) | Keep a refused upload available to retry or discard while access permits. Free space or contact an administrator, then retry. Continue permitted text edits, exports and deletions. An optional `reason` says [which limit was reached](#why-storage-was-refused). |
| `team_member_limit` (409) | The team has no place for another member, or approves new members first. See [When a team is full](#when-a-team-is-full). |
| `public_links_off`, `public_forms_off`, `guests_off`, `plugins_off`, `api_off`, `mcp_off`, `ai_off` | Refresh the policy, explain which action was blocked, and recheck permissions before offering another action. |
| `too_many_requests`, `daily_limit` (429) | Honor `Retry-After` or `retryAfterSeconds` when provided. Policy AI day limits reset at UTC midnight. A plugin's per-person daily limit can use the server's local day and report `member: true`. |
| 401 | Resolve the credential through the existing session recovery flow. An expired bearer may be refreshed online. Lock affected content if the session has ended or the last confirmed deadline has elapsed. |
| Confirmed loss of workspace access | Drop the relevant snapshot, lock affected content and keep pending edits locked under the recovery rule above. |

`public_links_off` and `public_forms_off` always come with status `403`. They answer a signed-in person who creates or
changes a public link or form while the effective `publicLinks` or `publicForms` is `false`. For a form, that includes the
workspaces of the databases it writes to. Nothing is written. Keep showing an existing link and its removal to people
who can manage it, since both still work.

A visitor who opens an existing link or form during that time gets `404 not_found`, with the same body and
`Cache-Control: private, no-store` as for one that is missing or was revoked. The answer doesn't tell these cases
apart. Show the ordinary unavailable page, and don't treat it as a permanent removal, since the same URL can work
again if the policy allows it later.

See [Public links](PAGE_TYPES.md#public-links) for the scope, expiry and revocation rules.

### When a team is full

A team can have a [limit on active members](API.md#member-limit). Accepting an invitation to a full team returns
`409 team_member_limit` with `error` and `message` only. Show the server's message and keep the invitation in the inbox.
It stays valid with the same `etag` until it expires, changes or is revoked. Offer to accept again as an explicit
action. Don't retry in the background or queue the acceptance offline, and don't show the person as a member.

A team can also [approve new members](API.md#approval-of-new-members) before they join. The answer has the same code and
fields, and only its message differs, so show the server's message instead of a fixed text about a full team. An approval
doesn't accept for the person: they accept again themselves, online.

A member whose account was disabled and enabled again can also wait for a place. Their sign-in, personal spaces and
other teams work as usual. The full team is missing from team discovery, and its workspaces, pages and policy answer
as for someone without access. Treat this like any other loss of access to that team, including the locked-draft rules.
Once they have a place, the team appears again in discovery and the catalog on the next refresh.

These rules are the same for web, phone PWA, direct desktop, iPad and future native phones. A client that doesn't know
the code yet can show its general message for a refused acceptance.

Removing a team member revokes their access to the team's private pages and workspace policy, downloads and
sync. The server returns the same unavailable response as for a missing resource. Personal and other team
sessions continue to work. A workspace denial still leaves individual page access to be checked, since a page
can have a fresh direct grant without workspace membership.

Web, phone PWA and direct desktop can use the live `access` event and collaboration reconnect to refresh their
workspace and page access. iPad and future native phone clients can use catalog removals, a `grants_changed`
snapshot reset, and `document_unavailable` when a live reader loses access. Recheck access after reconnect and
before resuming queued writes. An offline client learns about revocation once it reconnects and must honor its
last confirmed offline deadline in the meantime.

Lock affected cached content and pending edits on confirmed loss, and block copy and export. Reopen or retry
only after fresh online authorization for that resource. A team membership change by itself cannot restore
access.

## Exporting unsent work

This applies to every client that offers a copy of unsent work before it removes an account's local data, including
future ones. Locked work stays out of the copy, under the rules above.

- Call an export complete only when it holds all of the account's unsent work on that device. Attachments that are
  missing, damaged or can't be copied, files that were never finished being added, records that can't be read, and queues
  the export doesn't support all make it incomplete. A count or a check that fails is not zero.
- Still export what can be used. Say in the file and on screen, and to screen readers, that something is missing. When
  nothing can be exported but work remains, say that and share no empty file.
- Name missing work only in general terms. Never reveal titles, places, file names or counts of locked work, and never
  export the raw bytes of an unfinished file. Unfinished downloads are not unsent work.
- An incomplete, cancelled or failed export never removes anything or counts as consent. Check again after sharing, since
  work can arrive meanwhile. Removing the rest takes the person's own confirmed choice, where the rules above allow one.
- Use the same definition of unsent work for the check before a removal, the counts shown and the export.

## Team draft recovery

The [team draft recovery API](API.md#team-draft-recovery) lets a current team owner approve local recovery of
one immutable draft or batch belonging to a removed member. Web, phone PWA and direct desktop use the instance
browser session. iPad and future native phones use the instance's device session. Team owner review and
decisions use a browser session on that instance.

While online and authorized to edit a team workspace, obtain its recovery scope using `POST /scope`. Record
the returned binding alongside newly tracked draft intent, scoped to the signed-in account, issuing instance,
team and workspace. Assign each frozen draft or batch its own random draft reference. Preserve that binding
through restart and retries, and never attach a new scope to an older batch. Scope acquisition requires a
workspace editor or owner role and current team membership. Page-only shares, legacy revocations, and
drafts created without a confirmed binding remain locked until the relevant access is restored.

After confirmed team removal, keep all pending edits locked. The client can submit the saved scope and
draft reference to request a decision. A request receipt, pending decision, or permission to view a team
administration screen carries no recovery rights. Before displaying or recovering an approved batch, perform
a fresh online check using the same account, issuing instance, scope and reference. Treat missing routes,
stale or superseded responses, account or instance switches, pending, denied, expired or revoked sessions,
and network or server errors as locked. Honor throttling. Do not retain an approval as offline authority.

Recover only verified, isolated user-authored intent from that batch. The API never receives the payload and
cannot attest to its authorship or contents. If a client cannot separate the user's contribution from cached
team originals, existing text or files, other authors' work, references or mixed operations, keep the affected
items locked. Keep the team's original content, cached resources, copy and export of team data, and existing
sync and replay paths unavailable. Resuming those paths requires fresh authorization for each affected
resource through its ordinary access checks. Keep the original queued edits intact, including on denial,
invalidation or an unsupported server. Apply access loss and recovery rules independently of personal
work and other teams.
