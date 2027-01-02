# Server route inventory

This table supplements the [account and administration inventory](README.md). Every method listed on a row is a separate registered route. The table covers browser-only routes and browser aliases. The browser build also registers each file in its asset output with Fastify Static. That group changes with the generated file names.

The owning area names the device contract, where one exists. For outside routes, the existing handler determines web or protocol credentials and the device online-only column does not apply.

| Methods | Path | Device contract | Role or credential | Online-only | Reason |
| --- | --- | --- | --- | --- | --- |
| `OPTIONS` | `/.well-known/*` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/.well-known/oauth-authorization-server` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/.well-known/oauth-authorization-server` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/.well-known/oauth-authorization-server/mcp` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/.well-known/oauth-authorization-server/mcp` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/.well-known/oauth-protected-resource` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/.well-known/oauth-protected-resource` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/.well-known/oauth-protected-resource/mcp` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/.well-known/oauth-protected-resource/mcp` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/.well-known/openid-configuration` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/.well-known/openid-configuration` | Outside device scope | Legacy route policy | — | Public OAuth protocol metadata. |
| `HEAD` | `/api/account-space` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/account-space` | Outside device scope | Legacy route policy | — | Browser Trash lists the private space; the device catalog carries it. |
| `HEAD` | `/api/account/email` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/account/feature-notices` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/account/feature-notices` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/account/feature-notices/:channel` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/account/push` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/account/push` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/account/push/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/account/watched-views` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/account/watching` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PUT` | `/api/account/watching` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/admin/audit` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/audit/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/audit/actors` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/audit/export` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/backup` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/backups/schedule` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/cover-search` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/groups` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/groups/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/guests` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/invitations` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/mail` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/plugins` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/plugins/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/settings` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/setup` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/sso` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/sso/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/update` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/update/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/admin/users` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/attachments/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/attachments/:id` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/annotations` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/attachments/:id/annotations` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/annotations/:annotationId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PATCH`, `PUT` | `/api/attachments/:id/annotations/:annotationId` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `POST` | `/api/attachments/:id/annotations/batch` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/info` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/attachments/:id/info` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/reading-state` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PUT` | `/api/attachments/:id/reading-state` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/references` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/attachments/:id/references` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/attachments/:id/thumbnail` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/attachments/:id/thumbnail` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/auth/2fa` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/auth/desktop/authorize` | Outside device scope | Legacy route policy | — | Desktop app sign-in through the browser: the approving browser session. |
| `POST` | `/api/auth/desktop/token` | Outside device scope | Legacy route policy | — | Desktop app sign-in through the browser: code and PKCE verifier. |
| `HEAD` | `/api/auth/me` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/auth/passkeys` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/auth/reset/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/auth/sso/callback` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/auth/sso/start` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PUT` | `/api/automations/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/automations/:id/enabled` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/automations/:id/run` | Outside device scope | Legacy route policy | — | Browser automation runner. Device actions use the command endpoint. |
| `HEAD` | `/api/branding` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/branding/logo` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/buttons/public-link` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PUT` | `/api/buttons/public-link` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `POST` | `/api/buttons/run` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/buttons/webhook-policy` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/buttons/webhook-policy` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `GET`, `POST` | `/api/calendar-feeds/:pageId/:blockId` | Outside device scope | Legacy route policy | — | Calendar subscription or feed management. |
| `HEAD` | `/api/calendar-feeds/:pageId/:blockId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/capabilities` | Access | Account | Yes | Access scope registration. |
| `HEAD` | `/api/capabilities` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PATCH` | `/api/comments/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/comments/notifications` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/comments/notifications` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/comments/notifications/read` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/comments/threads/:threadId/replies` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/comments/threads/:threadId/resolve` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/covers/search` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/covers/search` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/covers/sources` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/covers/sources` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/databases` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/databases` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/databases/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/databases/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/automations` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/databases/:id/automations` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/databases/:id/default-template` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/export` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/databases/:id/export` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/groups` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/databases/:id/groups` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/import` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/presentation` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PUT` | `/api/databases/:id/presentation` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/presentation/preview` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/properties` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/databases/:id/properties` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/databases/:id/properties/:propId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/properties/:propId/numbering` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/databases/:id/query` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/rows/:rowId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PATCH` | `/api/databases/:id/rows/:rowId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/:rowId/duplicate` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/:rowId/move` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/rows/search` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/databases/:id/rows/search` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/databases/:id/rows/:rowId/earlier-history` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/rows/:rowId/people` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/databases/:id/rows/:rowId/people` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/bulk` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/delete` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/databases/:id/structure` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/databases/:id/task-columns` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/templates` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/views` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/databases/:id/views/:viewId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/demo` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `GET` | `/api/events` | Outside device scope | Legacy route policy | — | Browser live transport. |
| `HEAD` | `/api/events` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/favorite-views` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/favorite-views` | Outside device scope | Legacy route policy | — | Browser and API handler outside device scope until the iPad shows favourite views. |
| `HEAD` | `/api/favorite-views/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PUT` | `/api/favorite-views/:viewId` | Outside device scope | Legacy route policy | — | Browser and API handler outside device scope until the iPad shows favourite views. |
| `POST` | `/api/favorite-views/order` | Outside device scope | Legacy route policy | — | Browser and API handler outside device scope until the iPad shows favourite views. |
| `HEAD` | `/api/favorites` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/favorites` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/favorites/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PUT` | `/api/favorites/:pageId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/favorites/order` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/file-pages` | Content administration | Destination editor | No | Device replays queued PDF creation with an ordinary creation key. |
| `HEAD` | `/api/forms/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/forms/:token` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `POST` | `/api/forms/:token/unlock` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `GET`, `HEAD` | `/api/gallery` | Outside device scope | Legacy route policy | — | Browser member session. Lists built-ins and readable space templates. |
| `GET`, `HEAD` | `/api/gallery/destination/:pageId` | Outside device scope | Legacy route policy | — | Browser member session. Checks a blank document destination. |
| `POST` | `/api/gallery/use` | Outside device scope | Legacy route policy | — | Browser member session. Requires a writable destination and a readable template. |
| `HEAD` | `/api/groups` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/groups` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/groups/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/health` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/health` | Outside device scope | Legacy route policy | — | Legacy health probe. The iPad uses discovery. |
| `HEAD` | `/api/home` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/home` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `GET` | `/api/ical/:file` | Outside device scope | Legacy route policy | — | Calendar subscription or feed management. |
| `HEAD` | `/api/ical/:file` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/icons` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/icons` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/icons/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE` | `/api/icons/:id` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `HEAD` | `/api/icons/:id/image` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/icons/:id/image` | Outside device scope | Legacy route policy | — | Legacy asset or annotation handler. |
| `GET`, `POST` | `/api/import/files` | Outside device scope | Legacy route policy | — | Browser import handlers. |
| `HEAD` | `/api/import/files` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/import/files/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/import/files/:id/undo` | Outside device scope | Legacy route policy | — | Browser import handlers. |
| `GET`, `POST` | `/api/import/notion` | Outside device scope | Legacy route policy | — | Browser import handlers. |
| `HEAD` | `/api/import/notion` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/import/notion/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE` | `/api/import/notion/connection` | Outside device scope | Legacy route policy | — | Browser import handlers. |
| `POST` | `/api/import/surface` | Outside device scope | Legacy route policy | — | Browser import handlers. |
| `POST` | `/api/capture` | Outside device scope | Legacy route policy | — | Browser and token capture. Device captures use commands. |
| `HEAD` | `/api/capture/target` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/inbox` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/inbox` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/inbox/target` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/invitations/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/items/by-key/:key` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/items/by-keys` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/items/by-keys` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/link-preview` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/link-preview` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/me/reader-settings` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `HEAD` | `/api/mobile/discovery` | Discovery | Public | Yes | Discovery scope registration. |
| `GET` | `/api/mobile/v1/actions/revisions` | Actions | Device | Yes | [Actions scope registration](../actions/README.md). |
| `GET` | `/api/mobile/v1/catalog/snapshot` | Catalog | Device | Yes | Catalog scope registration. |
| `GET` | `/api/mobile/v1/catalog/trash` | Catalog | Device | Yes | [Trash paging](../../catalog/README.md#trash). |
| `POST` | `/api/mobile/v1/catalog/changes` | Catalog | Device | Yes | [Catalog delta contract](../../changes/README.md). |
| `POST` | `/api/mobile/v1/catalog/revisions` | Catalog | Device | Yes | [Bulk edit revisions](../../catalog/README.md). |
| `POST` | `/api/mobile/v1/commands` | Commands | Device | No | Commands scope registration. |
| `GET` | `/api/mobile/v1/commands/revisions` | Commands | Device | Yes | Commands scope registration. |
| `POST` | `/api/mobile/v1/commands/revisions/batch` | Commands | Device | Yes | [Batched revisions](../../commands/README.md#batched-revisions). |
| `GET` | `/api/mobile/v1/annotations` | Annotations | Device | Yes | [File annotation pages and deltas](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/annotations` | Annotations | Device | No | [Durable File annotation commands](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/annotations/batch` | Annotations | Device | No | [Durable File annotation batches](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/documents/changes` | Documents | Device | Yes | [Document change probes](../../documents/README.md). |
| `GET` | `/api/mobile/v1/documents/snapshot` | Documents | Device | Yes | [Document snapshots](../../documents/README.md). |
| `POST` | `/api/mobile/v1/documents/snapshots` | Documents | Device | Yes | [Document snapshots in bulk](../../documents/README.md). |
| `POST` | `/api/mobile/v1/documents/updates` | Documents | Device | No | [Durable Document updates](../../documents/README.md). |
| `HEAD` | `/api/mobile/v1/sessions` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/mobile/v1/sessions/current` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/oauth/clients/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/onboarding` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/pages` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PATCH` | `/api/pages/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/apply-template` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/attachments` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/pages/:id/attachments` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/backlinks` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/backlinks` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/body` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/body` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/content` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST`, `PUT` | `/api/pages/:id/content` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/cover/import` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/cover/photo` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/duplicate` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/export` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/export` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/pages/:id/group-shares` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `DELETE` | `/api/pages/:id/group-shares/:groupId` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `POST` | `/api/pages/:id/guests` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `DELETE` | `/api/pages/:id/guests/:invitationId` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `HEAD` | `/api/pages/:id/history` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/history` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/history/:versionId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/history/:versionId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/history/:versionId/restore` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/activity` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/pages/:id/links` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/pages/:id/move` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/pages/:id/permanent` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/page-links` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/pages/:id/page-links` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/pages/:id/page-links/:targetId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/public-link` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PUT` | `/api/pages/:id/public-link` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/pages/:id/recurrence` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PUT` | `/api/pages/:id/recurrence` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/restore` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/shares` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PUT` | `/api/pages/:id/shares` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `DELETE` | `/api/pages/:id/shares/:userId` | Outside device scope | Legacy route policy | — | Legacy content sharing handler. |
| `HEAD` | `/api/pages/:id/surface` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/surface` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/surface/ops` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/surface/scopes/:scopeId/items` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/:id/surface/scopes/:scopeId/items` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/visit` | Outside device scope | Legacy route policy | — | Browser page view says that a page was opened. |
| `HEAD` | `/api/pages/:id/watch` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `PUT` | `/api/pages/:id/watch` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id/watch/people` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/pages/:id/web-links` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/pages/:id/web-links` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/pages/:id/web-links/:linkId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:pageId/comments` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/pages/:pageId/comments` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `GET`, `HEAD` | `/api/pages/:pageId/comments/links` | Outside device scope | Legacy route policy | — | What the links in comments show, in the browser. The iPad shows a comment as its text. |
| `POST` | `/api/pages/:pageId/comments/files` | Outside device scope | Legacy route policy | — | Sends a picture or a file for a comment, in the browser. The iPad shows a comment's files as a sign (C23.4). |
| `GET`, `HEAD`, `DELETE` | `/api/comments/files/:id` | Outside device scope | Legacy route policy | — | Opens a file of a comment, or puts one aside that no comment has taken, in the browser. The iPad can't open them yet (C23.4). |
| `PUT`, `DELETE` | `/api/comments/:id/reactions/:sign` | Outside device scope | Legacy route policy | — | Gives a comment a reaction or takes it back, in the browser. The iPad shows none yet (C23.4). |
| `POST` | `/api/pages/:pageId/synced-blocks` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/all` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/all` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/graph` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/graph` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/shared` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/shared` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/templates` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/pages/templates` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/plugins` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/plugins/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/plugins/:id/assets/*` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/plugins/:id/client.js` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/plugins/accounts` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/public/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/attachments/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/attachments/:id` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/databases/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/databases/:id` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/pages/:pageId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/pages/:pageId` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/pages/:pageId/file` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/pages/:pageId/file` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/pages/:pageId/surface` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/pages/:pageId/surface` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/public/:token/pages/:pageId/surface/scopes/:scopeId/items` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/public/:token/pages/:pageId/surface/scopes/:scopeId/items` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `POST` | `/api/public/:token/unlock` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `HEAD` | `/api/recent` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/recent` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/reminders` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/reminders` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/reminders/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/reminders/:id/dismiss` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/reminders/push-key` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/reminders/push-key` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `POST` | `/api/reminders/push-subscriptions` | Outside device scope | Legacy route policy | — | Browser push subscriptions. |
| `HEAD` | `/api/scim/v2/Groups` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/scim/v2/Groups/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/scim/v2/ServiceProviderConfig` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/scim/v2/Users` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/scim/v2/Users/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/search` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/search` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/search/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/search/databases` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/search/databases` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/search/saved` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/search/saved` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/search/saved/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/synced-blocks` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/synced-blocks` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/synced-blocks/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/synced-blocks/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/tasks` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/tasks` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/tasks/check` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/tokens` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/tokens/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/tokens/activity` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/users` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/users/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/users/:id/avatar` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/users/lookup` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `PUT` | `/api/views/:id/watch` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/whats-new` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/whats-new/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/workspaces` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/workspaces` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/workspaces/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PATCH` | `/api/workspaces/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/workspaces/:id/content` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/workspaces/:id/export` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/workspaces/:id/export` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/workspaces/:id/groups` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/workspaces/:id/groups/:groupId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/workspaces/:id/members` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PUT` | `/api/workspaces/:id/members` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/workspaces/:id/members/:userId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/workspaces/:id/pages` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/workspaces/:id/pages` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/workspaces/:id/trash` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/workspaces/:id/trash` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `GET` | `/collab` | Outside device scope | Legacy route policy | — | Browser WebSocket and separately authenticated S07a device WebSocket. HTTP bearer admission is unavailable. |
| `HEAD` | `/collab` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/manifest.webmanifest` | Outside device scope | Legacy route policy | — | Browser app manifest. |
| `HEAD` | `/manifest.webmanifest` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/mcp` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/auth/mobile-step-up/request` | Outside device scope | Legacy route policy | — | Browser confirmation for a pending one-request approval. |

## Client policy, machine access and history retention

| Method | Route | Owner | Role | Online only | Reason |
|---|---|---|---|---|---|
| `GET`, `HEAD` | `/api/auth/me/policy` | Outside device scope | Legacy route policy | — | A member's own account policy via browser session. |
| `GET`, `HEAD` | `/api/auth/workspaces/:workspaceId/policy` | Outside device scope | Legacy route policy | — | A member's browser session with a direct or group workspace role. |
| `GET` | `/api/mobile/v1/account/policy` | Client policy | Member device | Yes | Reads the signed-in member's own account policy. |
| `GET` | `/api/mobile/v1/workspaces/:workspaceId/policy` | Client policy | Member device | Yes | Requires a current workspace viewer role or higher. |
| `HEAD` | `/api/new-item/databases` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/new-item/databases` | Outside device scope | Legacy route policy | — | The browser's New item window; the iPad builds its own from its copy. |
| `HEAD` | `/api/new-item/databases/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/new-item/databases/:id` | Outside device scope | Legacy route policy | — | The browser's New item window; the iPad builds its own from its copy. |
| `HEAD` | `/api/new-item/databases/:id/people` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/new-item/databases/:id/people` | Outside device scope | Legacy route policy | — | The browser's New item window; the iPad builds its own from its copy. |
| `HEAD` | `/api/new-item/databases/:id/similar` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/new-item/databases/:id/similar` | Outside device scope | Legacy route policy | — | The browser's New item window; the iPad builds its own from its copy. |
| `POST` | `/api/new-item/pages/:id/files` | Outside device scope | Legacy route policy | — | The browser's New item window; the iPad builds its own from its copy. |
| `HEAD` | `/api/notices` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/notices` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/notices/count` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/notices/count` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/notices/done` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/notices/later` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/notices/read` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `GET` | `/api/auth/me/github-tokens` | Outside device scope | Legacy route policy | — | The GitHub tokens somebody entered in their spaces. The iPad app has no part of this feature yet. |
| `HEAD` | `/api/auth/me/github-tokens` | Outside device scope | Legacy route policy | — | Uses the same admission as GET and returns no body. |
| `HEAD` | `/api/auth/me/github-tokens/` | Outside device scope | Legacy route policy | — | Uses the same admission as GET and returns no body. |
| `DELETE` | `/api/auth/me/github-tokens/:connectionId` | Outside device scope | Legacy route policy | — | Takes back one's own token, whatever one's role is now. |
| `GET` | `/api/auth/me/teams` | Outside device scope | Legacy route policy | — | Browser member's own team roles and authorized workspace IDs. |
| `GET` | `/api/mobile/v1/account/teams` | Team discovery | Member device | Yes | Device member's own team roles and authorized workspace IDs. |
| `GET` | `/api/teams/:teamId/directory` | Outside device scope | Legacy route policy | — | Active team member's browser session. |
| `GET` | `/api/mobile/v1/teams/:teamId/directory` | Team directory | Member device | Yes | Lists active people and groups within the member's team. |
| `GET`, `POST` | `/api/teams/:teamId/groups` | Outside device scope | Legacy route policy | — | Team owner or admin browser session. |
| `PATCH`, `DELETE` | `/api/teams/:teamId/groups/:groupId` | Outside device scope | Legacy route policy | — | Team owner or admin browser session. |
| `PUT`, `DELETE` | `/api/teams/:teamId/groups/:groupId/members/:accountId` | Outside device scope | Legacy route policy | — | Team owner or admin browser session. |
| `GET` | `/api/auth/team-invitations` | Outside device scope | Legacy route policy | — | Browser member's own invitation inbox. |
| `POST` | `/api/auth/team-invitations/accept` | Outside device scope | Legacy route policy | — | Browser member explicitly accepts an invitation from their inbox. |
| `GET` | `/api/mobile/v1/account/team-invitations` | Team invitations | Member device | Yes | Reads the signed-in member's own invitation inbox. |
| `POST` | `/api/mobile/v1/account/team-invitations/accept` | Team invitations | Member device | Yes | Accepts a current invitation with explicit consent and a matching offer ETag. |
| `POST` | `/api/auth/draft-recovery/scope` | Outside device scope | Legacy route policy | — | Browser session of a current team member with workspace edit access. |
| `POST` | `/api/auth/draft-recovery/request` | Outside device scope | Legacy route policy | — | The former member's own browser session and established draft scope. |
| `POST` | `/api/auth/draft-recovery/check` | Outside device scope | Legacy route policy | — | The former member's own browser session and established draft scope. |
| `POST` | `/api/auth/draft-recovery/review` | Outside device scope | Legacy route policy | — | Current team owner using a browser session. |
| `POST` | `/api/auth/draft-recovery/decide` | Outside device scope | Legacy route policy | — | Current team owner using a browser session. |
| `POST` | `/api/mobile/v1/account/draft-recovery/scope` | Team draft recovery | Member device | Yes | Self-account scope with live team membership and workspace edit access. |
| `POST` | `/api/mobile/v1/account/draft-recovery/request` | Team draft recovery | Member device | Yes | Self-account scope for an established draft scope and current removal. |
| `POST` | `/api/mobile/v1/account/draft-recovery/check` | Team draft recovery | Member device | Yes | Self-account scope for a fresh check of the matching decision. |
| `GET`, `HEAD`, `POST` | `/api/admin/machine-keys` | Outside device scope | Legacy route policy | — | Administrator browser session for listing and issuing keys. |
| `HEAD` | `/api/admin/machine-keys/` | Outside device scope | Legacy route policy | — | Generated HEAD alias for the administrator's key list. |
| `GET`, `HEAD` | `/api/admin/machine-keys/audit` | Outside device scope | Legacy route policy | — | Administrator browser session for key activity. |
| `POST` | `/api/admin/machine-keys/:id/rotate` | Outside device scope | Legacy route policy | — | Administrator browser session for key rotation. |
| `DELETE` | `/api/admin/machine-keys/:id` | Outside device scope | Legacy route policy | — | Administrator browser session for key revocation. |
| `GET`, `HEAD` | `/api/admin/event-deliveries` | Outside device scope | Legacy route policy | — | Administrator browser session for the list of reactions given up. |
| `HEAD` | `/api/admin/event-deliveries/` | Outside device scope | Legacy route policy | — | Generated HEAD alias for that list. |
| `POST` | `/api/admin/event-deliveries/:id/retry` | Outside device scope | Legacy route policy | — | Administrator browser session for trying one again. |
| `DELETE` | `/api/admin/event-deliveries/:id` | Outside device scope | Legacy route policy | — | Administrator browser session for dismissing one. |
| `GET`, `HEAD` | `/api/machine/v1/instance` | Outside device scope | Legacy route policy | — | Machine key identifies the instance and its own grant. |
| `DELETE` | `/api/machine/v1/key` | Outside device scope | Legacy route policy | — | Machine key revokes itself. |
| `GET`, `HEAD` | `/api/machine/v1/instance/policy` | Outside device scope | Legacy route policy | — | Instance-scoped machine policy read. |
| `GET`, `HEAD` | `/api/machine/v1/instance/policy/effective` | Outside device scope | Legacy route policy | — | Instance-scoped machine effective policy read. |
| `PATCH` | `/api/machine/v1/instance/policy` | Outside device scope | Legacy route policy | — | Instance-scoped machine policy write. |
| `GET`, `HEAD` | `/api/machine/v1/instance/usage` | Outside device scope | Legacy route policy | — | Instance-scoped machine usage read. |
| `GET`, `HEAD` | `/api/machine/v1/instance/audit` | Outside device scope | Legacy route policy | — | Instance-scoped machine audit read. |
| `POST` | `/api/machine/v1/instance/backups` | Outside device scope | Legacy route policy | — | Exact instance machine key with `backup:run` submits a capture or isolated restore verification. |
| `GET`, `HEAD` | `/api/machine/v1/instance/backups/:jobId` | Outside device scope | Legacy route policy | — | Exact instance machine key with `backup:read` reads job status. |
| `GET`, `HEAD` | `/api/machine/v1/accounts` | Outside device scope | Legacy route policy | — | Instance machine key with account read access. |
| `POST` | `/api/machine/v1/accounts` | Outside device scope | Legacy route policy | — | Instance machine key with account write access. |
| `POST` | `/api/machine/v1/accounts/staged` | Outside device scope | Legacy route policy | — | Instance machine key with `accounts:write` stages a disabled account. |
| `POST` | `/api/machine/v1/accounts/:accountId/activate` | Outside device scope | Legacy route policy | — | Instance machine key with `accounts:write` activates a staged account at the required account policy revision. |
| `GET`, `HEAD`, `POST` | `/api/machine/v1/accounts/invitations` | Outside device scope | Legacy route policy | — | Instance machine key with the corresponding account action. |
| `DELETE` | `/api/machine/v1/accounts/invitations/:invitationId` | Outside device scope | Legacy route policy | — | Instance machine key with account write access. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId` | Outside device scope | Legacy route policy | — | Instance machine key with account read access. |
| `POST` | `/api/machine/v1/accounts/:accountId/disable` | Outside device scope | Legacy route policy | — | Instance machine key with account write access. |
| `POST` | `/api/machine/v1/accounts/:accountId/restore` | Outside device scope | Legacy route policy | — | Instance machine key with account write access. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId/policy` | Outside device scope | Legacy route policy | — | Machine key with policy read access to the account. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId/policy/effective` | Outside device scope | Legacy route policy | — | Machine key with policy read access to the account. |
| `PATCH` | `/api/machine/v1/accounts/:accountId/policy` | Outside device scope | Legacy route policy | — | Machine key with policy write access to the account. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId/usage` | Outside device scope | Legacy route policy | — | Machine key with usage read access to the account. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId/audit` | Outside device scope | Legacy route policy | — | Machine key with audit read access to the account. |
| `POST` | `/api/machine/v1/accounts/:accountId/backups` | Outside device scope | Legacy route policy | — | Machine key for this exact account with `backup:run` submits a capture or isolated restore verification. |
| `GET`, `HEAD` | `/api/machine/v1/accounts/:accountId/backups/:jobId` | Outside device scope | Legacy route policy | — | Machine key for this exact account with `backup:read` reads job status. |
| `POST` | `/api/machine/v1/accounts/:accountId/identity-check` | Outside device scope | Legacy route policy | — | Instance or matching account machine key with the explicit `accounts:identity-check` action. Checks the confirmed binding for the current SSO configuration. |
| `POST` | `/api/machine/v1/teams` | Outside device scope | Legacy route policy | — | Instance machine key with team write access. |
| `GET`, `HEAD`, `POST` | `/api/machine/v1/teams/:teamId/keys` | Outside device scope | Legacy route policy | — | Needs an instance key with `team-keys:write`, for a team it created. It makes keys of exactly that team, which end with it. |
| `DELETE` | `/api/machine/v1/teams/:teamId/keys/:keyId` | Outside device scope | Legacy route policy | — | Needs an instance key with `team-keys:write`, for a team it created. Only keys made this way. |
| `POST` | `/api/machine/v1/teams/:teamId/keys/:keyId/rotate` | Outside device scope | Legacy route policy | — | Needs an instance key with `team-keys:write`, for a team it created. Only keys made this way. |
| `GET`, `HEAD`, `POST` | `/api/machine/v1/teams/:teamId/member-approvals` | Outside device scope | Legacy route policy | — | Reads need a machine key with `members:read` for the team. Approving a waiting request needs the exact team's own key with `policy:write`. |
| `POST` | `/api/machine/v1/teams/:teamId/member-approvals/evidence` | Outside device scope | Legacy route policy | — | The exact team's own key with `policy:write` asks what became of an approval it gave, by its own reference. |
| `GET`, `HEAD`, `DELETE` | `/api/machine/v1/teams/:teamId/member-approvals/:approvalId` | Outside device scope | Legacy route policy | — | Reads need a machine key with `members:read` for the team. Revoking an unused approval needs the exact team's own key with `policy:write`. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/member-capacity` | Outside device scope | Legacy route policy | — | Machine key with member read access (`members:read`) to the team. Which waiting requests belong to one account needs the exact team's own key that also has `members:match`. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/members` | Outside device scope | Legacy route policy | — | Machine key with member read access to the team. |
| `PUT`, `DELETE` | `/api/machine/v1/teams/:teamId/members/:accountId` | Outside device scope | Legacy route policy | — | Machine key with member write access to the team. |
| `POST` | `/api/machine/v1/teams/:teamId/members/:accountId/activate` | Outside device scope | Legacy route policy | — | Machine key with member write access (`members:write`) to the team. |
| `GET`, `POST` | `/api/machine/v1/teams/:teamId/groups` | Outside device scope | Legacy route policy | — | Exact team machine key with the corresponding group action. |
| `PATCH`, `DELETE` | `/api/machine/v1/teams/:teamId/groups/:groupId` | Outside device scope | Legacy route policy | — | Exact team machine key with group write access. |
| `PUT`, `DELETE` | `/api/machine/v1/teams/:teamId/groups/:groupId/members/:accountId` | Outside device scope | Legacy route policy | — | Exact team machine key with group write access. |
| `GET`, `HEAD`, `POST` | `/api/machine/v1/teams/:teamId/invitations` | Outside device scope | Legacy route policy | — | Machine key with the corresponding member action on the team. |
| `DELETE` | `/api/machine/v1/teams/:teamId/invitations/:invitationId` | Outside device scope | Legacy route policy | — | Machine key with member write access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/policy` | Outside device scope | Legacy route policy | — | Machine key with policy read access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/policy/effective` | Outside device scope | Legacy route policy | — | Machine key with policy read access to the team. |
| `PATCH` | `/api/machine/v1/teams/:teamId/policy` | Outside device scope | Legacy route policy | — | Machine key with policy write access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/usage` | Outside device scope | Legacy route policy | — | Machine key with usage read access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/storage-allocations` | Outside device scope | Legacy route policy | — | Machine key with policy read access to the team. |
| `PATCH` | `/api/machine/v1/teams/:teamId/storage-allocations` | Outside device scope | Legacy route policy | — | Machine key with policy write access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/storage-usage` | Outside device scope | Legacy route policy | — | Machine key with usage read access to the team. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/audit` | Outside device scope | Legacy route policy | — | Machine key with audit read access to the team. |
| `POST` | `/api/machine/v1/teams/:teamId/backups` | Outside device scope | Legacy route policy | — | Machine key for this exact team with `backup:run` submits a capture or isolated restore verification. |
| `GET`, `HEAD` | `/api/machine/v1/teams/:teamId/backups/:jobId` | Outside device scope | Legacy route policy | — | Machine key for this exact team with `backup:read` reads job status. |
| `POST` | `/api/workspaces/:id/history-retention/review` | Outside device scope | Legacy route policy | — | Workspace owner's browser session starts a retention review. |
| `POST` | `/api/workspaces/:id/history-retention/preview` | Outside device scope | Legacy route policy | — | Workspace owner's browser session previews eligible history. |
| `POST` | `/api/workspaces/:id/history-retention/apply` | Outside device scope | Legacy route policy | — | Workspace owner's browser session confirms a specific preview. |

Generated browser assets are outside device scope. They are public browser resources and have no device online-only policy. The inventory test loads a browser build fixture and checks the generated GET and HEAD routes.

## Template gallery web contract

All gallery routes require the browser session cookie of a member or administrator. Device credentials, personal API tokens and guests cannot use these browser routes. Devices have a separate [built-in creation command](../../commands/README.md#create-a-built-in-starter-on-ipad). The existing page and row template routes keep their own policies.

- `GET /api/gallery?locale=en` returns `200 { locale, templates }` with the seven built-ins first, followed by readable space template documents. The query parameter is optional. The generated `HEAD` route uses the same access checks. The gallery excludes the entire account space and legacy Home and Inbox trees. A new copy from these sources returns `404 not_found` for both destination types. An authorized retry can still return the previously created page.
- `GET /api/gallery/destination/:pageId` returns only `{ eligible: boolean }` with no caching. Missing, inaccessible and ineligible pages all return false. The check is independent of sidebar visibility. The generated `HEAD` route requires the same session. Applying a template rechecks the destination and checks the chosen source.
- Each `GalleryTemplate` has `{ id, source, name, description, icon, category, contents }`. For `source: "builtin"`, IDs are `builtin:project`, `builtin:crm`, `builtin:meeting`, `builtin:wiki`, `builtin:journal`, `builtin:reading` and `builtin:budget`. Category is `work` or `personal`. Each top-level content entry has `{ kind, title, icon }` and a database also has `rows`, excluding row templates. Icons can be null. For `source: "space"`, the ID is the template page ID, category is null, description is empty and contents is an empty array.
- `POST /api/gallery/use` takes JSON `{ id, workspaceId, parentId?, locale? }` (a new page at the top of the space, or below `parentId`, which must be a page of that space where the person can add subpages) or `{ id, pageId, locale? }`. Success and replay both return `200 { pageId }`. Use the returned ID to open the result and refresh the page tree. Listing and applying default to the session language. Pass the listed locale (`en`, `fr`, `de`, `es` or `it`) to keep the generated content in the preview language. Space templates copy persisted content, so live source edits that have not yet been saved can be omitted. The server rechecks source eligibility at commit. Copying requires read access to the source tree, embedded pages, linked databases and synced content at commit.
- Send one `Idempotency-Key` per action (a fresh UUID works, allowed pattern `^[A-Za-z0-9_-]{1,128}$`). Retain the key and exact input through double submissions, timeouts and lost responses. A new intentional copy needs a new key. The server accepts unkeyed calls without retry protection. Keyed requests use the account's 30-day page creation receipts. Reusing the key for changed input returns `409 idempotency_key_reused`.
- For a new root, offer only shared spaces with role `owner` or `editor`. For an existing destination, require an unlocked, editable, non-template Document page outside Home, Inbox and the chosen source tree, with no live children and either no blocks or a single empty paragraph. The page keeps its title, icon and cover, including empty fields. The server checks the live editor again at commit.
- On `404 not_found` refresh access and destinations. Never substitute another space. On `409 page_not_empty` or `423 locked`, leave the editor intact. Retry `409 document_loading` with the same key once the room opens. An invalid destination shape or locale returns `400 invalid_input`. Ineligible templates and page kinds return `400 bad_template`. Typed bodies also use the existing page-type errors.


`GET /api/mobile/v1/account/capture-target` and `PUT /api/mobile/v1/account/capture-target` expose the same member-only setting as `/api/capture/target` to a device session. Discovery advertises `operations.accountAdmin.captureTarget`.
