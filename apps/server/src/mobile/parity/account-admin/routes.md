# Server route inventory

This table supplements the [account and administration inventory](README.md). Every method listed on a row is a separate registered route. The table covers desktop-only routes and browser aliases. The browser build also registers each file in its asset output with Fastify Static. That group changes with the generated file names.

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
| `POST` | `/api/databases/:id/import` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/properties` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/databases/:id/properties` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/databases/:id/properties/:propId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/query` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/databases/:id/rows/:rowId` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `PATCH` | `/api/databases/:id/rows/:rowId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/:rowId/duplicate` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/:rowId/move` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/rows/delete` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `PUT` | `/api/databases/:id/structure` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/templates` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/databases/:id/views` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE`, `PATCH` | `/api/databases/:id/views/:viewId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/demo` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/desktop/quit` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `GET` | `/api/desktop/ready` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `HEAD` | `/api/desktop/ready` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/desktop/session` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `HEAD` | `/api/desktop/session` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/desktop/sync` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `HEAD` | `/api/desktop/sync` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE` | `/api/desktop/sync/:workspaceId` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `POST` | `/api/desktop/sync/:workspaceId/now` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `GET` | `/api/desktop/sync/callback` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `HEAD` | `/api/desktop/sync/callback` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/desktop/sync/link` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `POST` | `/api/desktop/ticket` | Outside device scope | Legacy route policy | — | Desktop bootstrap or desktop sync. |
| `GET` | `/api/events` | Outside device scope | Legacy route policy | — | Browser live transport. |
| `HEAD` | `/api/events` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/favorites` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET` | `/api/favorites` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/favorites/` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `PUT` | `/api/favorites/:pageId` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/favorites/order` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/file-pages` | Content administration | Destination editor | No | Device replays queued PDF creation with an ordinary creation key. |
| `HEAD` | `/api/forms/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/forms/:token` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
| `POST` | `/api/forms/:token/unlock` | Outside device scope | Legacy route policy | — | Public sharing or form protocol. |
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
| `HEAD` | `/api/inbox` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/inbox` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/inbox/target` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/invitations/:token` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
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
| `GET` | `/api/mobile/v1/annotations` | Annotations | Device | Yes | [File annotation pages and deltas](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/annotations` | Annotations | Device | No | [Durable File annotation commands](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/annotations/batch` | Annotations | Device | No | [Durable File annotation batches](../../annotations/README.md). |
| `POST` | `/api/mobile/v1/documents/changes` | Documents | Device | Yes | [Document change probes](../../documents/README.md). |
| `GET` | `/api/mobile/v1/documents/snapshot` | Documents | Device | Yes | [Document snapshots](../../documents/README.md). |
| `POST` | `/api/mobile/v1/documents/updates` | Documents | Device | No | [Durable Document updates](../../documents/README.md). |
| `HEAD` | `/api/mobile/v1/sessions` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/mobile/v1/sessions/current` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/oauth/clients/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `HEAD` | `/api/onboarding` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/pages` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `HEAD` | `/api/pages/:id` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `DELETE`, `GET`, `PATCH` | `/api/pages/:id` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `POST` | `/api/pages/:id/apply-template` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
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
| `POST` | `/api/pages/:id/move` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
| `DELETE` | `/api/pages/:id/permanent` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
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
| `HEAD` | `/api/pages/:pageId/comments` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `GET`, `POST` | `/api/pages/:pageId/comments` | Outside device scope | Legacy route policy | — | Legacy browser and API handler outside device scope. |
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
| `PUT` | `/api/sync/:workspaceId/attachments/:id` | Outside device scope | Legacy route policy | — | Desktop replication protocol. |
| `GET` | `/api/sync/:workspaceId/changes` | Outside device scope | Legacy route policy | — | Desktop replication protocol. |
| `HEAD` | `/api/sync/:workspaceId/changes` | Outside device scope | Legacy route policy | — | Generated browser HEAD route. |
| `POST` | `/api/sync/:workspaceId/push` | Outside device scope | Legacy route policy | — | Desktop replication protocol. |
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

Generated browser assets are outside device scope. They are public browser resources and have no device online-only policy. The inventory test loads a browser build fixture and checks the generated GET and HEAD routes.
