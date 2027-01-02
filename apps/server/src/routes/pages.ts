import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  createPageInput,
  resolvePageType,
  type PageBody,
  inviteGuestInput,
  isLocale,
  movePageInput,
  publicLinkInput,
  sharePageGroupInput,
  sharePageInput,
  updatePageInput,
  type Locale,
  type PageGroupShare,
  type PageShare,
  type PendingGuest,
  type PageSummary,
  type PublicLinkInfo,
  tIn,
} from "@nibloft/shared";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { hashToken, newToken } from "../auth/tokens.js";
import { guestsAllowedIn, guestsOff, isGuest } from "../guests.js";
import { publicLinksOff, requireFeature } from "../sharing-policy.js";
import { INVITATION_TTL_MS } from "./admin.js";
import { protectionInfo, protectionUpdate } from "../public-access.js";
import { linkDatabases, takesOver, validViewChoice } from "../public-views.js";
import { groups, invitations, pageGroupPermissions, pagePermissions, pages, publicLinks, users } from "../db/schema.js";
import { findGrantGroup, groupFitsWorkspace, memberCounts, requireGrantGroup } from "../groups.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getChain, getPageRole, grantedPageWorkspaceReader, isTrashed, memberWorkspaceIds, pageGrantsOf, pageReader, requirePageRole, sharedFromAbove } from "../permissions.js";
import { listViews } from "../databases.js";
import { getPageMeta, pageMeta, listDescendants, treePages, nextPosition, sortPages, summaryFor, toSummary } from "../pages.js";
import { documentPageReferenceIds, t, withPageTitles, type LinkedPages } from "@nibloft/shared";
import type { DbLike } from "../db/index.js";
import { assertDocumentBody, assertPageTypeUnspecified } from "../page-types.js";
import { readablePageDetail } from "../page-detail.js";
import { opensPart, readPresentation } from "../presentations.js";
import { readFileBody } from "../file-pages.js";
import { recordVisit } from "../home.js";
import { copyTree } from "../templates.js";
import { syncReminders } from "../reminders.js";
import { copyLosesAccess, projectHistory } from "../access-columns.js";
import { beforePageMoves, itemsShared, sharedThrough, showItems, withManyProjects } from "../project-sharing.js";
import { itemsSectionInput } from "@nibloft/shared/project-sharing";
import { activityQuery, listActivity } from "../activity.js";
import { listBacklinks } from "../backlinks.js";
import {
  finishHistoryRestore,
  listVersions,
  prepareHistoryRestore,
  recordAgentVersion,
  recordSnapshot,
  requireHistoryPage,
  requireVersion,
  shownSnapshot,
} from "../history.js";
import { appendContent, hasLinkLine, linkChildPage, unlinkChildPage, readContent, writeContent, writeInitialContent, type ProseMirrorNode } from "../collab.js";
import { toMarkdown } from "../markdown.js";
import { fromAutomation, rowSnapshot } from "../automations.js";
import { checkContent, markdownBody, parseMarkdown } from "../markdown-in.js";
import { documentLinks, linkedPages, linksQuery, withPageLinks } from "../item-links.js";
import { assertUnlocked, lockedError } from "../locks.js";
import { releaseCoverFile } from "../covers.js";
import { canReadSynced, inlineSyncedBlocks } from "../synced-blocks.js";
import {
  assertJsonPageType,
  creationReceipt,
  declaredPageType,
  findCreation,
  insertPage,
  readCreationKey,
  recordCreation,
  requireNewPageDestination,
} from "../page-creation.js";
import type { SurfaceBodyDescriptor } from "@nibloft/surface";
import { newUnreservedPageId } from "../page-ids.js";
import { createOfflineSurfacePage, offlineSurfaceCreate } from "../surface-creation.js";
import { surfaceDescriptor } from "../surface-store.js";
import { surfaceReadLimit } from "../surface-reads.js";
import { recheckRequest } from "../request-credentials.js";
import { audit, personTarget } from "../audit.js";
import { assertPageCover, checkPageMove, writePageMove, writePageEdit } from "../page-editing.js";
import {
  duplicatePage,
  deleteTrashedPage,
  linkDuplicate,
  requireDuplicateSource,
  requireLifecyclePage,
  requireRestorablePage,
  requireTrashablePage,
  restorePage,
  trashPage,
  verifyRestoreFiles,
} from "../sidebar-actions.js";
import { contentBudget } from "../mobile/parity/content-admin/requests.js";
import { mobilePageTemplateReceipt, mobileTemplateApplication } from "../mobile/parity/content-admin/templates.js";
import { assertMayGive } from "../share-limits.js";
import { expectSharingRole, sharingAudit, sharingLookupAndInviteLimit, sharingReceipt, sharingWrite } from "../mobile/parity/sharing/write.js";
import { activeTeamRole, grantRestrictedTeam, groupScopeForWorkspace, requireTeamPageShareRecipient } from "../team-workspaces.js";
import { copying, requestChange } from "../change-context.js";
import { recordChanges } from "../row-changes.js";
import { mayTrashRow } from "../row-rights.js";

const contentBody = markdownBody.extend({ content: z.unknown().optional() }).passthrough();

/** A page, as the activity log names it. */
const pageTarget = (p: { id: string; title: string }) => ({ type: "page" as const, id: p.id, label: p.title });
const personLabel = (u: { name: string; email: string }) => `${u.name} <${u.email}>`;

const directShare = (pageId: string, userId: string) => and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, userId));
const directShareRole = (db: DbLike, pageId: string, userId: string) =>
  db.select({ role: pagePermissions.role }).from(pagePermissions).where(directShare(pageId, userId)).get()?.role;
const directGroupShare = (pageId: string, groupId: string) => and(eq(pageGroupPermissions.pageId, pageId), eq(pageGroupPermissions.groupId, groupId));
const directGroupShareRole = (db: DbLike, pageId: string, groupId: string) =>
  db.select({ role: pageGroupPermissions.role }).from(pageGroupPermissions).where(directGroupShare(pageId, groupId)).get()?.role;

export const pageRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  app.post("/", createPage);

  app.get<{ Params: { id: string } }>("/:id/body", async (req, reply): Promise<PageBody | SurfaceBodyDescriptor> => {
    const user = requireUser(req);
    const access = db.transaction((tx) =>
      recheckRequest(tx, req, (userId) => {
        const { page, role } = requirePageRole(tx, userId, req.params.id, "viewer");
        const pageType = resolvePageType(page.kind, page.pageType);
        if (pageType === "notebook" || pageType === "whiteboard") {
          surfaceReadLimit(db, user.id, reply);
          reply.header("cache-control", "private, no-cache");
          return { body: surfaceDescriptor(tx, page, role, req.log) };
        }
        return { page, role, pageType };
      }),
    );
    if (access.body) return access.body;
    const { page, role, pageType } = access;
    if (pageType === "document") return { pageType, schemaVersion: 1, content: `/api/pages/${page.id}/content` };
    if (pageType === "file") return readFileBody(db, app.config.dataDir, page, role);
    return { pageType, schemaVersion: 1, unsupported: true };
  });

  // A page's content, as Markdown and as the editor's JSON (what people are typing included).
  app.get<{ Params: { id: string } }>("/:id/content", async (req) => {
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, "viewer");
    assertDocumentBody(page);
    if (page.kind === "database") throw new HttpError(400, "not_a_page", t("error.notAPage"));
    const content = readContent(app.collab, db, page.id);
    const base = app.config.appUrl;
    // Synced blocks are written out in the Markdown; the JSON keeps them as they are.
    const expanded = inlineSyncedBlocks(db, content, canReadSynced(db, user.id));
    const { title, label, items } = documentLinks(db, user.id, [content, expanded]);
    const markdown = toMarkdown(expanded, {
      file: (id) => `${base}/api/attachments/${id}`,
      page: (id) => `${base}/page/${id}`,
      pageTitle: label,
    });
    return { id: page.id, title: page.title, markdown, content: withPageTitles(content, title), items };
  });

  // Replaces the content (PUT) or adds to its end (POST).
  app.put<{ Params: { id: string } }>("/:id/content", async (req) => {
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, "editor");
    assertDocumentBody(page);
    if (page.kind === "database") throw new HttpError(400, "not_a_page", t("error.notAPage"));
    assertPageTypeUnspecified(req.body);
    assertUnlocked(page);
    const doc = contentInput(app, req.body, user.id)!;
    await writeContent(app.collab, db, page.id, doc, () => {
      recheckRequest(db, req, (userId) => assertUnlocked(requirePageRole(db, userId, page.id, "editor").page));
      recordSnapshot(db, page.id, { content: readContent(app.collab, db, page.id), force: true });
    });
    recordAgentVersion(db, page.id, readContent(app.collab, db, page.id), user.id);
    db.update(pages).set({ updatedAt: new Date(), updatedBy: user.id }).where(eq(pages.id, page.id)).run();
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/:id/content", async (req) => {
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, "editor");
    assertDocumentBody(page);
    if (page.kind === "database") throw new HttpError(400, "not_a_page", t("error.notAPage"));
    assertPageTypeUnspecified(req.body);
    assertUnlocked(page);
    const doc = contentInput(app, req.body, user.id)!;
    await appendContent(app.collab, db, page.id, doc.content ?? [], () => {
      recheckRequest(db, req, (userId) => assertUnlocked(requirePageRole(db, userId, page.id, "editor").page));
    });
    recordAgentVersion(db, page.id, readContent(app.collab, db, page.id), user.id);
    db.update(pages).set({ updatedAt: new Date(), updatedBy: user.id }).where(eq(pages.id, page.id)).run();
    return { ok: true };
  });

  /**
   * Pages shared directly with the user, outside the workspaces they belong to, with their subpages.
   * Roots are the topmost shared pages (a shared page inside another shared page is not repeated).
   */
  app.get("/shared", async (req) => {
    const user = requireUser(req);
    // Spaces and pages shared with one of the user's groups count as shared with them.
    const memberOf = new Set(memberWorkspaceIds(db, user.id));
    const { canRead, inherits } = grantedPageWorkspaceReader(db, user.id, memberOf);
    const granted = new Map(
      pageGrantsOf(db, user.id)
        .filter((g) => !memberOf.has(g.workspaceId))
        .map((g) => [g.id, g]),
    );

    const summary = summaryFor(db, user.id);
    const result = new Map<string, PageSummary>();
    for (const [id, grant] of granted) {
      const chain = getChain(db, id);
      const root = getPageMeta(db, id)!;
      const covered = chain.slice(1).some((c) => {
        const ancestor = granted.get(c.id);
        return ancestor && inherits(root.workspaceId, c.workspaceId, ancestor.localOnly) && (grant.localOnly || !ancestor.localOnly);
      });
      if (isTrashed(chain) || covered) continue;
      if (!result.has(id) && canRead(root.workspaceId, root.workspaceId)) result.set(id, { ...summary(root), parentId: null });
      // Each descendant has its own policy and team group grants stay in their source workspace.
      for (const page of treePages(listDescendants(db, id))) {
        if (canRead(page.workspaceId, root.workspaceId, grant.localOnly)) result.set(page.id, toSummary(page));
      }
    }
    return {
      pages: [...result.values()].map((page) => {
        const parentId = page.parentId && result.has(page.parentId) ? page.parentId : null;
        return { ...page, parentId, shared: parentId === null };
      }),
    };
  });

  // Page templates the user can read, in all their spaces.
  app.get("/templates", async (req) => {
    const user = requireUser(req);
    return { pages: listPageTemplates(db, user.id) };
  });

  // Fills a page with a copy of a template: its content, cover and icon, and its subpages and databases.
  app.post<{ Params: { id: string } }>("/:id/apply-template", applyPageTemplate);

  // Copies a page with its subpages, right after it.
  app.post<{ Params: { id: string } }>("/:id/duplicate", async (req) => {
    const user = requireUser(req);
    const page = requireDuplicateSource(db, user.id, req.params.id, req.body);
    const id = await duplicatePage(db, app.collab, app.config.dataDir, copying(requestChange(req)), page, user.id, {
      onFilesCopied: app.extractor.wake,
    });
    const copy = getPageMeta(db, id)!;
    if (page.parentId) await linkDuplicate(db, app.collab, page.parentId, page.id, id);
    return { page: toSummary(copy), ...(copyLosesAccess(db, page) && { accessOff: true }) };
  });

  app.get<{ Params: { id: string } }>("/:id/backlinks", async (req) => {
    const user = requireUser(req);
    requirePageRole(db, user.id, req.params.id, "viewer");
    return { pages: listBacklinks(db, user.id, req.params.id) };
  });

  // Who changed what in a row, when and how, with its comments: what this person may see of it.
  app.get<{ Params: { id: string } }>("/:id/activity", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
    return listActivity(db, user.id, req.params.id, { ...parseBody(activityQuery, req.query), pluginName: (id) => app.plugins.nameOf(id) });
  });

  // What the links in its text show, in one go: the titles of the pages, and the keys and states of items. What people are
  // typing is included. `ids`: for these pages instead, of links written since.
  app.get<{ Params: { id: string }; Querystring: { ids?: string } }>("/:id/links", async (req, reply): Promise<LinkedPages> => {
    const user = requireUser(req);
    contentBudget(req, reply);
    const { page } = requirePageRole(db, user.id, req.params.id, "viewer");
    assertDocumentBody(page);
    const { ids: named } = parseBody(linksQuery, req.query);
    const ids = named ?? [...documentPageReferenceIds(readContent(app.collab, db, page.id))];
    return linkedPages(db, user.id, ids);
  });

  // --- History ---

  app.get<{ Params: { id: string } }>("/:id/history", async (req) => {
    const user = requireUser(req);
    requireHistoryPage(db, user.id, req.params.id, "viewer");
    return { versions: listVersions(db, user.id, req.params.id), ...projectHistory(db, user.id, req.params.id) };
  });

  app.get<{ Params: { id: string; versionId: string } }>("/:id/history/:versionId", async (req) => {
    const user = requireUser(req);
    requireHistoryPage(db, user.id, req.params.id, "viewer");
    const snapshot = requireVersion(db, user.id, req.params.id, req.params.versionId);
    return { ...shownSnapshot(db, user.id, snapshot), title: snapshot.title };
  });

  // Puts an older version back. The current content is saved as a version first, so nothing is lost.
  app.post<{ Params: { id: string; versionId: string } }>("/:id/history/:versionId/restore", async (req) => {
    const user = requireUser(req);
    const { page, snapshot } = prepareHistoryRestore(db, user.id, req.params.id, req.params.versionId, req.body);
    const current = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, page.id)).get();
    if (current?.content) recordSnapshot(db, page.id, { content: current.content as ProseMirrorNode, force: true });
    await writeContent(app.collab, db, page.id, snapshot.content as ProseMirrorNode);
    const content = readContent(app.collab, db, page.id);
    recordChanges(db, requestChange(req), () => finishHistoryRestore(db, page.id, user.id, snapshot, content));
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const page = readablePageDetail(db, user.id, req.params.id);
    // Scripts reading pages with a token don't fill "Recently visited". Nor do the web app's own reads: it also reads
    // pages it only names or checks (links, tabs, a page about to be opened), and says which one is opened (below).
    if (!req.tokenScope && req.headers["x-nibloft-app-read"] !== "1") recordVisit(db, user.id, page.id);
    // How the page of a row is arranged decides what stands above its title: sent along, so that nothing moves once it shows.
    const presentation = page.kind === "row" && page.parentId ? readPresentation(db, user.id, page.parentId, page.id, req.mobilePrincipal ? undefined : opensPart(db, user.id)) : undefined;
    return { page: { ...page, ...mayTrashRow(db, user.id, page.id, page.role) }, presentation };
  });

  app.post<{ Params: { id: string } }>("/:id/visit", async (req) => {
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, "viewer");
    recordVisit(db, user.id, page.id);
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const { page: current } = requirePageRole(db, user.id, req.params.id, "editor");
    assertPageTypeUnspecified(req.body);
    const input = parseBody(updatePageInput, req.body);
    if (input.template === true) assertDocumentBody(current);
    if (input.template !== undefined && current.kind !== "page") throw new HttpError(400, "not_a_page", t("error.templateKind"));
    if (input.description !== undefined && current.kind !== "database") throw new HttpError(400, "not_a_database", t("error.descriptionKind"));
    // A locked page keeps its title, icon and cover; the same request may unlock it first.
    const touchesContent =
      input.title !== undefined ||
      input.icon !== undefined ||
      input.description !== undefined ||
      input.cover !== undefined ||
      input.coverPosition !== undefined;
    if (current.locked && input.locked !== false && touchesContent) throw lockedError(current.kind);
    // An uploaded cover must be a file of this page: its access follows the page's.
    assertPageCover(db, req.params.id, input.cover);
    // A row's title is one of its database's columns: automations may watch it.
    const rowBefore = current.kind === "row" && current.parentId && input.title !== undefined ? rowSnapshot(db, current.parentId, current.id) : null;
    // A credit goes with its cover: a cover changed without one has none.
    const set = input.cover !== undefined ? { ...input, coverCredit: input.coverCredit ?? null } : { ...input, coverCredit: undefined };
    const change = requestChange(req);
    const page = recordChanges(db, change, () => writePageEdit(db, req.params.id, user.id, set));
    // The file of a cover tried and dropped doesn't stay in the storage.
    if (input.cover !== undefined && current.cover !== page.cover) await releaseCoverFile(db, app.config.dataDir, page.id, current.cover, page.cover);
    // Open editors of the page reconnect, and open it read-only (or editable again).
    if (input.locked !== undefined && input.locked !== current.locked) app.collab.closeConnections(page.id);
    // A template's dates remind nobody; they come back when it is a page again.
    if (input.template !== undefined) {
      syncReminders(db, page.id, db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, page.id)).get()?.json as ProseMirrorNode | null);
    }
    if (rowBefore && current.parentId && !fromAutomation(req)) {
      const after = rowSnapshot(db, current.parentId, current.id);
      if (after) await app.automations.rowChanged({ databaseId: current.parentId, rowId: current.id, before: rowBefore, after, operationId: change.operationId });
    }
    return { page: summaryFor(db, user.id)(page) };
  });

  app.post<{ Params: { id: string } }>("/:id/move", async (req) => {
    const user = requireUser(req);
    const input = parseBody(movePageInput, req.body);
    const { page: current } = requirePageRole(db, user.id, req.params.id, "full");
    assertPageTypeUnspecified(req.body);
    const plan = checkPageMove(db, user.id, current, input);
    const { page, crossing, ids } = plan;
    const entering = input.parentId !== page.parentId ? beforePageMoves(db, user.id, page.id, input.parentId) : undefined;
    recordChanges(db, requestChange(req), () => writePageMove(db, plan, input));
    // Its link moves from the old parent to the end of the new parent's content.
    if (input.parentId !== page.parentId) {
      if (page.parentId) await unlinkChildPage(app.collab, db, page.parentId, page.id);
      if (input.parentId && !hasLinkLine(app.collab, db, input.parentId, page.id)) await linkChildPage(app.collab, db, input.parentId, page.id);
    }
    // Its open editors (and its subpages') are checked again: members of the old space, and people it was shared with
    // through its old parents (shares are inherited), who lost access are cut off.
    if (crossing || input.parentId !== page.parentId) app.collab.closePages([page.id]);
    return { page: toSummary(getPageMeta(db, page.id)!), moved: crossing ? ids.length : 0, ...entering?.() };
  });

  // Moves the page (and its subpages) to the trash.
  app.delete<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const page = db.transaction(
      (tx) => {
        const current = requireTrashablePage(tx, user.id, req.params.id);
        recordChanges(tx, requestChange(req), () => trashPage(tx, user.id, current.id));
        return current;
      },
      { behavior: "immediate" },
    );
    // A page in the trash (and its subpages) can't be edited any more: open editors are cut off.
    app.collab.closePages([page.id]);
    audit(db, req, { action: "page.trashed", target: pageTarget(page) });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/:id/restore", async (req) => {
    const user = requireUser(req);
    const original = requireRestorablePage(db, user.id, req.params.id).page;
    assertPageTypeUnspecified(req.body);
    await verifyRestoreFiles(db, app.config.dataDir, original);
    const page = db.transaction(
      (tx) => {
        const plan = requireRestorablePage(tx, user.id, req.params.id);
        recordChanges(tx, requestChange(req), () => restorePage(tx, plan));
        return plan.page;
      },
      { behavior: "immediate" },
    );
    audit(db, req, { action: "page.restored", target: pageTarget(page) });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/:id/permanent", async (req) => {
    const user = requireUser(req);
    const { page } = requireLifecyclePage(db, user.id, req.params.id);
    assertPageTypeUnspecified(req.body);
    const ids = deleteTrashedPage(db, page);
    for (const id of ids) if (app.collab.documents.has(id)) app.collab.closeConnections(id);
    audit(db, req, { action: "page.deleted", target: { type: "page", id: page.id, label: page.title }, details: { pages: ids.length } });
    return { ok: true };
  });

  // --- Sharing ---

  app.get<{ Params: { id: string } }>("/:id/shares", async (req) => {
    const user = requireUser(req);
    const { page, chain: ancestry, role } = requirePageRole(db, user.id, req.params.id, "viewer");
    const teamId = grantRestrictedTeam(db, page.workspaceId);
    // Of the pages above, only those the reader can open: neither the others nor their people are named.
    const canRead = pageReader(
      db,
      user.id,
      ancestry.map((entry) => entry.id),
    );
    const chain = ancestry.filter((entry) => (!teamId || entry.workspaceId === page.workspaceId) && canRead(entry.id));
    const rows = db
      .select({ pageId: pagePermissions.pageId, userId: users.id, name: users.name, email: users.email, role: pagePermissions.role, userRole: users.role })
      .from(pagePermissions)
      .innerJoin(users, eq(users.id, pagePermissions.userId))
      .where(
        inArray(
          pagePermissions.pageId,
          chain.map((c) => c.id),
        ),
      )
      .all();
    // Closest grant wins for display (the effective role is still the best of all of them).
    const depth = new Map(chain.map((c, i) => [c.id, i]));
    rows.sort((a, b) => depth.get(a.pageId)! - depth.get(b.pageId)!);
    const seen = new Set<string>();
    const shares: PageShare[] = [];
    for (const r of rows) {
      if (seen.has(r.userId)) continue;
      seen.add(r.userId);
      const from = chain[depth.get(r.pageId)!];
      shares.push({
        userId: r.userId,
        name: r.name,
        email: r.email,
        role: r.role,
        guest: r.userRole === "guest",
        inheritedFrom: from.id === req.params.id ? null : { id: from.id, title: from.title },
      });
    }
    // Guests invited on this page who haven't made their account yet, for those who manage its sharing.
    const pendingGuests: PendingGuest[] =
      role === "full" && !isGuest(user)
        ? db
            .select()
            .from(invitations)
            .where(and(eq(invitations.pageId, req.params.id), eq(invitations.role, "guest"), isNull(invitations.usedAt), gt(invitations.expiresAt, new Date())))
            .orderBy(invitations.createdAt)
            .all()
            .map(toPendingGuest)
        : [];
    // Groups the page is shared with, the closest grant first as for people.
    const scopes = new Map([...new Set(chain.map((entry) => entry.workspaceId))].map((id) => [id, groupScopeForWorkspace(db, id)]));
    const groupRows = db
      .select({ pageId: pageGroupPermissions.pageId, groupId: groups.id, name: groups.name, teamId: groups.teamId, role: pageGroupPermissions.role })
      .from(pageGroupPermissions)
      .innerJoin(groups, eq(groups.id, pageGroupPermissions.groupId))
      .where(
        inArray(
          pageGroupPermissions.pageId,
          chain.map((c) => c.id),
        ),
      )
      .all()
      .filter((group) => {
        const source = chain[depth.get(group.pageId)!]!.workspaceId;
        return (group.teamId === null || source === page.workspaceId) && groupFitsWorkspace(group, scopes.get(source)!);
      })
      .sort((a, b) => depth.get(a.pageId)! - depth.get(b.pageId)!);
    const counts = memberCounts(
      db,
      groupRows.map((r) => r.groupId),
    );
    const seenGroups = new Set<string>();
    const groupShares: PageGroupShare[] = [];
    for (const r of groupRows) {
      if (seenGroups.has(r.groupId)) continue;
      seenGroups.add(r.groupId);
      const from = chain[depth.get(r.pageId)!];
      groupShares.push({
        groupId: r.groupId,
        name: r.name,
        memberCount: counts.get(r.groupId) ?? 0,
        role: r.role,
        inheritedFrom: from.id === req.params.id ? null : { id: from.id, title: from.title },
      });
    }
    // A guest sees who else is on the page, not the groups of the team.
    const scope = scopes.get(page.workspaceId)!;
    const team = role === "full" && scope.teamId && activeTeamRole(db, scope.teamId, user.id)
      ? { id: scope.teamId, grantsOnly: scope.restricted }
      : undefined;
    // Whoever manages the sharing is told that others have access, not who, nor by which page.
    const othersAbove = role === "full" && sharedFromAbove(ancestry, canRead);
    // A project takes its items along, and an item is shared with whoever has its project.
    const items = role === "full" && !isGuest(user) ? itemsShared(db, user.id, page) : [];
    if (items.some(({ follows }) => follows) && getPageRole(db, user.id, page.parentId!) === "full") {
      const many = withManyProjects(db, page.parentId!);
      for (const share of shares) if (!share.inheritedFrom && many.people.has(share.userId)) share.manyProjects = true;
      for (const share of groupShares) if (!share.inheritedFrom && many.groups.has(share.groupId)) share.manyProjects = true;
    }
    return {
      shares,
      groupShares: isGuest(user) ? [] : groupShares,
      pendingGuests,
      guestsAllowed: guestsAllowedIn(db, page.workspaceId),
      ...(team && { team }),
      ...(othersAbove && { othersAbove }),
      ...(items.length && { itemsShared: items }),
      ...sharedThrough(db, user, ancestry, role),
    };
  });

  // Puts the items of a project on its page, where whoever has only the project looks for them.
  app.post<{ Params: { id: string } }>("/:id/items-section", async (req) => {
    const user = requireUser(req);
    const { databaseId } = parseBody(itemsSectionInput, req.body);
    db.transaction((tx) => showItems(tx, user.id, req.params.id, databaseId), { behavior: "immediate" });
    return { ok: true };
  });

  // Shares the page (and its subpages) with a group, or changes its access.
  app.put<{ Params: { id: string } }>("/:id/group-shares", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      const input = parseBody(sharePageGroupInput, req.body);
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      const group = requireGrantGroup(db, page.workspaceId, input.groupId);
      const was = directGroupShareRole(db, page.id, input.groupId);
      expectSharingRole(req, () => was);
      assertMayGive(db, user.id, page, input.role, was);
      if (was !== input.role)
        sharingAudit(db, req, { action: "page.shared", target: pageTarget(page), details: { group: group.name, role: input.role, ...(was && { from: was }) } });
      db.insert(pageGroupPermissions)
        .values({ pageId: req.params.id, groupId: input.groupId, role: input.role, grantedBy: user.id })
        .onConflictDoUpdate({ target: [pageGroupPermissions.pageId, pageGroupPermissions.groupId], set: { role: input.role, grantedBy: user.id } })
        .run();
      return { ok: true };
    }),
  );

  app.delete<{ Params: { id: string; groupId: string } }>("/:id/group-shares/:groupId", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      const group = findGrantGroup(db, page.workspaceId, req.params.groupId);
      expectSharingRole(req, () => group ? directGroupShareRole(db, page.id, req.params.groupId) : undefined);
      if (!group) return { ok: true };
      const removed = db.delete(pageGroupPermissions).where(directGroupShare(page.id, req.params.groupId)).run().changes;
      if (removed)
        sharingAudit(db, req, {
          action: "page.unshared",
          target: pageTarget(page),
          details: { group: group.name },
        });
      return { ok: true };
    }),
  );

  app.put<{ Params: { id: string } }>("/:id/shares", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      const input = parseBody(sharePageInput, req.body);
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      const target = db.select().from(users).where(eq(users.id, input.userId)).get();
      requireTeamPageShareRecipient(db, page.workspaceId, target);
      if (!target || target.disabled) throw new HttpError(404, "user_not_found", t("error.userNotFound"));
      if (isGuest(target) && input.role === "full") throw new HttpError(400, "guest_role", t("error.guestRole"));
      // A guest's access is the owner's to switch off: no new shares with guests where they did.
      if (isGuest(target) && !guestsAllowedIn(db, page.workspaceId)) throw guestsOff();
      const was = directShareRole(db, page.id, input.userId);
      expectSharingRole(req, () => was);
      assertMayGive(db, user.id, page, input.role, was);
      db.insert(pagePermissions)
        .values({ pageId: req.params.id, userId: input.userId, role: input.role, grantedBy: user.id })
        .onConflictDoUpdate({ target: [pagePermissions.pageId, pagePermissions.userId], set: { role: input.role, grantedBy: user.id } })
        .run();
      sharingAudit(db, req, { action: "page.shared", target: pageTarget(page), details: { with: personLabel(target), role: input.role } });
      return { ok: true };
    }),
  );

  app.delete<{ Params: { id: string; userId: string } }>("/:id/shares/:userId", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      expectSharingRole(req, () => directShareRole(db, page.id, req.params.userId));
      const removed = db.delete(pagePermissions).where(directShare(page.id, req.params.userId)).run().changes;
      if (removed)
        sharingAudit(db, req, {
          action: "page.unshared",
          target: pageTarget(page),
          details: { with: personTarget(db, req.params.userId).label ?? req.params.userId },
        });
      return { ok: true };
    }),
  );

  // --- Guests ---

  const toPendingGuest = (i: typeof invitations.$inferSelect): PendingGuest => ({
    id: i.id,
    email: i.email ?? "",
    role: i.pageRole ?? "viewer",
    expiresAt: i.expiresAt.toISOString(),
  });

  /**
   * "Invite a guest": someone without an account gets a link by e-mail; once their account is made, the page is
   * shared with them, and only it. Someone who already has an account gets the page shared at once.
   */
  app.post<{ Params: { id: string } }>("/:id/guests", { config: { rateLimit: sharingLookupAndInviteLimit } }, async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(inviteGuestInput, req.body);
    type GuestResult = { shared: true } | { shared: false; invitation: Omit<PendingGuest, "email">; url: string; emailed: boolean };
    // Guests may be off for the whole instance, or for the owner of this page's space (a policy).
    const check = (db: DbLike) => {
      const workspaceId = getChain(db, req.params.id)[0]?.workspaceId;
      if (!workspaceId || !guestsAllowedIn(db, workspaceId)) throw guestsOff();
    };
    const auditInvitation = (db: DbLike, page: { id: string; title: string }) =>
      sharingAudit(db, req, { action: "page.guest_invited", target: pageTarget(page), details: { email: input.email, role: input.role } });
    let delivery: { page: { id: string; title: string }; emailToken: string | undefined } | undefined;
    const write = (db: DbLike): GuestResult => {
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      check(db);
      const existing = db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${input.email}`)
        .get();
      if (existing) {
        if (existing.disabled || !existing.emailVerified) throw new HttpError(404, "user_not_found", t("error.userNotFound"));
        requireTeamPageShareRecipient(db, page.workspaceId, existing);
        const was = directShareRole(db, page.id, existing.id);
        expectSharingRole(req, () => was);
        assertMayGive(db, user.id, page, input.role, was);
        db.insert(pagePermissions)
          .values({ pageId: page.id, userId: existing.id, role: input.role, grantedBy: user.id })
          .onConflictDoUpdate({ target: [pagePermissions.pageId, pagePermissions.userId], set: { role: input.role, grantedBy: user.id } })
          .run();
        sharingAudit(db, req, { action: "page.shared", target: pageTarget(page), details: { with: personLabel(existing), role: input.role } });
        return { shared: true };
      }
      expectSharingRole(req, () => undefined);
      assertMayGive(db, user.id, page, input.role);
      // One invitation per address and page: inviting again sends a new link.
      db.delete(invitations)
        .where(and(eq(invitations.pageId, page.id), eq(invitations.email, input.email), isNull(invitations.usedAt)))
        .run();
      const token = newToken();
      const emailToken = app.mailer.enabled() ? newToken() : undefined;
      const invitation = db
        .insert(invitations)
        .values({
          id: randomUUID(),
          tokenHash: hashToken(token),
          emailTokenHash: emailToken && hashToken(emailToken),
          email: input.email,
          role: "guest",
          pageId: page.id,
          pageRole: input.role,
          createdBy: user.id,
          expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
        })
        .returning()
        .get();
      if (req.mobilePrincipal) auditInvitation(db, page);
      delivery = { page, emailToken };
      return {
        shared: false,
        invitation: { id: invitation.id, role: invitation.pageRole ?? "viewer", expiresAt: invitation.expiresAt.toISOString() },
        url: `${app.config.appUrl}/invite/${token}`,
        emailed: false,
      };
    };
    const send = async (result: GuestResult): Promise<GuestResult> => {
      if (result.shared || !delivery?.emailToken) return result;
      const { page, emailToken } = delivery;
      const locale = (isLocale(user.locale) ? user.locale : "en") as Locale;
      const title = page.title || tIn(locale, "common.untitled");
      try {
        await app.mailer.send({
          to: input.email,
          subject: tIn(locale, "mail.guestInviteSubject", { name: user.name, title }),
          text: tIn(locale, "mail.guestInviteBody", { name: user.name, title }),
          action: { label: tIn(locale, "mail.guestInviteAction"), url: `${app.config.appUrl}/invite/${emailToken}` },
          footer: tIn(locale, "mail.inviteFooter"),
        });
        return { ...result, emailed: true };
      } catch (err) {
        if (req.mobilePrincipal) req.log.warn("Couldn't send a guest invitation e-mail");
        else req.log.warn({ err }, "Couldn't send a guest invitation e-mail");
      }
      return result;
    };
    const receipt = sharingReceipt<GuestResult>(req, reply, { pageId: req.params.id, check });
    const result = receipt ? await receipt.afterMail(write, send) : await send(write(db));
    if (result.shared) {
      // The role may be lower than before: open editing sessions are checked again, as after a change of a share.
      app.collab.revalidateAll();
      return result;
    }
    if (!receipt && delivery) auditInvitation(db, delivery.page);
    const { id, role, expiresAt } = result.invitation;
    return {
      shared: false,
      invitation: { id, email: input.email, role, expiresAt },
      url: result.url,
      emailed: result.emailed,
    };
  });

  app.delete<{ Params: { id: string; invitationId: string } }>("/:id/guests/:invitationId", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      requirePageRole(db, user.id, req.params.id, "full");
      const gone = db
        .delete(invitations)
        .where(and(eq(invitations.id, req.params.invitationId), eq(invitations.pageId, req.params.id), isNull(invitations.usedAt)))
        .returning()
        .get();
      if (gone)
        sharingAudit(db, req, {
          action: "user.invitation_revoked",
          target: { type: "invitation", id: gone.id, label: gone.email },
          details: { pageId: req.params.id },
        });
      return { ok: true };
    }),
  );

  // --- Public link ---

  const linkInfo = (l: typeof publicLinks.$inferSelect): PublicLinkInfo => ({
    token: l.token,
    includeSubpages: l.includeSubpages,
    url: `${app.config.appUrl}/p/${l.token}`,
    wholeDatabases: l.wholeDatabases,
    databases: linkDatabases(app.db, l),
    ...protectionInfo(l),
  });

  app.get<{ Params: { id: string } }>("/:id/public-link", async (req) => {
    const user = requireUser(req);
    requirePageRole(db, user.id, req.params.id, "full");
    const link = db.select().from(publicLinks).where(eq(publicLinks.pageId, req.params.id)).get();
    return { link: link ? linkInfo(link) : null };
  });

  app.put<{ Params: { id: string } }>("/:id/public-link", async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(publicLinkInput, req.body);
    const { page } = requirePageRole(db, user.id, req.params.id, "full");
    // Creating or changing a public link is refused where the owner of the page's space has turned them off. Taking one back is not.
    const check = (db: DbLike) => requireFeature(db, page.workspaceId, "publicLinks", publicLinksOff);
    check(db);
    const receipt = sharingReceipt<{ link: PublicLinkInfo }>(req, reply, { pageId: req.params.id, check });
    const previous = receipt?.replay();
    if (previous) return previous;
    const protection = await protectionUpdate(input);
    const write = (db: DbLike, current: { id: string; title: string }) => {
      const before = db.select().from(publicLinks).where(eq(publicLinks.pageId, req.params.id)).get();
      let views = input.views && { ...before?.views, ...input.views };
      // A new link to a database starts with one view, so that nothing more is published than was meant.
      if (!before && page.kind === "database" && !views?.[page.id])
        views = {
          ...views,
          [page.id]: listViews(db, page.id)
            .slice(0, 1)
            .map((v) => v.id),
        };
      const reach = { pageId: page.id, includeSubpages: input.includeSubpages ?? before?.includeSubpages ?? true };
      const changes = {
        ...protection,
        ...(input.includeSubpages !== undefined && { includeSubpages: input.includeSubpages }),
        ...(input.wholeDatabases !== undefined && { wholeDatabases: input.wholeDatabases }),
        ...(views && { views }),
        // Its author lost a database it publishes, or is gone: from here on it shows what the person saving it sees, at the same address.
        ...(before && takesOver(db, { ...reach, createdBy: before.createdBy }, user.id) && { createdBy: user.id }),
      };
      if (input.views && !validViewChoice(db, reach, input.views)) throw notFound();
      const link = db
        .insert(publicLinks)
        .values({ pageId: req.params.id, token: newToken(), includeSubpages: input.includeSubpages ?? true, createdBy: user.id, ...changes })
        .onConflictDoUpdate({ target: publicLinks.pageId, set: Object.keys(changes).length ? changes : { pageId: req.params.id } })
        .returning()
        .get();
      const info = linkInfo(link);
      const facts = { includeSubpages: link.includeSubpages, wholeDatabases: link.wholeDatabases, password: info.hasPassword, expiresAt: info.expiresAt };
      if (!before) sharingAudit(db, req, { action: "page.public_link_created", target: pageTarget(current), details: facts });
      else if (Object.keys(changes).length) sharingAudit(db, req, { action: "page.public_link_changed", target: pageTarget(current), details: facts });
      return { link: info };
    };
    return receipt ? receipt.apply(write).result : write(db, page);
  });

  app.delete<{ Params: { id: string } }>("/:id/public-link", async (req, reply) =>
    sharingWrite(req, reply, { pageId: req.params.id }, (db) => {
      const user = requireUser(req);
      const { page } = requirePageRole(db, user.id, req.params.id, "full");
      if (db.delete(publicLinks).where(eq(publicLinks.pageId, req.params.id)).run().changes) {
        sharingAudit(db, req, { action: "page.public_link_removed", target: pageTarget(page) });
      }
      return { ok: true };
    }),
  );
};

export function listPageTemplates(db: DbLike, userId: string): PageSummary[];
export function listPageTemplates(db: DbLike, userId: string, paging: { offset: number; limit: number }): { pages: PageSummary[]; nextOffset: number | null };
export function listPageTemplates(db: DbLike, userId: string, paging?: { offset: number; limit: number }) {
  const candidates = db
    .select(pageMeta)
    .from(pages)
    .where(and(eq(pages.template, true), eq(pages.kind, "page"), isNull(pages.deletedAt)));
  if (!paging) return sortPages(candidates.all().filter((p) => getPageRole(db, userId, p.id))).map(toSummary);
  const rows = candidates.orderBy(asc(pages.position), asc(pages.createdAt), asc(pages.id)).offset(paging.offset).limit(1001).all();
  const result: PageSummary[] = [];
  let scanned = 0;
  for (const page of rows.slice(0, 1000)) {
    scanned++;
    if (getPageRole(db, userId, page.id)) result.push(toSummary(page));
    if (result.length === paging.limit) break;
  }
  return { pages: result, nextOffset: scanned < rows.length ? paging.offset + scanned : null };
}

export async function createPage(req: FastifyRequest, reply: FastifyReply, contentAdmin = false) {
  const app = req.server;
  const db = app.db;
  const user = requireUser(req);
  const raw = req.body as { pageType?: unknown } | null;
  const type = declaredPageType(raw);
  // Keep File requests out of the JSON schema while returning the specific route error.
  const offline = offlineSurfaceCreate(req, type, user.id);
  const input = parseBody(createPageInput, offline ? { ...raw, linkInParent: false } : type === "file" ? { ...raw, pageType: undefined } : raw);
  const mobile = contentAdmin ? mobilePageTemplateReceipt(req, reply, input.templateId) : undefined;
  if (offline) {
    const { page, replayed } = db.transaction((tx) => recheckRequest(tx, req, () => createOfflineSurfacePage(tx, offline, input)), {
      behavior: "immediate",
    });
    req.creationReplay = replayed;
    return { page: toSummary(page) };
  }
  const content = parseBody(contentBody, raw ?? {});
  const body = contentInput(app, content, user.id, true);
  const key = mobile ? undefined : readCreationKey(req);
  const receipt = key
    ? creationReceipt(user.id, key, {
        route: "page",
        ...input,
        pageType: type,
        markdown: content.markdown,
        content: content.content,
      })
    : undefined;
  const checkDestination = (tx: DbLike) => {
    requireNewPageDestination(tx, user.id, input);
    assertJsonPageType(tx, type, input.templateId);
    if (type && type !== "document" && (content.content !== undefined || content.markdown !== undefined))
      throw new HttpError(400, "validation", t("error.typedCreateContent"));
  };
  const finish = async (page: { id: string; parentId: string | null; title: string }, stored: ProseMirrorNode | null) => {
    if (stored) app.collab.storeHooks.onStored?.(page.id, stored);
    if (!mobile && page.parentId && input.linkInParent) await linkChildPage(app.collab, db, page.parentId, page.id);
    if (key) reply.code(201);
  };

  if (input.templateId) {
    const replay = mobile?.readCommitted(db);
    if (replay) return replay;
    // A template can include files: they are copied first, and the receipt is rechecked in the copy's commit.
    const previous = findCreation(db, receipt);
    if (previous) {
      req.creationReplay = true;
      return { page: toSummary(previous) };
    }
    checkDestination(db);
    const { page: template } = requirePageRole(db, user.id, input.templateId, "viewer");
    assertDocumentBody(template);
    if (!template.template || template.kind !== "page") throw new HttpError(400, "bad_template", t("error.badTemplate"));
    if (input.parentId && getChain(db, input.parentId).some((ancestor) => ancestor.id === template.id)) {
      throw new HttpError(400, "bad_template", t("error.badTemplate"));
    }
    class TemplateReplay extends Error {
      constructor(readonly page: NonNullable<ReturnType<typeof findCreation>>) {
        super();
      }
    }
    let stored: ProseMirrorNode | null = null;
    let id: string;
    try {
      id = await copyTree(db, app.collab, app.config.dataDir, template.id, {
        change: copying(requestChange(req)),
        workspaceId: input.workspaceId,
        parentId: input.parentId,
        userId: user.id,
        position: nextPosition(db, input.workspaceId, input.parentId),
        title: input.title,
        icon: input.icon,
        onFilesCopied: app.extractor.wake,
        beforeCommit: mobile?.beforeCommit,
        onCreate(tx, copiedId) {
          const previous = findCreation(tx, receipt);
          if (previous) throw new TemplateReplay(previous);
          if (body) {
            stored = writeInitialContent(tx, copiedId, body);
            recordAgentVersion(tx, copiedId, stored, user.id);
          }
          recordCreation(tx, receipt, copiedId);
          mobile?.savePage(tx, copiedId, input.linkInParent);
        },
      });
    } catch (err) {
      const replay = mobile?.replay(err);
      if (replay) return replay;
      if (!(err instanceof TemplateReplay)) throw err;
      req.creationReplay = true;
      return { page: toSummary(err.page) };
    }
    const page = getPageMeta(db, id)!;
    await finish(page, stored);
    if (mobile && input.linkInParent && page.parentId) void mobile.wakeLinks();
    return mobile?.readCommitted(db) ?? { page: toSummary(page) };
  }

  const { page, created, stored } = db.transaction(
    (tx) =>
      recheckRequest(tx, req, () => {
        const previous = findCreation(tx, receipt);
        if (previous) return { page: previous, created: false, stored: null };
        checkDestination(tx);
        const page = insertPage(tx, newUnreservedPageId(tx), user.id, { ...input, pageType: type });
        const stored = body ? writeInitialContent(tx, page.id, body) : null;
        if (stored) recordAgentVersion(tx, page.id, stored, user.id);
        recordCreation(tx, receipt, page.id);
        return { page, created: true, stored };
      }),
    { behavior: "immediate" },
  );
  req.creationReplay = !created;
  if (created) await finish(page, stored);
  return { page: toSummary(page) };
}

/** Content sent through the API: `markdown`, or `content` as the editor's JSON. Null when neither is given. */
const contentInput = ({ db, config }: FastifyInstance, raw: unknown, userId: string, optional = false): ProseMirrorNode | null => {
  const input = parseBody(contentBody, raw ?? {});
  if (input.markdown !== undefined) return withPageLinks(db, userId, config.appUrl, parseMarkdown(input.markdown));
  if (input.content !== undefined) {
    try {
      return checkContent(input.content, userId);
    } catch (e) {
      throw new HttpError(400, "bad_content", t("error.badContent", { reason: (e as Error).message }));
    }
  }
  if (optional) return null;
  throw new HttpError(400, "invalid_input", t("error.contentMissing"));
};

export async function applyPageTemplate(req: FastifyRequest, reply: FastifyReply, contentAdmin = false) {
  const app = req.server;
  const db = app.db;
  const user = requireUser(req);
  const { templateId } = parseBody(z.object({ templateId: z.string().min(1) }), req.body);
  const id = (req.params as { id?: string }).id ?? parseBody(z.object({ id: z.string().min(1).max(200) }), req.body).id;
  const mobile = contentAdmin ? mobileTemplateApplication(req, reply, id) : undefined;
  const previous = mobile?.readCommitted(db);
  if (previous) return previous;
  const { page, chain } = requirePageRole(db, user.id, id, "editor");
  const { page: template } = requirePageRole(db, user.id, templateId, "viewer");
  assertDocumentBody(page);
  assertDocumentBody(template);
  assertPageTypeUnspecified(req.body);
  if (page.kind !== "page" || !template.template || template.kind !== "page" || chain.some((c) => c.id === template.id)) {
    throw new HttpError(400, "bad_template", t("error.badTemplate"));
  }
  assertUnlocked(page);
  if (mobile) await app.collab.loadingDocuments.get(page.id);
  try {
    await copyTree(
      db,
      app.collab,
      app.config.dataDir,
      template.id,
      {
        change: copying(requestChange(req)),
        workspaceId: page.workspaceId,
        parentId: page.id,
        position: 0,
        userId: user.id,
        onFilesCopied: app.extractor.wake,
        ...mobile?.copyOptions,
      },
      { pageId: page.id, title: page.title, icon: page.icon, cover: page.cover },
    );
  } catch (error) {
    const replay = mobile?.replay(error);
    if (replay) return replay;
    throw error;
  }
  return { ok: true };
}
