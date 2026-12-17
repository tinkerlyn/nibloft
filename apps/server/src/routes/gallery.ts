import { eq, inArray, or } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  currentLocale,
  galleryQuery,
  hasDocumentBody,
  t,
  useGalleryTemplateInput,
  type GalleryList,
  type GalleryTemplate,
  type ProseMirrorNode,
  type UseGalleryTemplateInput,
  type UseGalleryTemplateResult,
} from "@nibloft/shared";
import { linkChildPage } from "../collab.js";
import type { DbLike } from "../db/index.js";
import { pages, users } from "../db/schema.js";
import { builtinList, emptyGalleryPage, insertBuiltin } from "../gallery.js";
import { builtinTemplate, isBuiltinTemplate } from "../gallery-builtins.js";
import { guestForbidden, isGuest } from "../guests.js";
import { HttpError, notFound, parseBody, unauthorized } from "../http.js";
import { assertUnlocked } from "../locks.js";
import { replaceDocument } from "../mobile/parity/content-admin/history.js";
import { isAccountSpace } from "../own-space.js";
import { creationReceipt, findCreation, readCreationKey, recordCreation, requireNewPageDestination } from "../page-creation.js";
import { assertDocumentBody } from "../page-types.js";
import { nextPosition } from "../pages.js";
import { CAN_CREATE_ROOT_PAGES, getChain, requirePageRole, requireWorkspaceRole, type ChainEntry } from "../permissions.js";
import { requestCredential, resolveCredential } from "../request-credentials.js";
import { copyTree } from "../templates.js";
import { listPageTemplates } from "./pages.js";

function galleryMember(db: DbLike, req: FastifyRequest) {
  const credential = requestCredential(req);
  if (credential?.kind !== "session") throw unauthorized();
  const user = resolveCredential(db, credential)?.user;
  if (!user) throw unauthorized();
  if (isGuest(user)) throw guestForbidden();
  return user.id;
}

const badTemplate = () => new HttpError(400, "bad_template", t("error.badTemplate"));

function isSpacePage(db: DbLike, chain: ChainEntry[]) {
  if (!chain.length || isAccountSpace(db, chain[0].workspaceId)) return false;
  // Legacy Home and Inbox trees may not yet have moved to the account space.
  const path = chain.map((p) => p.id);
  return !db
    .select({ id: users.id })
    .from(users)
    .where(or(inArray(users.homePageId, path), inArray(users.inboxPageId, path)))
    .get();
}

function destination(db: DbLike, req: FastifyRequest, userId: string, input: UseGalleryTemplateInput) {
  if ("workspaceId" in input) {
    if (input.parentId) {
      // A subpage: the same rules as any new page below this one, and never in a Home or Inbox tree.
      requireNewPageDestination(db, userId, { workspaceId: input.workspaceId, parentId: input.parentId });
      if (isAccountSpace(db, input.workspaceId) || !isSpacePage(db, getChain(db, input.parentId))) throw notFound();
      return input.workspaceId;
    }
    requireWorkspaceRole(db, userId, input.workspaceId, CAN_CREATE_ROOT_PAGES);
    if (isAccountSpace(db, input.workspaceId)) throw notFound();
    return input.workspaceId;
  }
  return pageDestination(db, req, userId, input.pageId, input.id);
}

function pageDestination(db: DbLike, req: FastifyRequest, userId: string, pageId: string, sourceId?: string) {
  const { page, chain } = requirePageRole(db, userId, pageId, "editor");
  if (!isSpacePage(db, chain)) throw notFound();
  if (page.kind !== "page" || page.template || chain.some((c) => c.id === sourceId)) throw badTemplate();
  assertDocumentBody(page);
  assertUnlocked(page);

  const { collab } = req.server;
  if (collab.loadingDocuments.has(page.id)) throw new HttpError(409, "document_loading", t("contentAdmin.documentLoading"));
  if (!emptyGalleryPage(db, collab, page.id)) throw new HttpError(409, "page_not_empty", t("error.badTemplate"));
  return page.workspaceId;
}

export const galleryRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  app.get("/gallery", async (req, reply): Promise<GalleryList> => {
    const userId = galleryMember(db, req);
    const locale = parseBody(galleryQuery, req.query).locale ?? currentLocale();
    const spaces = listPageTemplates(db, userId)
      .filter((page) => hasDocumentBody(page) && isSpacePage(db, getChain(db, page.id)))
      .map((page): GalleryTemplate => ({
        id: page.id,
        source: "space",
        name: page.title,
        description: "",
        icon: page.icon,
        category: null,
        contents: [],
      }));
    reply.header("Cache-Control", "no-store");
    return { locale, templates: [...builtinList(locale), ...spaces] };
  });

  // The sidebar omits row descendants and a direct grant can hide private ancestors.
  // Never distinguish an inaccessible page from an ineligible one.
  app.get<{ Params: { pageId: string } }>("/gallery/destination/:pageId", async (req, reply) => {
    const userId = galleryMember(db, req);
    reply.header("Cache-Control", "no-store");
    try {
      pageDestination(db, req, userId, req.params.pageId);
      return { eligible: true };
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) return { eligible: false };
      throw error;
    }
  });

  app.post("/gallery/use", async (req): Promise<UseGalleryTemplateResult> => {
    const userId = galleryMember(db, req);
    const input = parseBody(useGalleryTemplateInput, req.body);
    const locale = input.locale ?? currentLocale();
    const key = readCreationKey(req);
    const receipt = key ? creationReceipt(userId, key, { route: "gallery/use", ...input }) : undefined;
    const into = "pageId" in input ? input.pageId : undefined;
    const parentId = "parentId" in input ? input.parentId : undefined;
    if (into && app.collab.loadingDocuments.has(into)) {
      requirePageRole(db, userId, into, "editor");
      await app.collab.loadingDocuments.get(into);
    }

    // Replays precede the emptiness check. A successful first submission has already filled the page.
    const replay = (tx: DbLike) => {
      galleryMember(tx, req);
      const previous = findCreation(tx, receipt);
      if (!previous) return;
      if (into) requirePageRole(tx, userId, into, "editor");
      req.creationReplay = true;
      return previous.id;
    };
    const publish: (() => void)[] = [];
    const applyContent = (tx: DbLike, id: string, content: ProseMirrorNode) => {
      publish.push(replaceDocument(app, tx, id, content));
    };
    const afterCommit = () => publish.forEach((notify) => notify());
    // A subpage also appears as a link in its parent's content, as for any page created from the sidebar.
    const finish = async (pageId: string): Promise<UseGalleryTemplateResult> => {
      if (parentId) {
        await app.collab.loadingDocuments.get(parentId);
        const created = db
          .select({ id: pages.id, title: pages.title, parentId: pages.parentId, workspaceId: pages.workspaceId })
          .from(pages)
          .where(eq(pages.id, pageId))
          .get();
        if (created?.parentId === parentId && "workspaceId" in input && created.workspaceId === input.workspaceId) {
          // A receipt can predate the link. Recheck edit access and repair the link without duplicating it.
          galleryMember(db, req);
          destination(db, req, userId, input);
          await linkChildPage(app.collab, db, parentId, created);
        }
      }
      return { pageId };
    };

    if (input.id.startsWith("builtin:")) {
      const builtin = input.id.slice(8);
      if (!isBuiltinTemplate(builtin)) throw notFound();
      const pageId = db.transaction(
        (tx) => {
          const previous = replay(tx);
          if (previous) return previous;
          const workspaceId = destination(tx, req, userId, input);
          const id = insertBuiltin(tx, builtinTemplate(builtin, locale), { workspaceId, userId, pageId: into, parentId }, applyContent);
          recordCreation(tx, receipt, id);
          return id;
        },
        { behavior: "immediate" },
      );
      afterCommit();
      return finish(pageId);
    }

    const previous = replay(db);
    if (previous) return finish(previous);
    const workspaceId = destination(db, req, userId, input);
    const { page, chain } = requirePageRole(db, userId, input.id, "viewer");
    if (!isSpacePage(db, chain)) throw notFound();
    if (page.kind !== "page" || !page.template) throw badTemplate();
    assertDocumentBody(page);
    // A template can't be copied below itself.
    if (parentId && getChain(db, parentId).some((ancestor) => ancestor.id === page.id)) throw badTemplate();
    let concurrent: string | undefined;
    const copied = await copyTree(
      db,
      app.collab,
      app.config.dataDir,
      page.id,
      {
        userId,
        workspaceId,
        parentId: into ?? parentId ?? null,
        position: into ? 0 : nextPosition(db, workspaceId, parentId ?? null),
        requireReadableReferences: true,
        onFilesCopied: app.extractor.wake,
        applyContent,
        afterCommit,
        onCreate: (tx, id) => recordCreation(tx, receipt, id),
        // File staging can yield to another request. A false result discards all staged files.
        commitCopy: (write) =>
          db.transaction(
            (tx) => {
              concurrent = replay(tx);
              if (concurrent) return false;
              if (destination(tx, req, userId, input) !== workspaceId) throw notFound();
              if (!isSpacePage(tx, getChain(tx, page.id))) throw notFound();
              write(tx);
              return true;
            },
            { behavior: "immediate" },
          ),
      },
      into ? { pageId: into, preserveIdentity: true } : undefined,
    );
    return finish(concurrent ?? copied);
  });
};
