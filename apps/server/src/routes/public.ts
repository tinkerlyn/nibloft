import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { isTypedPage } from "../page-types.js";
import { filePageOriginal } from "../file-pages.js";
import { fileStore } from "../files.js";
import { attachments, pages, publicLinks } from "../db/schema.js";
import { fetchModeOf, sendAttachment } from "../attachments.js";
import { imageWidth, sendImageVariant } from "../image-variants.js";
import type { ProseMirrorNode } from "../collab.js";
import { HttpError, notFound, parseBody } from "../http.js";
import { verifyPassword } from "../auth/password.js";
import { isExpired, requireOpen, setUnlockCookie, tooManyAttempts, unlockLimiter } from "../public-access.js";
import { getChain, getPageRole, isTrashed } from "../permissions.js";
import { inlineSyncedBlocks } from "../synced-blocks.js";
import { secretKey } from "../secrets.js";
import { sendSurfaceManifest, surfaceItemsPage, surfaceManifest, surfaceRateLimit } from "../surface-reads.js";
import { surfaceHead } from "../surface-store.js";
import { getPageMeta, listDescendants, treePages, toSummary } from "../pages.js";
import { enrichRows, listProperties, listViews, loadDatabase, toRow } from "../databases.js";
import {
  atLeast,
  calendarSources,
  linkCards,
  publicLinkUnlockInput,
  resolvePageType,
  t,
  type DatabaseProperty,
  type DatabaseRow,
  type PublicFileBody,
} from "@nibloft/shared";

/** Read-only access through a public link. No account needed. */
export const publicRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  const find = (token: string) => {
    const link = db.select().from(publicLinks).where(eq(publicLinks.token, token)).get();
    if (!link) throw notFound();
    const chain = getChain(db, link.pageId);
    if (!chain.length || isTrashed(chain) || chain.some((entry) => entry.template)) throw notFound();
    return link;
  };

  /** The link, once it is known to be open to this visitor: not expired, and its password typed if it has one. */
  const resolve = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const link = find(req.params.token);
    requireOpen(app, req, reply, "page", link);
    return link;
  };

  const attempts = unlockLimiter();

  // The visitor types the link's password; the right one is remembered by a cookie for this link only.
  app.post<{ Params: { token: string } }>("/:token/unlock", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const link = find(req.params.token);
    const { password } = parseBody(publicLinkUnlockInput, req.body);
    if (isExpired(link)) return requireOpen(app, req, reply, "page", link);
    if (!link.passwordHash) return { ok: true };
    if (!attempts(link.token)) throw tooManyAttempts();
    if (!(await verifyPassword(link.passwordHash, password))) throw new HttpError(403, "bad_password", t("public.badPassword"));
    setUnlockCookie(app, reply, "page", link);
    return { ok: true };
  });

  /**
   * True if the page is reachable through this link: the root, a live subpage when allowed, or a
   * database embedded in a reachable page (and its rows), since it is part of that page's content.
   */
  const inScope = (link: typeof publicLinks.$inferSelect, pageId: string) => {
    const chain = getChain(db, pageId);
    const rootIndex = chain.findIndex((c) => c.id === link.pageId);
    if (rootIndex < 0 || isTrashed(chain)) return false;
    if (chain.some((entry) => entry.template)) return false;
    if (rootIndex === 0) return true;
    if (link.includeSubpages) return true;
    const below = chain.slice(0, rootIndex);
    const rows = db
      .select({ id: pages.id, kind: pages.kind })
      .from(pages)
      .where(
        inArray(
          pages.id,
          below.map((c) => c.id),
        ),
      )
      .all();
    const kind = new Map(rows.map((r) => [r.id, r.kind]));
    return below.every(
      (c) => kind.get(c.id) === "row" || kind.get(c.id) === "block" || (kind.get(c.id) === "database" && c.parentId !== null && embeds(c.parentId, c.id)),
    );
  };

  const embeds = (pageId: string, databaseId: string) => {
    const p = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
    const walk = (n: ProseMirrorNode | null | undefined): boolean =>
      !!n && ((n.type === "databaseBlock" && n.attrs?.pageId === databaseId) || (n.content ?? []).some(walk));
    return walk(p?.content as ProseMirrorNode | null);
  };

  const surfaceRate = surfaceRateLimit(120);
  const surfaceKey = secretKey(app.config.appSecret, "nibloft-surface-continuation-v1");
  const surfaceAccess = (req: FastifyRequest<{ Params: { token: string; pageId: string } }>, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    surfaceRate(req.ip, reply);
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const page = getPageMeta(db, req.params.pageId);
    if (!page) throw notFound();
    return { link, head: surfaceHead(db, page, req.log) };
  };

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId/surface", async (req, reply) => {
    const manifest = db.transaction(() => surfaceManifest(db, surfaceAccess(req, reply).head));
    return sendSurfaceManifest(req, reply, manifest);
  });

  app.get<{ Params: { token: string; pageId: string; scopeId: string } }>("/:token/pages/:pageId/surface/scopes/:scopeId/items", async (req, reply) => {
    const answer = db.transaction(() => {
      const { link, head } = surfaceAccess(req, reply);
      return surfaceItemsPage(db, head, req.params.scopeId, req.url, surfaceKey, JSON.stringify(["public", link.token]), true);
    });
    return reply.send(answer);
  });

  const fileAttachment = (id: string) => {
    const owner = db
      .select({ kind: pages.kind, pageType: pages.pageType })
      .from(attachments)
      .innerJoin(pages, eq(attachments.pageId, pages.id))
      .where(eq(attachments.id, id))
      .get();
    return !!owner && resolvePageType(owner.kind, owner.pageType) === "file";
  };
  const publicCover = (link: typeof publicLinks.$inferSelect, cover: string | null, filePage: boolean) => {
    const id = cover?.match(/^\/api\/attachments\/(.+)$/)?.[1];
    if (!id) return cover;
    if (filePage || fileAttachment(id)) return null;
    return `/api/public/${link.token}/attachments/${id}`;
  };

  function publicRow(row: DatabaseRow, properties: DatabaseProperty[]) {
    if (row.pageType !== "file") return;
    if (row.cover?.startsWith("/api/attachments/")) row.cover = null;
    for (const prop of properties) if (prop.type === "file") row.values[prop.id] = null;
  }

  /**
   * Makes stored content safe to publish: links to pages outside the link's scope lose their title, and files are
   * served through the public link instead of the private API. A file the link doesn't serve (one of a page outside
   * its scope, or the PDF of a File page, which has its own route) leaves no trace: no id, address, name or size.
   */
  const sanitize = (link: typeof publicLinks.$inferSelect, root: ProseMirrorNode): ProseMirrorNode => {
    const known = new Map<string, boolean>();
    // The same rule as the public attachment route below.
    const covered = (id: string) => {
      let served = known.get(id);
      if (served === undefined) {
        const a = db.select({ pageId: attachments.pageId }).from(attachments).where(eq(attachments.id, id)).get();
        served = !!a && inScope(link, a.pageId) && !fileAttachment(id);
        known.set(id, served);
      }
      return served;
    };
    const FILE = /^\/api\/attachments\/([0-9a-f-]{36})/;
    const isFile = (value: unknown): value is string => typeof value === "string" && FILE.test(value);
    /** The public address of a file of this server, or null when the link doesn't serve it; anything else as it is. */
    const publicFile = <T>(value: T): T | string | null => {
      if (!isFile(value)) return value;
      const id = FILE.exec(value)![1]!;
      return covered(id) ? value.replace(FILE, `/api/public/${link.token}/attachments/${id}`) : null;
    };

    const walk = (node: ProseMirrorNode): ProseMirrorNode => {
      if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string" && !covered(node.attrs.attachmentId)) return { type: "paragraph" };
      // A file block of a file the link doesn't serve would still give its name and size.
      if (node.type === "fileAttachment" && isFile(node.attrs?.url) && publicFile(node.attrs.url) === null) return { type: "paragraph" };
      const out: ProseMirrorNode = { ...node };
      const attrs = node.attrs ? { ...node.attrs } : undefined;
      if (attrs && node.type === "databaseBlock" && (typeof attrs.pageId !== "string" || !inScope(link, attrs.pageId))) attrs.pageId = null;
      // Calendars only show the databases the link already publishes.
      if (attrs && node.type === "calendarBlock") attrs.sources = calendarSources(attrs.sources).filter((s) => inScope(link, s.databaseId));
      if (attrs && (node.type === "pageLink" || node.type === "pageMention")) {
        const pageId = typeof attrs.pageId === "string" ? attrs.pageId : null;
        if (!pageId || !inScope(link, pageId)) {
          attrs.pageId = null;
          attrs.title = t("page.private");
        }
      }
      // What buttons do (databases, webhooks) is not published: they show without it, and do nothing.
      if (attrs && node.type === "buttonBlock") attrs.config = { label: (attrs.config as { label?: string } | undefined)?.label ?? "", steps: [], form: null };
      // Who set a reminder, and when, is nobody else's business.
      if (attrs && node.type === "dateMention") Object.assign(attrs, { reminder: null, remindAt: null, remindUser: null });
      // A carousel's images are served through the link too; database widgets show nothing.
      if (attrs && node.type === "imageCarousel" && Array.isArray(attrs.images)) attrs.images = attrs.images.map(publicFile).filter((src) => src !== null);
      // Link cards' images, uploaded to the page, are served through the link too; a card for a file it doesn't serve goes.
      if (attrs && node.type === "linkCards")
        attrs.cards = linkCards(attrs.cards)
          .filter((c) => publicFile(c.href) !== null)
          .map((c) => ({ ...c, href: publicFile(c.href)!, image: publicFile(c.image) }));
      if (attrs && "databaseId" in attrs) Object.assign(attrs, { databaseId: null, viewId: null });
      if (attrs) {
        for (const key of ["src", "url"]) if (key in attrs) attrs[key] = publicFile(attrs[key]);
        // A link chip keeps its name, not where it led.
        if (node.type === "linkChip") attrs.href = publicFile(attrs.href) ?? "";
        out.attrs = attrs;
      }
      // A text link to a file the link doesn't serve keeps its text.
      if (node.marks?.some((m) => m.type === "link" && isFile(m.attrs?.href))) {
        const marks = node.marks.flatMap((m) => {
          if (m.type !== "link" || !isFile(m.attrs?.href)) return [m];
          const href = publicFile(m.attrs.href);
          return href === null ? [] : [{ ...m, attrs: { ...m.attrs, href } }];
        });
        if (marks.length) out.marks = marks;
        else delete out.marks;
      }
      if (node.content) out.content = node.content.map(walk);
      return out;
    };
    return walk(root);
  };

  /**
   * Synced blocks are published with the page that shows them when their content is part of what the link publishes,
   * or when whoever made the link can read it: someone who can edit the page can't publish content they can't see.
   */
  const syncedPublished = (link: typeof publicLinks.$inferSelect, id: string) =>
    inScope(link, id) || (!!link.createdBy && atLeast(getPageRole(db, link.createdBy, id), "viewer"));

  // Button columns are published without what they do.
  const publicProperties = <T extends { config: { button?: unknown } }>(properties: T[]): T[] =>
    properties.map((p) => (p.config.button ? { ...p, config: { ...p.config, button: undefined } } : p));

  const publicPage = async (link: typeof publicLinks.$inferSelect, p: typeof pages.$inferSelect) => {
    let row = null;
    if (p.kind === "row" && p.parentId) {
      const properties = listProperties(db, p.parentId);
      const data = toRow(p, properties);
      const { related, rollupTargets } = enrichRows(db, properties, [data], (id) => inScope(link, id), publicRow);
      row = { properties: publicProperties(properties), values: data.values, related, rollupTargets };
    }
    const filePage = resolvePageType(p.kind, p.pageType) === "file";
    const original = filePage ? filePageOriginal(db, p.id) : undefined;
    // The frame only offers a PDF that the file route can serve: the stored bytes may be gone (a damaged or partial restore).
    const stored = original
      ? await fileStore(app.config.dataDir)
          .size(original.id)
          .catch(() => null)
      : null;
    const file = original && stored === original.size ? original : undefined;
    const body: PublicFileBody | undefined = file
      ? {
          pageType: "file",
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.size,
          ...(file.pageCount !== null ? { pageCount: file.pageCount } : {}),
          url: `/api/public/${link.token}/pages/${p.id}/file`,
        }
      : undefined;
    return {
      ...toSummary(p),
      updatedAt: p.updatedAt.toISOString(),
      description: p.description,
      fullWidth: p.fullWidth,
      propertiesView: p.propertiesView,
      cover: publicCover(link, p.cover, filePage),
      coverPosition: p.coverPosition,
      coverCredit: p.coverCredit ?? null,
      content:
        !isTypedPage(p) && p.contentJson
          ? sanitize(
              link,
              inlineSyncedBlocks(db, p.contentJson as ProseMirrorNode, (id) => syncedPublished(link, id)),
            )
          : null,
      row,
      ...(body && { body }),
    };
  };

  app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
    const link = resolve(req, reply);
    const root = getPageMeta(db, link.pageId)!;
    const subpages = link.includeSubpages ? treePages(listDescendants(db, root.id)).map(toSummary) : [];
    return { root: { ...toSummary(root), parentId: null }, pages: subpages };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId", async (req, reply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const page = db.select().from(pages).where(eq(pages.id, req.params.pageId)).get();
    if (!page) throw notFound();
    if (resolvePageType(page.kind, page.pageType) === "file") reply.header("cache-control", "private, no-store");
    return { page: await publicPage(link, page) };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId/file", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const page = getPageMeta(db, req.params.pageId);
    if (!page || resolvePageType(page.kind, page.pageType) !== "file") throw notFound();
    const file = filePageOriginal(db, page.id);
    if (!file) throw notFound();
    return sendAttachment(reply, app.config.dataDir, file, { range: req.headers.range, noStore: true });
  });

  // Read-only database. Names of people are not published.
  // `page` and `block`: shown in a linked view, with that block's views (the database's own until it has some).
  app.get<{ Params: { token: string; id: string }; Querystring: { page?: string; block?: string } }>("/:token/databases/:id", async (req, reply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.id)) throw notFound();
    const meta = getPageMeta(db, req.params.id);
    if (!meta || meta.kind !== "database") throw notFound();
    const data = loadDatabase(db, meta, "viewer", (id) => inScope(link, id), undefined, publicRow);
    if (req.query.page && req.query.block && inScope(link, req.query.page)) {
      const own = listViews(db, meta.id, { pageId: req.query.page, blockId: req.query.block });
      if (own.length) data.views = own;
    }
    return { database: { ...data, properties: publicProperties(data.properties), people: {}, templates: [], defaultTemplateId: null } };
  });

  app.get<{ Params: { token: string; id: string }; Querystring: { w?: string } }>("/:token/attachments/:id", async (req, reply) => {
    const link = resolve(req, reply);
    const a = db.select().from(attachments).where(eq(attachments.id, req.params.id)).get();
    if (!a || !inScope(link, a.pageId) || fileAttachment(a.id)) throw notFound();
    const width = imageWidth(req.query.w);
    if (width) {
      const sent = await sendImageVariant(reply, app.config.dataDir, a, width);
      if (sent) return sent;
    }
    return sendAttachment(reply, app.config.dataDir, a, { range: req.headers.range, fetchMode: fetchModeOf(req) });
  });
};
