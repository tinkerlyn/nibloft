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
import { getChain, isTrashed, roleFromChain } from "../permissions.js";
import { inlineSyncedBlocks } from "../synced-blocks.js";
import { attachmentAddresses, type AttachmentAddress } from "../attachment-addresses.js";
import { secretKey } from "../secrets.js";
import { featureAllowed, featureSetting, noStoreWhileManaged, publicUnavailable } from "../sharing-policy.js";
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

  const markManaged = noStoreWhileManaged(app);

  const find = (req: FastifyRequest, reply: FastifyReply, token: string) => {
    const link = db.select().from(publicLinks).where(eq(publicLinks.token, token)).get();
    if (!link) throw publicUnavailable(req, markManaged);
    const chain = getChain(db, link.pageId);
    if (!chain.length || isTrashed(chain) || chain.some((entry) => entry.template)) throw publicUnavailable(req, markManaged);
    // Turned off by the owner of the page's space (also for links made before): the same answer as for a link taken down,
    // for the page, its files, its databases and its surfaces alike. Once a policy speaks of public links at all, what
    // was shown before is not kept by browsers either, so that a later "off" takes effect at once.
    const workspaceId = chain[0]!.workspaceId;
    const setting = featureSetting(db, workspaceId, "publicLinks");
    if (setting !== undefined) {
      reply.header("cache-control", "private, no-store");
      markManaged(req);
    }
    if (setting === false) throw publicUnavailable(req, markManaged);
    return link;
  };

  /** The link, once it is known to be open to this visitor: not expired, and its password typed if it has one. */
  const resolve = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const link = find(req, reply, req.params.token);
    requireOpen(app, req, reply, "page", link);
    return link;
  };

  const attempts = unlockLimiter();

  // The visitor types the link's password; the right one is remembered by a cookie for this link only.
  app.post<{ Params: { token: string } }>("/:token/unlock", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const link = find(req, reply, req.params.token);
    const { password } = parseBody(publicLinkUnlockInput, req.body);
    if (isExpired(link)) return requireOpen(app, req, reply, "page", link);
    if (!link.passwordHash) return { ok: true };
    if (!attempts(link.token)) throw tooManyAttempts();
    if (!(await verifyPassword(link.passwordHash, password))) throw new HttpError(403, "bad_password", t("public.badPassword"));
    setUnlockCookie(app, reply, "page", link);
    return { ok: true };
  });

  /**
   * Whether the owner of the page's space allows public links. find has asked for the link's own page; a page below it
   * can belong to another space in old data, and then that space's owner decides.
   */
  const spaceAllows = (root: { workspaceId: string }, page: { workspaceId: string }) =>
    page.workspaceId === root.workspaceId || featureAllowed(db, page.workspaceId, "publicLinks");

  /**
   * True if the page is reachable through this link: the root, a live subpage when allowed, or a
   * database embedded in a reachable page (and its rows), since it is part of that page's content.
   */
  const inScope = (link: typeof publicLinks.$inferSelect, pageId: string, chain = getChain(db, pageId)) => {
    const rootIndex = chain.findIndex((c) => c.id === link.pageId);
    if (rootIndex < 0 || isTrashed(chain)) return false;
    if (chain.some((entry) => entry.template)) return false;
    if (!spaceAllows(chain[rootIndex]!, chain[0]!)) return false;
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
   * The files of this server named `ids` (in any letter case), by their exact id, and whether this link serves each:
   * one uploaded to a page the link publishes, not a File page's PDF, which is reached through its page
   * (`/pages/:pageId/file`). The public file route and published content both follow this. Looked up together.
   */
  const servedFiles = (link: typeof publicLinks.$inferSelect, ids: Iterable<string>) => {
    const wanted = [...new Set([...ids].flatMap((id) => [id, id.toLowerCase()]))];
    const files = new Map<string, boolean>();
    const published = new Map<string, boolean>();
    for (let i = 0; i < wanted.length; i += 500) {
      const rows = db
        .select({ id: attachments.id, pageId: attachments.pageId, kind: pages.kind, pageType: pages.pageType })
        .from(attachments)
        .innerJoin(pages, eq(attachments.pageId, pages.id))
        .where(inArray(attachments.id, wanted.slice(i, i + 500)))
        .all();
      for (const row of rows) {
        let inside = published.get(row.pageId);
        if (inside === undefined) published.set(row.pageId, (inside = inScope(link, row.pageId)));
        files.set(row.id, inside && resolvePageType(row.kind, row.pageType) !== "file");
      }
    }
    return files;
  };
  /** The file the public route gives out: only under its exact id. */
  const servedAttachment = (link: typeof publicLinks.$inferSelect, id: string) =>
    servedFiles(link, [id]).get(id) === true ? db.select().from(attachments).where(eq(attachments.id, id)).get() : undefined;

  /**
   * Makes stored content safe to publish: links to pages outside the link's scope lose their title, and files are
   * served through the public link instead of the private API. A file the link doesn't serve (one of a page outside
   * its scope, or the PDF of a File page, which has its own route) leaves no trace: no id, address, name or size,
   * wherever its address sits in a block's or a mark's settings and whatever host it names (attachment-addresses.ts).
   */
  const sanitize = (link: typeof publicLinks.$inferSelect, root: ProseMirrorNode): ProseMirrorNode => {
    const addresses = new Map<string, AttachmentAddress[]>();
    const addressOf = (value: string) => {
      let found = addresses.get(value);
      if (found === undefined) addresses.set(value, (found = attachmentAddresses(value, app.config.appUrl)));
      return found;
    };
    // First every file the page names, so that they are looked up in one go.
    const named = new Set<string>();
    const gather = (value: unknown): void => {
      if (typeof value === "string") {
        for (const address of addressOf(value)) named.add(address.id);
      } else if (Array.isArray(value)) {
        for (const entry of value) if (entry && (typeof entry === "string" || typeof entry === "object")) gather(entry);
      } else if (value && typeof value === "object") {
        for (const key in value) gather((value as Record<string, unknown>)[key]);
      }
    };
    const visit = (node: ProseMirrorNode) => {
      if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string") named.add(node.attrs.attachmentId);
      if (node.attrs) gather(node.attrs);
      for (const mark of node.marks ?? []) if (mark.attrs) gather(mark.attrs);
      for (const child of node.content ?? []) visit(child);
    };
    visit(root);
    // By lower-case id: served only if every file of that name in any letter case is (ids are lower case anyway).
    const found = new Map<string, { id: string; served: boolean }>();
    const learn = (files: Map<string, boolean>) => {
      for (const [id, served] of files) {
        const known = found.get(id.toLowerCase());
        if (!known || (known.served && !served)) found.set(id.toLowerCase(), { id, served });
      }
    };
    learn(servedFiles(link, named));
    const lookup = (written: string) => {
      // Anything not gathered above (none is expected) is looked up on its own.
      if (!named.has(written)) {
        named.add(written);
        learn(servedFiles(link, [written]));
      }
      return found.get(written.toLowerCase()) ?? null;
    };
    /**
     * What a value becomes in the published page. Decided by the file's id, whatever host the address names: an id of
     * no file of this server leaves the value as it is (ordinary text, another site's address); a file the link serves
     * gets its public address; any other file of this server is left out (null). So a foreign site's address with the
     * same path shape and the id of a real, unserved file of this server is left out too: ids are random, so such an
     * address is in fact a reference to this server.
     */
    const seen = new Map<string, string | null>();
    const publicFile = (value: string): string | null => {
      let result = seen.get(value);
      if (result === undefined) {
        // Any file of this server it names that the link doesn't serve: left out. Otherwise, the first one it serves.
        const files = addressOf(value).flatMap((address) => {
          const file = lookup(address.id);
          return file ? [{ ...file, address }] : [];
        });
        const served = files.every((file) => file.served) ? files[0] : undefined;
        result = !files.length ? value : served ? `/api/public/${link.token}/attachments/${served.id}${served.address.search}${served.address.hash}` : null;
        seen.set(value, result);
      }
      return result;
    };
    const unserved = (value: unknown) => typeof value === "string" && publicFile(value) === null;
    /**
     * Every string of a block's or a mark's settings, at any depth: addresses of files rewritten, or dropped (from a
     * list) and null (elsewhere). Only what changes is copied; numbers, such as a drawing's points, are skipped.
     */
    const scrub = (value: unknown): unknown => {
      if (typeof value === "string") return publicFile(value);
      if (!value || typeof value !== "object") return value;
      if (Array.isArray(value)) {
        let copy: unknown[] | undefined;
        for (let i = 0; i < value.length; i++) {
          const entry: unknown = value[i];
          const next = entry && (typeof entry === "string" || typeof entry === "object") ? scrub(entry) : entry;
          if (next !== entry) copy ??= value.slice(0, i);
          if (copy && next !== null) copy.push(next);
          else if (copy && entry === null) copy.push(entry);
        }
        return copy ?? value;
      }
      let copy: Record<string, unknown> | undefined;
      for (const key in value) {
        const entry = (value as Record<string, unknown>)[key];
        if (!entry || (typeof entry !== "string" && typeof entry !== "object")) continue;
        const next = scrub(entry);
        if (next !== entry) (copy ??= { ...value })[key] = next;
      }
      return copy ?? value;
    };

    const walk = (node: ProseMirrorNode): ProseMirrorNode => {
      if (node.type === "fileQuote" && typeof node.attrs?.attachmentId === "string" && lookup(node.attrs.attachmentId)?.served === false)
        return { type: "paragraph" };
      // A file block of a file the link doesn't serve would still give its name and size.
      if (node.type === "fileAttachment" && unserved(node.attrs?.url)) return { type: "paragraph" };
      const out: ProseMirrorNode = { ...node };
      let attrs = node.attrs ? { ...node.attrs } : undefined;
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
      // A card for a file the link doesn't serve goes; the other cards' files are served through the link.
      if (attrs && node.type === "linkCards") attrs.cards = linkCards(attrs.cards).filter((c) => !unserved(c.href));
      if (attrs && "databaseId" in attrs) Object.assign(attrs, { databaseId: null, viewId: null });
      if (attrs) {
        // Images, videos, carousels, cards, chips…: files are served through the link, or left out.
        attrs = scrub(attrs) as Record<string, unknown>;
        // A link chip keeps its name, not where it led.
        if (node.type === "linkChip" && attrs.href === null && node.attrs?.href !== null) attrs.href = "";
        out.attrs = attrs;
      }
      // A text link to a file the link doesn't serve keeps its text.
      if (node.marks) {
        let changed = false;
        const marks = node.marks.flatMap((m) => {
          const markAttrs = m.attrs && (scrub(m.attrs) as Record<string, unknown>);
          if (markAttrs === m.attrs) return [m];
          changed = true;
          return m.type === "link" && markAttrs!.href === null ? [] : [{ ...m, attrs: markAttrs }];
        });
        if (changed && marks.length) out.marks = marks;
        else if (changed) delete out.marks;
      }
      if (node.content) out.content = node.content.map(walk);
      return out;
    };
    return walk(root);
  };

  /**
   * Synced blocks are published with the page that shows them when their content is part of what the link publishes,
   * or when whoever made the link can read it: someone who can edit the page can't publish content they can't see.
   * Neither is enough where the owner of the space the content lives in has turned public links off: it is then left out
   * like content that can't be read. `managed` is called when published content comes from a space whose policy speaks
   * of public links, as for the link itself (see find). For one answer: each block and each space is looked up once.
   */
  const syncedPublished = (link: typeof publicLinks.$inferSelect, managed: () => void) => {
    const settings = new Map<string, boolean | undefined>();
    const verdicts = new Map<string, boolean>();
    const decide = (id: string) => {
      const chain = getChain(db, id);
      if (!chain.length || isTrashed(chain)) return false;
      const { workspaceId } = chain[0]!;
      if (!settings.has(workspaceId)) settings.set(workspaceId, featureSetting(db, workspaceId, "publicLinks"));
      const setting = settings.get(workspaceId);
      if (setting === false) return false;
      if (!inScope(link, id, chain) && !(link.createdBy && atLeast(roleFromChain(db, link.createdBy, chain), "viewer"))) return false;
      if (setting !== undefined) managed();
      return true;
    };
    return (id: string) => {
      let verdict = verdicts.get(id);
      if (verdict === undefined) verdicts.set(id, (verdict = decide(id)));
      return verdict;
    };
  };

  // Button columns are published without what they do.
  const publicProperties = <T extends { config: { button?: unknown } }>(properties: T[]): T[] =>
    properties.map((p) => (p.config.button ? { ...p, config: { ...p.config, button: undefined } } : p));

  const publicPage = async (link: typeof publicLinks.$inferSelect, p: typeof pages.$inferSelect, managed: () => void) => {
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
        !isTypedPage(p) && p.contentJson ? sanitize(link, inlineSyncedBlocks(db, p.contentJson as ProseMirrorNode, syncedPublished(link, managed))) : null,
      row,
      ...(body && { body }),
    };
  };

  app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
    const link = resolve(req, reply);
    const root = getPageMeta(db, link.pageId)!;
    const subpages = link.includeSubpages
      ? treePages(listDescendants(db, root.id))
          .filter((page) => spaceAllows(root, page))
          .map(toSummary)
      : [];
    return { root: { ...toSummary(root), parentId: null }, pages: subpages };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId", async (req, reply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const page = db.select().from(pages).where(eq(pages.id, req.params.pageId)).get();
    if (!page) throw notFound();
    if (resolvePageType(page.kind, page.pageType) === "file") reply.header("cache-control", "private, no-store");
    return { page: await publicPage(link, page, () => markManaged(req)) };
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
    const a = servedAttachment(link, req.params.id);
    if (!a) throw notFound();
    const width = imageWidth(req.query.w);
    if (width) {
      const sent = await sendImageVariant(reply, app.config.dataDir, a, width);
      if (sent) return sent;
    }
    return sendAttachment(reply, app.config.dataDir, a, { range: req.headers.range, fetchMode: fetchModeOf(req) });
  });
};
