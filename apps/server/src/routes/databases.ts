import { createHash, randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  createDatabaseInput,
  createPropertyInput,
  createRowInput,
  updateRowInput,
  placeRowInput,
  placeOf,
  savePropertyInput,
  updateViewInput,
  newViewInput,
  atLeast,
  type DatabaseSummary,
  applyView,
  needsPage,
  BLOCKED_FILTER_ID,
  dependencyProps,
  PAGE_TYPE_FILTER_ID,
  viewFilterSchema,
  viewSortSchema,
  viewOwnerSchema,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type ViewOwner,
} from "@nibloft/shared";
import { presentationInput, presentationPreviewInput, type PresentationState } from "@nibloft/shared/presentation";
import { setStructureInput } from "@nibloft/shared/link-kinds";
import { numberBySchema, setPropertyMeaningInput } from "@nibloft/shared/property-meanings";
import { setTaskColumnsInput } from "@nibloft/shared/task-columns";
import { wishedKeysInput, type KeyImportPreview, type RefusedKey } from "@nibloft/shared/row-keys";
import { and, eq, inArray, isNull, max } from "drizzle-orm";
import { databaseProperties, pages } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { accessColumnOf, CAN_CREATE_ROOT_PAGES, pageReader, partsOf, requirePageRole, requireWorkspaceRole } from "../permissions.js";
import { byRowid, nextPosition, treeKinds } from "../pages.js";
import { assertDocumentCreation, assertMayHaveChildren, assertPageTypeUnspecified } from "../page-types.js";
import { createOfflineSurfaceRow, dispatchSurfaceRowCreation, offlineSurfaceCreate } from "../surface-creation.js";
import { settleKeys } from "../item-keys.js";
import { rowIdOfKey } from "../key-lookup.js";
import { parseItemKey } from "@nibloft/shared/row-keys";
import { recheckRequest } from "../request-credentials.js";
import { commitFileCellUploads, isFileCellCommit, prepareFileCellUpload } from "../file-cell-uploads.js";
import { duplicateRow } from "../row-duplication.js";
import { placeRow } from "../row-order.js";
import { prependInitialContent, writeInitialContent, type ProseMirrorNode } from "../collab.js";
import { showEarlierHistory } from "../access-columns.js";
import { recordAgentVersion } from "../history.js";
import { withPageLinks } from "../item-links.js";
import { markdownBody, parseMarkdown } from "../markdown-in.js";
import {
  collectPeople,
  createDatabase,
  enrichRows,
  InvalidDatabaseCell,
  listProperties,
  listRowPages,
  listsOfOwnedRows,
  findView,
  findRows,
  findRowTemplate,
  loadDatabase,
  loadDecided,
  listViews,
  syncTwin,
  syncTwinsOfNewRows,
  toRow,
  canReadAs,
  type CanRead,
  columnsAsSent,
  optionValueById,
  readableColumns,
  readableGroups,
  withProjects,
  databaseVersion,
  needsPageError,
  ordersByFormulas,
} from "../databases.js";
import type { DbLike } from "../db/index.js";
import { databaseCsv, databaseJson, exportRows, safeName } from "../export.js";
import { rowLinks, rowRights, rowWebLinks, savedRow, TABLE_WITHOUT } from "../database-reads.js";
import { formulasWithheld, requireFormulas, turnNow } from "../formula-turns.js";
import { IMPORT_MAX_ROWS, parseCsvLines, planImport, preparePageInsert, type ImportPlan } from "../import.js";
import { offersOfView, t } from "@nibloft/shared";
import { fromAutomation, rowSnapshot } from "../automations.js";
import { requirePluginRequestDescendants } from "../plugin-policy.js";
import { assertUnlocked } from "../locks.js";
import { dispatchStandardRowCreation, standardRowTemplate, withStandardRowCreation } from "../standard-row-creation.js";
import {
  findProperty,
  checkPlace,
  requireDatabase,
  requireRow,
  prepareRowEdit,
  writeRowEdit,
} from "../row-creation.js";
import { choosablePeople } from "../person-cells.js";
import { assertLifecycleOfRow, canWriteRelation, cellLimits } from "../row-rights.js";
import { creationReceipt, declaredPageType, findCreation, readCreationKey, recordCreation } from "../page-creation.js";
import { readRow } from "../narrowing.js";
import { relationGroups } from "../relation-groups.js";
import { publishedViewIds } from "../public-views.js";
import { loadPart, openedDatabase, partVersion, readPart, sectionPlace, viewInSection, viewOfPart, type PartPlace, type ReadPart } from "../database-part.js";
import { watchedAmong } from "../view-watching.js";
import { databasesShownIn, opensPart, presentationFor, previewPresentation, readPresentation, savePresentation, shownInSection, type ShownView } from "../presentations.js";
import { setStructure } from "../link-kinds.js";
import { previewNumbering } from "../numbering.js";
import { setPropertyMeaning, setTaskColumns } from "../property-meanings.js";
import { checkKeys, keysRefused, requireKeyWishes, reserveKeys } from "../wished-keys.js";
import { checkRoleLinks } from "../subitems.js";
import { mobileRowTemplateReceipt } from "../mobile/parity/content-admin/templates.js";
import {
  createDatabaseProperty,
  createDatabaseView,
  deleteDatabaseProperty,
  deleteDatabaseView,
  mayEditViews,
  updateDatabaseProperty,
  updateDatabaseView,
} from "../database-mutations.js";
import { contentBudget, contentWrite } from "../mobile/parity/content-admin/requests.js";
import { checkDatabaseExport, mobileExport } from "../mobile/parity/content-admin/interchange.js";
import { copying, importing, requestChange } from "../change-context.js";
import { recordChanges } from "../row-changes.js";

/** Content-Disposition header of a download, with a non-ASCII-safe file name. */
export function attachmentHeader(filename: string) {
  return `attachment; filename="${filename.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const groupsInput = z.object({
  /** The id of a relation column, or its name. */
  property: z.string().min(1).max(200),
  viewId: z.string().min(1).max(100).optional(),
  cursor: z.coerce.number().int().min(0).default(0),
  page: z.string().min(1).max(100).optional(),
  section: z.string().min(1).max(100).optional(),
});
/** Asked for a section on the page of a row (`page` and `section`). */
const sectionInput = z.object({ page: z.string().min(1).max(100), section: z.string().min(1).max(100) });

const queryInput = z.object({
  viewId: z.string().min(1).optional(),
  filters: z
    .array(viewFilterSchema.safeExtend({ propertyId: z.string().min(1).max(200) }))
    .max(50)
    .optional(),
  filterMode: z.enum(["and", "or"]).optional(),
  sorts: z
    .array(viewSortSchema.extend({ propertyId: z.string().min(1).max(200) }))
    .max(20)
    .optional(),
  limit: z.number().int().min(1).max(1000).default(100),
  cursor: z.string().regex(/^\d+$/).optional(),
});

export const databaseRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  /** Where somebody is shown their part of a database: in a linked view or a section, with what is stored for it. */
  const placeOfPart = (
    userId: string,
    databaseId: string,
    { owner, place, shown }: { owner?: ViewOwner; place?: z.infer<typeof sectionInput>; shown?: ShownView },
  ): PartPlace => {
    if (place && shown)
      return {
        ...sectionPlace(place.page, shown),
        linked: {
          pageId: place.page,
          blockId: place.section,
          // One of the database's own isn't there for them: nothing says that there is one.
          canEditViews: !!shown.owner && mayEditViews(db, userId, databaseId, shown.owner),
          section: { shared: false, ...(shown.section.within && { within: shown.section.within }) },
        },
      };
    if (!owner) return {};
    // Never made on first sight, as for a reader of the whole: opening a page stores nothing.
    return { page: owner.pageId, views: listViews(db, databaseId, owner), linked: { ...owner, canEditViews: mayEditViews(db, userId, databaseId, owner) } };
  };

  // Where a route takes a row of this database, its key does too (WEB-12). One that names no row this person may read
  // stays as it is: a row that doesn't exist. Devices name rows by their ids.
  app.addHook("preHandler", async (req) => {
    const params = req.params as { id?: string; rowId?: string };
    if (!req.user || req.mobilePrincipal || !params.id || !params.rowId || !parseItemKey(params.rowId)) return;
    params.rowId = rowIdOfKey(db, req.user.id, params.id, params.rowId) ?? params.rowId;
  });

  // Databases the user can link to from a relation.
  // `partial`: also those of which somebody has only the items of some projects, with the projects they may make items in.
  app.get<{ Querystring: { partial?: string } }>("/", async (req) => {
    const user = requireUser(req);
    const list: DatabaseSummary[] = db
      .select({
        id: pages.id,
        title: pages.title,
        icon: pages.icon,
        workspaceId: pages.workspaceId,
      })
      .from(pages)
      .where(and(treeKinds, eq(pages.kind, "database"), isNull(pages.deletedAt)))
      .orderBy(byRowid)
      .all();
    const canRead = pageReader(db, user.id, list.map((d) => d.id));
    const parts = req.query.partial === "1" ? partsOf(db, user.id) : new Map<string, never>();
    return {
      databases: list.flatMap((d) => {
        if (canRead(d.id)) return [d];
        const part = parts.get(d.id);
        return part ? [{ ...d, partial: true as const, createIn: [...part.createIn] }] : [];
      }),
    };
  });

  app.post("/", async (req) => {
    const user = requireUser(req);
    const input = parseBody(createDatabaseInput, req.body);
    if (input.parentId) {
      const { page: parent } = requirePageRole(db, user.id, input.parentId, "editor");
      if (parent.workspaceId !== input.workspaceId) throw notFound();
      assertMayHaveChildren(parent);
      if (parent.kind === "database") throw new HttpError(400, "database_parent", t("error.databaseInDatabase"));
    } else {
      requireWorkspaceRole(db, user.id, input.workspaceId, CAN_CREATE_ROOT_PAGES);
    }
    assertPageTypeUnspecified(req.body);
    const id = createDatabase(db, {
      ...input,
      position: nextPosition(db, input.workspaceId, input.parentId),
      userId: user.id,
    });
    const database = await app.reads.member(
      req,
      (userId) => requireDatabase(db, userId, id, "viewer"),
      ({ page, role }, userId) => loadDatabase(db, page, role, canReadAs(db, userId)),
      { without: TABLE_WITHOUT, always: true },
    );
    return { database };
  });

  // `page` and `block`: shown in a linked view, with that block's own views. `page` and `section`: on the page of a row, as a section
  // of its layout, with the view that shows. Whoever has only a part of the database gets that part (database-part.ts).
  app.get<{ Params: { id: string }; Querystring: { page?: string; block?: string; section?: string } }>("/:id", async (req, reply) => {
    requireUser(req);
    const owner = req.query.page && req.query.block ? parseBody(viewOwnerSchema, { pageId: req.query.page, blockId: req.query.block }) : undefined;
    const place = req.query.page && req.query.section ? parseBody(sectionInput, req.query) : undefined;
    const { version, database, presentation } = await app.reads.member(
      req,
      (userId) => ({
        opened: openedDatabase(db, userId, req.params.id),
        host: owner && requirePageRole(db, userId, owner.pageId, "viewer"),
        shown: place && shownInSection(db, userId, req.params.id, place, opensPart(db, userId)),
      }),
      ({ opened, host, shown }, userId): { version?: string; database?: DatabaseData; presentation?: PresentationState } => {
        if (opened.kind === "part") {
          const part = readPart(db, userId, opened);
          const at = placeOfPart(userId, req.params.id, { owner: host && owner, place, shown });
          const version = partVersion(part, at);
          if (req.headers["if-none-match"] === version) return { version };
          const { data } = loadPart(part, at);
          // How the pages of its rows are arranged depends on the row, and is asked with it.
          return { version: formulasWithheld() === "long" ? undefined : version, database: data };
        }
        const { page, role } = opened;
        const canRead = canReadAs(db, userId);
        const linked: DatabaseData["linked"] =
          place && shown
            ? {
                pageId: place.page,
                blockId: place.section,
                canEditViews: mayEditViews(db, userId, page.id, shown.owner),
                section: { shared: !shown.owner, ...(shown.section.within && { within: shown.section.within }) },
              }
            : owner && host && { ...owner, canEditViews: (atLeast(role, "editor") || atLeast(host.role, "editor")) && !host.page.locked };
        const views = shown && (shown.view ? [shown.view] : []);
        // The app asks again now and then: answered "not modified" in a few queries while nothing changed.
        let version = databaseVersion(db, page, role, canRead);
        if (linked) version = `${version.slice(0, -1)}:${createHash("sha1").update(JSON.stringify([linked, shown?.view?.id])).digest("base64url").slice(0, 10)}"`;
        // Whoever may change the views is told which ones a public link shows.
        const publicViews = (atLeast(role, "editor") || linked?.canEditViews ? publishedViewIds(db, page.id, shown ? null : linked) : []).filter(
          (id) => !views || views.some((view) => view.id === id),
        );
        if (publicViews.length) version = `${version.slice(0, -1)}:${createHash("sha1").update(publicViews.join()).digest("base64url").slice(0, 10)}"`;
        const watchedViews = watchedAmong(db, userId, (views ?? listViews(db, page.id, linked || null)).map((view) => view.id));
        if (watchedViews.length) version = `${version.slice(0, -1)}:${createHash("sha1").update(`watched ${watchedViews.join()}`).digest("base64url").slice(0, 10)}"`;
        // Sent along, so that the first row opened from a table doesn't wait for another request.
        const presentation = presentationFor(db, userId, page.id, null, undefined, opensPart(db, userId));
        if (presentation.version) version = `${version.slice(0, -1)}:${presentation.version}"`;
        // Which sections they get also depends on what they can open.
        const sections = databasesShownIn(presentation.document);
        if (sections.length) version = `${version.slice(0, -1)}:${createHash("sha1").update(sections.join()).digest("base64url").slice(0, 10)}"`;
        // The rows they may change, of a database they may only read.
        const scope = atLeast(role, "editor") ? null : accessColumnOf(db, page.id);
        const more = scope ? opened.more : null;
        // And where they may make one.
        const making = scope && opened.createIn !== "anywhere" && opened.createIn.size ? { createIn: [...opened.createIn], accessPropertyId: scope } : null;
        if (making) version = `${version.slice(0, -1)}:${createHash("sha1").update(JSON.stringify(making)).digest("base64url").slice(0, 10)}"`;
        if (more?.size) version = `${version.slice(0, -1)}:${createHash("sha1").update(JSON.stringify([...more].sort())).digest("base64url").slice(0, 10)}"`;
        if (req.headers["if-none-match"] === version) return { version };
        const database = { ...loadDatabase(db, page, role, canRead, linked, undefined, views), ...(publicViews.length && { publicViews }), ...(watchedViews.length && { watchedViews }), ...making };
        if (making) database.templates = withProjects(db, database.templates, making.accessPropertyId);
        if (more?.size) {
          for (const row of database.rows) if (more.has(row.id)) row.role = more.get(row.id);
          if (database.rows.some(({ role }) => role && atLeast(role, "editor"))) Object.assign(database, cellLimits(db, userId, page.id, database.properties));
        }
        // Formulas that took too long this time may not the next: the answer isn't one to keep.
        return { version: formulasWithheld() === "long" ? undefined : version, database, presentation };
      },
      { without: TABLE_WITHOUT },
    );
    reply.header("cache-control", "private, no-cache");
    if (version) reply.header("etag", version);
    return database ? { database, presentation } : reply.code(304).send();
  });

  /** What a query looks through: all rows of the database, or those of somebody's part of it. */
  const rowsOfAll = (databaseId: string, properties: DatabaseProperty[], canRead: CanRead) => {
    const rows = listRowPages(db, databaseId).map((r) => toRow(r, properties));
    const { related, rollupTargets, undecided } = enrichRows(db, properties, rows, canRead);
    return { rows, related, rollupTargets, undecided, people: collectPeople(db, properties, rows, rollupTargets), columns: null };
  };
  const rowsOfPart = (part: ReadPart) => {
    const { data, undecided } = loadPart(part);
    const { rows, related, rollupTargets, people, properties } = data;
    return { rows, related, rollupTargets, undecided, people, columns: properties };
  };

  // Rows filtered and sorted (by a view's settings, or by the ones given), a page at a time. For the API.
  app.post<{ Params: { id: string } }>("/:id/query", async (req) => {
    requireUser(req);
    const input = parseBody(queryInput, req.body ?? {});
    return app.reads.member(
      req,
      (userId) => openedDatabase(db, userId, req.params.id),
      (opened, userId) => {
        const { page } = opened;
        const canRead = canReadAs(db, userId);
        const part = opened.kind === "part" ? readPart(db, userId, opened, canRead) : null;
        const properties = part?.properties ?? listProperties(db, page.id);
        const found = input.viewId ? (part ? viewOfPart(part, input.viewId) : findView(db, userId, page.id, input.viewId)) : undefined;
        if (input.viewId && !found) throw notFound();
        const view = found?.view;
        const idOf = (key: string) => {
          const prop = findProperty(properties, key);
          if (!prop) throw new HttpError(400, "unknown_property", t("error.unknownColumnName", { name: key }));
          return prop.id;
        };
        const sent = part ? properties : readableColumns(db, page.id, properties, canRead);
        // Of options with the same name, the one offered for what the other filters ask for is meant.
        const offers = offersOfView(
          { properties, rows: [], me: userId, page: found?.page },
          { filters: input.filters?.map((f) => ({ ...f, propertyId: findProperty(properties, f.propertyId)?.id ?? f.propertyId })), filterMode: input.filterMode },
        );
        // Options may be named too ("Done" for its id).
        const filters =
          input.filters?.map((f) => {
            // "Is blocked" is there with dependencies only: else it is refused like an unknown column.
            if (f.propertyId === PAGE_TYPE_FILTER_ID || (f.propertyId === BLOCKED_FILTER_ID && dependencyProps(properties))) return f;
            const propertyId = idOf(f.propertyId);
            const prop = sent.find((p) => p.id === propertyId)!;
            const multi = prop.type === "multi_select";
            const named = typeof f.value === "string" ? optionValueById(prop, multi ? [f.value] : f.value, offers) : f.value;
            const value = multi && Array.isArray(named) ? named[0] : named;
            return { ...f, propertyId, value: value as typeof f.value };
          }) ?? view?.config.filters;
        const config = {
          filters,
          filterMode: input.filterMode ?? view?.config.filterMode,
          // Filters sent with the query replace the view's, chips included.
          simpleFilters: input.filters ? undefined : view?.config.simpleFilters,
          sorts: input.sorts?.map((s) => ({ ...s, propertyId: idOf(s.propertyId) })) ?? view?.config.sorts,
        };
        // "This page" is the one the view lies on, never one the request names.
        if (!found?.page && needsPage(config)) throw needsPageError();
        const { rows: all, related, rollupTargets, undecided, people, columns } = part ? rowsOfPart(part) : rowsOfAll(page.id, properties, canRead);
        if (ordersByFormulas(properties, rollupTargets, config)) requireFormulas();
        const rows = applyView(
          { properties, rows: all, people, related, rollupTargets, me: userId, page: found?.page, undecided },
          config,
          new Date(turnNow()),
        );
        const start = Number(input.cursor ?? 0);
        const slice = rows.slice(start, start + input.limit);
        const next = start + input.limit < rows.length ? String(start + input.limit) : null;
        return { properties: columns ?? sent, rows: slice, total: rows.length, nextCursor: next, people, related };
      },
      { without: ["text"] },
    );
  });

  // --- Columns ---

  app.get<{ Params: { id: string } }>("/:id/properties", async (req) => {
    const user = requireUser(req);
    const { page } = requireDatabase(db, user.id, req.params.id, "viewer");
    return { title: page.title, properties: columnsAsSent(db, user.id, page.id) };
  });

  app.post<{ Params: { id: string } }>("/:id/properties", async (req) => {
    const user = requireUser(req);
    const input = parseBody(createPropertyInput, req.body);
    // A new ID column numbers the rows that are there.
    return recordChanges(db, requestChange(req), () =>
      createDatabaseProperty(db, user.id, req.params.id, randomUUID(), input, (plugin, type) => app.plugins.propertyType(plugin, type)),
    );
  });

  app.patch<{ Params: { id: string; propId: string } }>("/:id/properties/:propId", async (req) => {
    const user = requireUser(req);
    const { optionsBefore, ...input } = parseBody(savePropertyInput, req.body);
    // A new type or fewer options rewrite cells: in the change record, the person and the way they did it.
    return recordChanges(db, requestChange(req), () => updateDatabaseProperty(db, user.id, req.params.id, req.params.propId, input, optionsBefore));
  });

  // What a column means for Nibloft and "one entry only": the rows there are get checked first.
  app.put<{ Params: { id: string; propId: string } }>("/:id/properties/:propId/meaning", async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(setPropertyMeaningInput, req.body);
    // The iPad app sends here what needs the server's answer at once, "Number per project": with a key, as a write of its content.
    return contentWrite(
      req,
      reply,
      (tx) => recordChanges(tx, requestChange(req), () => setPropertyMeaning(tx, user.id, req.params.id, req.params.propId, input)),
      (tx) => void requireDatabase(tx, user.id, req.params.id, "editor", { structure: true }),
    );
  });

  // "Number per project" of an ID column: what it gives, or would give with other settings.
  app.get<{ Params: { id: string; propId: string } }>("/:id/properties/:propId/numbering", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
    const { asked } = parseBody(z.object({ asked: numberBySchema.optional() }), { asked: Object.keys(req.query as object).length ? req.query : undefined });
    return previewNumbering(db, user.id, req.params.id, req.params.propId, asked);
  });

  app.delete<{ Params: { id: string; propId: string } }>("/:id/properties/:propId", async (req) => {
    const user = requireUser(req);
    return recordChanges(db, requestChange(req), () => deleteDatabaseProperty(db, user.id, req.params.id, req.params.propId));
  });

  // Kinds of links between the rows: sub-items, dependencies, duplicates, related. Switched on or off, or made from a column that is there.
  app.put<{ Params: { id: string } }>("/:id/structure", async (req) => {
    const user = requireUser(req);
    const input = parseBody(setStructureInput, req.body);
    requireDatabase(db, user.id, req.params.id, "editor", { structure: true });
    recordChanges(db, requestChange(req), () => setStructure(db, user.id, req.params.id, input));
    return { properties: columnsAsSent(db, user.id, req.params.id) };
  });

  // A task list: which columns are the status, who is responsible and when it is due. All three at once, or none any more.
  app.put<{ Params: { id: string } }>("/:id/task-columns", async (req) => {
    const user = requireUser(req);
    const input = parseBody(setTaskColumnsInput, req.body);
    return recordChanges(db, requestChange(req), () => setTaskColumns(db, user.id, req.params.id, input));
  });

  // --- Rows ---

  app.post<{ Params: { id: string } }>("/:id/rows", createDatabaseRow);

  // Rows to choose from by their title or key, some at a time: never all of a large database. For a filter on exactly these
  // rows, or for a relation cell (`row`, `column`): then without those it has, and as links show them, with their status.
  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>("/:id/rows/search", async (req, reply) => {
    const user = requireUser(req);
    const id = z.string().min(1).max(64).optional();
    const { q, row, column } = parseBody(z.object({ q: z.string().max(500).default(""), row: id, column: id }), req.query);
    const found = findRows(db, user.id, req.params.id, q, row && column ? { rowId: row, propertyId: column } : undefined);
    if (!found) throw notFound();
    // Each text typed would else stay in the browser's offline copy.
    reply.header("cache-control", "private, no-store");
    return found;
  });

  // The rows a relation can be grouped by, those without a card too: some at a time, never the whole related database.
  app.get<{ Params: { id: string } }>("/:id/groups", async (req) => {
    requireUser(req);
    const input = parseBody(groupsInput, req.query);
    return app.reads.member(
      req,
      (userId) => openedDatabase(db, userId, req.params.id),
      (access, userId) => {
        const { page, section } = input;
        const shown = page && section ? shownInSection(db, userId, req.params.id, { page, section }, opensPart(db, userId)) : undefined;
        return relationGroups(db, userId, req.params.id, access, input, shown, access.kind === "part" ? readPart(db, userId, access) : undefined);
      },
      { without: ["text"] },
    );
  });

  // --- Row templates ---

  // A new, empty template; it is then edited like a row.
  app.post<{ Params: { id: string } }>("/:id/templates", async (req, reply) => {
    const user = requireUser(req);
    const guard = (tx: DbLike) => requireDatabase(tx, user.id, req.params.id, "editor", { structure: true });
    return contentWrite(
      req,
      reply,
      (tx) => {
        const { page: database } = guard(tx);
        assertDocumentCreation(tx, req.body);
        const id = randomUUID();
        tx.insert(pages)
          .values({ id, kind: "row", template: true, workspaceId: database.workspaceId, parentId: database.id, title: "", props: {}, createdBy: user.id })
          .run();
        return { template: { id, title: "", icon: null } };
      },
      guard,
    );
  });

  app.put<{ Params: { id: string } }>("/:id/default-template", async (req, reply) => {
    const user = requireUser(req);
    const { templateId } = parseBody(z.object({ templateId: z.string().min(1).nullable() }), req.body);
    const guard = (tx: DbLike) => requireDatabase(tx, user.id, req.params.id, "editor", { structure: true });
    return contentWrite(
      req,
      reply,
      (tx) => {
        guard(tx);
        if (templateId && !findRowTemplate(tx, req.params.id, templateId)) throw notFound();
        tx.update(pages).set({ defaultTemplateId: templateId }).where(eq(pages.id, req.params.id)).run();
        return { ok: true };
      },
      guard,
    );
  });

  // How the pages of the rows are arranged. `row`: for somebody who may read that row and not the database.
  app.get<{ Params: { id: string }; Querystring: { row?: string } }>("/:id/presentation", async (req) => {
    const { row } = req.query;
    const { id } = requireUser(req);
    return readPresentation(db, id, req.params.id, typeof row === "string" ? row : undefined, opensPart(db, id));
  });

  app.put<{ Params: { id: string } }>("/:id/presentation", async (req) => {
    const user = requireUser(req);
    const input = parseBody(presentationInput, req.body);
    return db.transaction((tx) => savePresentation(tx, user.id, req.params.id, input, opensPart(tx, user.id)), { behavior: "immediate" });
  });

  // What saving it would do to the views: changes nothing.
  app.post<{ Params: { id: string } }>("/:id/presentation/preview", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
    return previewPresentation(db, user.id, req.params.id, parseBody(presentationPreviewInput, req.body).document, req.mobilePrincipal ? undefined : opensPart(db, user.id));
  });

  app.get<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId", async (req) =>
    app.reads.member(
      req,
      // Reading a row only needs access to the row (it may have been shared on its own).
      (userId) => requireRow(db, userId, req.params.id, req.params.rowId, "viewer"),
      ({ role }, userId) => {
        const canRead = canReadAs(db, userId);
        const read = readRow(db, userId, req.params.id, req.params.rowId, role, canRead);
        return { ...read, ...rowLinks(req, userId, req.params.id, read, canRead), ...rowWebLinks(req, req.params.rowId), ...rowRights(req, userId, req.params.id, read.properties, role), role };
      },
      { without: TABLE_WITHOUT },
    ),
  );

  app.patch<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId", async (req) => {
    const user = requireUser(req);
    if (req.isMultipart()) return prepareFileCellUpload(req);
    if (isFileCellCommit(req.body)) {
      const change = await commitFileCellUploads(req);
      if (change) {
        app.extractor.wake();
        const { before, after, operationId } = change;
        if (before && after && !fromAutomation(req))
          await app.automations.rowChanged({ databaseId: req.params.id, rowId: req.params.rowId, before, after, operationId });
      }
      return { ...(await savedRow(req, req.params.id, req.params.rowId)), fileUploadsCommitted: true };
    }
    const input = parseBody(updateRowInput, req.body);
    const { page: row } = requireRow(db, user.id, req.params.id, req.params.rowId, "editor");
    assertPageTypeUnspecified(req.body);
    const asked = placeOf(input);
    const place = asked && checkPlace(db, user.id, req.params.id, req.params.rowId, asked);
    if (asked && !Object.keys(input.values).length && input.title === undefined) {
      // Its place alone: nothing of the row itself changes.
      if (place) db.transaction((tx) => placeRow(tx, req.params.id, req.params.rowId, place));
      return savedRow(req, req.params.id, req.params.rowId);
    }
    // A row locked on its own keeps its cells too.
    assertUnlocked(row);
    const edit = prepareRowEdit(db, user.id, req.params.id, req.params.rowId, input);
    const snapshot = rowSnapshot(db, req.params.id, req.params.rowId);
    const change = requestChange(req);
    const write = () =>
      recordChanges(db, change, () => {
        writeRowEdit(db, user.id, req.params.id, req.params.rowId, edit);
        if (place) placeRow(db, req.params.id, req.params.rowId, place);
      });
    // Through a relation, a rollup or formula of another row may read this cell (sub-items adding up in their parent),
    // and the answer holds this row alone.
    const has = (...types: string[]) => edit.properties.some((p) => types.includes(p.type));
    // A row given to this one can leave another row of this database.
    const lists = edit.properties.filter((p) => p.id in edit.values && p.config.databaseId !== req.params.id);
    // Nor does it hold the order of the rows.
    if (place || (has("relation") && has("rollup", "formula")) || listsOfOwnedRows(db, lists).length) write();
    else app.liveEvents.answeredTo(req, req.params.id, write);
    const after = rowSnapshot(db, req.params.id, req.params.rowId);
    if (snapshot && after && !fromAutomation(req))
      await app.automations.rowChanged({
        databaseId: req.params.id,
        rowId: req.params.rowId,
        before: snapshot,
        after,
        operationId: change.operationId,
      });
    return savedRow(req, req.params.id, req.params.rowId);
  });

  // Copies a row (cells, content, subpages, files) right after the original.
  app.post<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId/duplicate", async (req) => {
    const user = requireUser(req);
    const id = await duplicateRow(db, app.collab, app.config.dataDir, copying(requestChange(req)), user.id, req.params.id, req.params.rowId, {
      onFilesCopied: app.extractor.wake,
    });
    if (!fromAutomation(req)) {
      const after = rowSnapshot(db, req.params.id, id);
      if (after) await app.automations.rowChanged({ databaseId: req.params.id, rowId: id, before: null, after });
    }
    return savedRow(req, req.params.id, id);
  });

  // Whom somebody can name in a person cell of this row: those of their directory who can read it.
  app.get<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId/people", async (req) => {
    const user = requireUser(req);
    requireRow(db, user.id, req.params.id, req.params.rowId, "editor");
    return { people: choosablePeople(db, user, req.params.id, req.params.rowId) };
  });

  // People who have only the project of this item see its past from when it came there. From now on, all of it.
  app.put<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId/earlier-history", async (req) => {
    const user = requireUser(req);
    db.transaction((tx) => showEarlierHistory(tx, user.id, req.params.id, req.params.rowId));
    return { ok: true };
  });

  // Changes the manual order of the rows (used by views without a sort).
  app.post<{ Params: { id: string; rowId: string } }>("/:id/rows/:rowId/move", async (req) => {
    const user = requireUser(req);
    const asked = placeOf(parseBody(placeRowInput, req.body))!;
    requireRow(db, user.id, req.params.id, req.params.rowId, "editor");
    const place = checkPlace(db, user.id, req.params.id, req.params.rowId, asked);
    if (place) db.transaction((tx) => placeRow(tx, req.params.id, req.params.rowId, place));
    return { ok: true };
  });

  // Moves rows to the trash (they can be restored from there like any page).
  app.post<{ Params: { id: string } }>("/:id/rows/delete", async (req) => {
    const user = requireUser(req);
    const { ids } = parseBody(z.object({ ids: z.array(z.string()).min(1).max(1000) }), req.body);
    for (const id of ids) {
      assertLifecycleOfRow(db, user.id, requireRow(db, user.id, req.params.id, id, "editor").page);
      requirePluginRequestDescendants(db, id);
    }
    recordChanges(db, requestChange(req), () =>
      db
        .update(pages)
        .set({ deletedAt: new Date(), deletedBy: user.id })
        .where(and(inArray(pages.id, ids), eq(pages.parentId, req.params.id)))
        .run(),
    );
    // Rows in the trash can't be edited any more: their open editors are cut off.
    app.collab.closePages(ids);
    return { ok: true };
  });

  // --- Views ---

  app.patch<{ Params: { id: string; viewId: string } }>("/:id/views/:viewId", async (req) => {
    const user = requireUser(req);
    const input = parseBody(updateViewInput, req.body);
    return updateDatabaseView(db, user.id, req.params.id, req.params.viewId, input);
  });

  app.post<{ Params: { id: string } }>("/:id/views", async (req) => {
    const user = requireUser(req);
    const input = parseBody(newViewInput, req.body);
    return createDatabaseView(db, user.id, req.params.id, randomUUID(), input);
  });

  app.delete<{ Params: { id: string; viewId: string } }>("/:id/views/:viewId", async (req) => {
    const user = requireUser(req);
    return deleteDatabaseView(db, user.id, req.params.id, req.params.viewId);
  });

  // --- Export / import ---

  const wholeDatabase = (userId: string, databaseId: string) => {
    const { page, role } = requireDatabase(db, userId, databaseId, "viewer");
    return { kind: "whole" as const, page, role };
  };

  /** The rows of somebody's part of a database, as a view on a page they can read shows them. `page` and `block` without a view: as the page shows it before one is stored. */
  const exportOfPart = (part: ReadPart, { viewId, page, block }: { viewId?: string; page?: string; block?: string }, place?: z.infer<typeof sectionInput>) => {
    const { userId, databaseId } = part;
    const shown = place && shownInSection(db, userId, databaseId, place, opensPart(db, userId));
    const host = !shown && !viewId && page && block ? requirePageRole(db, userId, page, "viewer").page.id : null;
    const named = viewId ? (shown ? { view: viewInSection(part, viewId, shown), page: place.page } : viewOfPart(part, viewId)) : null;
    const at = named?.page ?? place?.page ?? host;
    const { data, undecided } = loadPart(part, {
      ...(at && { page: at }),
      ...(named && { views: [named.view] }),
      ...(place && shown && { linked: placeOfPart(userId, databaseId, { place, shown }).linked }),
    });
    const [view] = data.views;
    if (ordersByFormulas(data.properties, data.rollupTargets, view!.config)) requireFormulas();
    return { data, rows: applyView({ ...data, me: userId, page: at, within: shown?.section.within, undecided }, view!.config, new Date(turnNow())) };
  };

  app.get<{ Params: { id: string }; Querystring: { viewId?: string; format?: string; sep?: string; page?: string; section?: string; block?: string } }>("/:id/export", async (req, reply) => {
    requireUser(req);
    // From a section on the page of a row: the rows it shows there.
    const place = req.query.page && req.query.section ? parseBody(sectionInput, req.query) : undefined;
    const mobile = mobileExport(req, reply);
    const { data, rows } = await app.reads.member(
      req,
      // A device has no copy of a part yet, and exports none.
      (userId) => (mobile ? wholeDatabase(userId, req.params.id) : openedDatabase(db, userId, req.params.id)),
      (opened, userId) => {
        const { page } = opened;
        if (mobile) checkDatabaseExport(db, page.id);
        if (opened.kind === "part") return exportOfPart(readPart(db, userId, opened), req.query, place);
        const { data, undecided } = loadDecided(db, page, opened.role, canReadAs(db, userId));
        // A linked view's view is exported as well. A view that isn't there, or that one can't read, is not found.
        let owner: string | null = null;
        const shown = place && shownInSection(db, userId, page.id, place, mobile ? undefined : opensPart(db, userId));
        if (place && shown) {
          if (!shown.view || shown.view.id !== req.query.viewId) throw notFound();
          data.views = readableGroups(db, page.id, listProperties(db, page.id), [shown.view], canReadAs(db, userId));
          owner = place.page;
        } else if (req.query.viewId && !data.views.some((v) => v.id === req.query.viewId)) {
          const extra = findView(db, userId, page.id, req.query.viewId);
          if (!extra) throw notFound();
          data.views.push(extra.view);
          owner = extra.page;
        }
        // A file with the wrong rows would say nothing of it.
        const view = data.views.find((v) => v.id === req.query.viewId);
        if (view && ordersByFormulas(data.properties, data.rollupTargets, view.config)) requireFormulas();
        return { data, rows: exportRows(data, req.query.viewId, { me: userId, page: owner, within: shown?.section.within, undecided }) };
      },
      { without: ["text"] },
    );
    const name = safeName(data.title);
    if (req.query.format === "json") {
      const body = JSON.stringify(databaseJson(data, req.query.viewId, rows), null, 2);
      mobile?.countBytes(Buffer.byteLength(body), true);
      return reply
        .header("content-type", "application/json; charset=utf-8")
        .header("content-disposition", attachmentHeader(`${name}.json`))
        .send(body);
    }
    const csv = databaseCsv(data, req.query.viewId, req.query.sep === "semicolon" ? ";" : ",", rows);
    mobile?.countBytes(Buffer.byteLength(csv), true);
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", attachmentHeader(`${name}.csv`))
      .send(csv);
  });

  app.post<{ Params: { id: string } }>("/:id/import", async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(importInput, req.body);
    // An import may add columns and options: not into a locked database.
    const guard = (tx: DbLike) => requireDatabase(tx, user.id, req.params.id, "editor", { structure: true });
    return contentWrite(
      req,
      reply,
      (connection) => {
        const { page: database } = guard(connection);
        if (input.keepKeys) requireKeyWishes(connection, user.id, database.id);
        assertDocumentCreation(connection, req.body);
        const { properties, plan, lineOf } = planCsv(connection, user.id, database.id, input);
        // Named rather than cut: the answer has no place to say that a part of the cell is missing.
        const long = plan.cut[0];
        if (long) {
          const reason = `${plan.rows[long.row]!.title.slice(0, 80)} › ${long.column}: ${long.length} > ${long.most}`;
          throw new HttpError(400, "cell_too_long", t("error.badContent", { reason }));
        }
        const several = plan.several[0];
        if (several) {
          throw new HttpError(400, "one_entry", t("error.importOneEntry", { row: plan.rows[several.row]!.title.slice(0, 80), name: several.column }));
        }
        const change = importing(requestChange(req));
        recordChanges(connection, change, () => {
          // This is the transaction. A second one inside it makes SQLite copy every page before it changes, and each
          // import into the same database slower than the last.
          const tx = connection;
          let position =
            (tx
              .select({ max: max(databaseProperties.position) })
              .from(databaseProperties)
              .where(eq(databaseProperties.databaseId, database.id))
              .get()?.max ?? -1) + 1;
          const newIds = new Map<string, string>();
          for (const c of plan.newColumns) {
            const id = randomUUID();
            newIds.set(`new:${c.index}`, id);
            tx.insert(databaseProperties).values({ id, databaseId: database.id, name: c.name, type: c.type, config: c.config, position: position++ }).run();
          }
          for (const [propId, options] of plan.options) {
            const prop = properties.find((p) => p.id === propId)!;
            tx.update(databaseProperties)
              .set({ config: { ...prop.config, options } })
              .where(eq(databaseProperties.id, propId))
              .run();
          }
          // All keys of the file, before a row is made: the ordinary numbers go on after them.
          const reserved = plan.keys.map(({ column, cells }) => ({ cells, ...reserveKeys(tx, database.id, column, wishesOf(plan, cells)) }));
          const problems = reserved.flatMap(({ cells, problems }) => withLines(problems, cells, lineOf));
          if (problems.length) throw keysRefused(problems);
          const claims = new Map<number, ((rowId: string) => void)[]>();
          for (const { cells, claim } of reserved) cells.forEach(({ row }, at) => claims.set(row, [...(claims.get(row) ?? []), (rowId) => claim(at, rowId)]));
          let rowPosition = nextPosition(tx, database.workspaceId, database.id);
          const insert = preparePageInsert(tx, "row", database.workspaceId, user.id);
          const imported: { id: string; props: Record<string, CellValue> }[] = [];
          // Both columns of a pair in one file ("Blocked by" and "Blocks"): rows can close a loop with one of the lines before,
          // which the check only sees on both sides.
          const filled = properties.filter((p) => p.type === "relation" && plan.rows.some((row) => row.values[p.id]));
          const atOnce = filled.filter((p) => p.config.role && filled.some((other) => other.id !== p.id && other.id === p.config.twinPropertyId));
          for (const [index, row] of plan.rows.entries()) {
            const values = Object.fromEntries(Object.entries(row.values).map(([k, v]) => [newIds.get(k) ?? k, v]));
            const id = randomUUID();
            try {
              checkRoleLinks(tx, database.id, properties, id, values);
            } catch (err) {
              if (err instanceof HttpError) err.message = `${row.title.slice(0, 80)}: ${err.message}`;
              throw err;
            }
            imported.push({ id, props: values });
            insert({ id, parentId: database.id, title: row.title, icon: null, position: rowPosition++, props: values });
            for (const claim of claims.get(index) ?? []) claim(id);
            for (const p of atOnce) if (values[p.id]) syncTwin(tx, p, id, [], values[p.id] as string[]);
          }
          syncTwinsOfNewRows(
            tx,
            database.id,
            filled.filter((p) => !atOnce.includes(p)),
            imported,
          );
          const ids = imported.map(({ id }) => id);
          try {
            settleKeys(tx, database.id, ids);
          } catch (err) {
            // The key of a project that another one has, or that isn't one.
            const index = err instanceof InvalidDatabaseCell && err.rowId ? ids.indexOf(err.rowId) : -1;
            if (index >= 0) (err as Error).message = t("error.importKey", { line: lineOf(index), reason: (err as Error).message });
            throw err;
          }
        });
        return {
          imported: plan.rows.length,
          createdColumns: plan.newColumns.map((c) => c.name),
          ignoredColumns: plan.ignored,
          ...(input.keepKeys && { keptKeys: rowsWithKeys(plan) }),
        };
      },
      guard,
    );
  });

  // What the keys in a CSV file would give: said before the import, which changes nothing if one of them can't be had.
  app.post<{ Params: { id: string } }>("/:id/import/keys", async (req, reply): Promise<KeyImportPreview> => {
    const user = requireUser(req);
    contentBudget(req, reply, true);
    const input = parseBody(importInput, req.body);
    const { page: database } = requireDatabase(db, user.id, req.params.id, "editor", { structure: true });
    requireKeyWishes(db, user.id, database.id);
    const { plan, lineOf } = planCsv(db, user.id, database.id, { ...input, keepKeys: true });
    const kept = rowsWithKeys(plan);
    return {
      columns: plan.keys.map(({ column }) => column.name),
      kept,
      without: plan.rows.length - kept,
      problems: plan.keys.flatMap(({ column, cells }) => withLines(checkKeys(db, database.id, column, wishesOf(plan, cells)), cells, lineOf)),
    };
  });
};

/**
 * `keepKeys`: the rows get the keys (WEB-7) the file has in a column named like an ID column. With `false` that column is
 * skipped. Left out too, but then the first column of a file is its title even if it is that one, as the iPad app expects.
 */
const importInput = z.object({ csv: z.string().min(1), createColumns: z.boolean().default(true), keepKeys: z.boolean().optional() });

type KeyCells = ImportPlan["keys"][number]["cells"];
const wishesOf = (plan: ImportPlan, cells: KeyCells) => cells.map(({ row, key }) => ({ key, values: plan.rows[row]!.values }));
const rowsWithKeys = (plan: ImportPlan) => new Set(plan.keys.flatMap(({ cells }) => cells.map(({ row }) => row))).size;
const withLines = (problems: ReturnType<typeof checkKeys>, cells: KeyCells, lineOf: (row: number) => number): RefusedKey[] =>
  problems.map(({ at, ...problem }) => ({ ...problem, line: lineOf(cells[at]!.row) }));

/** Reads a CSV file for a database, and what each of its lines gives. */
function planCsv(db: DbLike, userId: string, databaseId: string, input: z.infer<typeof importInput>) {
  const csv = parseCsvLines(input.csv);
  if (csv.length < 2) throw new HttpError(400, "empty_csv", t("error.emptyCsv"));
  if (csv.length - 1 > IMPORT_MAX_ROWS) throw new HttpError(400, "too_many_rows", t("error.tooManyRows", { max: IMPORT_MAX_ROWS }));
  const properties = listProperties(db, databaseId);
  // The same for every row: asked once for each column, not for each cell.
  const links = new Map<string, boolean>();
  const canLink = (p: DatabaseProperty) => {
    if (!links.has(p.id)) links.set(p.id, canWriteRelation(db, userId, p));
    return links.get(p.id)!;
  };
  const plan = planImport(
    db,
    properties,
    csv.map(({ cells }) => cells),
    {
      createColumns: input.createColumns,
      // The iPad app shows before the import which columns it makes and which it leaves out.
      namedOnly: true,
      keepKeys: input.keepKeys,
      sent: columnsAsSent(db, userId, databaseId),
      canLink,
    },
  );
  return { properties, plan, lineOf: (row: number) => csv[row + 1]!.line };
}

export async function createDatabaseRow(req: FastifyRequest, reply: FastifyReply, contentAdmin = false) {
  const app = req.server;
  const db = app.db;
  const user = requireUser(req);
  const raw = req.body as { pageType?: unknown; markdown?: unknown; content?: unknown } | null;
  const type = declaredPageType(raw);
  const { keys } = parseBody(z.object({ keys: wishedKeysInput.optional() }), raw ?? {});
  // The app never makes a key.
  if (keys && req.mobilePrincipal) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  const input = { ...parseBody(createRowInput, type === "file" ? { ...raw, pageType: undefined } : raw), ...(keys && { keys }) };
  const markdown = typeof raw?.markdown === "string" && raw.markdown.trim() ? raw.markdown : undefined;
  parseBody(markdownBody, { markdown });
  // The text goes before that of the row's template, instead of in its place.
  const { addText } = parseBody(z.object({ addText: z.boolean().optional() }), raw ?? {});
  const databaseId = (req.params as { id?: string }).id ?? parseBody(z.object({ databaseId: z.string().min(1).max(200) }), req.query).databaseId;
  const offline = offlineSurfaceCreate(req, type, user.id, databaseId);
  const mobile = contentAdmin ? mobileRowTemplateReceipt(req, reply, databaseId) : undefined;
  if (mobile && offline) throw new HttpError(400, "bad_template", t("error.badTemplate"));
  const key = offline || mobile ? undefined : readCreationKey(req);
  const receipt = key ? creationReceipt(user.id, key, { route: "row", databaseId, ...input, pageType: type, markdown, ...(addText && { addText }) }) : undefined;
  const replay = (page: { id: string; parentId: string | null }) => {
    req.creationReplay = true;
    return savedRow(req, page.parentId ?? databaseId, page.id);
  };

  if (offline) {
    const notify = !fromAutomation(req);
    const response = db.transaction(
      (tx) => recheckRequest(tx, req, () => recordChanges(tx, requestChange(req), () => createOfflineSurfaceRow(tx, offline, databaseId, input, notify, !!req.mobilePrincipal))),
      { behavior: "immediate" },
    );
    req.creationReplay = response.replayed;
    if (!response.replayed && notify) await dispatchSurfaceRowCreation(app, req);
    return savedRow(req, databaseId, response.id);
  }

  const saved = mobile?.readCommitted(db);
  if (saved) return replay(saved);
  const previous = findCreation(db, receipt);
  if (previous) return replay(previous);
  let stored: ProseMirrorNode | null = null;
  // Devices have no copy of a part yet, and make no rows in one.
  const row = { ...input, pageType: type, databaseId, userId: user.id, whole: !!req.mobilePrincipal };
  const invalidTypedBody = type && type !== "document" && (raw?.markdown !== undefined || raw?.content !== undefined);
  if (mobile || invalidTypedBody) {
    const { template } = standardRowTemplate(db, row);
    if (invalidTypedBody) throw new HttpError(400, "validation", t("error.typedCreateContent"));
    if (!template) throw notFound();
  }
  const body = markdown ? withPageLinks(db, user.id, app.config.appUrl, parseMarkdown(markdown)) : null;
  const notify = !fromAutomation(req);
  let result: { id: string; parentId: string | null };
  try {
    result = await withStandardRowCreation<{ id: string; parentId: string | null }>(app, row, requestChange(req), notify, (write) =>
      db.transaction(
        (tx) =>
          recheckRequest(tx, req, () => {
            mobile?.beforeCommit(tx);
            const previous = findCreation(tx, receipt);
            if (previous) {
              req.creationReplay = true;
              return { value: previous, created: false };
            }
            const id = write(tx);
            if (body) {
              stored = (addText ? prependInitialContent : writeInitialContent)(tx, id, body);
              recordAgentVersion(tx, id, stored, user.id);
            }
            recordCreation(tx, receipt, id);
            mobile?.saveRow(tx, id, databaseId);
            return { value: { id, parentId: databaseId }, created: true };
          }),
        { behavior: "immediate" },
      ),
    );
  } catch (error) {
    const saved = mobile?.replay(error);
    if (saved) return replay(saved);
    throw error;
  }
  if (stored) app.collab.storeHooks.onStored?.(result.id, stored);
  if (req.creationReplay) return replay(result);
  if (notify) await dispatchStandardRowCreation(app, req);
  if (key) reply.code(201);
  return savedRow(req, databaseId, result.id);
}
