import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { t, type DatabaseProperty, type ProseMirrorNode } from "@nibloft/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import { listProperties } from "../databases.js";
import type { Db } from "../db/index.js";
import { attachments, filePageBodies, pages, surfaceItems } from "../db/schema.js";
import { uploadsDir } from "../files.js";
import { parseCsv, planImport } from "../import.js";
import { cleanName, type FileImportServerJob } from "../import-files.js";
import { readDiskFile } from "../instance-backup-files.js";
import { parseMarkdown } from "../markdown-in.js";
import { isPortableScopedArchive, type ScopedBackupArchive } from "../scoped-backup-format.js";
import { itemId, scopesInOrder, surfaceHead } from "../surface-store.js";
import type { ImportedSurface } from "../surface-import.js";
import type { ProjectedPage, RestoreProjection } from "./scoped-restore-archive.js";

type Page = typeof pages.$inferSelect;
type Attachment = typeof attachments.$inferSelect;
type PageMatch = { projected: ProjectedPage; restored: Page };
const stem = (member: string) => member.slice(0, -path.posix.extname(member).length);
const lookupKey = (name: string) => name.normalize("NFC").toLowerCase();
const storageId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const pageType = (page: ProjectedPage) => page.surface?.pageType ?? (page.pdf ? "file" : null);

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Scoped restore content differs from its projection");
}

function verifyDrawing(db: Db, page: Page, expected: ImportedSurface) {
  const head = surfaceHead(db, page);
  const scopes = scopesInOrder(db, head.pk, true);
  check(head.schemaVersion === 1 && head.liveItems === expected.itemCount && scopes.length === expected.scopes.length);
  const sourceScopeIds = new Set(expected.scopes.map(({ sourceId }) => sourceId));
  const sourceItemIds = new Set(expected.scopes.flatMap(({ items }) => items.map(({ sourceId }) => sourceId)));
  for (const [index, scope] of scopes.entries()) {
    const source = expected.scopes[index]!;
    check(!sourceScopeIds.has(scope.id) && scope.kind === source.kind && scope.orderKey === source.orderKey && scope.height === source.height);
    check(isDeepStrictEqual(scope.paper, source.paper));
    const items = db
      .select()
      .from(surfaceItems)
      .where(and(eq(surfaceItems.head, head.pk), eq(surfaceItems.scope, scope.pk), isNull(surfaceItems.deletedAt)))
      .orderBy(asc(surfaceItems.orderKey), asc(surfaceItems.id))
      .all();
    check(items.length === source.items.length);
    for (const [index, item] of items.entries()) {
      const projected = source.items[index]!;
      check(!sourceItemIds.has(itemId(item.id)) && item.type === projected.type && item.orderKey === projected.orderKey);
      check(isDeepStrictEqual(item.payload, projected.payload) && isDeepStrictEqual(item.data, projected.data));
    }
  }
}

function projectedCell(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.join(", ");
  if (value && typeof value === "object" && "start" in value && typeof value.start === "string") {
    return "end" in value && typeof value.end === "string" ? `${value.start} → ${value.end}` : value.start;
  }
  return "";
}

function databasePlan(db: Db, page: ProjectedPage) {
  let csv = parseCsv(page.csv!);
  if (page.database) {
    const title = page.database.properties.find(({ type }) => type === "title");
    check(title);
    const names = [title.name, ...page.database.properties.filter((property) => property !== title).map(({ name }) => name)];
    csv = [names, ...page.database.rows.map(({ values }) => names.map((name) => projectedCell(values[name])))];
  }
  const titleProp: DatabaseProperty = {
    id: "title",
    name: csv[0]?.[0]?.trim().slice(0, 100) || t("database.defaultTitle"),
    type: "title",
    config: {},
    position: 0,
  };
  return { titleProp, plan: planImport(db, [titleProp], csv, { createColumns: true, canLink: () => false }) };
}

function matches(db: Db, projection: RestoreProjection, archive: ScopedBackupArchive, restored: Page[], job: FileImportServerJob) {
  const portable = isPortableScopedArchive(archive.format);
  const children = new Map<string | null, Page[]>();
  for (const page of restored) {
    check(!page.deletedAt && !page.template && page.createdBy === job.userId);
    const siblings = children.get(page.parentId) ?? [];
    siblings.push(page);
    children.set(page.parentId, siblings);
  }
  const byStem = new Map([...projection.pages.values()].map((projected) => [stem(projected.member), projected]));
  const bySourceId = new Map([...projection.pages.values()].filter(({ sourceId }) => sourceId).map((page) => [page.sourceId, page]));
  const byPath = new Map<string, PageMatch>();
  const seen = new Set<string>();
  const expectedDb = new Map<ProjectedPage, ReturnType<typeof databasePlan>>();
  for (const page of projection.pages.values()) if (page.csv !== undefined) expectedDb.set(page, databasePlan(db, page));
  const roots = [...projection.pages.values()].filter(({ member }) => archive.format === "file" || path.posix.dirname(member) === ".");
  // The legacy importer inserts a wrapper exactly when it receives multiple top-level projections.
  const wrapped = archive.format === "markdown" && roots.length > 1;
  const rootParent = wrapped ? children.get(null)?.[0]?.id : null;
  if (wrapped) {
    const wrapper = children.get(null);
    check(wrapper?.length === 1 && wrapper[0]!.kind === "page" && wrapper[0]!.pageType === null && wrapper[0]!.title === cleanName(archive.name, true));
    seen.add(wrapper[0]!.id);
  }
  check(rootParent !== undefined);

  function pair(projected: ProjectedPage): Page {
    const previous = byPath.get(projected.member);
    if (previous) return previous.restored;
    const dir = path.posix.dirname(projected.member);
    const parent = archive.format !== "file" && dir !== "." ? byStem.get(dir) : undefined;
    check(parent || dir === "." || archive.format === "file");
    const parentId = parent ? pair(parent).id : rootParent!;
    const kind = projected.csv !== undefined ? "database" : parent?.csv !== undefined ? "row" : "page";
    const name = cleanName(path.posix.basename(projected.member), true);
    const limit = portable && kind === "row" ? 10_000 : 500;
    const rawTitle = projected.title ?? (portable ? path.posix.basename(stem(projected.member)) : name);
    const heading = /^\s*#\s+(.+?)\s*#*\s*$/.exec(projected.markdown?.split("\n").find((line) => line.trim()) ?? "")?.[1];
    let title = archive.format === "markdown" ? projected.title?.trim() || heading?.trim() || name : rawTitle;
    if (archive.format === "markdown" && kind === "row" && parent) {
      const row = expectedDb.get(parent)!.plan.rows.find((row) => row.title.trim().toLowerCase() === name.toLowerCase());
      if (row) title = row.title;
    }
    const siblings = children.get(parentId);
    const rowIndex = parent?.database?.rows.findIndex(({ id }) => id === projected.sourceId);
    const page = (rowIndex === undefined ? siblings : siblings?.filter(({ position }) => position === rowIndex))?.find(
      (page) => !seen.has(page.id) && page.title === title.slice(0, limit) && page.kind === kind && page.pageType === pageType(projected),
    );
    check(page);
    seen.add(page.id);
    byPath.set(projected.member, { projected, restored: page });
    return page;
  }
  for (const projected of projection.pages.values()) pair(projected);
  check(seen.size === restored.length);
  for (const [projected, { plan, titleProp }] of expectedDb) {
    const target = byPath.get(projected.member)!.restored;
    const columns = listProperties(db, target.id);
    check(columns.length === plan.newColumns.length + 1 && columns[0]?.name === titleProp.name && columns[0].type === "title");
    const keys = new Map<string, string>();
    for (const [index, column] of plan.newColumns.entries()) {
      const actual = columns[index + 1];
      check(actual?.name === column.name && actual.type === column.type);
      keys.set(`new:${column.index}`, actual.id);
    }
    const rows = [...(children.get(target.id) ?? [])].sort((a, b) => a.position - b.position);
    check(rows.length === plan.rows.length);
    for (const [index, row] of rows.entries()) {
      const expected = plan.rows[index]!;
      const sourceId = projected.database?.rows[index]?.id;
      const expectedRow = sourceId && bySourceId.get(sourceId);
      if (projected.database) check(expectedRow && byPath.get(expectedRow.member)?.restored.id === row.id);
      else check(row.title === expected.title.slice(0, 500));
      const cells = Object.fromEntries(Object.entries(expected.values).map(([key, value]) => [keys.get(key), value]));
      check(isDeepStrictEqual(row.props, cells));
    }
  }
  return byPath;
}

function readBody(doc: ProseMirrorNode, reference: (id: string, page: boolean) => void): string {
  const text: string[] = [];
  function visit(node: ProseMirrorNode) {
    if (node.text) text.push(node.text);
    if ((node.type === "pageLink" || node.type === "pageMention" || node.type === "databaseBlock") && typeof node.attrs?.pageId === "string") {
      reference(node.attrs.pageId, true);
    }
    for (const url of [node.attrs?.src, node.attrs?.url, node.attrs?.href, ...(node.marks ?? []).map(({ attrs }) => attrs?.href)]) {
      if (typeof url !== "string") continue;
      const local = /^\/(api\/attachments|page|p)\/([^/?#]+)(?:$|[?#])/.exec(url);
      if (local) reference(local[2]!, local[1] !== "api/attachments");
    }
    for (const child of node.content ?? []) visit(child);
  }
  visit(doc);
  return text.join("");
}

function verifyDocument(
  match: PageMatch,
  byPath: Map<string, PageMatch>,
  files: Map<string, Attachment[]>,
  rows: Set<string>,
  fileIds: Set<string>,
  legacy: boolean,
) {
  const { projected, restored } = match;
  const body = restored.contentJson as ProseMirrorNode | null;
  check(projected.markdown !== undefined && body?.type === "doc" && restored.contentState?.length);
  const dir = path.posix.dirname(projected.member);
  const resolve = (target: string, wiki: boolean) => {
    if (wiki || /^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(target)) return null;
    const name = path.posix.normalize(path.posix.join(dir, decodeURIComponent(target.trim().replace(/[#?].*$/, ""))));
    return legacy ? lookupKey(name) : name;
  };
  const lines = projected.markdown.split("\n");
  const start = lines.findIndex((line) => line.trim());
  const heading = /^\s*#\s+(.+?)\s*#*\s*$/.exec(lines[start] ?? "")?.[1];
  if (heading && [restored.title.trim(), cleanName(path.posix.basename(projected.member), true)].includes(heading.trim())) lines.splice(start, 1);
  const text = parseMarkdown(lines.join("\n"), {
    links: {
      page(target, wiki) {
        const name = resolve(target, wiki);
        const match = name ? byPath.get(name) : undefined;
        return match ? { id: match.restored.id, title: match.restored.title } : null;
      },
      file(target, wiki) {
        const name = resolve(target, wiki);
        const candidates = name && files.get(name);
        const file = candidates ? (candidates.find(({ pageId }) => pageId === restored.id) ?? candidates[0]) : undefined;
        return file ? { url: `/api/attachments/${file.id}`, name: file.filename, size: file.size, mimeType: file.mimeType } : null;
      },
    },
  });
  const expectedPages: string[] = [];
  const expectedFiles: string[] = [];
  const actualPages: string[] = [];
  const actualFiles = new Set<string>();
  const expectedText = readBody(text, (id, isPage) => (isPage ? expectedPages : expectedFiles).push(id));
  const actualText = readBody(body, (id, isPage) => {
    check(isPage ? rows.has(id) : fileIds.has(id));
    if (isPage) actualPages.push(id);
    else actualFiles.add(id);
  });
  check(actualText === expectedText && isDeepStrictEqual(actualPages, expectedPages) && expectedFiles.every((id) => actualFiles.has(id)));
}

/** Read the committed SQLite rows and stored originals independently of the importer's completion counters. */
export async function verifyRestoreProjection(
  db: Db,
  dataDir: string,
  job: FileImportServerJob,
  archive: ScopedBackupArchive,
  projection: RestoreProjection,
  sourceIds: Set<string>,
  destinationIds: Set<string>,
  authorize: () => void,
) {
  const actual = db
    .select()
    .from(pages)
    .where(eq(pages.workspaceId, job.workspaceId))
    .all()
    .filter(({ id }) => !destinationIds.has(id));
  const byPath = matches(db, projection, archive, actual, job);
  const rows = new Set(actual.map(({ id }) => id));
  for (const id of rows) destinationIds.add(id);
  for (const { sourceId } of projection.pages.values()) if (sourceId) sourceIds.add(sourceId);
  const originals = [...projection.originals.entries()];
  const byName = new Map<string, typeof originals>();
  for (const original of originals) {
    const name = original[1].filename;
    const sameName = byName.get(name) ?? [];
    sameName.push(original);
    byName.set(name, sameName);
  }
  const files = new Map<string, Attachment[]>();
  const fileIds = new Set<string>();
  const actualFiles = db
    .select({ attachment: attachments })
    .from(attachments)
    .innerJoin(pages, eq(attachments.pageId, pages.id))
    .where(eq(pages.workspaceId, job.workspaceId))
    .all()
    .map(({ attachment }) => attachment)
    .filter(({ pageId }) => rows.has(pageId));
  const legacy = archive.format === "markdown";
  for (const file of actualFiles) {
    authorize();
    check(storageId.test(file.id) && !destinationIds.has(file.id));
    const digest = await readDiskFile(path.join(uploadsDir(dataDir), file.id));
    check(digest.bytes === file.size && ((legacy && !file.sha256) || file.sha256 === digest.sha256));
    // Typed archives retain an explicit owner and MIME type. Legacy copies are identified by their UUID-prefixed name.
    const primaryId = legacy
      ? undefined
      : db.select({ id: filePageBodies.attachmentId }).from(filePageBodies).where(eq(filePageBodies.pageId, file.pageId)).get()?.id;
    const hit = byName
      .get(file.filename)
      ?.find(
        ([name, value]) =>
          value.bytes === digest.bytes &&
          value.sha256 === digest.sha256 &&
          (legacy ||
            (!files.has(name) &&
              byPath.get(value.owner)?.restored.id === file.pageId &&
              value.mimeType === file.mimeType &&
              !!value.primary === (primaryId === file.id))),
      );
    check(hit);
    const key = legacy ? lookupKey(hit[0]) : hit[0];
    const matches = files.get(key) ?? [];
    check(legacy || matches.length === 0);
    matches.push(file);
    files.set(key, matches);
    fileIds.add(file.id);
    destinationIds.add(file.id);
  }
  check(files.size === originals.length && actualFiles.length === job.report.files);
  for (const [, file] of originals) sourceIds.add(file.id);
  const links = legacy ? new Map([...byPath].map(([name, value]) => [lookupKey(name), value])) : byPath;
  for (const match of byPath.values()) {
    authorize();
    if (match.projected.surface) verifyDrawing(db, match.restored, match.projected.surface);
    if (match.projected.markdown !== undefined) verifyDocument(match, links, files, rows, fileIds, legacy);
  }
}
