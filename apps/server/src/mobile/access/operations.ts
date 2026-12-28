import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createThreadInput, type MobileActionType } from "@nibloft/shared";
import { z } from "zod";
import { withChangeOrigin } from "../../change-context.js";
import { parseBody, unauthorized } from "../../http.js";
import { ACT_AS_HEADER, INTERNAL_HEADER, INTERNAL_SECRET } from "../../internal.js";
import type { DbLike } from "../../db/index.js";

// Exceptional policies reuse one fixed browser operation. A route cannot supply a different handler for them.
export const mobileOperations = {
  "comment.create": { method: "POST", kinds: ["page", "row"], minimum: "commenter", lock: "none", browser: "/api/pages/:pageId/comments" },
  "annotation.update": {
    method: "PATCH",
    kinds: ["annotation"],
    minimum: "commenter",
    lock: "file-page",
    browser: "/api/attachments/:id/annotations/:annotationId",
    requires: "annotationParam",
  },
  "reader.position": { method: "PUT", kinds: ["file"], minimum: "viewer", lock: "none", browser: "/api/attachments/:id/reading-state" },
  "database.query": { method: "POST", kinds: ["database"], minimum: "viewer", lock: "none", browser: "/api/databases/:id/query" },
  "page.unlock": { method: "PATCH", kinds: ["page", "database", "row"], minimum: "editor", lock: "none", browser: "/api/pages/:id" },
  "row.create": { method: "POST", kinds: ["database"], minimum: "editor", lock: "none", browser: "/api/databases/:id/rows" },
  "row.edit": { method: "PATCH", kinds: ["row"], minimum: "editor", lock: "page", browser: "/api/databases/:databaseId/rows/:id" },
  "database.structure": { method: "PUT", kinds: ["database"], minimum: "editor", lock: "page", browser: "/api/databases/:id/structure" },
} as const;

export type MobileOperation = keyof typeof mobileOperations;

// Batch commands authorize each action inside the write transaction.
export const mobileActionBrowserRoutes = Object.freeze({
  "button.press": "/api/buttons/run",
  "form.submit": "/api/buttons/run",
  "automation.run": "/api/automations/:id/run",
  "automation.pause": "/api/automations/:id/enabled",
  "automation.resume": "/api/automations/:id/enabled",
} satisfies Record<MobileActionType, string>);

for (const spec of Object.values(mobileOperations)) {
  Object.freeze(spec.kinds);
  Object.freeze(spec);
}
Object.freeze(mobileOperations);

const unlockInput = z.strictObject({ locked: z.literal(false) });
type Recheck = (db: DbLike) => void;
const authorized = new WeakMap<FastifyRequest, { operation: MobileOperation; params: Record<string, string>; userId: string; body: unknown; recheck: Recheck }>();
const operationHeader = "x-nibloft-mobile-operation";
const active = new Map<string, { method: string; url: string; userId: string; recheck: Recheck }>();

export function authorizeMobileOperation(
  req: FastifyRequest,
  operation: MobileOperation,
  userId: string,
  id: string,
  parentId: string | null,
  annotationId: string | undefined,
  recheck: Recheck,
) {
  let body = req.body;
  if (operation === "page.unlock") body = parseBody(unlockInput, body);
  if (operation === "comment.create") body = parseBody(createThreadInput.strict(), body);
  authorized.set(req, { operation, userId, body, recheck, params: { id, pageId: id, databaseId: parentId ?? "", annotationId: annotationId ?? "" } });
}

/** Ordinary browser and internal requests have no operation context. */
export function recheckActiveMobileOperation(db: DbLike, req: FastifyRequest) {
  const id = req.headers[operationHeader];
  if (!id || req.headers[INTERNAL_HEADER] !== INTERNAL_SECRET) return;
  const operation = typeof id === "string" ? active.get(id) : undefined;
  if (!operation || operation.method !== req.method || operation.url !== req.url || operation.userId !== req.headers[ACT_AS_HEADER]) throw unauthorized();
  operation.recheck(db);
}

/** Dispatch only to the fixed, authorized operation as the same user, without forwarding client credentials. */
export async function mobileOperationHandler(req: FastifyRequest, reply: FastifyReply) {
  const grant = authorized.get(req);
  if (!grant || grant.userId !== req.mobilePrincipal?.user.id) throw unauthorized();
  authorized.delete(req);
  const { method, browser } = mobileOperations[grant.operation];
  const url = browser.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(grant.params[name]!));
  // Reuse the browser handler's transaction, validation, permission checks and side effects.
  const id = randomUUID();
  active.set(id, { method, url, userId: grant.userId, recheck: grant.recheck });
  try {
    const response = await withChangeOrigin({ source: "ipad", executor: null }, () =>
      req.server.inject({
        method,
        url,
        headers: {
          [ACT_AS_HEADER]: grant.userId,
          [INTERNAL_HEADER]: INTERNAL_SECRET,
          [operationHeader]: id,
          ...(req.headers["idempotency-key"] ? { "idempotency-key": req.headers["idempotency-key"] } : {}),
          ...(req.headers["x-nibloft-sync-incarnation"] ? { "x-nibloft-sync-incarnation": req.headers["x-nibloft-sync-incarnation"] } : {}),
          ...(grant.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(grant.body === undefined ? {} : { payload: JSON.stringify(grant.body) }),
      }),
    );
    if (response.headers["retry-after"]) reply.header("retry-after", response.headers["retry-after"]);
    return reply.code(response.statusCode).send(response.body ? response.json() : undefined);
  } finally {
    active.delete(id);
  }
}
