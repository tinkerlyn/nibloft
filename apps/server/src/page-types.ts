import { and, eq, sql } from "drizzle-orm";
import { PAGE_TYPES, resolvePageType, t, type KnownPageType, type PageTypeCapabilities } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { filePageBodies, pages, syncLinks } from "./db/schema.js";
import { HttpError } from "./http.js";
import { getInstanceSettings } from "./settings.js";

const IMPLEMENTED: Record<KnownPageType, boolean> = { document: true, file: true, notebook: true, whiteboard: true };

type PageIdentity = Pick<typeof pages.$inferSelect, "id" | "kind" | "pageType">;
type JsonBodyType = "notebook" | "whiteboard";
type OnCreate = (tx: DbLike, page: typeof pages.$inferSelect, initialSheetId?: string) => void;
const bodyCreators = new Map<JsonBodyType, OnCreate>();

export function registerJsonBodyCreator(type: JsonBodyType, onCreate: OnCreate) {
  bodyCreators.set(type, onCreate);
}

export function initJsonBody(tx: DbLike, page: typeof pages.$inferSelect, initialSheetId?: string) {
  if (page.pageType !== "notebook" && page.pageType !== "whiteboard") return;
  const create = bodyCreators.get(page.pageType);
  if (!create) throw unsupportedPageType(page);
  create(tx, page, initialSheetId);
}

export function pageTypeCapabilities(db: DbLike): PageTypeCapabilities {
  const switches = getInstanceSettings(db).pageTypes;
  const supported = PAGE_TYPES.filter((type) => IMPLEMENTED[type]);
  return { pageTypes: { supported, creatable: supported.filter((type) => type === "document" || switches[type]) } };
}

/**
 * `workspaceId` is the space the page would be created in. In the desktop app's local mode, a space linked to a server
 * syncs through a protocol that cannot carry typed pages: one of them would stop that space's sync, so none is created there.
 */
export function assertPageTypeCreatable(db: DbLike, type: string, workspaceId?: string) {
  const { supported, creatable } = pageTypeCapabilities(db).pageTypes;
  if (!supported.some((value) => value === type))
    throw new HttpError(409, "unsupported_page_type", t("error.unsupportedPageType", { type }), { pageType: type });
  if (!creatable.some((value) => value === type)) throw new HttpError(409, "page_type_disabled", t("error.pageTypeDisabled", { type }), { pageType: type });
  if (type !== "document" && workspaceId && db.select({ id: syncLinks.workspaceId }).from(syncLinks).where(eq(syncLinks.workspaceId, workspaceId)).get())
    throw new HttpError(409, "page_type_space_synced", t("error.pageTypeSpaceSynced"), { pageType: type });
}

export function isTypedPage(page: Pick<PageIdentity, "kind" | "pageType">): boolean {
  const type = resolvePageType(page.kind, page.pageType);
  return type !== null && type !== "document";
}

export function unsupportedPageType(page: PageIdentity) {
  const pageType = resolvePageType(page.kind, page.pageType);
  return new HttpError(409, "unsupported_page_type", t("error.unsupportedPageType", { type: pageType ?? page.kind }), {
    pageType,
    body: `/api/pages/${page.id}/body`,
  });
}

/** Structural databases and synced-block rooms retain their legacy behavior. */
export function assertDocumentBody(page: PageIdentity) {
  if (isTypedPage(page)) throw unsupportedPageType(page);
}

export function assertMayHaveChildren(page: PageIdentity) {
  if (isTypedPage(page)) throw new HttpError(409, "page_type_leaf", t("error.pageTypeLeaf"));
}

export function assertPageTypeUnspecified(body: unknown) {
  if (body && typeof body === "object" && (Object.hasOwn(body, "pageType") || Object.hasOwn(body, "page_type"))) {
    throw new HttpError(409, "page_type_immutable", t("error.pageTypeImmutable"));
  }
}

export function assertDocumentCreation(db: DbLike, body: unknown) {
  if (!body || typeof body !== "object") return;
  const input = body as { pageType?: unknown; page_type?: unknown };
  const declared = Object.hasOwn(input, "pageType") ? input.pageType : input.page_type;
  if (declared === undefined || declared === "document") return;
  if (typeof declared !== "string") throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  assertPageTypeCreatable(db, declared);
  throw new HttpError(409, "unsupported_page_type", t("error.unsupportedPageType", { type: declared }), { pageType: declared });
}

export function isFilePageAttachment(db: DbLike, id: string): boolean {
  return !!db.select({ id: filePageBodies.pageId }).from(filePageBodies).where(eq(filePageBodies.attachmentId, id)).get();
}

/** The legacy peer protocol cannot represent a typed page, even one in the trash. */
export function assertLegacySyncSpace(db: DbLike, workspaceId: string) {
  const typed = db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), sql`${pages.kind} IN ('page', 'row') AND ${pages.pageType} <> 'document'`))
    .get();
  if (typed) throw syncPageTypesUnsupported();
}

export const syncPageTypesUnsupported = () => new HttpError(409, "sync_page_types_unsupported", t("error.syncPageTypesUnsupported"));
