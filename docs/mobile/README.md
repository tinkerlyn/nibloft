# Mobile API

[Discovery](discovery.md) is the native client's first request. The mobile contract has its own version range.
The installed server version in discovery is for display and diagnosis.
[Push relay](push-relay.md) specifies iPad enrollment, delivery and the threat model.

## Compatibility

The discovery document always lives at `GET /api/mobile/discovery`. Its two version fields form a stable
envelope that clients read before validating any version-specific fields. Servers that continue to offer a
version must keep the descriptor readable by that version's clients. Clients ignore extra fields, unknown
areas, unknown operations and unfamiliar page types. An absent flag, absent area or `false` flag means the
operation is unavailable.

The server advertises the inclusive range `[minContractVersion, contractVersion]`. The app takes the
intersection with its own supported range and picks the highest common version. When the server's minimum
exceeds the app's maximum, the app asks the user to update the app. When the server's maximum is below the
app's minimum, the app asks the administrator to update the server. An app can use an older common contract
with reduced functionality as long as that contract includes its required connection operations.

After negotiating, enable each known feature only when its required operation flags are `true`. For example,
a server without resumable uploads can still offer the rest of the app. Likewise, the iPad's custom icon tab needs
`operations.assets.customIcons`, and a server without it still offers emoji. If a required connection operation is
missing, show that mobile sign-in is unavailable and ask the administrator to update or enable it. A server with S02 and without S03 advertises sign-in and refresh while scoped application requests remain unavailable.

Offer native first-admin setup only when discovery has `operations.spaceAdmin.bootstrap: true` and
the browser's `GET /api/setup` returns `needsSetup: true`. Discovery disables this flag once the
instance has been initialized. The browser continues to offer setup if the last account is deleted.

Document live reads use the relative WebSocket URL in `operations.documents.livePath` when `liveRead` is
enabled. The existing `/collab` route uses the decoded `device=1` query selector and keeps credentials in the
Hocuspocus authentication frame. An authentication refusal closes the socket. Clients without live reads can
poll the S07 changes route. See the
[Document protocol](../../apps/server/src/mobile/documents/README.md#live-reads-and-presence) for the join,
presence, reconnect and receipt rules.

Additive operations and response fields can ship within a contract version. A breaking route or wire change
requires a new version. Versioned mobile service routes use `/api/mobile/v<version>/<area>/…`, where the
path selects the negotiated version. When serving multiple versions, a flag must be truthful for every
advertised version in which that flag has a defined meaning.

An additive response field has no discovery flag: its presence is the signal, and clients keep working without
it. For example, the personal stream's task `order` and page-level `tasksTruncated`
([personal replica](../../apps/server/src/mobile/personal/README.md#snapshot-and-changes)) let the app show the
browser's task order. Against an older server the app keeps the last order it knew.

## Registering an area

The server registers `src/mobile/index.ts` at `/api/mobile` once. Each area owns its routes, service and
tests. Export a `mobileArea` with a Fastify `routes` plugin and a `describe(app)` function, then add one
entry to the area list in `src/mobile/index.ts`. Route paths are relative to the mobile prefix. The
advertisement may use the current instance settings. Each operation flag has one owner even when different
items contribute flags to the same area. Every flag a server emits must be declared in the shared schema.
The server validates its own advertisement so a misspelled or undeclared flag fails discovery and tests.

- Use the existing JSON error shape `{ "error": "<code>", "message": "<localized text>" }` via `HttpError`.
  Clients branch on HTTP status and `error`. The existing OAuth endpoints retain their OAuth error format.
- Public discovery is limited to 1,200 requests per minute per IP using the server's trusted proxy configuration.
  Clients share the proxy's IP budget if the server doesn't trust the proxy. New routes should specify limits
  appropriate to their operation and caller, with IP budgets for public endpoints
  and authenticated principal budgets for expensive authenticated work. Return `429 too_many_requests` with
  `Retry-After` when throttled.
- The probe uses ordinary HTTP request logging. It does not write an audit or activity event. For routes added
  later, apply the existing audit policy for security, administration and content operations. Record a committed
  effect once, including when a client replays a request. Keep credentials and request bodies out of audit details.
- Capability flags describe the instance. Authenticated handlers still enforce the principal, route and current
  resource permissions. Mobile registration does not grant access to existing API tokens or OAuth clients.

## Areas and migration allocations

The existing Drizzle journal records schema migrations by increasing timestamp. Running a later timestamp
first would cause Drizzle to skip an earlier migration that arrived afterward. The mobile journal
(`apps/server/migrations/mobile/journal.json`) instead reserves a primary basename and follow-up
sequence for each item. An item without a schema change leaves its slots unused.

| Item | Discovery area and flags | Reserved migration basename |
| --- | --- | --- |
| S01 | Discovery document | `0001_s01_instance_id` |
| [S02](sessions.md) | `sessions` · `signIn`, `refresh`, `revoke` | `0002_s02_sessions` |
| [S03](access.md) | `access` · `scopedRequests` | `0003_s03_access` |
| S04 | `catalog` · `snapshot` | `0004_s04_catalog` |
| S05 | `changes` · `deltas` | `0005_s05_changes` |
| S06 | `commands` · `pages`, `rows` | `0006_s06_commands` |
| S07 | `documents` · `snapshot`, `updates`, `changes` | `0007_s07_documents` |
| S07a | `documents` · `liveRead`, `presence`, `livePath` | `0008_s07a_live_documents` (unused) |
| Links in a text | `documents` · `links` | none |
| S08 | `assets` · `manifest`, `resumableUpload` | `0009_s08_assets` |
| [S08a](../../apps/server/src/mobile/annotations/README.md) | `annotations` · `reconcile` | `0010_s08a_annotations` |
| S09 | `database` · `projection`, `deltas`, `people`, `membership` | `0011_s09_database` |
| Activity of an item | `database` · `activity` | none |
| A view on an item's page | `database` · `sections` | none |
| S10 | `surfaces` · `read`, `commands` | `0012_s10_surfaces` |
| S11 | `personal` · `tasks`, `reminders`, `comments`, `timer` | `0013_s11_personal` |
| S12a | `sharing` · `grants`, `publicLinks`, `forms` | `0014_s12a_sharing` |
| S12b | `contentAdmin` · `history`, `templates`, `import`, `export` | `0015_s12b_content_admin` |
| S12c | `actions` · `buttons`, `automations` | `0016_s12c_actions` |
| S12d | `accountAdmin` · `preferences`, `deletion`, `security`, `administration` | `0017_s12d_account_admin` |
| S13 | `push` · `registration` | `0018_s13_push` |
| A03a | `accountAdmin` · `deletion`, session tombstone reason | `0019_a03a_tombstone_reason` |
| S02d | `sessions` · revocation lookup | `0020_s02d_revocation_lookup` |
| S11a | `personal` · comment command receipts | `0021_s11a_comment_commands` |
| [S14](../../apps/server/src/mobile/personal/README.md#timer) | `personal` · `timerSync` | `0025_s14_timer_personal` |
| [S06b](../../apps/server/src/mobile/commands/README.md#quick-capture) | `commands` · `inboxCapture` | `0027_s06b_capture_receipts` |
| [S16](../../apps/server/src/mobile/parity/space-admin/README.md) | `spaceAdmin` · `spaces`, `membership`, `memberLookup`, `tour`, `setupAssistant`, `bootstrap`, `writeReceipts`, `expectedRoles` | `0029_s16_space_admin` |

Slots 0022 and 0024 have no entries in the current journal.

Use the reserved basename for the first migration. For a follow-up, take the next free suffix from `.01`
through `.99` and keep the original item identifier. For example, S02 owns `0002.01_s02_session_indexes`
and `0002.02_s02_device_limits`. The primary allocation list needs no edit. Each numeric slot can have
one basename, including across releases.

Add a `.sql` file and a per-migration journal record with the same basename and a `.json` extension.
Set `sha256` to the lowercase SHA-256 of the raw SQL file bytes. `dependsOn` is an optional array of full
migration basenames. Keep each SQL file and its record immutable after release.

Startup runs Drizzle first. The mobile runner applies pending files in slot order when their declared
dependencies are ready. Migrations must be safe in either release order unless their records declare a
dependency. A dependency can be in this release or already applied in the database. Missing or cyclic
dependencies fail the transaction. A lower slot that ships later still runs. Leave transaction control to
the runner so the SQL and the applied tags and checksums commit together.

SQLite records the applied checksum in `_nibloft_mobile_migrations`. CI checks the shipped SQL against
its committed checksum. At startup, a discrepancy produces a warning and an already-applied file stays
applied. Stray SQL files outside the allocated slots and follow-up files without records warn and are
ignored at startup. The strict test rejects them.

Use area-local schema declarations for mobile-managed tables so Drizzle Kit does not emit a second migration
for those tables. Use Drizzle for changes to existing Drizzle-managed tables. If a future Drizzle migration
needs a mobile-managed table, coordinate the dependency in the migration runner before release.
See [deployment](../DEPLOYMENT.md#environment-variables) for `MIGRATIONS_DIR` packaging and fallback.
