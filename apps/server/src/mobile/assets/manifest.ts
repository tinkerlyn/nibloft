import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { resolvePageType, t, type MobileAsset, type MobileAssetIdentity, type MobileAssetManifestPage } from "@nibloft/shared";
import { fileAccess } from "../../annotations.js";
import type { AttachmentRow } from "../../attachments.js";
import { readContent, type ProseMirrorNode } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { attachments, databaseProperties, filePageBodies, pages } from "../../db/schema.js";
import { isFileId } from "../../files.js";
import { HttpError, notFound } from "../../http.js";
import { pageFileIds, showsFiles } from "../../page-files.js";
import type { PageMeta } from "../../pages.js";
import { attachmentSha256 } from "../../pdf.js";
import { getPageRole, requirePageRole } from "../../permissions.js";
import { recheckMobileAccess } from "../access.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";

const PAGE_SIZE = 32;
const validDigest = /^[a-f0-9]{64}$/;
export type ManifestCellCache = Map<string, string[]>;

export const unavailableAsset = () => new HttpError(409, "asset_unavailable", t("error.fileBodyUnavailable"));

/** The immutable file identity used by the manifest, downloader and PDF annotation clients. */
export async function assetIdentity(req: FastifyRequest, file: AttachmentRow): Promise<MobileAssetIdentity> {
  const { db, config } = req.server;
  const { id, size, mimeType } = file;
  const sha256 = await attachmentSha256(db, config.dataDir, file, size);
  if (!sha256 || !validDigest.test(sha256)) throw unavailableAsset();
  return { id, size, sha256, mediaType: mimeType };
}

type LegacyHashBudget = {
  limit: ReturnType<FastifyInstance["createRateLimit"]>;
  active: number;
  accounts: Map<string, number>;
};
const hashBudgets = new WeakMap<DbLike, LegacyHashBudget>();

/** Share legacy hashing limits across asset and annotation reads on this server. */
export async function identifyAsset(req: FastifyRequest, reply: FastifyReply, file: AttachmentRow): Promise<MobileAssetIdentity> {
  if (file.sha256) return assetIdentity(req, file);
  const { server } = req;
  let state = hashBudgets.get(server.db);
  if (!state) {
    state = {
      limit: server.createRateLimit({ max: 8, timeWindow: "1 minute", keyGenerator: (request) => request.mobilePrincipal!.sessionId }),
      active: 0,
      accounts: new Map(),
    };
    hashBudgets.set(server.db, state);
  }
  const { id } = req.mobilePrincipal!.user;
  const count = state.accounts.get(id) ?? 0;
  const throttle = (retryAfter: number) => {
    reply.header("retry-after", retryAfter);
    throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"), { retryAfter });
  };
  if (state.active >= 4 || count >= 2) throttle(5);
  state.active++;
  state.accounts.set(id, count + 1);
  try {
    const budget = await state.limit(req);
    if (!budget.isAllowed && budget.isExceeded) throttle(budget.ttlInSeconds);
    return await assetIdentity(req, file);
  } finally {
    state.active--;
    const remaining = state.accounts.get(id)! - 1;
    if (remaining) state.accounts.set(id, remaining);
    else state.accounts.delete(id);
  }
}

export function assetEntry(file: Pick<AttachmentRow, "id" | "filename">, identity: MobileAssetIdentity, incarnation: string): MobileAsset {
  return {
    ...identity,
    filename: file.filename,
    downloadUrl: `/api/mobile/v1/assets/download?id=${encodeURIComponent(file.id)}&incarnation=${incarnation}`,
  };
}

function referencedId(value: unknown, origin: string): string | undefined {
  if (typeof value !== "string") return;
  const local = value.startsWith(`${origin}/`) ? value.slice(origin.length) : value;
  return /^\/(?:api\/attachments|file)\/([A-Za-z0-9-]{1,64})(?:[?#].*)?$/.exec(local)?.[1];
}

function documentReferences(doc: ProseMirrorNode, origin: string, ids: Set<string>) {
  const nodes = [doc];
  const values: unknown[] = [];
  while (nodes.length) {
    const node = nodes.pop()!;
    for (const child of node.content ?? []) nodes.push(child);
    for (const mark of node.marks ?? []) if (mark.type === "link") values.push(mark.attrs?.href);
    if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string" && isFileId(node.attrs.attachmentId)) ids.add(node.attrs.attachmentId);
    if (node.attrs) for (const value of Object.values(node.attrs)) values.push(value);
  }
  while (values.length) {
    const value = values.pop();
    const id = referencedId(value, origin);
    if (id) ids.add(id);
    else if (value && typeof value === "object") for (const entry of Object.values(value)) values.push(entry);
  }
}

function cellReferences(db: DbLike, page: PageMeta, ids: Set<string>) {
  if (page.kind !== "row" || !page.parentId) return;
  const props = db.select({ props: pages.props }).from(pages).where(eq(pages.id, page.id)).get()?.props;
  if (!props) return;
  const columns = db
    .select({ id: databaseProperties.id })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.databaseId, page.parentId), eq(databaseProperties.type, "file")))
    .all();
  for (const { id } of columns) {
    const cell = props[id];
    if (!Array.isArray(cell)) continue;
    for (const file of cell) {
      if (file && typeof file === "object" && "id" in file && typeof file.id === "string" && isFileId(file.id)) ids.add(file.id);
    }
  }
}

function pageAssets(req: FastifyRequest, pageId: string, after: string | undefined, cellCache: ManifestCellCache) {
  const { db, config } = req.server;
  const userId = req.mobilePrincipal!.user.id;
  const { page } = requirePageRole(db, userId, pageId, "viewer");
  const origin = URL.parse(config.appUrl)?.origin ?? config.appUrl;
  const ids = new Set<string>();
  for (const value of [page.cover, page.icon]) {
    const id = referencedId(value, origin);
    if (id) ids.add(id);
  }

  const pageType = resolvePageType(page.kind, page.pageType);
  if (pageType === "document") documentReferences(readContent(null, db, pageId), origin, ids);
  if (pageType === "file") {
    const body = db.select({ id: filePageBodies.attachmentId }).from(filePageBodies).where(eq(filePageBodies.pageId, pageId)).get();
    if (!body) throw unavailableAsset();
    ids.add(body.id);
  }
  cellReferences(db, page, ids);
  // What its section "Files" lists, so that a device that keeps the item can open them offline.
  if (page.kind === "row" && page.parentId && showsFiles(db, page.parentId)) for (const id of pageFileIds(db, pageId)) ids.add(id);

  // Keep the cell candidates from the first scan. Later checks still resolve live grants and file metadata.
  if (page.kind === "database") {
    const key = JSON.stringify([pageId, page.workspaceId]);
    let cells = cellCache.get(key);
    if (!cells) {
      cells = db
        .all<{ id: string }>(
          sql`
        SELECT DISTINCT json_extract(file.value, '$.id') AS id
        FROM pages AS row
        JOIN database_properties AS col ON col.database_id = row.parent_id AND col.type = 'file'
        JOIN json_each(row.props) AS prop ON prop.key = col.id AND prop.type = 'array'
        JOIN json_each(prop.value) AS file ON file.type = 'object'
        WHERE row.parent_id = ${pageId} AND row.workspace_id = ${page.workspaceId}
          AND row.kind = 'row' AND row.deleted_at IS NULL
          AND json_type(file.value, '$.id') = 'text'
      `,
        )
        .map(({ id }) => id)
        .filter(isFileId);
      cellCache.set(key, cells);
    }
    for (const id of cells) ids.add(id);
  }

  const selected: AttachmentRow[] = [];
  const sorted = [...ids].filter((id) => !after || id > after).sort();
  const readable = new Map<string, boolean>([[pageId, true]]);
  for (let i = 0; i < sorted.length && selected.length <= PAGE_SIZE; i += PAGE_SIZE) {
    const batch = db
      .select()
      .from(attachments)
      .where(inArray(attachments.id, sorted.slice(i, i + PAGE_SIZE)))
      .orderBy(attachments.id)
      .all();
    for (const file of batch) {
      let allowed = readable.get(file.pageId);
      if (allowed === undefined) {
        allowed = getPageRole(db, userId, file.pageId) !== null;
        readable.set(file.pageId, allowed);
      }
      if (allowed) selected.push(file);
      if (selected.length > PAGE_SIZE) break;
    }
  }
  return { files: selected.slice(0, PAGE_SIZE), nextAfter: selected.length > PAGE_SIZE ? selected[PAGE_SIZE - 1]!.id : null };
}

export function readAssetManifestPage(req: FastifyRequest, incarnation: string, pageId: string, after: string | undefined, cellCache: ManifestCellCache) {
  const { db } = req.server;
  recheckMobileAccess(db, req);
  assertMobileGeneration(db, incarnation);
  return pageAssets(req, pageId, after, cellCache);
}

export async function manifestPage(
  req: FastifyRequest,
  incarnation: string,
  pageId: string,
  after: string | undefined,
  cellCache: ManifestCellCache,
  identify: (file: AttachmentRow) => Promise<MobileAssetIdentity>,
): Promise<MobileAssetManifestPage> {
  const collect = () => readAssetManifestPage(req, incarnation, pageId, after, cellCache);
  const initial = collect();
  const assets: MobileAssetManifestPage["assets"] = [];
  // Read legacy objects one at a time. A batch never starts parallel object hashes.
  for (const file of initial.files) {
    try {
      assets.push(assetEntry(file, await identify(file), incarnation));
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "asset_unavailable") {
        collect();
        assertAssetAccess(req, incarnation, file.id);
        throw error;
      }
      const { id, filename, size, mimeType } = file;
      assets.push({ id, filename, size, mediaType: mimeType, unavailable: true, reason: "object_unavailable" });
    }
    assertAssetAccess(req, incarnation, file.id);
  }
  const current = collect();
  assertManifestPage(current, { assets, nextAfter: initial.nextAfter });
  return { pageId, assets, nextAfter: current.nextAfter };
}

export function assertManifestPage(current: ReturnType<typeof pageAssets>, previous: Pick<MobileAssetManifestPage, "assets" | "nextAfter">) {
  if (
    current.nextAfter !== previous.nextAfter ||
    current.files.length !== previous.assets.length ||
    current.files.some((file, i) => {
      const item = previous.assets[i]!;
      const digest = file.sha256 && validDigest.test(file.sha256) ? file.sha256 : undefined;
      const expected = "sha256" in item ? item.sha256 : undefined;
      return file.id !== item.id || digest !== expected || file.size !== item.size || file.filename !== item.filename || file.mimeType !== item.mediaType;
    })
  ) {
    throw new HttpError(409, "asset_manifest_changed", t("error.assetManifestChanged"));
  }
}

export function assertAssetAccess(req: FastifyRequest, incarnation: string, id: string) {
  const { db } = req.server;
  recheckMobileAccess(db, req);
  assertMobileGeneration(db, incarnation);
  if (!isFileId(id)) throw notFound();
  return fileAccess(db, req.mobilePrincipal!.user.id, id).attachment;
}
