import { createHash } from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import { idempotencyKeySchema, pageTypeDeclarationSchema, t, type KnownPageType } from "@nibloft/shared";
import type { FastifyRequest } from "fastify";
import type { DbLike } from "./db/index.js";
import { pageCreationKeys } from "./db/schema.js";
import { HttpError } from "./http.js";
import { assertPageTypeCreatable, pageTypeCapabilities } from "./page-types.js";
import { requirePageRole } from "./permissions.js";

export interface CreationReceipt {
  userId: string;
  key: string;
  fingerprint: string;
}

export function readCreationKey(req: FastifyRequest, required = false) {
  const raw = req.headers["idempotency-key"];
  if (raw === undefined && !required) return undefined;
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "validation", t("error.creationKey"));
  return parsed.data;
}

/** Canonical JSON: object member order has no meaning in a creation request. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function creationReceipt(userId: string, key: string, payload: unknown): CreationReceipt {
  return { userId, key, fingerprint: createHash("sha256").update(canonical(payload)).digest("hex") };
}

export function getCreationKey(db: DbLike, userId: string, key: string) {
  return db
    .select()
    .from(pageCreationKeys)
    .where(and(eq(pageCreationKeys.userId, userId), eq(pageCreationKeys.key, key)))
    .get();
}

export function findCreation(db: DbLike, receipt: CreationReceipt | undefined) {
  if (!receipt) return undefined;
  const record = getCreationKey(db, receipt.userId, receipt.key);
  if (!record) return undefined;
  if (record.fingerprint !== receipt.fingerprint) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
  return requirePageRole(db, receipt.userId, record.pageId, "viewer").page;
}

export function recordCreation(db: DbLike, receipt: CreationReceipt | undefined, pageId: string) {
  if (receipt)
    db.insert(pageCreationKeys)
      .values({ ...receipt, pageId })
      .run();
}

export function purgeCreationKeys(db: DbLike, now = Date.now()) {
  db.delete(pageCreationKeys)
    .where(lt(pageCreationKeys.createdAt, new Date(now - 30 * 24 * 60 * 60_000)))
    .run();
}

export function declaredPageType(raw: unknown): KnownPageType | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const body = raw as { pageType?: unknown; page_type?: unknown };
  const declared = Object.hasOwn(body, "pageType") ? body.pageType : body.page_type;
  if (declared === undefined) return undefined;
  const parsed = pageTypeDeclarationSchema.safeParse(declared);
  if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return parsed.data;
}

export function assertJsonPageType(db: DbLike, type: KnownPageType | undefined, templateId?: unknown, workspaceId?: string) {
  if (!type || type === "document") return;
  if (templateId != null) throw new HttpError(400, "validation", t("error.typedCreateTemplate"));
  if (type === "file") {
    const code = pageTypeCapabilities(db).pageTypes.creatable.includes("file") ? "unsupported_page_type" : "page_type_disabled";
    throw new HttpError(409, code, t("error.filePageUseUpload"), { pageType: type });
  }
  assertPageTypeCreatable(db, type, workspaceId);
}
