# Mobile REST access

`operations.access.scopedRequests` in [discovery](discovery.md) signals that the server applies the mobile route policy. The client negotiates its API version through discovery and uses the corresponding versioned paths.

## Credentials and route admission

Send `Authorization: Bearer <access-token>` to the instance that issued it. Each protected request resolves the device session and its current user, including their role, account status, the guest setting and the session's current SSO deadline. The server uses the same [expiry and revocation rules](sessions.md) as device sign-in. Every request with a valid device bearer uses the session's request budget, including refused requests. Rotating a token keeps that budget. Public discovery has its own IP budget.

A device token can call only the declared methods of a mobile route. The sole legacy exception is `GET /api/capabilities`. The public `GET` and `HEAD /api/mobile/discovery` responses are independent of credentials. The match uses the registered Fastify path and HTTP method, including generated `HEAD` routes. Unmatched methods and other legacy routes return `403 mobile_route_not_allowed` for a valid device token. An undeclared registered mobile route is refused for all callers. OAuth token exchange and revocation still take credentials in the request body. MCP and WebSocket connections are outside the device REST scope.

On protected requests with both credentials, the device bearer takes precedence and cookie authentication is skipped, including when the device credential is invalid. Mutating API requests continue to reject a supplied cross-site `Origin`. The native app can omit `Origin` and cookies. Browser OAuth approval still requires its browser session and follows its existing origin and content-type checks.

The server checks the bearer again after request parsing. If the device rotates it while the request body is uploading, the upload request returns `401 bad_token` before the handler runs. The client can retry that request using the latest token. An operation that stages work asynchronously must recheck the session before committing its staged work.

An ordinary API or third-party OAuth token cannot call protected mobile routes. The browser cookie can still approve a device, list its own account's devices and revoke one of its own devices. A device can read its own profile through `GET /api/mobile/v1/sessions/current`, list its own devices and sign out by deleting its own device session. Deletion of a session owned by a different account returns the same `404` as an unknown session ID. Account-wide sign-out, profile edits, account deletion, exports and instance administration remain outside the device scope. The server has no personal export or account deletion preflight endpoint today.

## Declare a route

Add a typed `MobileRouteScope` to the route's `config.mobileScopes` before startup. The server validates each declaration, freezes its fields and matches it by registered method and path. New protected routes require `credentials: "device"`. The fixed S02 compatibility entries preserve the browser session handlers and their ownership checks. Public discovery declares only `credentials` and `methods`. Admin scopes require a future step-up mechanism.

Each protected declaration names its resource kind, minimum role and guest policy. Use `exposeHeadRoute: false` for a GET handler when it has no HEAD policy. This example edits the page named by `:pageId`.

```ts
config: {
  mobileScopes: [{
    methods: ["PATCH"],
    credentials: "device",
    kind: "page",
    param: "pageId",
    minimum: "editor",
    guests: { method: "PATCH", route: "/api/pages/:id" },
  }],
}
```

Every URL parameter must have exactly one binding. Use `param` for the resource ID. An account route can bind to the signed-in user, a matching user parameter, an owned device or one of the account's live browser sessions (`browserSessionParam`, matched by its keyed ID). Bind an individual annotation with `annotationParam` as well as its attachment ID. When a path names both a parent and a child, bind the parent with `spaceParam`, `databaseParam` or `pageParam` as appropriate. The guard checks that the caller can see both sides and that they belong together. A mismatch returns the same 404 as an unknown ID. A flat row route can serve a row-only share. A nested database route requires access to the named database too.

An account route has no free path parameter. When it needs an ID that names no protected resource, such as a custom icon shared by every account, take it from the query string and validate it in the handler, as `GET /api/mobile/v1/icons/image?id=<id>` does.

A parameter that carries no resource ID must be listed under `nonResourceParams`. The supported types are `cursor` for a decimal sequence number of up to 16 digits and `format` for `json`, `csv` or `tsv`. The guard rejects values outside the declared type. Resource scopes require named parameters and reject wildcards. When a handler takes additional resource references in its body or returns a collection, it must authorize those references too.

Custom instance and space scopes must set `guests: false`. For other resource scopes, set `guests: false` or name the registered browser path and the same HTTP method as the mobile route. The mobile guard runs the browser's guest restriction helper even when the versioned URL is different. A new guest-enabled custom resource handler must include a browser-versus-device guest parity test for its operation.

Put work that needs the authenticated user in the handler or a route-level `preHandler`, after the resource check. Device-scoped routes reject route-level `onRequest`, `preParsing` and `preValidation` hooks at registration.

Content scopes use the current page and space grants, including inherited shares and group membership. Space editors and owners have full page access, while `minimum: "owner"` requires a space owner. Instance administrators still need a content grant. The guard checks the stored resource kind as well as the grant. For example, `kind: "page"` addresses ordinary pages and `kind: "database"` addresses databases. An unknown ID and a visible ID of the wrong kind both return `404`.

The default hides trashed content, including descendants of a trashed page, with the same `404` as the browser. Both `trash` opt-ins require `minimum: "full"` and a current full grant. Declare `trash: "allow"` for an operation that needs access to a trashed page, such as a restore. Declare `trash: "report"` when a caller with full access should receive `409 page_trashed` and the operation should stop. The archived state is reserved. The current schema has no archived spaces, so archive checks are pending support in the data model.

Write methods require edit access and check locks on page-backed resources by default. For a supported exception, declare the specific `operation` and use `mobileOperationHandler`. The server checks its HTTP method, resource kind, minimum role and lifecycle policy, then dispatches only to the corresponding browser operation. For example, `comment.create` is a POST for a page or row and accepts a comment body. `page.unlock` is a PATCH and accepts only `{ "locked": false }`. Reader position, annotation updates and database queries follow their browser rules.

`row.create` can add a row to a locked database. `row.edit` checks the row's lock, and `database.structure` checks the database's lock. Read methods can read locked content by default. The fixed operation handler rechecks mobile authorization when the browser operation begins and at its transactional recheck points. For a custom handler that stages work asynchronously, call `recheckMobileAccess` inside the transaction that reads or applies the operation.

For example, a mobile area can register row creation with the same access and lock behavior as the browser.

```ts
app.post("/v1/databases/:databaseId/rows", {
  config: { mobileScopes: [{
    methods: ["POST"],
    credentials: "device",
    kind: "database",
    param: "databaseId",
    minimum: "editor",
    guests: { method: "POST", route: "/api/databases/:id/rows" },
    operation: "row.create",
  }] },
}, mobileOperationHandler);
```

A row share grants access to the named row and its permitted descendants. The parent database and sibling rows need separate grants. Resource checks return only the grant to the handler. When returning breadcrumbs, use the existing page detail projection, which filters ancestors the caller cannot see.

S03 exercises these policies with test-only Fastify registrations and the real S02 OAuth and session endpoints. The production API has no general-purpose permission probe.

## Error contract

REST failures use `{ "error": "<code>", "message": "<localized text>" }`. Clients branch on the status and code. Wire examples are in `apps/server/test/fixtures/mobile-access-errors.json`.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input`, `request_error` | The request is invalid. `request_error` can also accompany another client-error status supplied by the HTTP framework. |
| 401 | `unauthorized` | The route requires a device session. |
| 401 | `bad_token`, `access_token_expired`, `session_expired`, `session_revoked` | Existing device credential failures. Follow the [session recovery rules](sessions.md). |
| 403 | `mobile_route_not_allowed` | This method or route is outside the device scope. |
| 403 | `forbidden` | The resource is visible, but the operation needs a higher role or annotation ownership. |
| 403 | `guest_forbidden` | The route is restricted to members. |
| 403 | `bad_origin` | The request supplied a cross-site origin on a mutation. |
| 404 | `not_found` | The resource does not exist or is no longer visible to this account. Both cases use the same response. |
| 409 | `page_trashed` | The visible page or one of its ancestors is in the trash and the route reports that state. |
| 409 | `space_archived` | Reserved for operations blocked by an archived space. |
| 413 | `payload_too_large` | The request body exceeds the route's size limit. |
| 423 | `locked` | A visible target is locked against this operation. |
| 426 | `upgrade_required` | Reserved for requests that need a newer mobile contract. The initial compatibility check uses discovery. |
| 429 | `too_many_requests` | The request budget was used. Wait at least as long as `Retry-After` specifies. |
| 500 | `internal` | The server encountered an unexpected error. |
| 503 | `busy` | The server is temporarily busy. Honor `Retry-After`. |
| 503 | `mobile_unavailable` | Discovery is unavailable with the instance's current configuration. |
